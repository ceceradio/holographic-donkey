import {
  type Backup,
  type ControlPlaneMessage,
  decodeControlPlaneMessage,
  decodeStreamFrame,
  type EnvEntry,
  type EnvError,
  type EnvRequest,
  encodeControl,
  type Frame,
  type HostMessage,
  HUSK_ENV_PATH,
  type HuskState,
  isReservedEnvName,
  type Job,
  type JobMessage,
  type JobOutput,
  type JobResult,
  LineDecoder,
  PROTOCOL_VERSION,
  type RegisterAccepted,
  type RegisterRejected,
  StreamChannel,
  type StreamOpen,
  type TokenRequest,
  TokenRequestSchema,
  type TokenResponse,
  type Transport,
} from "@holographic-donkey/protocol";
import { type HuskDriver, type HuskProcess, JobFailure } from "./driver.ts";
import {
  cloneRepo,
  ENV_FILE_TIMEOUT_MS,
  HUSK_FILES,
  installHuskFiles,
  REPO_DIR,
  writeEnvFile,
} from "./husk-files.ts";
import { JobStore } from "./job-store.ts";
import {
  backupFile,
  DEFAULT_BACKUP_LIMIT_BYTES,
  removeBackup,
  restoreBackup,
  runResume,
  writeBackup,
} from "./lifecycle.ts";
import { buildProjectTemplate, type TemplateDriver } from "./template.ts";

/**
 * The token relay socket in each husk, owned by the husk user with mode 0600.
 * The git credential helper and `apiKeyHelper` call it.
 */
export const RELAY_SOCKET = "/run/holographic-donkey/relay.sock";
/**
 * The agent runner's socket in each husk, owned by the `hd-runner` user. The
 * host agent connects to it as root; each `agent-events` channel is one
 * connection.
 */
export const RUNNER_SOCKET = "/run/holographic-donkey/agent-runner.sock";
/** The lock key for template builds. Husk IDs have no `:`, so no husk uses it. */
const BUILD_LOCK = "build:";
export const NOT_SUPPORTED_REASON =
  "This host agent does not serve terminal and portal channels until phase 3.";

type TokenAnswer = TokenResponse["response"];
type TokenAsk = TokenRequest["request"];
/** The body of `env.response`, without `type` and `requestId`. */
type EnvAnswer =
  | { ok: true; entries: EnvEntry[] }
  | { ok: false; error: EnvError };
type RegisterReply = RegisterAccepted | RegisterRejected;

const TokenAskSchema = TokenRequestSchema.shape.request;

export interface HostAgentOptions {
  hostId: string;
  hostAgentVersion: string;
  driver: HuskDriver & TemplateDriver;
  /** Default: a store in memory only. */
  store?: JobStore;
  /** Where `stop` writes backups. Default /var/lib/holographic-donkey/backups. */
  backupDir?: string;
  /** The size limit of one backup file. Default 100 MiB. */
  backupLimitBytes?: number;
  relaySocket?: string;
  runnerSocket?: string;
  /** How long a token or env request waits for an answer, across reconnects. Default 30 s. */
  tokenTimeoutMs?: number;
  log?: (message: string) => void;
}

/** A `token.request` or `env.request` that waits for its answer. */
interface PendingRequest {
  message: TokenRequest | EnvRequest;
  resolve: (answer: TokenAnswer | EnvAnswer) => void;
}

/**
 * Runs one host's husks for the control plane. It keeps each husk's state,
 * runs each job ID at most once, relays token requests from inside husks,
 * and serves stream channels. `connect` serves one connection; the caller
 * reconnects when it drops (see connection.ts).
 */
export class HostAgent {
  private readonly husks = new Map<string, HuskState>();
  private readonly driver: HuskDriver & TemplateDriver;
  private readonly store: JobStore;
  private readonly log: (message: string) => void;
  private transport?: Transport;
  private accepted = false;
  private registerReply?: (reply: RegisterReply) => void;
  private channels = new Map<number, StreamChannel>();
  private usedChannelIds = new Set<number>();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private nextRequestId = 1;
  private readonly relays = new Map<string, HuskProcess>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastFrameAt = 0;
  private lastCapacity?: string;
  private stopped = false;

  constructor(private readonly options: HostAgentOptions) {
    this.driver = options.driver;
    this.store = options.store ?? new JobStore();
    this.log = options.log ?? ((message) => console.error(message));
  }

  /** Reads the host's husks and starts the token relay in each running one. */
  async init(): Promise<void> {
    for (const { huskId, state } of await this.driver.list()) {
      this.husks.set(huskId, state);
      if (state === "running") this.startRelay(huskId);
    }
  }

  huskState(huskId: string): HuskState | undefined {
    return this.husks.get(huskId);
  }

  get connected(): boolean {
    return this.transport !== undefined && !this.transport.closed;
  }

  /**
   * Registers on a new connection and resolves with the control plane's
   * answer. It never resolves if the connection drops first.
   */
  connect(transport: Transport): Promise<RegisterReply> {
    if (this.transport && this.transport !== transport) this.transport.close();
    this.transport = transport;
    this.accepted = false;
    this.channels = new Map();
    this.usedChannelIds = new Set();
    transport.onFrame = (frame) => this.receive(transport, frame);
    transport.onClose = () => this.dropped(transport);
    const reply = new Promise<RegisterReply>((resolve) => {
      this.registerReply = resolve;
    });
    this.send({
      type: "register",
      hostId: this.options.hostId,
      hostAgentVersion: this.options.hostAgentVersion,
      protocolVersion: PROTOCOL_VERSION,
      husks: [...this.husks].map(([huskId, state]) => ({ huskId, state })),
    });
    return reply;
  }

  /** Closes the connection and stops every relay. Husks keep running. */
  stop(): void {
    this.stopped = true;
    this.transport?.close();
    for (const huskId of [...this.relays.keys()]) this.stopRelay(huskId);
    for (const [requestId, pending] of this.pendingRequests) {
      this.pendingRequests.delete(requestId);
      pending.resolve(unavailable("The host agent is stopping."));
    }
  }

  // Connection

  private send(message: HostMessage): void {
    this.sendFrame(this.transport, encodeControl(message));
  }

  private sendFrame(transport: Transport | undefined, frame: Frame): void {
    if (transport && transport === this.transport && !transport.closed) {
      transport.send(frame);
    }
  }

  private dropped(transport: Transport): void {
    if (this.transport !== transport) return;
    this.transport = undefined;
    this.accepted = false;
    clearInterval(this.heartbeat);
    const channels = [...this.channels.values()];
    this.channels = new Map();
    for (const channel of channels) channel.ended("connection dropped");
  }

  private receive(transport: Transport, frame: Frame): void {
    if (transport !== this.transport) return;
    this.lastFrameAt = Date.now();
    try {
      if (frame instanceof Uint8Array) {
        const { channelId, payload } = decodeStreamFrame(frame);
        this.channels.get(channelId)?.receive(payload);
        return;
      }
      this.handle(decodeControlPlaneMessage(frame));
    } catch (error) {
      this.log(
        `dropped a frame from the control plane: ${errorMessage(error)}`,
      );
    }
  }

  private handle(message: ControlPlaneMessage): void {
    switch (message.type) {
      case "register.accepted":
        this.accepted = true;
        this.startHeartbeat(message.heartbeatIntervalMs);
        void this.sendCapacity(true);
        for (const [jobId, result] of this.store.unacked()) {
          this.sendResult(jobId, result);
        }
        for (const pending of this.pendingRequests.values()) {
          this.send(pending.message);
        }
        this.registerReply?.(message);
        return;
      case "register.rejected":
        this.log(
          `the control plane refused this host agent: ${message.message}`,
        );
        this.registerReply?.(message);
        return;
      case "job":
        this.onJob(message);
        return;
      case "job.ack":
        this.store.ack(message.jobId);
        return;
      case "stream.open":
        this.openStream(message);
        return;
      case "stream.close": {
        const channel = this.channels.get(message.channelId);
        this.channels.delete(message.channelId);
        channel?.ended(message.reason);
        return;
      }
      case "stream.credit":
        this.channels.get(message.channelId)?.granted(message.bytes);
        return;
      case "token.response":
        this.answered("token.request", message.requestId, message.response);
        return;
      case "env.response": {
        const { type: _, requestId, ...answer } = message;
        this.answered("env.request", requestId, answer);
        return;
      }
      case "heartbeat":
      case "terminal.resize":
        return;
    }
  }

  /** Sends a heartbeat every interval, and drops a connection silent for three. */
  private startHeartbeat(intervalMs: number): void {
    clearInterval(this.heartbeat);
    const transport = this.transport;
    this.lastFrameAt = Date.now();
    this.heartbeat = setInterval(() => {
      if (!transport || transport !== this.transport) return;
      if (Date.now() - this.lastFrameAt > 3 * intervalMs) {
        this.log("the control plane missed three heartbeats; reconnecting");
        transport.close();
        return;
      }
      this.send({ type: "heartbeat", sentAt: new Date().toISOString() });
    }, intervalMs);
  }

  private async sendCapacity(force = false): Promise<void> {
    try {
      const capacity = await this.driver.capacity();
      const json = JSON.stringify(capacity);
      if (!force && json === this.lastCapacity) return;
      this.lastCapacity = json;
      this.send({ type: "capacity", capacity });
    } catch (error) {
      this.log(`cannot read capacity: ${errorMessage(error)}`);
    }
  }

  // Jobs

  private onJob({ jobId, job }: JobMessage): void {
    const result = this.store.result(jobId);
    if (result) {
      this.sendResult(jobId, result);
      return;
    }
    // A job ID without a result is still running; its result comes when it ends.
    if (this.store.has(jobId)) return;
    this.store.start(jobId);
    void this.run(jobId, job).then((result) => {
      this.store.finish(jobId, result);
      this.sendResult(jobId, result);
    });
  }

  private sendResult(jobId: string, result: JobResult): void {
    this.send({ type: "job.result", jobId, result });
  }

  private async run(jobId: string, job: Job): Promise<JobResult> {
    try {
      return { ok: true, output: await this.runJob(jobId, job) };
    } catch (error) {
      const code = error instanceof JobFailure ? error.code : "internal";
      return { ok: false, error: { code, message: errorMessage(error) } };
    }
  }

  private runJob(jobId: string, job: Job): Promise<JobOutput> {
    if (job.kind === "build-template") {
      // One build at a time on this host; the others wait here.
      return this.withLock(BUILD_LOCK, async () => {
        const template = await buildProjectTemplate(this.driver, {
          jobId,
          job,
          // The build job's ID goes in huskId (#81 decision 10). The token
          // goes to the clone on stdin only.
          cloneToken: async () => {
            const answer = await this.requestToken(jobId, {
              kind: "github",
              repo: job.project.repo,
              permission: "read",
            });
            if (!answer.ok) {
              throw new Error(
                `no token to clone ${job.project.repo}: ${answer.error.message}`,
              );
            }
            return answer.token;
          },
          // The same rule for the project's secrets (#80 D8).
          secrets: () => this.huskEnv(jobId),
          log: (message) => this.log(`build ${jobId}: ${message}`),
        });
        void this.sendCapacity();
        return { kind: "build-template", template };
      });
    }
    const { huskId } = job;
    switch (job.kind) {
      case "spawn":
        return this.withLock(huskId, () => this.spawn(job));
      case "pause":
        return this.withLock(huskId, async () => {
          this.expectState(huskId, ["running"]);
          await this.driver.pause(huskId);
          this.setState(huskId, "paused");
          void this.sendCapacity();
          return { kind: "pause", huskId };
        });
      case "wake":
        return this.withLock(huskId, async () => {
          this.expectState(huskId, ["paused", "stopped", "running"]);
          // A husk that runs already had its wake cut short, such as by a
          // host agent restart, so its env file can be old. Do not start
          // the VM again, but write the file again.
          const running = this.husks.get(huskId) === "running";
          // Get the secrets before the VM runs: if this fails, the husk
          // stays paused or stopped.
          const entries = running ? undefined : await this.huskEnv(huskId);
          try {
            if (!running) await this.driver.wake(huskId);
          } catch (error) {
            // Incus refused the stopped husk's size: the VM did not start,
            // so it stays stopped and shrunk, and holds no env file to drop.
            if (error instanceof JobFailure && error.code === "no-capacity") {
              throw error;
            }
            await this.wakeFailed(huskId, error);
          }
          try {
            await this.writeEnv(
              huskId,
              entries ?? (await this.huskEnv(huskId)),
            );
          } catch (error) {
            await this.wakeFailed(huskId, error);
          }
          this.startRelay(huskId);
          this.setState(huskId, "running");
          void this.sendCapacity();
          if (!running) await this.resume(huskId);
          return { kind: "wake", huskId };
        });
      case "stop":
        return this.withLock(huskId, async () => {
          this.expectState(huskId, ["running", "paused", "stopped"]);
          let backup: Backup | null = null;
          // A stop of a stopped husk only makes sure of the shrink.
          if (this.husks.get(huskId) !== "stopped") {
            if (this.husks.get(huskId) === "paused") {
              await this.driver.wake(huskId);
              this.setState(huskId, "running");
            }
            backup = await writeBackup(
              this.driver,
              huskId,
              this.backupFile(huskId),
              this.options.backupLimitBytes ?? DEFAULT_BACKUP_LIMIT_BYTES,
            );
            this.stopRelay(huskId);
          }
          await this.driver.stop(huskId);
          this.setState(huskId, "stopped");
          void this.sendCapacity();
          return { kind: "stop", huskId, backup };
        });
      case "delete":
        return this.withLock(huskId, async () => {
          if (!this.husks.has(huskId) && !job.keepBackup) {
            // The husk is gone, such as after a lifecycle delete. A thread
            // delete still removes its kept backup.
            removeBackup(this.backupFile(huskId));
            return { kind: "delete", huskId };
          }
          this.expectState(huskId);
          this.stopRelay(huskId);
          await this.driver.remove(huskId);
          if (!job.keepBackup) removeBackup(this.backupFile(huskId));
          this.setState(huskId, "deleted");
          this.husks.delete(huskId);
          void this.sendCapacity();
          return { kind: "delete", huskId };
        });
      case "exec":
        return (async () => {
          this.expectState(huskId, ["running"]);
          const output = await this.driver.exec(huskId, job.command, {
            user: "husk",
            cwd: job.cwd ?? REPO_DIR,
            env: job.env,
            timeoutMs: job.timeoutMs,
          });
          return { kind: "exec", huskId, ...output };
        })();
    }
  }

  private async spawn(
    job: Extract<Job, { kind: "spawn" }>,
  ): Promise<JobOutput> {
    const { huskId } = job;
    if (this.husks.has(huskId)) {
      throw new JobFailure("invalid-state", `husk ${huskId} already exists`);
    }
    if (job.gpus > 0) {
      throw new JobFailure(
        "no-capacity",
        "This host agent cannot pass GPUs through to husks yet.",
      );
    }
    this.setState(huskId, "creating");
    let restored = false;
    try {
      await this.driver.spawn(huskId, job.template, job.size);
      await installHuskFiles(this.driver, huskId);
      // The clone token is thrown away after the clone and the restore;
      // later git commands get their own tokens through the credential helper.
      const answer = await this.requestToken(huskId, {
        kind: "github",
        repo: job.project.repo,
        permission: "read",
      });
      if (!answer.ok) {
        throw new Error(
          `no token to clone ${job.project.repo}: ${answer.error.message}`,
        );
      }
      await cloneRepo(this.driver, huskId, job.project, answer.token);
      if (job.restoreFrom) {
        restored = await restoreBackup(
          this.driver,
          huskId,
          this.backupFile(job.restoreFrom),
          // The relay does not run yet, so a fetch in the restore needs
          // the clone's token.
          answer.token,
        );
      }
      await this.writeEnv(huskId, await this.huskEnv(huskId));
      this.startRelay(huskId);
    } catch (error) {
      this.setState(huskId, "failed", `spawn failed: ${errorMessage(error)}`);
      void this.sendCapacity();
      throw error;
    }
    this.setState(huskId, "running");
    void this.sendCapacity();
    await this.resume(huskId);
    return { kind: "spawn", huskId, restored };
  }

  private backupFile(huskId: string): string {
    return backupFile(
      this.options.backupDir ?? "/var/lib/holographic-donkey/backups",
      huskId,
    );
  }

  /**
   * Runs `.agents/resume` in a running husk. A resume script that fails to
   * start does not fail the job: the husk runs, and the log says why.
   */
  private async resume(huskId: string): Promise<void> {
    try {
      await runResume(this.driver, huskId);
    } catch (error) {
      this.log(`.agents/resume in husk ${huskId}: ${errorMessage(error)}`);
    }
  }

  /** Marks a husk whose wake failed as failed, after it drops the old env file. */
  private async wakeFailed(huskId: string, error: unknown): Promise<never> {
    const outcome = await this.dropOldEnv(huskId);
    this.setState(
      huskId,
      "failed",
      `wake failed: ${errorMessage(error)}; ${outcome}`,
    );
    throw error;
  }

  /**
   * After a failed wake, the VM can run with its old env file, which can
   * still hold a removed secret. Remove the file as root; if that fails,
   * pause the VM, and if that fails too, stop it, so it does not run with
   * the old file. Returns what it did, for the husk's state reason.
   */
  private async dropOldEnv(huskId: string): Promise<string> {
    try {
      const output = await this.driver.exec(
        huskId,
        ["rm", "-f", "--", HUSK_ENV_PATH],
        { user: "root", timeoutMs: ENV_FILE_TIMEOUT_MS },
      );
      if (output.exitCode === 0) return `removed the old ${HUSK_ENV_PATH}`;
      this.log(
        `removing ${HUSK_ENV_PATH} in husk ${huskId} failed: exit code ${output.exitCode}`,
      );
    } catch (error) {
      this.log(
        `removing ${HUSK_ENV_PATH} in husk ${huskId} failed: ${errorMessage(error)}`,
      );
    }
    try {
      await this.driver.pause(huskId);
      return `could not remove the old ${HUSK_ENV_PATH}, so paused the VM`;
    } catch (error) {
      this.log(
        `pausing husk ${huskId} after a failed wake failed: ${errorMessage(error)}`,
      );
    }
    try {
      await this.driver.stop(huskId);
      return `could not remove the old ${HUSK_ENV_PATH} or pause the VM, so stopped the VM`;
    } catch (error) {
      this.log(
        `stopping husk ${huskId} after a failed wake failed: ${errorMessage(error)}`,
      );
    }
    return `could not remove the old ${HUSK_ENV_PATH}, pause the VM, or stop the VM, so the VM can run with the old file`;
  }

  /** Throws unless the husk exists and, when `states` is given, is in one of them. */
  private expectState(huskId: string, states?: HuskState[]): void {
    const state = this.husks.get(huskId);
    if (!state) throw new JobFailure("husk-not-found", `no husk ${huskId}`);
    if (states && !states.includes(state)) {
      throw new JobFailure("invalid-state", `husk ${huskId} is ${state}`);
    }
  }

  private setState(huskId: string, state: HuskState, reason?: string): void {
    this.husks.set(huskId, state);
    this.send({
      type: "husk.state",
      huskId,
      state,
      ...(reason ? { reason } : {}),
      at: new Date().toISOString(),
    });
  }

  /** Runs lifecycle jobs for one husk one after another. */
  private withLock<T>(huskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(huskId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.locks.set(huskId, next);
    const cleanup = () => {
      if (this.locks.get(huskId) === next) this.locks.delete(huskId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  // Token relay

  /**
   * Asks the control plane for a token for `huskId`. A request made while the
   * connection is down is sent once it is back, until `tokenTimeoutMs`.
   */
  private requestToken(
    huskId: string,
    request: TokenAsk,
  ): Promise<TokenAnswer> {
    return this.ask<TokenAnswer>((requestId) => ({
      type: "token.request",
      requestId,
      huskId,
      request,
    }));
  }

  /**
   * Gets the entries for a husk's env file with `env.request`, without
   * reserved names. It throws if the control plane refuses or does not answer.
   * The error has the control plane's message, which never contains a value.
   */
  private async huskEnv(huskId: string): Promise<EnvEntry[]> {
    const answer = await this.ask<EnvAnswer>((requestId) => ({
      type: "env.request",
      requestId,
      huskId,
    }));
    if (!answer.ok) {
      throw new Error(`cannot get the husk's secrets: ${answer.error.message}`);
    }
    // The control plane never sends reserved names; skip them again here.
    const skipped = answer.entries.filter((e) => isReservedEnvName(e.name));
    if (skipped.length > 0) {
      this.log(
        `skipped reserved names for husk ${huskId}: ${skipped.map((e) => e.name).join(", ")}`,
      );
    }
    return answer.entries.filter((e) => !isReservedEnvName(e.name));
  }

  private writeEnv(huskId: string, entries: EnvEntry[]): Promise<void> {
    return writeEnvFile(this.driver, huskId, entries);
  }

  /**
   * Sends a request now, or once the connection is back, until
   * `tokenTimeoutMs`. `A` is the answer type of the request's message type;
   * `answered()` resolves only a request of the answered type.
   */
  private ask<A extends TokenAnswer | EnvAnswer>(
    message: (requestId: string) => TokenRequest | EnvRequest,
  ): Promise<A> {
    const requestId = `request-${this.nextRequestId++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        resolve(unavailable("The control plane did not answer in time.") as A);
      }, this.options.tokenTimeoutMs ?? 30_000);
      const pending: PendingRequest = {
        message: message(requestId),
        resolve: (answer) => {
          clearTimeout(timer);
          resolve(answer as A);
        },
      };
      this.pendingRequests.set(requestId, pending);
      if (this.accepted) this.send(pending.message);
    });
  }

  /** Resolves the pending request with this ID if it is of the answered type. */
  private answered(
    type: PendingRequest["message"]["type"],
    requestId: string,
    answer: TokenAnswer | EnvAnswer,
  ): void {
    const pending = this.pendingRequests.get(requestId);
    if (pending?.message.type !== type) return;
    this.pendingRequests.delete(requestId);
    pending.resolve(answer);
  }

  /** Runs the relay bridge in a husk and answers its requests, as that husk. */
  private startRelay(huskId: string): void {
    if (this.stopped || this.relays.has(huskId)) return;
    // It runs as root so it can create its socket whoever owns the socket
    // directory, then hands the socket to the husk user.
    const relay = this.driver.open(
      huskId,
      [
        "node",
        HUSK_FILES.relayBridge,
        this.options.relaySocket ?? RELAY_SOCKET,
        "husk",
      ],
      "root",
    );
    this.relays.set(huskId, relay);
    void this.serveRelay(huskId, relay);
    void relay.exited.then((code) => {
      if (this.relays.get(huskId) !== relay) return;
      this.relays.delete(huskId);
      this.log(`the token relay in husk ${huskId} exited with code ${code}`);
      setTimeout(() => {
        if (this.husks.get(huskId) === "running") this.startRelay(huskId);
      }, 5000);
    });
  }

  private stopRelay(huskId: string): void {
    const relay = this.relays.get(huskId);
    this.relays.delete(huskId);
    relay?.kill();
  }

  private async serveRelay(huskId: string, relay: HuskProcess): Promise<void> {
    const lines = new LineDecoder();
    try {
      for await (const chunk of relay.stdout) {
        for (const line of lines.push(chunk)) {
          void this.answerRelay(huskId, relay, line);
        }
      }
    } catch (error) {
      this.log(
        `reading the token relay in husk ${huskId}: ${errorMessage(error)}`,
      );
    }
  }

  private async answerRelay(
    huskId: string,
    relay: HuskProcess,
    line: string,
  ): Promise<void> {
    let id: unknown;
    let status: number;
    let body: TokenAnswer;
    try {
      const message = JSON.parse(line) as { id: unknown; request: unknown };
      id = message.id;
      const request = TokenAskSchema.safeParse(message.request);
      if (!request.success) {
        status = 400;
        body = unavailable(
          `The token request is not valid: ${request.error.message}`,
        );
      } else if (!this.accepted) {
        // Without a connection, answer at once; the helper can try again.
        status = 503;
        body = unavailable(
          "The host agent is not connected to the control plane.",
        );
      } else {
        // The husk never names itself: the relay runs in one husk, so the
        // host agent fills in its ID.
        body = await this.requestToken(huskId, request.data);
        status = body.ok ? 200 : body.error.code === "unavailable" ? 503 : 403;
      }
    } catch (error) {
      this.log(
        `a bad line from the token relay in husk ${huskId}: ${errorMessage(error)}`,
      );
      return;
    }
    try {
      await relay.write(`${JSON.stringify({ id, status, body })}\n`);
    } catch {
      // The relay exited; it is restarted separately.
    }
  }

  // Stream channels

  private openStream(open: StreamOpen): void {
    const { channelId } = open;
    if (this.usedChannelIds.has(channelId)) {
      const channel = this.channels.get(channelId);
      this.channels.delete(channelId);
      channel?.ended("channel ID reused");
      this.send({
        type: "stream.close",
        channelId,
        reason: `channel ID ${channelId} was already used on this connection`,
      });
      return;
    }
    this.usedChannelIds.add(channelId);
    const transport = this.transport;
    // Credit goes back only once the data reaches the process in the husk.
    const channel = new StreamChannel(
      channelId,
      (frame) => this.sendFrame(transport, frame),
      (message) => this.sendFrame(transport, encodeControl(message)),
      true,
    );
    this.channels.set(channelId, channel);
    const forget = () => {
      if (this.channels.get(channelId) === channel)
        this.channels.delete(channelId);
    };
    channel.onClose = forget;
    if (open.kind !== "agent-events") {
      channel.close(NOT_SUPPORTED_REASON);
      return;
    }
    if (this.husks.get(open.huskId) !== "running") {
      channel.close(`husk ${open.huskId} is not running`);
      return;
    }
    this.serveAgentEvents(open.huskId, channel, forget);
  }

  /** Joins a channel to one connection to the agent runner's socket in the husk. */
  private serveAgentEvents(
    huskId: string,
    channel: StreamChannel,
    forget: () => void,
  ): void {
    const runner = this.driver.open(
      huskId,
      ["node", HUSK_FILES.connect, this.options.runnerSocket ?? RUNNER_SOCKET],
      "root",
    );
    const closed = new Promise<void>((resolve) => {
      channel.onClose = () => {
        forget();
        runner.kill();
        resolve();
      };
    });

    let writes = Promise.resolve();
    channel.onData = (data) => {
      writes = writes.then(async () => {
        try {
          await runner.write(data);
        } catch {
          return;
        }
        channel.credit(data.length);
      });
    };

    void (async () => {
      const reader = runner.stdout.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || channel.closed) break;
          channel.write(value);
          // Stop reading at the credit window, so the runner waits too.
          if (channel.bufferedBytes > 0) {
            await Promise.race([
              new Promise<void>((resolve) => {
                channel.onDrain = resolve;
              }),
              closed,
            ]);
          }
        }
      } catch (error) {
        this.log(
          `reading the agent runner in husk ${huskId}: ${errorMessage(error)}`,
        );
      }
      if (channel.closed) return;
      const reason = "The agent runner closed the connection.";
      if (channel.bufferedBytes === 0) channel.close(reason);
      else channel.onDrain = () => channel.close(reason);
    })();
  }
}

function unavailable(message: string): {
  ok: false;
  error: { code: "unavailable"; message: string };
} {
  return { ok: false, error: { code: "unavailable", message } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
