import {
  type Capacity,
  type ControlPlaneMessage,
  ControlPlaneMessageSchema,
  checkProtocolVersion,
  decodeHostMessage,
  decodeStreamFrame,
  type EnvAnswer,
  encodeControl,
  type Frame,
  type HostMessage,
  type HuskStateReport,
  type Job,
  PROTOCOL_VERSION,
  type Register,
  StreamChannel,
  type TokenRequest,
  type TokenResponse,
  type Transport,
} from "@holographic-donkey/protocol";
import { type Db, one } from "./db.ts";
import { JobQueue } from "./jobs.ts";
import type { Kv } from "./kv.ts";
import type { Logger } from "./log.ts";
import { type Candidate, type Need, pickHost, reserve } from "./scheduler.ts";

// The host hub: one connection per host agent, using wire.ts framing. Every
// frame received is validated with decodeHostMessage, and every frame sent is
// validated with ControlPlaneMessageSchema before it is encoded.

export const HEARTBEAT_INTERVAL_MS = 10_000;
/** Three missed heartbeats mean the connection is dead. */
const MISSED_HEARTBEATS = 3;

export interface HubHandlers {
  /** Answers a token request for a husk on this host. */
  token(
    hostId: string,
    request: TokenRequest,
  ): Promise<TokenResponse["response"]>;
  /**
   * Answers `env.request` for a husk at spawn or wake. It checks that the
   * husk is on this host. The answer holds secret values: never log it.
   */
  env(hostId: string, huskId: string): Promise<EnvAnswer>;
  huskState(hostId: string, report: HuskStateReport): Promise<void>;
  /** Called after a host reports its capacity, which may show new room. */
  capacity(hostId: string): void;
  /** Called after a host registers and its pending jobs are resent. */
  registered(hostId: string): Promise<void>;
  disconnected(hostId: string): void;
}

interface Connection {
  hostId: string;
  transport: Transport;
  registered: boolean;
  capacity?: Capacity;
  /** Open channels on this connection. */
  channels: Map<number, StreamChannel>;
  nextChannelId: number;
  lastHeardAt: number;
  timer?: ReturnType<typeof setInterval>;
  /** Frames are handled one at a time, in order. */
  queue: Promise<void>;
}

export class HostHub {
  readonly jobs: JobQueue;
  handlers?: HubHandlers;
  private readonly connections = new Map<string, Connection>();
  /** Room reserved for husks placed since a host's last capacity report. */
  private readonly reserved = new Map<string, Capacity>();

  constructor(
    private readonly db: Db,
    kv: Kv,
    private readonly log: Logger,
    private readonly options: {
      heartbeatIntervalMs?: number;
      protocolVersion?: number;
      now?: () => number;
    } = {},
  ) {
    this.jobs = new JobQueue(kv, (hostId, jobId, job) =>
      this.sendJob(hostId, jobId, job),
    );
  }

  private get heartbeatMs(): number {
    return this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  isConnected(hostId: string): boolean {
    return this.connections.get(hostId)?.registered === true;
  }

  /**
   * Serves a host agent's connection. `hostId` comes from the host token the
   * connection authenticated with; `register` must name the same host.
   */
  accept(transport: Transport, hostId: string): void {
    const connection: Connection = {
      hostId,
      transport,
      registered: false,
      channels: new Map(),
      nextChannelId: 1,
      lastHeardAt: this.now(),
      queue: Promise.resolve(),
    };
    transport.onFrame = (frame) => {
      connection.queue = connection.queue
        .then(() => this.receive(connection, frame))
        .catch((error) => {
          this.log.warn("host frame refused; closing the connection", {
            hostId,
            error,
          });
          transport.close();
        });
    };
    transport.onClose = () => this.dropped(connection);
  }

  /**
   * Picks a connected host with room for `need`, and reserves the room.
   * `prefer` gets the husk if it has room, such as the host with a backup.
   */
  place(need: Need, prefer?: string): string | undefined {
    const candidates: Candidate[] = [];
    for (const connection of this.connections.values()) {
      const capacity =
        this.reserved.get(connection.hostId) ?? connection.capacity;
      if (connection.registered && capacity) {
        candidates.push({ hostId: connection.hostId, capacity });
      }
    }
    const preferred = candidates.filter((c) => c.hostId === prefer);
    const hostId =
      (preferred.length > 0 ? pickHost(preferred, need) : undefined) ??
      pickHost(candidates, need);
    if (hostId) {
      const current = candidates.find((c) => c.hostId === hostId)?.capacity;
      if (current) this.reserved.set(hostId, reserve(current, need));
    }
    return hostId;
  }

  /** The hosts that are connected and registered. */
  connectedHostIds(): string[] {
    return [...this.connections.values()]
      .filter((connection) => connection.registered)
      .map((connection) => connection.hostId);
  }

  capacity(hostId: string): Capacity | undefined {
    return this.connections.get(hostId)?.capacity;
  }

  /** Opens an `agent-events` channel to a husk. Throws if the host is not connected. */
  openAgentEvents(hostId: string, huskId: string): StreamChannel {
    const connection = this.connections.get(hostId);
    if (!connection?.registered) {
      throw new Error(`host ${hostId} is not connected`);
    }
    // Channel IDs are never reused on a connection.
    const channelId = connection.nextChannelId++;
    const channel = new StreamChannel(
      channelId,
      (frame) => this.sendFrame(connection, frame),
      (message) => this.send(connection, message),
    );
    connection.channels.set(channelId, channel);
    this.send(connection, {
      type: "stream.open",
      kind: "agent-events",
      channelId,
      huskId,
    });
    return channel;
  }

  /** Closes every connection, as at shutdown. */
  closeAll(): void {
    for (const connection of this.connections.values()) {
      connection.transport.close();
    }
  }

  private async receive(connection: Connection, frame: Frame): Promise<void> {
    connection.lastHeardAt = this.now();
    if (frame instanceof Uint8Array) {
      if (!connection.registered)
        throw new Error("stream data before register");
      const { channelId, payload } = decodeStreamFrame(frame);
      connection.channels.get(channelId)?.receive(payload);
      return;
    }
    const message = decodeHostMessage(frame);
    if (!connection.registered) {
      if (message.type !== "register") {
        throw new Error(`expected register, got ${message.type}`);
      }
      await this.register(connection, message);
      return;
    }
    await this.handle(connection, message);
  }

  private async register(
    connection: Connection,
    message: Register,
  ): Promise<void> {
    const required = this.options.protocolVersion ?? PROTOCOL_VERSION;
    const check = checkProtocolVersion(message.protocolVersion, required);
    if (!check.ok) {
      this.reject(connection, {
        reason: "incompatible-protocol",
        message: check.message,
        requiredProtocolVersion: required,
      });
      return;
    }
    if (message.hostId !== connection.hostId) {
      this.reject(connection, {
        reason: "unknown-host",
        message: `This host token belongs to host ${connection.hostId}, not ${message.hostId}.`,
      });
      return;
    }
    const old = this.connections.get(connection.hostId);
    this.connections.set(connection.hostId, connection);
    if (old && old !== connection) old.transport.close();
    connection.registered = true;
    await this.db.query("UPDATE hosts SET last_seen_at = now() WHERE id = $1", [
      connection.hostId,
    ]);
    this.send(connection, {
      type: "register.accepted",
      heartbeatIntervalMs: this.heartbeatMs,
    });
    connection.timer = setInterval(
      () => this.beat(connection),
      this.heartbeatMs,
    );
    this.log.info("host registered", {
      hostId: connection.hostId,
      hostAgentVersion: message.hostAgentVersion,
      husks: message.husks.length,
    });
    await this.reconcile(connection.hostId, message.husks);
    await this.jobs.resendPending(connection.hostId);
    await this.handlers?.registered(connection.hostId);
  }

  private reject(
    connection: Connection,
    rejection: {
      reason: "incompatible-protocol" | "unknown-host";
      message: string;
      requiredProtocolVersion?: number;
    },
  ): void {
    this.log.warn("host refused", {
      hostId: connection.hostId,
      reason: rejection.reason,
    });
    this.send(connection, { type: "register.rejected", ...rejection });
    queueMicrotask(() => connection.transport.close());
  }

  /**
   * Brings the husks table in line with `register.husks`. A husk the control
   * plane has on this host but the host does not list is gone.
   */
  private async reconcile(
    hostId: string,
    husks: Register["husks"],
  ): Promise<void> {
    const at = new Date(this.now()).toISOString();
    const listed = new Set(husks.map((husk) => husk.huskId));
    for (const husk of husks) {
      const known = await one(
        this.db,
        "SELECT state FROM husks WHERE id = $1 AND host_id = $2",
        [husk.huskId, hostId],
      );
      if (!known) {
        this.log.warn("host has a husk the control plane does not know", {
          hostId,
          huskId: husk.huskId,
        });
        continue;
      }
      if (known.state !== husk.state) {
        await this.handlers?.huskState(hostId, {
          type: "husk.state",
          huskId: husk.huskId,
          state: husk.state,
          at,
          ...(husk.state === "failed"
            ? { reason: "The host reported the husk as failed." }
            : {}),
        });
      }
    }
    const ours = await this.db.query<{ id: string }>(
      "SELECT id FROM husks WHERE host_id = $1 AND state NOT IN ('deleted', 'pending', 'creating')",
      [hostId],
    );
    for (const husk of ours) {
      if (listed.has(husk.id)) continue;
      await this.handlers?.huskState(hostId, {
        type: "husk.state",
        huskId: husk.id,
        state: "deleted",
        at,
      });
    }
  }

  private async handle(
    connection: Connection,
    message: HostMessage,
  ): Promise<void> {
    const { hostId } = connection;
    switch (message.type) {
      case "register":
        throw new Error("register sent twice");
      case "heartbeat":
        return;
      case "capacity":
        connection.capacity = message.capacity;
        this.reserved.delete(hostId);
        await this.db.query(
          "UPDATE hosts SET capacity = $2::text::jsonb WHERE id = $1",
          [hostId, JSON.stringify(message.capacity)],
        );
        this.handlers?.capacity(hostId);
        return;
      case "job.result": {
        // Only a job sent to this host may be completed by it.
        const owner = await this.jobs.hostOf(message.jobId);
        if (owner === hostId)
          await this.jobs.complete(message.jobId, message.result);
        this.send(connection, { type: "job.ack", jobId: message.jobId });
        return;
      }
      case "husk.state": {
        const husk = await one(
          this.db,
          "SELECT 1 FROM husks WHERE id = $1 AND host_id = $2",
          [message.huskId, hostId],
        );
        if (husk) await this.handlers?.huskState(hostId, message);
        return;
      }
      case "stream.credit":
        connection.channels.get(message.channelId)?.granted(message.bytes);
        return;
      case "stream.close": {
        const channel = connection.channels.get(message.channelId);
        connection.channels.delete(message.channelId);
        channel?.ended(message.reason);
        return;
      }
      case "token.request": {
        // The host agent fills in huskId; it must be one of this host's husks,
        // or the ID of a template build sent to this host.
        const owned = await one(
          this.db,
          `SELECT 1 FROM husks WHERE id = $1 AND host_id = $2
           UNION ALL SELECT 1 FROM templates WHERE build_job_id = $1 AND host_id = $2`,
          [message.huskId, hostId],
        );
        const response: TokenResponse["response"] =
          owned && this.handlers
            ? await this.handlers.token(hostId, message).catch((error) => {
                this.log.error("token request failed", { hostId, error });
                return {
                  ok: false as const,
                  error: {
                    code: "unavailable" as const,
                    message: "The control plane could not make a token.",
                  },
                };
              })
            : {
                ok: false,
                error: {
                  code: "no-active-turn",
                  message: "This host has no such husk.",
                },
              };
        this.send(connection, {
          type: "token.response",
          requestId: message.requestId,
          response,
        });
        return;
      }
      case "env.request": {
        const unavailable: EnvAnswer = {
          ok: false,
          error: {
            code: "unavailable",
            message: "The control plane could not read the secrets.",
          },
        };
        const answer: EnvAnswer = this.handlers
          ? await this.handlers
              .env(hostId, message.huskId)
              .catch((error: unknown) => {
                // Only the error's name: no message can carry a value.
                this.log.error("env request failed", {
                  hostId,
                  huskId: message.huskId,
                  errorName: error instanceof Error ? error.name : "unknown",
                });
                return unavailable;
              })
          : unavailable;
        if (!answer.ok) {
          this.log.warn("env request refused", {
            hostId,
            huskId: message.huskId,
            code: answer.error.code,
          });
        }
        this.send(connection, {
          type: "env.response",
          requestId: message.requestId,
          ...answer,
        });
        return;
      }
    }
  }

  private sendJob(hostId: string, jobId: string, job: Job): void {
    const connection = this.connections.get(hostId);
    if (connection?.registered)
      this.send(connection, { type: "job", jobId, job });
  }

  private send(connection: Connection, message: ControlPlaneMessage): void {
    if (connection.transport.closed) return;
    connection.transport.send(
      encodeControl(ControlPlaneMessageSchema.parse(message)),
    );
  }

  private sendFrame(connection: Connection, frame: Frame): void {
    if (!connection.transport.closed) connection.transport.send(frame);
  }

  private beat(connection: Connection): void {
    if (
      this.now() - connection.lastHeardAt >
      this.heartbeatMs * MISSED_HEARTBEATS
    ) {
      this.log.warn("host missed heartbeats; closing", {
        hostId: connection.hostId,
      });
      connection.transport.close();
      return;
    }
    this.send(connection, {
      type: "heartbeat",
      sentAt: new Date(this.now()).toISOString(),
    });
  }

  private dropped(connection: Connection): void {
    if (connection.timer) clearInterval(connection.timer);
    const channels = [...connection.channels.values()];
    connection.channels.clear();
    for (const channel of channels) channel.ended("connection dropped");
    if (this.connections.get(connection.hostId) !== connection) return;
    this.connections.delete(connection.hostId);
    this.reserved.delete(connection.hostId);
    if (connection.registered) {
      this.log.info("host disconnected", { hostId: connection.hostId });
      this.handlers?.disconnected(connection.hostId);
    }
  }
}
