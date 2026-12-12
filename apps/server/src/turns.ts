import {
  type AgentEvent,
  AgentEventSchema,
  type AgentRunnerInput,
  AgentRunnerInputSchema,
  encodeLine,
  generateTurnToken,
  HUSK_DELETED_REASON,
  type HuskSize,
  type HuskStateReport,
  LineDecoder,
  type Project,
  RUNNER_RESTARTED_REASON,
  type StreamChannel,
  type TokenRequest,
  type TokenResponse,
  type TurnOutcome,
  type TurnTokenClaims,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import { type SecretBox, sha256 } from "./crypto.ts";
import { type Db, one, type Row } from "./db.ts";
import type { ThreadEvents } from "./events.ts";
import type { GithubApp, GithubConnections } from "./github.ts";
import { HttpError, notFound } from "./http.ts";
import type { HostHub } from "./hub.ts";
import { Husks, runJob } from "./husks.ts";
import type { Logger } from "./log.ts";
import type { Templates } from "./templates.ts";

// Turns: one turn per turn ID. A message queues a turn; turns on a thread
// run one at a time. Running a turn checks the sender's cap, puts the
// thread's husk on a host (spawn or wake, with eviction when no host has
// room), mints a turn token, and sends `turn.start` on the husk's
// `agent-events` channel. Agent events are stored, then forwarded to
// browsers; the first `turn.ended` per turn ends it and revokes its token.
// A queued turn that cannot start records why in `waiting`, and starts when
// a turn of its sender ends, or when a host shows room.

export const TURN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/** The `failed` reason for a turn whose host did not answer in time. */
export const HOST_TIMEOUT_REASON =
  "The husk's host did not answer in time. Try again.";

/** The `failed` reason for a turn whose thread was deleted while it ran. */
export const THREAD_DELETED_REASON =
  "The thread was deleted before the turn finished.";
/** How long to wait before reopening a closed agent-events channel. */
const REOPEN_DELAY_MS = 1000;

/** Why a queued turn has not started. */
export type TurnWaiting = "cap" | "room" | "template";

export type TurnStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface TurnsDeps {
  db: Db;
  box: SecretBox;
  hub: HostHub;
  events: ThreadEvents;
  log: Logger;
  github?: GithubApp;
  githubConnections: GithubConnections;
  settings: LifecycleSettings;
  templates: Templates;
  /** How long a turn waits for a job result before it fails. Default 10 minutes. */
  jobTimeoutMs?: number;
  now: () => Date;
}

interface AgentChannel {
  channel: StreamChannel;
  huskId: string;
  threadId: string;
  /** Agent events from one channel are handled one at a time, in order. */
  queue: Promise<void>;
}

export const toUsage = (row: Row | undefined) => ({
  inputTokens: Number(row?.input_tokens ?? 0),
  outputTokens: Number(row?.output_tokens ?? 0),
  cacheCreationInputTokens: Number(row?.cache_creation_input_tokens ?? 0),
  cacheReadInputTokens: Number(row?.cache_read_input_tokens ?? 0),
});

const iso = (value: unknown) =>
  value ? new Date(value as string).toISOString() : null;

/** The API's `Turn` shape for each of `turnIds`, in their order. */
export async function turnViews(db: Db, where: string, params: unknown[]) {
  const rows = await db.query(
    `SELECT t.*, m.text,
       coalesce(sum(u.input_tokens), 0)::bigint AS input_tokens,
       coalesce(sum(u.output_tokens), 0)::bigint AS output_tokens,
       coalesce(sum(u.cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens,
       coalesce(sum(u.cache_read_input_tokens), 0)::bigint AS cache_read_input_tokens
     FROM turns t JOIN messages m ON m.turn_id = t.id
     LEFT JOIN usage u ON u.turn_id = t.id
     WHERE ${where}
     GROUP BY t.id, m.text ORDER BY t.queued_at, t.id`,
    params,
  );
  return rows.map((row) => ({
    id: row.id as string,
    threadId: row.thread_id as string,
    senderUserId: row.sender_user_id as string,
    text: row.text as string,
    status: row.status as TurnStatus,
    reason: (row.reason as string | null) ?? null,
    waiting:
      row.status === "queued"
        ? ((row.waiting as TurnWaiting | null) ?? null)
        : null,
    createdAt: iso(row.queued_at) as string,
    startedAt: iso(row.started_at),
    endedAt: iso(row.ended_at),
    usage: toUsage(row),
  }));
}

/**
 * Runs `fn` after every earlier `fn` queued under the same key, as a lock.
 * The returned promise has `fn`'s result; the queue goes on after a failure.
 */
function chain<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const result = (locks.get(key) ?? Promise.resolve()).then(fn);
  const next = result.then(
    () => {},
    () => {},
  );
  locks.set(key, next);
  void next.then(() => {
    if (locks.get(key) === next) locks.delete(key);
  });
  return result;
}

export class Turns {
  readonly husks: Husks;
  private readonly channels = new Map<string, AgentChannel>();
  private readonly locks = new Map<string, Promise<void>>();
  /** The cap check of each sender runs one at a time. */
  private readonly senderLocks = new Map<string, Promise<void>>();
  /** Turns of each sender that passed the cap and are not running yet. */
  private readonly starting = new Map<string, number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly intervals = new Set<ReturnType<typeof setInterval>>();
  /** Called when a thread's husk or active turn changes. */
  onThreadChanged?: (threadId: string) => void;

  constructor(private readonly deps: TurnsDeps) {
    this.husks = new Husks({
      db: deps.db,
      hub: deps.hub,
      events: deps.events,
      log: deps.log,
      settings: deps.settings,
      jobTimeoutMs: deps.jobTimeoutMs,
      now: deps.now,
      lock: (threadId, fn) => this.withThread(threadId, fn),
      huskState: (hostId, report) => this.huskState(hostId, report),
      onRoom: () => this.kickWaiting(),
      onThreadChanged: (threadId) => this.onThreadChanged?.(threadId),
    });
  }

  /**
   * Queues the turn for a message. The turn ID is the idempotency key: the
   * same turn ID again returns the same turn and starts nothing.
   */
  async send(
    threadId: string,
    senderUserId: string,
    turnId: string,
    text: string,
  ) {
    await this.deps.db.transaction(async (tx) => {
      const inserted = await tx.query(
        `INSERT INTO messages (turn_id, thread_id, sender_user_id, text)
         VALUES ($1, $2, $3, $4) ON CONFLICT (turn_id) DO NOTHING RETURNING turn_id`,
        [turnId, threadId, senderUserId, text],
      );
      if (inserted.length === 1) {
        await tx.query(
          `INSERT INTO turns (id, thread_id, sender_user_id, status)
           VALUES ($1, $2, $3, 'queued')`,
          [turnId, threadId, senderUserId],
        );
      }
    });
    const [turn] = await turnViews(this.deps.db, "t.id = $1", [turnId]);
    if (
      !turn ||
      turn.threadId !== threadId ||
      turn.senderUserId !== senderUserId
    ) {
      throw new HttpError(
        "conflict",
        "This turn ID is already used. Make a new one for each message.",
      );
    }
    await this.publishTurn(turnId);
    await this.husks.touch(threadId);
    this.kick(threadId);
    return turn;
  }

  /** Cancels a queued turn at once, or asks the runner to stop a running one. */
  async cancel(threadId: string, turnId: string) {
    const row = await one(
      this.deps.db,
      "SELECT * FROM turns WHERE id = $1 AND thread_id = $2",
      [turnId, threadId],
    );
    if (!row) throw notFound();
    if (row.status === "queued") {
      const done = await this.deps.db.query(
        `UPDATE turns SET status = 'cancelled', ended_at = $2
         WHERE id = $1 AND status = 'queued' RETURNING id`,
        [turnId, this.deps.now()],
      );
      if (done.length === 1) {
        await this.publishEnded(threadId, turnId, { status: "cancelled" });
        this.kick(threadId);
        // A cancelled turn can hold a cap slot while it starts.
        await this.kickSender(row.sender_user_id as string);
      }
    } else if (row.status === "running") {
      await this.stop(threadId, row.husk_id as string, turnId, {
        status: "cancelled",
      });
    } else {
      throw new HttpError("turn-ended", "This turn has already ended.");
    }
    const [turn] = await turnViews(this.deps.db, "t.id = $1", [turnId]);
    return turn;
  }

  /**
   * Fails a running turn whose sender's Anthropic credential was rejected.
   * The model proxy calls this.
   */
  async failForCredential(turnId: string, reason: string): Promise<void> {
    const row = await one(
      this.deps.db,
      "SELECT thread_id, husk_id FROM turns WHERE id = $1 AND status = 'running'",
      [turnId],
    );
    if (row) {
      await this.stop(row.thread_id as string, row.husk_id as string, turnId, {
        status: "failed",
        reason,
      });
    }
  }

  /** Claims for a turn token, if its turn is still running and it is not expired. */
  async lookupToken(token: string): Promise<TurnTokenClaims | undefined> {
    const row = await one(
      this.deps.db,
      `SELECT tt.* FROM turn_tokens tt JOIN turns t ON t.id = tt.turn_id
       WHERE tt.token_hash = $1 AND tt.revoked_at IS NULL AND tt.expires_at > $2
         AND t.status = 'running'`,
      [sha256(token), this.deps.now()],
    );
    if (!row) return undefined;
    return {
      turnId: row.turn_id as string,
      threadId: row.thread_id as string,
      senderUserId: row.sender_user_id as string,
      expiresAt: iso(row.expires_at) as string,
    };
  }

  /** Deletes a thread's husk and ends its turns. */
  async deleteThread(threadId: string): Promise<void> {
    const queued = await this.deps.db.query<{ id: string }>(
      `UPDATE turns SET status = 'cancelled', ended_at = $2
       WHERE thread_id = $1 AND status = 'queued' RETURNING id`,
      [threadId, this.deps.now()],
    );
    for (const { id } of queued) {
      await this.publishEnded(threadId, id, { status: "cancelled" });
    }
    // The running turn ends now, even if its host is away.
    const running = await this.deps.db.query<{ id: string }>(
      "SELECT id FROM turns WHERE thread_id = $1 AND status = 'running'",
      [threadId],
    );
    for (const { id } of running) {
      await this.end(threadId, id, {
        status: "failed",
        reason: THREAD_DELETED_REASON,
      });
    }
    // Without keepBackup, so the host removes the husk and its backup. A
    // husk that a lifecycle delete removed may still have a backup.
    const husks = await this.deps.db.query<{ id: string; host_id: string }>(
      `SELECT id, coalesce(backup_host_id, host_id) AS host_id FROM husks
       WHERE thread_id = $1 AND coalesce(backup_host_id, host_id) IS NOT NULL
         AND (state NOT IN ('deleted', 'failed') OR backup_host_id IS NOT NULL)`,
      [threadId],
    );
    for (const husk of husks) {
      this.channels.get(husk.id)?.channel.close("thread deleted");
      void this.deps.hub.jobs
        .run(husk.host_id, `delete:${husk.id}`, {
          kind: "delete",
          huskId: husk.id,
        })
        .then((result) =>
          result.ok
            ? this.huskState(husk.host_id, {
                type: "husk.state",
                huskId: husk.id,
                state: "deleted",
                at: this.deps.now().toISOString(),
              })
            : undefined,
        )
        .catch((error) =>
          this.deps.log.error("husk delete failed", { huskId: husk.id, error }),
        );
    }
  }

  /**
   * Records a husk's state. A deleted husk fails its running turn. A report
   * from a host that does not own the husk changes nothing.
   */
  async huskState(hostId: string, report: HuskStateReport): Promise<void> {
    const row = await one(
      this.deps.db,
      `UPDATE husks SET state = $2, reason = $3, updated_at = $4
       WHERE id = $1 AND host_id = $5 AND state <> 'deleted' RETURNING thread_id`,
      [
        report.huskId,
        report.state,
        report.reason ?? null,
        this.deps.now(),
        hostId,
      ],
    );
    if (!row) return;
    const threadId = row.thread_id as string;
    // A husk that is gone, failed, or stopped has no running turn. A
    // stopped husk's runner reports the same outcome when it restarts.
    const reason =
      report.state === "deleted"
        ? HUSK_DELETED_REASON
        : report.state === "failed"
          ? `The husk failed: ${report.reason ?? "no reason given"}`
          : report.state === "stopped"
            ? RUNNER_RESTARTED_REASON
            : undefined;
    if (reason) {
      if (report.state !== "stopped") {
        this.channels.get(report.huskId)?.channel.close(`husk ${report.state}`);
        this.channels.delete(report.huskId);
      }
      const running = await this.deps.db.query<{ id: string }>(
        "SELECT id FROM turns WHERE husk_id = $1 AND status = 'running'",
        [report.huskId],
      );
      for (const { id } of running) {
        await this.end(threadId, id, { status: "failed", reason });
      }
    }
    this.onThreadChanged?.(threadId);
    this.kick(threadId);
    // A husk that paused, stopped, failed, or went away may free room.
    if (report.state !== "running" && report.state !== "creating") {
      this.kickWaiting();
    }
  }

  /** A host reported its capacity: start the turns that wait for room. */
  capacityReported(hostId: string): void {
    this.husks.capacityReported(hostId);
    this.kickWaiting();
  }

  /** Kicks each thread whose next turn waits for room, oldest first. */
  kickWaiting(): void {
    void this.deps.db
      .query<{ thread_id: string }>(
        `SELECT thread_id FROM turns WHERE status = 'queued' AND waiting = 'room'
         GROUP BY thread_id ORDER BY min(queued_at)`,
      )
      .then((rows) => {
        for (const { thread_id } of rows) this.kick(thread_id);
      })
      .catch((error) =>
        this.deps.log.error("waiting turns not started", { error }),
      );
  }

  /** After a host registers: reopen its channels and start waiting turns. */
  async hostRegistered(_hostId: string): Promise<void> {
    const threads = await this.deps.db.query<{ thread_id: string }>(
      "SELECT DISTINCT thread_id FROM turns WHERE status IN ('queued', 'running')",
    );
    for (const { thread_id } of threads) this.kick(thread_id);
  }

  /** Answers `token.request` from a husk's helpers. */
  async token(
    hostId: string,
    request: TokenRequest,
  ): Promise<TokenResponse["response"]> {
    const refuse = (
      code: "no-active-turn" | "repo-not-allowed" | "unavailable",
      message: string,
    ): TokenResponse["response"] => ({ ok: false, error: { code, message } });
    const husk = await one(
      this.deps.db,
      `SELECT h.thread_id, h.state, h.host_id, t.creator_user_id, p.repo, p.github_identity, p.installation_id
       FROM husks h JOIN threads t ON t.id = h.thread_id JOIN projects p ON p.id = t.project_id
       WHERE h.id = $1 AND h.state <> 'deleted'`,
      [request.huskId],
    );
    if (!husk) return refuse("no-active-turn", "This husk has no thread.");
    // A host gets tokens only for its own husks. The hub checks this too; the
    // answer is the hub's, so a host cannot learn where other husks run.
    if (husk.host_id !== hostId) {
      this.deps.log.warn("token refused: the husk is on another host", {
        hostId,
        huskId: request.huskId,
      });
      return refuse("no-active-turn", "This host has no such husk.");
    }
    if (request.request.kind === "turn") {
      const row = await one(
        this.deps.db,
        `SELECT tt.turn_id, tt.token_sealed, tt.expires_at
         FROM turn_tokens tt JOIN turns t ON t.id = tt.turn_id
         WHERE t.husk_id = $1 AND t.status = 'running'
           AND tt.revoked_at IS NULL AND tt.expires_at > $2`,
        [request.huskId, this.deps.now()],
      );
      if (!row?.token_sealed) {
        return refuse("no-active-turn", "No turn is running in this husk.");
      }
      return {
        ok: true,
        kind: "turn",
        token: await this.deps.box.open(
          row.token_sealed as string,
          `turn:${row.turn_id}`,
        ),
        expiresAt: iso(row.expires_at) as string,
      };
    }
    const { repo, permission } = request.request;
    // GitHub tokens, like turn tokens, are served only while a turn runs.
    // One exception: a spawn clones the repo before its turn runs. So a
    // creating husk whose thread has a queued turn gets a read token, and the
    // repo check below keeps it to the project's repo.
    const running = await one(
      this.deps.db,
      "SELECT 1 FROM turns WHERE husk_id = $1 AND status = 'running'",
      [request.huskId],
    );
    const cloning =
      !running &&
      permission === "read" &&
      husk.state === "creating" &&
      (await one(
        this.deps.db,
        "SELECT 1 FROM turns WHERE thread_id = $1 AND status = 'queued'",
        [husk.thread_id],
      ));
    if (!running && !cloning) {
      return refuse("no-active-turn", "No turn is running in this husk.");
    }
    if (repo.toLowerCase() !== (husk.repo as string).toLowerCase()) {
      return refuse(
        "repo-not-allowed",
        `This husk may only use ${husk.repo}, not ${repo}.`,
      );
    }
    const github = this.deps.github;
    if (!github) return refuse("unavailable", "No GitHub App is configured.");
    const fallbackExpiry = new Date(this.deps.now().getTime() + 60 * 60 * 1000);
    if (husk.github_identity === "bot") {
      if (!husk.installation_id) {
        return refuse("unavailable", "The project has no app installation.");
      }
      const minted = await github.installationToken(
        Number(husk.installation_id),
        husk.repo as string,
        permission,
      );
      return {
        ok: true,
        kind: "github",
        token: minted.token,
        expiresAt: minted.expiresAt.toISOString(),
        identity: { kind: "bot", login: github.botLogin },
      };
    }
    const creator = await this.deps.githubConnections.token(
      husk.creator_user_id as string,
    );
    if (!creator) {
      return refuse(
        "unavailable",
        "The thread's creator has no GitHub connection.",
      );
    }
    // Never the creator's full user token: narrow it to this repo and permission.
    const scoped = await github.scopeUserToken(
      creator.token,
      husk.repo as string,
      permission,
    );
    const expiresAt = scoped.expiresAt ?? creator.expiresAt ?? fallbackExpiry;
    return {
      ok: true,
      kind: "github",
      token: scoped.token,
      expiresAt: expiresAt.toISOString(),
      identity: { kind: "creator", login: creator.login },
    };
  }

  /** Wipes and revokes turn tokens that have expired. */
  async sweepExpiredTokens(): Promise<number> {
    const rows = await this.deps.db.query(
      `UPDATE turn_tokens SET token_sealed = NULL, revoked_at = coalesce(revoked_at, $1)
       WHERE expires_at <= $1 AND (token_sealed IS NOT NULL OR revoked_at IS NULL)
       RETURNING turn_id`,
      [this.deps.now()],
    );
    return rows.length;
  }

  /** Runs sweepExpiredTokens every `intervalMs` until close(). */
  startSweeper(intervalMs = 10 * 60 * 1000): void {
    const timer = setInterval(() => {
      void this.sweepExpiredTokens().catch((error) =>
        this.deps.log.error("token sweep failed", { error }),
      );
    }, intervalMs);
    this.intervals.add(timer);
  }

  /** Stops timers, as at shutdown or the end of a test. */
  close(): void {
    this.husks.close();
    for (const timer of this.intervals) clearInterval(timer);
    this.intervals.clear();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /** Waits until every queued pump of every thread has run. For tests. */
  async idle(): Promise<void> {
    let before: Promise<void>[];
    do {
      before = [...this.locks.values()];
      await Promise.all(before);
      await Promise.all([...this.channels.values()].map((c) => c.queue));
    } while ([...this.locks.values()].some((lock) => !before.includes(lock)));
  }

  /** Runs `pump` for a thread after any pump already running for it. */
  kick(threadId: string): void {
    void this.withThread(threadId, () => this.pump(threadId)).catch((error) =>
      this.deps.log.error("thread pump failed", { threadId, error }),
    );
  }

  /** Runs `fn` after every pump and husk action already queued for the thread. */
  private withThread<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    return chain(this.locks, threadId, fn);
  }

  /**
   * Takes a cap slot for the sender's turn, or records that the turn waits
   * for `cap`. A sender's turns take slots in the order they were queued.
   */
  private async takeSlot(turn: Row): Promise<boolean> {
    const sender = turn.sender_user_id as string;
    return chain(this.senderLocks, sender, async () => {
      const row = await one(
        this.deps.db,
        `SELECT u.max_concurrent_turns,
           (SELECT count(*) FROM turns WHERE sender_user_id = u.id AND status = 'running')::int AS running
         FROM users u WHERE u.id = $1`,
        [sender],
      );
      const cap = Number(
        row?.max_concurrent_turns ?? this.deps.settings.maxConcurrentTurns,
      );
      const used = Number(row?.running ?? 0) + (this.starting.get(sender) ?? 0);
      // An older turn of this sender that waits for the cap goes first.
      const older = await one(
        this.deps.db,
        `SELECT thread_id FROM turns
         WHERE sender_user_id = $1 AND status = 'queued' AND waiting = 'cap'
           AND thread_id <> $2 AND (queued_at, id) < ($3, $4)
         ORDER BY queued_at, id LIMIT 1`,
        [sender, turn.thread_id, turn.queued_at, turn.id],
      );
      if (used >= cap || older) {
        await this.setWaiting(turn.id as string, "cap");
        if (older && used < cap) this.kick(older.thread_id as string);
        return false;
      }
      this.starting.set(sender, (this.starting.get(sender) ?? 0) + 1);
      return true;
    });
  }

  private releaseSlot(sender: string): void {
    const left = (this.starting.get(sender) ?? 1) - 1;
    if (left > 0) this.starting.set(sender, left);
    else this.starting.delete(sender);
  }

  /** Records why a queued turn waits, and tells browsers if it changed. */
  private async setWaiting(
    turnId: string,
    waiting: TurnWaiting | null,
  ): Promise<void> {
    const rows = await this.deps.db.query(
      `UPDATE turns SET waiting = $2 WHERE id = $1 AND status = 'queued'
         AND waiting IS DISTINCT FROM $2 RETURNING id`,
      [turnId, waiting],
    );
    if (rows.length === 1) await this.publishTurn(turnId);
  }

  /** An admin changed a sender's cap: start the turns that may now run. */
  capChanged(sender: string): void {
    void this.deps.db
      .query<{ thread_id: string }>(
        `SELECT thread_id FROM turns
         WHERE sender_user_id = $1 AND status = 'queued' AND waiting = 'cap'
         GROUP BY thread_id ORDER BY min(queued_at)`,
        [sender],
      )
      .then((rows) => {
        for (const { thread_id } of rows) this.kick(thread_id);
      })
      .catch((error) => this.deps.log.error("cap kick failed", { error }));
  }

  /** A sender's turn ended: start the sender's oldest turn that waits for the cap. */
  private async kickSender(sender: string): Promise<void> {
    const next = await one(
      this.deps.db,
      `SELECT thread_id FROM turns
       WHERE sender_user_id = $1 AND status = 'queued' AND waiting = 'cap'
       ORDER BY queued_at, id LIMIT 1`,
      [sender],
    );
    if (next) this.kick(next.thread_id as string);
  }

  private async pump(threadId: string): Promise<void> {
    const thread = await one(
      this.deps.db,
      `SELECT t.*, p.repo, p.base_branch, p.husk_size, p.github_identity
       FROM threads t JOIN projects p ON p.id = t.project_id
       WHERE t.id = $1 AND t.deleted_at IS NULL`,
      [threadId],
    );
    if (!thread) return;
    const running = await one(
      this.deps.db,
      `SELECT t.*, m.text, h.host_id, h.state AS husk_state FROM turns t
       JOIN messages m ON m.turn_id = t.id LEFT JOIN husks h ON h.id = t.husk_id
       WHERE t.thread_id = $1 AND t.status = 'running'`,
      [threadId],
    );
    if (running) {
      // A turn whose channel closed: reopen it, and resend turn.start. The
      // runner answers a turn it has seen with its turn.ended, or nothing.
      const huskId = running.husk_id as string;
      const hostId = running.host_id as string;
      if (
        !this.channels.has(huskId) &&
        running.husk_state === "running" &&
        this.deps.hub.isConnected(hostId)
      ) {
        this.openChannel(hostId, huskId, threadId);
        this.sendStart(huskId, thread, running);
      }
      return;
    }
    const next = await one(
      this.deps.db,
      `SELECT t.*, m.text FROM turns t JOIN messages m ON m.turn_id = t.id
       WHERE t.thread_id = $1 AND t.status = 'queued'
       ORDER BY t.queued_at, t.id LIMIT 1`,
      [threadId],
    );
    if (!next) return;
    const sender = next.sender_user_id as string;
    // The cap comes before a spawn or a wake, so a turn over it holds no room.
    if (!(await this.takeSlot(next))) return;
    try {
      await this.startTurn(thread, next);
    } finally {
      this.releaseSlot(sender);
    }
    // The slot is free again if the turn failed or waits for room.
    await this.kickSender(sender);
  }

  /** Puts the thread's husk on a host and starts the turn in it. */
  private async startTurn(thread: Row, next: Row): Promise<void> {
    const threadId = thread.id as string;
    const turnId = next.id as string;
    const husk = await this.ensureHusk(thread, turnId);
    if (!husk) return;
    const token = generateTurnToken();
    const expiresAt = new Date(this.deps.now().getTime() + TURN_TOKEN_TTL_MS);
    const started = await this.deps.db.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE turns SET status = 'running', husk_id = $2, waiting = NULL
         WHERE id = $1 AND status = 'queued' RETURNING id`,
        [turnId, husk.id],
      );
      if (updated.length !== 1) return false;
      await tx.query(
        `INSERT INTO turn_tokens (token_hash, turn_id, thread_id, sender_user_id, expires_at, token_sealed)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          sha256(token),
          turnId,
          threadId,
          next.sender_user_id,
          expiresAt,
          await this.deps.box.seal(token, `turn:${turnId}`),
        ],
      );
      return true;
    });
    if (!started) {
      this.kick(threadId);
      return;
    }
    if (!this.channels.has(husk.id)) {
      this.openChannel(husk.hostId, husk.id, threadId);
    }
    this.sendStart(husk.id, thread, next);
    await this.husks.worked(threadId);
    await this.publishTurn(turnId);
    this.onThreadChanged?.(threadId);
  }

  /**
   * Makes sure the thread has a running husk. Returns undefined if the turn
   * must wait for room, or failed. A turn that waits for room records it.
   */
  private async ensureHusk(
    thread: Row,
    turnId: string,
  ): Promise<{ id: string; hostId: string } | undefined> {
    const threadId = thread.id as string;
    const husk = await one(
      this.deps.db,
      `SELECT * FROM husks WHERE thread_id = $1 AND state NOT IN ('deleted', 'failed')
       ORDER BY created_at DESC LIMIT 1`,
      [threadId],
    );
    const fail = async (reason: string) => {
      const done = await this.deps.db.query(
        `UPDATE turns SET status = 'failed', reason = $2, ended_at = $3
         WHERE id = $1 AND status = 'queued' RETURNING id`,
        [turnId, reason, this.deps.now()],
      );
      if (done.length === 1) {
        await this.publishEnded(threadId, turnId, { status: "failed", reason });
      }
      this.kick(threadId);
      return undefined;
    };
    const waitForRoom = async () => {
      this.deps.log.info("no host has room; the turn waits", { threadId });
      await this.setWaiting(turnId, "room");
      return undefined;
    };
    if (husk?.state === "running" && husk.host_id) {
      return { id: husk.id as string, hostId: husk.host_id as string };
    }
    if (husk && (husk.state === "paused" || husk.state === "stopped")) {
      const hostId = husk.host_id as string;
      const outcome = await this.husks.wake(
        husk.id as string,
        hostId,
        threadId,
        turnId,
      );
      if (outcome === "no-room") return waitForRoom();
      if (outcome === "timeout") return fail(HOST_TIMEOUT_REASON);
      if (outcome !== "running") {
        return fail(`The husk did not wake: ${outcome.error}`);
      }
      return { id: husk.id as string, hostId };
    }
    // An earlier husk of the thread had the Claude Code session files. The
    // newest backup of the thread goes into the new husk. A failed husk
    // between them does not hide it.
    const earlier = await one(
      this.deps.db,
      "SELECT 1 FROM husks WHERE thread_id = $1 AND id <> $2 LIMIT 1",
      [threadId, husk?.id ?? ""],
    );
    const previous = await one(
      this.deps.db,
      `SELECT id, backup_host_id FROM husks
       WHERE thread_id = $1 AND id <> $2 AND backup_host_id IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [threadId, husk?.id ?? ""],
    );
    const size = thread.husk_size as HuskSize;
    let huskId = husk?.id as string | undefined;
    let hostId = husk?.host_id as string | undefined;
    if (!huskId || !hostId) {
      hostId = this.deps.hub.place(
        { size, gpus: 0 },
        (previous?.backup_host_id as string | null) ?? undefined,
      );
      if (!hostId) {
        await this.husks.evict(this.deps.hub.connectedHostIds(), threadId);
        return waitForRoom();
      }
      huskId = crypto.randomUUID();
      await this.deps.db.query(
        `INSERT INTO husks (id, thread_id, host_id, state, last_work_at, last_interaction_at)
         VALUES ($1, $2, $3, 'creating', $4, $4)`,
        [huskId, threadId, hostId, this.deps.now()],
      );
      this.onThreadChanged?.(threadId);
    }
    const restoreFrom =
      previous && previous.backup_host_id === hostId
        ? (previous.id as string)
        : undefined;
    const project: Project = {
      id: thread.project_id as string,
      repo: thread.repo as string,
      baseBranch: thread.base_branch as string,
      huskSize: size,
      githubIdentity: thread.github_identity as Project["githubIdentity"],
    };
    const choice = await this.deps.templates.choose(project.id, hostId);
    if (choice === "wait") {
      await this.setWaiting(turnId, "template");
      return undefined;
    }
    // The same job ID on a retry, so the host spawns the husk once.
    const result = await runJob(
      this.deps.hub,
      this.deps.jobTimeoutMs,
      hostId,
      `spawn:${huskId}`,
      {
        kind: "spawn",
        huskId,
        project,
        template: choice.template,
        size,
        gpus: 0,
        ...(restoreFrom ? { restoreFrom } : {}),
      },
    );
    // The spawn may still finish; the next turn joins the same job ID.
    if (result === "timeout") return fail(HOST_TIMEOUT_REASON);
    if (
      !result.ok &&
      result.error.code === "no-template" &&
      choice.templateId !== null
    ) {
      // The host has no such template. The husk was never made, so the next
      // spawn gets a new husk ID and the template that the new build makes.
      await this.deps.db.query("DELETE FROM husks WHERE id = $1", [huskId]);
      this.onThreadChanged?.(threadId);
      await this.deps.templates.missing(choice.templateId);
      await this.setWaiting(turnId, "template");
      return undefined;
    }
    if (!result.ok) {
      if (result.error.code === "no-capacity") {
        // The host had no room after all. Forget this husk and make room.
        await this.deps.db.query(
          "DELETE FROM husks WHERE id = $1 AND state = 'creating'",
          [huskId],
        );
        this.onThreadChanged?.(threadId);
        await this.husks.evict([hostId], threadId);
        return waitForRoom();
      }
      await this.deps.db.query(
        "UPDATE husks SET state = 'failed', reason = $2 WHERE id = $1",
        [huskId, result.error.message],
      );
      this.onThreadChanged?.(threadId);
      return fail(`The husk did not start: ${result.error.message}`);
    }
    if (earlier) {
      const restored =
        result.output.kind === "spawn" &&
        restoreFrom !== undefined &&
        result.output.restored;
      // The backup is gone from its host after a restore attempt there. A
      // backup on another host stays recorded, so a thread delete removes it.
      if (restoreFrom) {
        await this.deps.db.query(
          "UPDATE husks SET backup_host_id = NULL WHERE id = $1",
          [restoreFrom],
        );
      }
      await this.deps.db.query("UPDATE husks SET restored = $2 WHERE id = $1", [
        huskId,
        restored,
      ]);
      // Without the backup, the new husk has no Claude Code session files.
      if (!restored) {
        await this.deps.db.query(
          "UPDATE threads SET claude_session_id = NULL WHERE id = $1",
          [threadId],
        );
        thread.claude_session_id = null;
      }
    }
    await this.setHuskState(huskId, "running");
    return { id: huskId, hostId };
  }

  private async setHuskState(huskId: string, state: string): Promise<void> {
    const row = await one(
      this.deps.db,
      `UPDATE husks SET state = $2, updated_at = $3
       WHERE id = $1 AND state NOT IN ('deleted', $2) RETURNING thread_id`,
      [huskId, state, this.deps.now()],
    );
    if (row) this.onThreadChanged?.(row.thread_id as string);
  }

  private openChannel(hostId: string, huskId: string, threadId: string): void {
    const channel = this.deps.hub.openAgentEvents(hostId, huskId);
    const entry: AgentChannel = {
      channel,
      huskId,
      threadId,
      queue: Promise.resolve(),
    };
    this.channels.set(huskId, entry);
    const lines = new LineDecoder();
    channel.onData = (data) => {
      for (const line of lines.push(data)) {
        entry.queue = entry.queue
          .then(() => this.receive(entry, line))
          .catch((error) => {
            this.deps.log.warn("agent event refused; closing the channel", {
              huskId,
              error,
            });
            channel.close("invalid agent event");
          });
      }
    };
    channel.onClose = () => {
      if (this.channels.get(huskId) === entry) this.channels.delete(huskId);
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.kick(threadId);
      }, REOPEN_DELAY_MS);
      this.timers.add(timer);
    };
  }

  private sendStart(huskId: string, thread: Row, turn: Row): void {
    this.write(huskId, {
      type: "turn.start",
      threadId: thread.id as string,
      turnId: turn.id as string,
      senderUserId: turn.sender_user_id as string,
      text: turn.text as string,
      resumeSessionId: (thread.claude_session_id as string | null) ?? null,
    });
  }

  /**
   * Asks the runner to stop a turn. If the channel is closed, the runner
   * cannot hear it, so the turn ends here; a later `turn.ended` is acked
   * and ignored.
   */
  private async stop(
    threadId: string,
    huskId: string,
    turnId: string,
    outcome: Extract<TurnOutcome, { status: "failed" | "cancelled" }>,
  ): Promise<void> {
    if (!this.write(huskId, { type: "turn.stop", turnId, outcome })) {
      await this.end(threadId, turnId, outcome);
      this.kick(threadId);
    }
  }

  /** Sends one validated message to the runner. Returns false if the channel is closed. */
  private write(huskId: string, message: AgentRunnerInput): boolean {
    const entry = this.channels.get(huskId);
    if (!entry || entry.channel.closed) return false;
    entry.channel.write(encodeLine(AgentRunnerInputSchema.parse(message)));
    return true;
  }

  /** Handles one line from the runner. Every line passes AgentEventSchema. */
  private async receive(entry: AgentChannel, line: string): Promise<void> {
    const event = AgentEventSchema.parse(JSON.parse(line));
    // A husk may only speak for turns that run on it.
    const turn = await one(
      this.deps.db,
      "SELECT thread_id, status FROM turns WHERE id = $1 AND husk_id = $2",
      [event.turnId, entry.huskId],
    );
    if (!turn) {
      if (event.type === "turn.ended") this.ack(entry, event.turnId);
      return;
    }
    const threadId = turn.thread_id as string;
    switch (event.type) {
      case "turn.started":
        if (turn.status !== "running") return;
        await this.deps.db.query(
          "UPDATE turns SET started_at = coalesce(started_at, $2) WHERE id = $1",
          [event.turnId, this.deps.now()],
        );
        await this.store(threadId, event);
        await this.publishTurn(event.turnId);
        return;
      case "turn.event": {
        if (turn.status !== "running") return;
        const raw = event.event as Record<string, unknown>;
        if (
          raw.type === "system" &&
          raw.subtype === "init" &&
          typeof raw.session_id === "string"
        ) {
          await this.deps.db.query(
            "UPDATE threads SET claude_session_id = $2 WHERE id = $1",
            [threadId, raw.session_id],
          );
        }
        await this.store(threadId, event);
        return;
      }
      case "turn.ended":
        await this.end(threadId, event.turnId, event.outcome);
        // Ack only after the outcome is stored.
        this.ack(entry, event.turnId);
        this.kick(threadId);
        return;
    }
  }

  /** Acks on the channel the outcome came in on. */
  private ack(entry: AgentChannel, turnId: string): void {
    if (entry.channel.closed) return;
    const ack: AgentRunnerInput = { type: "turn.ack", turnId };
    entry.channel.write(encodeLine(AgentRunnerInputSchema.parse(ack)));
  }

  /** Ends a turn with its first outcome, revokes its token, and tells browsers. */
  private async end(
    threadId: string,
    turnId: string,
    outcome: TurnOutcome,
  ): Promise<void> {
    const ended = await this.deps.db.transaction(async (tx) => {
      const rows = await tx.query(
        `UPDATE turns SET status = $2, reason = $3, ended_at = $4
         WHERE id = $1 AND status IN ('queued', 'running') RETURNING id`,
        [
          turnId,
          outcome.status,
          outcome.status === "failed" ? outcome.reason : null,
          this.deps.now(),
        ],
      );
      if (rows.length !== 1) return false;
      await tx.query(
        "UPDATE turn_tokens SET revoked_at = $2, token_sealed = NULL WHERE turn_id = $1",
        [turnId, this.deps.now()],
      );
      return true;
    });
    if (!ended) return;
    await this.husks.worked(threadId);
    await this.store(threadId, { type: "turn.ended", turnId, outcome });
    await this.publishTurn(turnId);
    this.onThreadChanged?.(threadId);
    const turn = await one(
      this.deps.db,
      "SELECT sender_user_id FROM turns WHERE id = $1",
      [turnId],
    );
    if (turn) await this.kickSender(turn.sender_user_id as string);
  }

  private async publishEnded(
    threadId: string,
    turnId: string,
    outcome: TurnOutcome,
  ): Promise<void> {
    await this.store(threadId, { type: "turn.ended", turnId, outcome });
    await this.publishTurn(turnId);
    this.onThreadChanged?.(threadId);
  }

  private async store(threadId: string, event: AgentEvent): Promise<void> {
    const row = await one<{ seq: string | number }>(
      this.deps.db,
      `INSERT INTO turn_events (thread_id, turn_id, event) VALUES ($1, $2, $3::text::jsonb)
       RETURNING seq`,
      [threadId, event.turnId, JSON.stringify(event)],
    );
    this.deps.events.publish(threadId, {
      type: "agent-event",
      seq: Number(row?.seq),
      event,
    });
  }

  /** The model proxy recorded usage for a turn: tell browsers. */
  usageRecorded(turnId: string): void {
    void this.publishTurn(turnId).catch((error) =>
      this.deps.log.error("usage publish failed", { turnId, error }),
    );
  }

  private async publishTurn(turnId: string): Promise<void> {
    const [turn] = await turnViews(this.deps.db, "t.id = $1", [turnId]);
    if (turn) this.deps.events.publish(turn.threadId, { type: "turn", turn });
  }
}
