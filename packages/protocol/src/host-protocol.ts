import { z } from "zod";
import { EnvEntrySchema } from "./env.ts";
import {
  GithubTokenRequestSchema,
  GithubTokenResponseSchema,
  HuskSizeSchema,
  IdSchema,
  ProjectSchema,
  TimestampSchema,
  TurnTokenResponseSchema,
} from "./projects.ts";

// Messages between the control plane and a host agent. The host agent opens
// one WebSocket to the control plane and keeps it open. Control messages
// travel as JSON text frames; stream data travels as binary frames (see
// wire.ts). The host agent's first message on every connection is `register`.

/** A husk's lifecycle state, as the host agent reports it. */
export const HuskStateSchema = z.enum([
  "creating",
  "running",
  "paused",
  "stopped",
  "deleted",
  "failed",
]);
export type HuskState = z.infer<typeof HuskStateSchema>;

/**
 * A husk ID: letters, digits, `-`, and `_`, as in the UUIDs the control
 * plane makes. It has no `.` or `/`, so it cannot be a path. The host agent
 * still never uses an ID as a path (see `stop`). Jobs, job outputs,
 * `register`, and `husk.state` use it. `token.request` and `env.request` do
 * not, because there `huskId` can hold a build job's ID, and job IDs can
 * contain `:`.
 */
export const HuskIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "expected letters, digits, - and _");

const ResourceSchema = z.strictObject({
  total: z.number().min(0),
  free: z.number().min(0),
});

/** One GPU a host can pass through to a husk. */
export const GpuSchema = z.strictObject({
  /** The host's name for the card, such as its PCI address `0000:06:00.0`. */
  id: z.string().min(1),
  model: z.string().min(1),
  /** False while a husk holds it. */
  free: z.boolean(),
});

/** What a host has room for. Paused husks count as using their memory. */
export const CapacitySchema = z.strictObject({
  cpus: ResourceSchema,
  memoryMiB: ResourceSchema,
  diskGiB: ResourceSchema,
  gpus: z.array(GpuSchema),
});
export type Capacity = z.infer<typeof CapacitySchema>;

const HuskStateEntrySchema = z.strictObject({
  huskId: HuskIdSchema,
  state: HuskStateSchema,
});

// Connection

/**
 * The host agent's first message on every connection, including after a
 * reconnect. `husks` lists every husk the host has, so the control plane can
 * reconcile what changed while it was away.
 */
export const RegisterSchema = z.strictObject({
  type: z.literal("register"),
  hostId: IdSchema,
  hostAgentVersion: z.string().min(1),
  protocolVersion: z.int().min(1),
  husks: z.array(HuskStateEntrySchema),
});
export type Register = z.infer<typeof RegisterSchema>;

/**
 * The control plane accepted `register`. After this it resends every job it
 * has no result for, and the host agent resends every result the control
 * plane has not acknowledged with `job.ack`.
 */
export const RegisterAcceptedSchema = z.strictObject({
  type: z.literal("register.accepted"),
  /** How often each side sends `heartbeat`. Three missed ones mean the connection is dead. */
  heartbeatIntervalMs: z.int().min(100),
});
export type RegisterAccepted = z.infer<typeof RegisterAcceptedSchema>;

/** The control plane refused `register` and closes the connection. */
export const RegisterRejectedSchema = z.strictObject({
  type: z.literal("register.rejected"),
  reason: z.enum(["incompatible-protocol", "unknown-host"]),
  /** Says what to do, such as which protocol version the control plane needs. */
  message: z.string().min(1),
  requiredProtocolVersion: z.int().min(1).optional(),
});
export type RegisterRejected = z.infer<typeof RegisterRejectedSchema>;

/** Sent by each side every `heartbeatIntervalMs`. */
export const HeartbeatSchema = z.strictObject({
  type: z.literal("heartbeat"),
  sentAt: TimestampSchema,
});
export type Heartbeat = z.infer<typeof HeartbeatSchema>;

/** Sent after `register` and whenever capacity changes. */
export const CapacityMessageSchema = z.strictObject({
  type: z.literal("capacity"),
  capacity: CapacitySchema,
});
export type CapacityMessage = z.infer<typeof CapacityMessageSchema>;

// Jobs

export const SpawnJobSchema = z.strictObject({
  kind: z.literal("spawn"),
  huskId: HuskIdSchema,
  project: ProjectSchema,
  /** The stopped template VM to copy, such as the project's setup snapshot. */
  template: z.string().min(1),
  size: HuskSizeSchema,
  /** How many GPUs to pass through. 0 for none. */
  gpus: z.int().min(0),
  /**
   * The ID of an earlier husk of the same thread. The control plane sends
   * only such an ID, never the ID of another thread's husk. The host agent
   * finds the backup file from a hash of this ID (see `stop`), restores it
   * as the `husk` user after the clone, and then deletes the backup. The
   * output's `restored` says if it did. If the host has no backup for that
   * husk, the spawn still succeeds, with `restored: false`.
   */
  restoreFrom: HuskIdSchema.optional(),
});
export const PauseJobSchema = z.strictObject({
  kind: z.literal("pause"),
  huskId: HuskIdSchema,
});
/**
 * Starts a paused or stopped husk. Before the VM starts, the host agent
 * sends `env.request`, and sets a stopped husk's size back from the size
 * that `stop` saved. If the project has no room for that size, the job
 * fails with `no-capacity` and the husk stays stopped.
 */
export const WakeJobSchema = z.strictObject({
  kind: z.literal("wake"),
  huskId: HuskIdSchema,
});
/**
 * Stops a running or paused husk, in this order:
 * 1. Back up the husk to one file in the backups directory under the host
 *    agent's state directory. The host agent names the file from a hash of
 *    the husk ID, as it names VMs, and never uses the ID as a path. The
 *    backup replaces the husk's earlier backup. A paused husk is resumed
 *    for the backup.
 * 2. Stop the VM.
 * 3. Shrink its quota: save its size on the instance, and set it to
 *    256 MiB and 1 CPU, so a stopped husk holds little of the project's
 *    limits. `wake` sets the size back.
 */
export const StopJobSchema = z.strictObject({
  kind: z.literal("stop"),
  huskId: HuskIdSchema,
});
/**
 * Deletes a husk. With `keepBackup`, the host agent keeps the husk's backup
 * for a later `spawn` with `restoreFrom`, as when the control plane deletes
 * an idle husk. Without it, the backup goes too, as when a thread is deleted.
 *
 * Without `keepBackup`, the job removes the husk's backup also when the husk
 * does not exist or is already deleted, and then succeeds. So a thread
 * delete after a lifecycle delete removes the kept backup. With
 * `keepBackup`, a husk that does not exist fails with `husk-not-found`.
 */
export const DeleteJobSchema = z.strictObject({
  kind: z.literal("delete"),
  huskId: HuskIdSchema,
  keepBackup: z.boolean().optional(),
});
export const ExecJobSchema = z.strictObject({
  kind: z.literal("exec"),
  huskId: HuskIdSchema,
  /** The program and its arguments, run without a shell. */
  command: z.array(z.string()).min(1),
  cwd: z.string().min(1).optional(),
  /** Never a secret value. Secrets reach a husk only through env.request (#80 D2). */
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.int().min(1).optional(),
});
/**
 * Builds a setup snapshot: the host agent clones the project's repo at
 * `baseCommit`, runs its `.agents/setup` as root, checks the result, and
 * keeps the stopped VM as a template. Only the control plane sends it, as it
 * sends every job. The output names the template, which later `spawn` jobs
 * give as `template`. A failed build has no template, and its error message
 * says why it failed, such as a failed setup or a changed runner unit.
 *
 * `.agents/setup` gets the project's secrets as environment variables. The
 * host agent gets them with `env.request`, never from this job.
 */
export const BuildTemplateJobSchema = z.strictObject({
  kind: z.literal("build-template"),
  project: ProjectSchema,
  /** The full SHA of the base branch commit to build from. */
  baseCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/, "expected a full lowercase commit SHA"),
  /**
   * The project's secrets version: a counter that each change to a project
   * secret increments. It is not a value. The host agent puts it in the
   * template's name, such as `tpl-<project>-<commit>-s<version>`, so a
   * rebuild at the same commit gets a new name.
   */
  secretsVersion: z.int().min(0),
});

export const JobSchema = z.discriminatedUnion("kind", [
  SpawnJobSchema,
  PauseJobSchema,
  WakeJobSchema,
  StopJobSchema,
  DeleteJobSchema,
  ExecJobSchema,
  BuildTemplateJobSchema,
]);
export type Job = z.infer<typeof JobSchema>;
export type JobKind = Job["kind"];

/** How long a host agent keeps a job ID after `job.ack`. */
export const JOB_ID_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Asks the host agent to run a job. The job ID makes it idempotent: a host
 * agent that already ran or is running a job ID does not run it again, and
 * answers with the result it has, or with the result once it has one. It
 * keeps each job ID and its result until `job.ack`, then for
 * `JOB_ID_RETENTION_MS` more. Both survive a host agent restart, so the host
 * agent persists them. The control plane never sends a job ID again after
 * that window.
 */
export const JobMessageSchema = z.strictObject({
  type: z.literal("job"),
  jobId: IdSchema,
  job: JobSchema,
});
export type JobMessage = z.infer<typeof JobMessageSchema>;

const HuskJobOutputSchema = (kind: "pause" | "wake" | "delete") =>
  z.strictObject({ kind: z.literal(kind), huskId: HuskIdSchema });

/**
 * A part of a backup that the host agent can drop to stay under the host's
 * size limit: `untracked` (untracked files that git does not ignore), and
 * `orb-backup` (`.amp/in/orb-backup/`).
 */
export const BackupPartSchema = z.enum(["untracked", "orb-backup"]);
export type BackupPart = z.infer<typeof BackupPartSchema>;

/** The backup that a `stop` wrote. */
export const BackupSchema = z.strictObject({
  /** The size of the backup file. */
  bytes: z.int().min(0),
  /**
   * The parts left out to stay under the host's size limit, in the order
   * the host agent dropped them: `untracked`, then `orb-backup`. Git refs
   * and the Claude Code session are never dropped. Empty when nothing was
   * dropped.
   */
  dropped: z.array(BackupPartSchema),
});
export type Backup = z.infer<typeof BackupSchema>;

export const JobOutputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("spawn"),
    huskId: HuskIdSchema,
    /** True if the host agent restored the `restoreFrom` husk's backup. */
    restored: z.boolean(),
  }),
  HuskJobOutputSchema("pause"),
  HuskJobOutputSchema("wake"),
  z.strictObject({
    kind: z.literal("stop"),
    huskId: HuskIdSchema,
    /** `null` if the host agent wrote no backup, such as for a husk with no repo. */
    backup: BackupSchema.nullable(),
  }),
  HuskJobOutputSchema("delete"),
  z.strictObject({
    kind: z.literal("exec"),
    huskId: HuskIdSchema,
    exitCode: z.int(),
    stdout: z.string(),
    stderr: z.string(),
  }),
  z.strictObject({
    kind: z.literal("build-template"),
    /** The stopped VM the build made. */
    template: z.string().min(1),
  }),
]);
export type JobOutput = z.infer<typeof JobOutputSchema>;

export const JobErrorSchema = z.strictObject({
  /**
   * `no-capacity`: the host or its Incus project has no room, such as for a
   * `spawn`, or for a `wake` that sets a stopped husk's size back.
   * `no-template`: a `spawn`'s template does not exist on the host, or the
   * host agent made it from another base VM and deleted it. The control
   * plane then builds a new template with `build-template`.
   */
  code: z.enum([
    "husk-not-found",
    "invalid-state",
    "no-capacity",
    "no-template",
    "timeout",
    "internal",
  ]),
  message: z.string().min(1),
});
export type JobError = z.infer<typeof JobErrorSchema>;

export const JobResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), output: JobOutputSchema }),
  z.strictObject({ ok: z.literal(false), error: JobErrorSchema }),
]);
export type JobResult = z.infer<typeof JobResultSchema>;

/** A job's result. The host agent resends it until the control plane sends `job.ack`. */
export const JobResultMessageSchema = z.strictObject({
  type: z.literal("job.result"),
  jobId: IdSchema,
  result: JobResultSchema,
});
export type JobResultMessage = z.infer<typeof JobResultMessageSchema>;

/** The control plane stored a job's result; the host agent may forget it. */
export const JobAckSchema = z.strictObject({
  type: z.literal("job.ack"),
  jobId: IdSchema,
});
export type JobAck = z.infer<typeof JobAckSchema>;

// Husk state

/** Sent whenever a husk's state changes. `reason` is required for `failed`. */
export const HuskStateReportSchema = z
  .strictObject({
    type: z.literal("husk.state"),
    huskId: HuskIdSchema,
    state: HuskStateSchema,
    reason: z.string().min(1).optional(),
    at: TimestampSchema,
  })
  .refine((report) => report.state !== "failed" || report.reason, {
    message: "a failed husk needs a reason",
    path: ["reason"],
  });
export type HuskStateReport = z.infer<typeof HuskStateReportSchema>;

// Stream channels

/** Channel IDs fit in the binary frame header's 4 bytes. */
export const ChannelIdSchema = z.int().min(1).max(0xffffffff);

/**
 * How many bytes each side may send on a channel before the other grants
 * more with `stream.credit`. Each direction starts with this window.
 */
export const STREAM_INITIAL_WINDOW = 256 * 1024;

/**
 * Opens a channel to a husk. Only the control plane opens channels, and it
 * picks the channel ID. Either side may send data straight away. Channels do
 * not survive a dropped connection: both sides treat them as closed, and the
 * control plane opens new ones after `register`.
 *
 * A channel ID is never reused on a connection, even after its channel
 * closes, because `stream.close` is not acknowledged and data frames for the
 * old channel may still be in flight. IDs may start again from 1 on a new
 * connection. A host agent that receives an open for an ID already used on
 * the connection closes that ID with `stream.close` and keeps the connection.
 */
export const StreamOpenSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    type: z.literal("stream.open"),
    kind: z.literal("terminal"),
    channelId: ChannelIdSchema,
    huskId: IdSchema,
    /** The tmux session to attach to. */
    session: z.string().min(1),
    cols: z.int().min(1),
    rows: z.int().min(1),
  }),
  z.strictObject({
    type: z.literal("stream.open"),
    kind: z.literal("portal"),
    channelId: ChannelIdSchema,
    huskId: IdSchema,
    /** One channel per TCP connection to this port inside the husk. */
    port: z.int().min(1).max(65535),
  }),
  z.strictObject({
    type: z.literal("stream.open"),
    kind: z.literal("agent-events"),
    channelId: ChannelIdSchema,
    huskId: IdSchema,
  }),
]);
export type StreamOpen = z.infer<typeof StreamOpenSchema>;
export type StreamKind = StreamOpen["kind"];

/** Either side closes a channel. A host agent refuses an open by closing it with a reason. */
export const StreamCloseSchema = z.strictObject({
  type: z.literal("stream.close"),
  channelId: ChannelIdSchema,
  reason: z.string().min(1).optional(),
});
export type StreamClose = z.infer<typeof StreamCloseSchema>;

/** Lets the other side send `bytes` more on this channel. */
export const StreamCreditSchema = z.strictObject({
  type: z.literal("stream.credit"),
  channelId: ChannelIdSchema,
  bytes: z.int().min(1),
});
export type StreamCredit = z.infer<typeof StreamCreditSchema>;

/** The browser's terminal changed size. */
export const TerminalResizeSchema = z.strictObject({
  type: z.literal("terminal.resize"),
  channelId: ChannelIdSchema,
  cols: z.int().min(1),
  rows: z.int().min(1),
});
export type TerminalResize = z.infer<typeof TerminalResizeSchema>;

// Tokens for helpers inside a husk, relayed by the host agent. The host agent
// fills in `huskId` itself, so a husk cannot ask for another husk's tokens.

/**
 * In a `build-template` job, the host agent asks for the clone token itself,
 * with the build job's ID in `huskId`. The control plane then answers only
 * `github` with `read` for the project's repo, only while that job runs, and
 * only to the host it sent the job to. It answers other requests for that ID
 * with `repo-not-allowed` or `no-active-turn`. `env.request` has the same
 * rule.
 */
export const TokenRequestSchema = z.strictObject({
  type: z.literal("token.request"),
  /** Unique per connection; matches the response. */
  requestId: IdSchema,
  huskId: IdSchema,
  request: z.discriminatedUnion("kind", [
    /** `apiKeyHelper`: the current turn's token for the husk's thread. */
    z.strictObject({ kind: z.literal("turn") }),
    /** The git credential helper. Only the project's repos are served. */
    GithubTokenRequestSchema.extend({ kind: z.literal("github") }),
  ]),
});
export type TokenRequest = z.infer<typeof TokenRequestSchema>;

export const TokenErrorSchema = z.strictObject({
  code: z.enum(["no-active-turn", "repo-not-allowed", "unavailable"]),
  message: z.string().min(1),
});

export const TokenResponseSchema = z.strictObject({
  type: z.literal("token.response"),
  requestId: IdSchema,
  response: z.union([
    TurnTokenResponseSchema.extend({
      ok: z.literal(true),
      kind: z.literal("turn"),
    }),
    GithubTokenResponseSchema.extend({
      ok: z.literal(true),
      kind: z.literal("github"),
    }),
    z.strictObject({ ok: z.literal(false), error: TokenErrorSchema }),
  ]),
});
export type TokenResponse = z.infer<typeof TokenResponseSchema>;

// Secrets for a husk's environment (#80). Only the host agent sends
// `env.request`, for its own steps. It is not a kind of `token.request`, so
// the relay never forwards it, and code in a husk cannot ask for values.
// Values never travel in a job or a job result: Redis keeps jobs, and the
// control plane resends them.

/**
 * Asks for the entries of a husk's `HUSK_ENV_PATH` file. The host agent sends
 * it in a `spawn` job, after the clone, and in a `wake` job, before the VM
 * starts. The control plane answers only for a husk on the calling host that
 * is not `deleted` or `failed`. It gives the project's secrets and the thread
 * creator's personal secrets, with the personal value for a name in both,
 * and without reserved names.
 *
 * In a `build-template` job, `huskId` holds the build job's ID. Then the
 * control plane answers only while that job runs and only to the host it
 * sent the job to, with the project's secrets and no personal secrets.
 */
export const EnvRequestSchema = z.strictObject({
  type: z.literal("env.request"),
  /** Unique per connection; matches the response. */
  requestId: IdSchema,
  huskId: IdSchema,
});
export type EnvRequest = z.infer<typeof EnvRequestSchema>;

export const EnvErrorSchema = z.strictObject({
  /**
   * `husk-not-found`: no such husk or running build on the calling host, or
   * the husk is `deleted` or `failed`. `unavailable`: the control plane
   * could not read the secrets. The host agent fails the job in both cases.
   */
  code: z.enum(["husk-not-found", "unavailable"]),
  /** Never contains a value. */
  message: z.string().min(1),
});
export type EnvError = z.infer<typeof EnvErrorSchema>;

/**
 * The answer to `env.request`. `entries` has each name at most once, and may
 * be empty. The host agent then writes a file with no entries, so a removed
 * secret leaves the husk.
 */
export const EnvResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    type: z.literal("env.response"),
    requestId: IdSchema,
    ok: z.literal(true),
    entries: z
      .array(EnvEntrySchema)
      .refine(
        (entries) =>
          new Set(entries.map((e) => e.name)).size === entries.length,
        "expected each name at most once",
      ),
  }),
  z.strictObject({
    type: z.literal("env.response"),
    requestId: IdSchema,
    ok: z.literal(false),
    error: EnvErrorSchema,
  }),
]);
export type EnvResponse = z.infer<typeof EnvResponseSchema>;

/** Every JSON control message a host agent sends. */
export const HostMessageSchema = z.union([
  RegisterSchema,
  HeartbeatSchema,
  CapacityMessageSchema,
  JobResultMessageSchema,
  HuskStateReportSchema,
  StreamCloseSchema,
  StreamCreditSchema,
  TokenRequestSchema,
  EnvRequestSchema,
]);
export type HostMessage = z.infer<typeof HostMessageSchema>;

/** Every JSON control message the control plane sends a host agent. */
export const ControlPlaneMessageSchema = z.union([
  RegisterAcceptedSchema,
  RegisterRejectedSchema,
  HeartbeatSchema,
  JobMessageSchema,
  JobAckSchema,
  StreamOpenSchema,
  StreamCloseSchema,
  StreamCreditSchema,
  TerminalResizeSchema,
  TokenResponseSchema,
  EnvResponseSchema,
]);
export type ControlPlaneMessage = z.infer<typeof ControlPlaneMessageSchema>;
