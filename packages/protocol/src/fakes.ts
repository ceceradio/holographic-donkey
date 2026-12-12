import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentEvent,
  type AgentRunnerInput,
  AgentRunnerInputSchema,
  type ClaudeCodeEvent,
  type TurnEnded,
  type TurnOutcome,
  type TurnStart,
} from "./agent-events.ts";
import type {
  Backup,
  Capacity,
  ControlPlaneMessage,
  EnvRequest,
  EnvResponse,
  HostMessage,
  HuskState,
  HuskStateReport,
  Job,
  JobError,
  JobMessage,
  JobResult,
  JobResultMessage,
  RegisterAccepted,
  RegisterRejected,
  StreamOpen,
  TokenRequest,
  TokenResponse,
} from "./host-protocol.ts";
import { type GithubTokenRequest, generateTurnToken } from "./projects.ts";
import { checkProtocolVersion, PROTOCOL_VERSION } from "./versioning.ts";
import {
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  encodeControl,
  encodeLine,
  type Frame,
  LineDecoder,
  StreamChannel,
  type Transport,
} from "./wire.ts";

// In-memory fakes of each side of the host protocol, for other tracks' tests.
// Both talk only through encoded frames on a Transport, so every message they
// exchange passes through the validators.

const now = () => new Date().toISOString();

/** Routes binary frames and stream control messages to open channels. */
class Channels {
  private readonly open = new Map<number, StreamChannel>();
  /** Every channel ID used on the current connection, open or closed. */
  private readonly used = new Set<number>();

  constructor(private readonly transport: () => Transport | undefined) {}

  private send(frame: Frame): void {
    const transport = this.transport();
    if (transport && !transport.closed) transport.send(frame);
  }

  isUsed(channelId: number): boolean {
    return this.used.has(channelId);
  }

  add(channelId: number): StreamChannel {
    const channel = new StreamChannel(
      channelId,
      (frame) => this.send(frame),
      (message) => this.send(encodeControl(message)),
    );
    this.open.set(channelId, channel);
    this.used.add(channelId);
    return channel;
  }

  /** Refuses an open for a used ID: closes that ID, and any channel open on it. */
  reject(channelId: number, reason: string): void {
    const channel = this.open.get(channelId);
    this.open.delete(channelId);
    channel?.ended(reason);
    this.send(encodeControl({ type: "stream.close", channelId, reason }));
  }

  /** Handles a binary frame or a stream message. Returns false for other messages. */
  handle(frame: Frame | HostMessage | ControlPlaneMessage): boolean {
    if (frame instanceof Uint8Array) {
      const { channelId, payload } = decodeStreamFrame(frame);
      this.open.get(channelId)?.receive(payload);
      return true;
    }
    if (typeof frame === "string") return false;
    if (frame.type === "stream.credit") {
      this.open.get(frame.channelId)?.granted(frame.bytes);
      return true;
    }
    if (frame.type === "stream.close") {
      const channel = this.open.get(frame.channelId);
      this.open.delete(frame.channelId);
      channel?.ended(frame.reason);
      return true;
    }
    return false;
  }

  /** A dropped connection closes every channel; the next connection may reuse IDs. */
  dropAll(): void {
    const channels = [...this.open.values()];
    this.open.clear();
    this.used.clear();
    for (const channel of channels) channel.ended("connection dropped");
  }
}

export interface FakeHostAgentOptions {
  hostId: string;
  hostAgentVersion?: string;
  protocolVersion?: number;
  /**
   * What the host reports in `capacity`, after `register.accepted` and
   * after each `stop` and `delete`. A function can give a new value each
   * time, such as more free memory after a stop. Default: 16 CPUs, 62 GiB.
   */
  capacity?: Capacity | (() => Capacity);
  /** When false, jobs keep running until `completeJobs()`. Default true. */
  autoComplete?: boolean;
  /** Answers `exec` jobs. Default: exit code 0, the command echoed on stdout. */
  exec?: (job: Extract<Job, { kind: "exec" }>) => {
    exitCode: number;
    stdout: string;
    stderr: string;
  };
  /**
   * Answers `build-template` jobs, such as with a failure and its reason.
   * Default: success, with the template
   * `template-<project ID>-<12 characters of the commit>-s<secrets version>`.
   */
  buildTemplate?: (job: Extract<Job, { kind: "build-template" }>) => JobResult;
  /**
   * The backup a `stop` job writes, or `null` for none.
   * Default: 1024 bytes, nothing dropped.
   */
  backup?: (job: Extract<Job, { kind: "stop" }>) => Backup | null;
  /**
   * The templates the host has. When set, a `spawn` from another template
   * fails with `no-template`, and each successful `build-template` adds its
   * template. Default: every template exists.
   */
  templates?: string[];
  /**
   * Fails a job before it runs, such as a `wake` or a `spawn` with
   * `no-capacity`. Return undefined to run the job. Default: no failures.
   */
  fail?: (job: Job) => JobError | undefined;
  /** Serves a channel the control plane opens. Default: echo every byte back. */
  onStream?: (open: StreamOpen, channel: StreamChannel) => void;
}

const defaultCapacity: Capacity = {
  cpus: { total: 16, free: 16 },
  memoryMiB: { total: 63488, free: 63488 },
  diskGiB: { total: 50, free: 50 },
  gpus: [],
};

/**
 * A host agent that keeps its husks in memory. It registers, reports
 * capacity, answers jobs once per job ID, reports husk state, serves stream
 * channels, and relays token requests.
 */
export class FakeHostAgent {
  /** Each husk's current state. */
  readonly husks = new Map<string, HuskState>();
  /** How many times each job ID started running. A retried job ID stays at 1. */
  readonly runs = new Map<string, number>();
  /** Each husk's backup, kept by `stop` and by `delete` with `keepBackup`. */
  readonly backups = new Map<string, Backup>();
  /** The templates the host has, if the `templates` option is set. */
  readonly templates?: Set<string>;
  /** The rejection, if the control plane refused `register`. */
  rejected?: RegisterRejected;
  private transport?: Transport;
  private readonly running = new Map<string, JobMessage>();
  private readonly results = new Map<string, JobResult>();
  private readonly unacked = new Set<string>();
  private readonly channels = new Channels(() => this.transport);
  private readonly tokenRequests = new Map<
    string,
    (response: TokenResponse["response"]) => void
  >();
  private readonly envRequests = new Map<
    string,
    (response: EnvAnswer) => void
  >();
  private nextRequestId = 1;
  private registered?: (reply: RegisterAccepted | RegisterRejected) => void;

  constructor(private readonly options: FakeHostAgentOptions) {
    if (options.templates) this.templates = new Set(options.templates);
  }

  get connected(): boolean {
    return this.transport !== undefined && !this.transport.closed;
  }

  /** Jobs that have started but not finished. */
  get runningJobIds(): string[] {
    return [...this.running.keys()];
  }

  /** Registers on a new connection and resolves with the control plane's answer. */
  connect(transport: Transport): Promise<RegisterAccepted | RegisterRejected> {
    this.transport = transport;
    transport.onFrame = (frame) => this.receive(frame);
    transport.onClose = () => {
      if (this.transport === transport) this.transport = undefined;
      this.channels.dropAll();
    };
    const reply = new Promise<RegisterAccepted | RegisterRejected>(
      (resolve) => {
        this.registered = resolve;
      },
    );
    this.send({
      type: "register",
      hostId: this.options.hostId,
      hostAgentVersion: this.options.hostAgentVersion ?? "0.0.0-fake",
      protocolVersion: this.options.protocolVersion ?? PROTOCOL_VERSION,
      husks: [...this.husks].map(([huskId, state]) => ({ huskId, state })),
    });
    return reply;
  }

  /** Drops the connection, as a network failure would. */
  disconnect(): void {
    this.transport?.close();
  }

  /** Finishes every running job. Only needed with `autoComplete: false`. */
  completeJobs(): void {
    for (const jobId of [...this.running.keys()]) this.finish(jobId);
  }

  /** What `apiKeyHelper` in `huskId` would ask for. */
  requestTurnToken(huskId: string): Promise<TokenResponse["response"]> {
    return this.requestToken(huskId, { kind: "turn" });
  }

  /** What the git credential helper in `huskId` would ask for. */
  requestGithubToken(
    huskId: string,
    request: GithubTokenRequest,
  ): Promise<TokenResponse["response"]> {
    return this.requestToken(huskId, { kind: "github", ...request });
  }

  /**
   * What the real host agent asks for in a `spawn` or `wake` job, or, with a
   * build job's ID, in a `build-template` job. The fake never sends it on its
   * own.
   */
  requestEnv(huskId: string): Promise<EnvAnswer> {
    const requestId = `env-${this.nextRequestId++}`;
    const response = new Promise<EnvAnswer>((resolve) =>
      this.envRequests.set(requestId, resolve),
    );
    this.send({ type: "env.request", requestId, huskId });
    return response;
  }

  private requestToken(
    huskId: string,
    request: TokenRequest["request"],
  ): Promise<TokenResponse["response"]> {
    const requestId = `token-${this.nextRequestId++}`;
    const response = new Promise<TokenResponse["response"]>((resolve) =>
      this.tokenRequests.set(requestId, resolve),
    );
    this.send({ type: "token.request", requestId, huskId, request });
    return response;
  }

  private send(message: HostMessage): void {
    if (this.connected) this.transport?.send(encodeControl(message));
  }

  private receive(frame: Frame): void {
    if (this.channels.handle(frame)) return;
    const message = decodeControlPlaneMessage(frame as string);
    if (this.channels.handle(message)) return;
    switch (message.type) {
      case "register.accepted":
        this.sendCapacity();
        for (const jobId of this.unacked) this.sendResult(jobId);
        this.registered?.(message);
        return;
      case "register.rejected":
        this.rejected = message;
        this.registered?.(message);
        return;
      case "job":
        this.startJob(message);
        return;
      case "job.ack":
        this.unacked.delete(message.jobId);
        return;
      case "stream.open":
        this.openStream(message);
        return;
      case "token.response":
        this.tokenRequests.get(message.requestId)?.(message.response);
        this.tokenRequests.delete(message.requestId);
        return;
      case "env.response": {
        const { type: _, requestId, ...answer } = message;
        this.envRequests.get(requestId)?.(answer);
        this.envRequests.delete(requestId);
        return;
      }
      case "heartbeat":
      case "terminal.resize":
        return;
    }
  }

  private startJob(message: JobMessage): void {
    const { jobId } = message;
    if (this.results.has(jobId)) {
      this.sendResult(jobId);
      return;
    }
    if (this.running.has(jobId)) return;
    this.running.set(jobId, message);
    this.runs.set(jobId, (this.runs.get(jobId) ?? 0) + 1);
    if (this.options.autoComplete ?? true) {
      queueMicrotask(() => this.finish(jobId));
    }
  }

  private finish(jobId: string): void {
    const message = this.running.get(jobId);
    if (!message) return;
    this.running.delete(jobId);
    this.results.set(jobId, this.run(message.job));
    this.unacked.add(jobId);
    this.sendResult(jobId);
  }

  private sendResult(jobId: string): void {
    const result = this.results.get(jobId);
    if (result) this.send({ type: "job.result", jobId, result });
  }

  private sendCapacity(): void {
    const { capacity } = this.options;
    this.send({
      type: "capacity",
      capacity:
        typeof capacity === "function"
          ? capacity()
          : (capacity ?? defaultCapacity),
    });
  }

  private run(job: Job): JobResult {
    const error = this.options.fail?.(job);
    if (error) return { ok: false, error };
    if (job.kind === "build-template") {
      const result = this.options.buildTemplate?.(job) ?? {
        ok: true,
        output: {
          kind: "build-template",
          template: `template-${job.project.id}-${job.baseCommit.slice(0, 12)}-s${job.secretsVersion}`,
        },
      };
      if (result.ok && result.output.kind === "build-template") {
        this.templates?.add(result.output.template);
      }
      return result;
    }
    const state = this.husks.get(job.huskId);
    const fail = (code: JobError["code"], message: string): JobResult => ({
      ok: false,
      error: { code, message },
    });
    if (
      job.kind === "delete" &&
      !job.keepBackup &&
      (!state || state === "deleted")
    ) {
      // Removes a backup that a lifecycle delete kept.
      this.backups.delete(job.huskId);
      return { ok: true, output: { kind: "delete", huskId: job.huskId } };
    }
    if (job.kind !== "spawn" && (!state || state === "deleted")) {
      return fail("husk-not-found", `no husk ${job.huskId}`);
    }
    switch (job.kind) {
      case "spawn":
        if (this.husks.has(job.huskId)) {
          return fail("invalid-state", `husk ${job.huskId} already exists`);
        }
        if (this.templates && !this.templates.has(job.template)) {
          return fail("no-template", `no template ${job.template}`);
        }
        this.setState(job.huskId, "creating");
        this.setState(job.huskId, "running");
        return {
          ok: true,
          output: {
            kind: "spawn",
            huskId: job.huskId,
            // A restore deletes the backup, so a second restore finds none.
            restored:
              job.restoreFrom !== undefined &&
              this.backups.delete(job.restoreFrom),
          },
        };
      case "pause":
        if (state !== "running") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        this.setState(job.huskId, "paused");
        return { ok: true, output: { kind: "pause", huskId: job.huskId } };
      case "wake":
        if (state !== "paused" && state !== "stopped") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        this.setState(job.huskId, "running");
        return { ok: true, output: { kind: "wake", huskId: job.huskId } };
      case "stop": {
        if (state !== "running" && state !== "paused") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        const backup =
          this.options.backup === undefined
            ? { bytes: 1024, dropped: [] }
            : this.options.backup(job);
        if (backup) this.backups.set(job.huskId, backup);
        this.setState(job.huskId, "stopped");
        this.sendCapacity();
        return {
          ok: true,
          output: { kind: "stop", huskId: job.huskId, backup },
        };
      }
      case "delete":
        if (!job.keepBackup) this.backups.delete(job.huskId);
        this.setState(job.huskId, "deleted");
        this.sendCapacity();
        return { ok: true, output: { kind: "delete", huskId: job.huskId } };
      case "exec": {
        if (state !== "running") {
          return fail("invalid-state", `husk ${job.huskId} is ${state}`);
        }
        const output = this.options.exec?.(job) ?? {
          exitCode: 0,
          stdout: `${job.command.join(" ")}\n`,
          stderr: "",
        };
        return {
          ok: true,
          output: { kind: "exec", huskId: job.huskId, ...output },
        };
      }
    }
  }

  private setState(huskId: string, state: HuskState): void {
    this.husks.set(huskId, state);
    this.send({ type: "husk.state", huskId, state, at: now() });
  }

  private openStream(open: StreamOpen): void {
    if (this.channels.isUsed(open.channelId)) {
      this.channels.reject(
        open.channelId,
        `channel ID ${open.channelId} was already used on this connection`,
      );
      return;
    }
    const channel = this.channels.add(open.channelId);
    const state = this.husks.get(open.huskId);
    if (state !== "running") {
      channel.close(`husk ${open.huskId} is not running`);
      return;
    }
    if (this.options.onStream) this.options.onStream(open, channel);
    else channel.onData = (data) => channel.write(data);
  }
}

export interface FakeControlPlaneOptions {
  /** The protocol version this control plane speaks. Default: PROTOCOL_VERSION. */
  protocolVersion?: number;
  /** Sent in `register.accepted`; the fake sends `heartbeat` this often. Default 10 s. */
  heartbeatIntervalMs?: number;
  /** When false, never sends `heartbeat`, as a control plane that hangs would. Default true. */
  heartbeats?: boolean;
  /** Answers token requests. Default: a fresh turn token, and a fake GitHub token as the creator. */
  tokens?: (request: TokenRequest) => TokenResponse["response"];
  /** Answers `env.request`, such as with a test's entries or an error. Default: no entries. */
  env?: (request: EnvRequest) => EnvAnswer;
}

/** The body of `env.response`, without `type` and `requestId`. */
export type EnvAnswer =
  | Omit<Extract<EnvResponse, { ok: true }>, "type" | "requestId">
  | Omit<Extract<EnvResponse, { ok: false }>, "type" | "requestId">;

interface PendingJob {
  hostId: string;
  message: JobMessage;
  result: Promise<JobResult>;
  resolve: (result: JobResult) => void;
}

/**
 * A control plane that accepts host agents, sends them jobs, and records
 * every result and husk state report. Jobs without a result are resent when
 * their host reconnects.
 */
export class FakeControlPlane {
  /** Every `job.result` received, including repeats. */
  readonly results: JobResultMessage[] = [];
  readonly stateReports: HuskStateReport[] = [];
  readonly capacity = new Map<string, Capacity>();
  /** Every `register.rejected` sent. */
  readonly rejections: RegisterRejected[] = [];
  private readonly connections = new Map<string, Transport>();
  private readonly channels = new Map<string, Channels>();
  private readonly pending = new Map<string, PendingJob>();
  /** Each `build-template` job sent, by job ID, for the token rule. */
  private readonly builds = new Map<string, { hostId: string; repo: string }>();
  private readonly heartbeatTimers = new Map<
    Transport,
    ReturnType<typeof setInterval>
  >();
  private nextChannelId = 1;

  constructor(private readonly options: FakeControlPlaneOptions = {}) {}

  /** Serves a new host connection. */
  accept(transport: Transport): void {
    let hostId: string | undefined;
    transport.onFrame = (frame) => {
      const channels = hostId ? this.channels.get(hostId) : undefined;
      if (channels?.handle(frame)) return;
      const message = decodeHostMessage(frame as string);
      if (channels?.handle(message)) return;
      if (message.type === "register") {
        hostId = message.hostId;
        this.register(transport, message);
      } else if (hostId) {
        this.receive(hostId, message);
      }
    };
    transport.onClose = () => {
      clearInterval(this.heartbeatTimers.get(transport));
      this.heartbeatTimers.delete(transport);
      if (hostId && this.connections.get(hostId) === transport) {
        this.connections.delete(hostId);
        this.channels.get(hostId)?.dropAll();
      }
    };
  }

  isConnected(hostId: string): boolean {
    return this.connections.has(hostId);
  }

  /**
   * Sends a job and resolves with its result. Sending a job ID again sends
   * the same job again, as a retry would; the host agent must not run it twice.
   */
  sendJob(
    hostId: string,
    job: Job,
    jobId: string = crypto.randomUUID(),
  ): Promise<JobResult> {
    let pending = this.pending.get(jobId);
    if (!pending) {
      let resolve!: (result: JobResult) => void;
      const result = new Promise<JobResult>((r) => {
        resolve = r;
      });
      pending = {
        hostId,
        message: { type: "job", jobId, job },
        result,
        resolve,
      };
      this.pending.set(jobId, pending);
      if (job.kind === "build-template") {
        this.builds.set(jobId, { hostId, repo: job.project.repo });
      }
    }
    this.send(hostId, pending.message);
    return pending.result;
  }

  /** Opens a stream channel to a husk on `hostId`. */
  openStream(
    hostId: string,
    open: Omit<Extract<StreamOpen, { kind: "terminal" }>, "type" | "channelId">,
  ): StreamChannel;
  openStream(
    hostId: string,
    open: Omit<Extract<StreamOpen, { kind: "portal" }>, "type" | "channelId">,
  ): StreamChannel;
  openStream(
    hostId: string,
    open: Omit<
      Extract<StreamOpen, { kind: "agent-events" }>,
      "type" | "channelId"
    >,
  ): StreamChannel;
  openStream(hostId: string, open: Record<string, unknown>): StreamChannel {
    const channels = this.channels.get(hostId);
    if (!channels || !this.isConnected(hostId)) {
      throw new Error(`host ${hostId} is not connected`);
    }
    const channelId = this.nextChannelId++;
    const channel = channels.add(channelId);
    this.send(hostId, {
      ...open,
      type: "stream.open",
      channelId,
    } as StreamOpen);
    return channel;
  }

  private send(hostId: string, message: ControlPlaneMessage): void {
    const transport = this.connections.get(hostId);
    if (transport && !transport.closed) transport.send(encodeControl(message));
  }

  private register(
    transport: Transport,
    message: Extract<HostMessage, { type: "register" }>,
  ): void {
    const required = this.options.protocolVersion ?? PROTOCOL_VERSION;
    const check = checkProtocolVersion(message.protocolVersion, required);
    if (!check.ok) {
      const rejection: RegisterRejected = {
        type: "register.rejected",
        reason: "incompatible-protocol",
        message: check.message,
        requiredProtocolVersion: required,
      };
      this.rejections.push(rejection);
      transport.send(encodeControl(rejection));
      queueMicrotask(() => transport.close());
      return;
    }
    const old = this.connections.get(message.hostId);
    this.connections.set(message.hostId, transport);
    if (old && old !== transport) old.close();
    this.channels.get(message.hostId)?.dropAll();
    this.channels.set(
      message.hostId,
      new Channels(() => this.connections.get(message.hostId)),
    );
    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? 10_000;
    this.send(message.hostId, {
      type: "register.accepted",
      heartbeatIntervalMs,
    });
    // Like a real control plane, send a heartbeat every interval, so a host
    // agent that drops a silent connection stays connected.
    clearInterval(this.heartbeatTimers.get(transport));
    if (this.options.heartbeats !== false) {
      const timer = setInterval(() => {
        if (!transport.closed) {
          transport.send(encodeControl({ type: "heartbeat", sentAt: now() }));
        }
      }, heartbeatIntervalMs);
      // A test that leaves a connection open does not keep the process running.
      timer.unref();
      this.heartbeatTimers.set(transport, timer);
    }
    for (const pending of this.pending.values()) {
      if (pending.hostId === message.hostId) {
        this.send(message.hostId, pending.message);
      }
    }
  }

  private receive(hostId: string, message: HostMessage): void {
    switch (message.type) {
      case "capacity":
        this.capacity.set(hostId, message.capacity);
        return;
      case "job.result": {
        this.results.push(message);
        this.send(hostId, { type: "job.ack", jobId: message.jobId });
        const pending = this.pending.get(message.jobId);
        this.pending.delete(message.jobId);
        pending?.resolve(message.result);
        return;
      }
      case "husk.state":
        this.stateReports.push(message);
        return;
      case "token.request":
        this.send(hostId, {
          type: "token.response",
          requestId: message.requestId,
          response:
            this.refuseBuildToken(hostId, message) ??
            (this.options.tokens ?? defaultTokens)(message),
        });
        return;
      case "env.request":
        this.send(hostId, {
          type: "env.response",
          requestId: message.requestId,
          ...(this.options.env?.(message) ?? { ok: true, entries: [] }),
        });
        return;
      case "register":
      case "heartbeat":
      case "stream.close":
      case "stream.credit":
        return;
    }
  }

  /**
   * The token rule for a `build-template` job, whose ID is in `huskId`: only
   * a `github` `read` token for the project's repo, while the job runs, to
   * the host that runs it. Returns the refusal, or undefined to answer.
   */
  private refuseBuildToken(
    hostId: string,
    message: TokenRequest,
  ): TokenResponse["response"] | undefined {
    const build = this.builds.get(message.huskId);
    if (!build) return undefined;
    const { request } = message;
    if (
      build.hostId !== hostId ||
      !this.pending.has(message.huskId) ||
      request.kind !== "github"
    ) {
      return {
        ok: false,
        error: {
          code: "no-active-turn",
          message: `build ${message.huskId} is not running on this host`,
        },
      };
    }
    if (request.repo !== build.repo || request.permission !== "read") {
      return {
        ok: false,
        error: {
          code: "repo-not-allowed",
          message: `a build gets only read access to ${build.repo}`,
        },
      };
    }
    return undefined;
  }
}

function defaultTokens(request: TokenRequest): TokenResponse["response"] {
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  if (request.request.kind === "turn") {
    return { ok: true, kind: "turn", token: generateTurnToken(), expiresAt };
  }
  return {
    ok: true,
    kind: "github",
    token: "ghs_fake",
    expiresAt,
    identity: { kind: "creator", login: "fake-creator" },
  };
}

export interface FakeAgentRunnerOptions {
  /** The Claude Code events a turn prints before it ends. Default: none. */
  events?: (start: TurnStart) => ClaudeCodeEvent[];
  /** When false, turns keep running until `finishTurns()`. Default true. */
  autoComplete?: boolean;
}

/**
 * An agent runner that follows the turn rules in agent-events.ts without
 * Claude Code. Attach it to a husk's `agent-events` channel, for example from
 * `FakeHostAgent`'s `onStream`.
 */
export class FakeAgentRunner {
  /** How many times each turn ID started a Claude Code process. */
  readonly starts = new Map<string, number>();
  /** Turns whose Claude Code process is running. */
  readonly running = new Set<string>();
  /** `turn.ended` messages not yet acked, oldest first. */
  private readonly unacked = new Map<string, TurnEnded>();
  private channel?: StreamChannel;

  constructor(private readonly options: FakeAgentRunnerOptions = {}) {}

  /** Serves a new `agent-events` channel, first resending unacked outcomes. */
  attach(channel: StreamChannel): void {
    this.channel = channel;
    const lines = new LineDecoder();
    channel.onData = (data) => {
      for (const line of lines.push(data)) {
        this.receive(AgentRunnerInputSchema.parse(JSON.parse(line)));
      }
    };
    channel.onClose = () => {
      if (this.channel !== channel) return;
      this.channel = undefined;
      for (const turnId of [...this.running]) {
        this.end(turnId, {
          status: "failed",
          reason: AGENT_EVENTS_CLOSED_REASON,
        });
      }
    };
    for (const ended of this.unacked.values()) this.send(ended);
  }

  /** Completes every running turn. Only needed with `autoComplete: false`. */
  finishTurns(): void {
    for (const turnId of [...this.running]) {
      this.end(turnId, { status: "completed" });
    }
  }

  private receive(message: AgentRunnerInput): void {
    switch (message.type) {
      case "turn.start": {
        const ended = this.unacked.get(message.turnId);
        if (ended) this.send(ended);
        if (this.starts.has(message.turnId)) return;
        this.starts.set(message.turnId, 1);
        this.running.add(message.turnId);
        this.send({
          type: "turn.started",
          turnId: message.turnId,
          threadId: message.threadId,
          senderUserId: message.senderUserId,
        });
        for (const event of this.options.events?.(message) ?? []) {
          this.send({ type: "turn.event", turnId: message.turnId, event });
        }
        if (this.options.autoComplete ?? true) {
          this.end(message.turnId, { status: "completed" });
        }
        return;
      }
      case "turn.stop":
        if (this.running.has(message.turnId)) {
          this.end(message.turnId, message.outcome);
        }
        return;
      case "turn.ack":
        this.unacked.delete(message.turnId);
        return;
    }
  }

  private end(turnId: string, outcome: TurnOutcome): void {
    this.running.delete(turnId);
    const ended: TurnEnded = { type: "turn.ended", turnId, outcome };
    this.unacked.set(turnId, ended);
    this.send(ended);
  }

  private send(message: AgentEvent): void {
    if (this.channel && !this.channel.closed) {
      this.channel.write(encodeLine(message));
    }
  }
}
