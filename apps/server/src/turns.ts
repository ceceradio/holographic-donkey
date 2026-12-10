import {
  type AgentEvent,
  AgentEventSchema,
  encodeLine,
  generateTurnToken,
  HUSK_DELETED_REASON,
  type HuskSize,
  type HuskStateReport,
  LineDecoder,
  type Project,
  type StreamChannel,
  type TokenRequest,
  type TokenResponse,
  type TurnOutcome,
  type TurnTokenClaims,
} from "@holographic-donkey/protocol";
import { type SecretBox, sha256 } from "./crypto.ts";
import { type Db, one, type Row } from "./db.ts";
import type { ThreadEvents } from "./events.ts";
import type { GithubApp, GithubConnections } from "./github.ts";
import { HttpError, notFound } from "./http.ts";
import type { HostHub } from "./hub.ts";
import type { Logger } from "./log.ts";

// Turns: one turn per turn ID. A message queues a turn; turns on a thread
// run one at a time. Running a turn puts the thread's husk on a host
// (spawn or wake), mints a turn token, and sends `turn.start` on the husk's
// `agent-events` channel. Agent events are stored, then forwarded to
// browsers; the first `turn.ended` per turn ends it and revokes its token.

export const TURN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
/** How long to wait before reopening a closed agent-events channel. */
const REOPEN_DELAY_MS = 1000;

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
  huskTemplate: string;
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
    createdAt: iso(row.queued_at) as string,
    startedAt: iso(row.started_at),
    endedAt: iso(row.ended_at),
    usage: toUsage(row),
  }));
}

export class Turns {
  private readonly channels = new Map<string, AgentChannel>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Called when a thread's husk or active turn changes. */
  onThreadChanged?: (threadId: string) => void;

  constructor(private readonly d: TurnsDeps) {}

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
    await this.d.db.transaction(async (tx) => {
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
    const [turn] = await turnViews(this.d.db, "t.id = $1", [turnId]);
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
    this.kick(threadId);
    return turn;
  }

  /** Cancels a queued turn at once, or asks the runner to stop a running one. */
  async cancel(threadId: string, turnId: string) {
    const row = await one(
      this.d.db,
      "SELECT * FROM turns WHERE id = $1 AND thread_id = $2",
      [turnId, threadId],
    );
    if (!row) throw notFound();
    if (row.status === "queued") {
      const done = await this.d.db.query(
        `UPDATE turns SET status = 'cancelled', ended_at = $2
         WHERE id = $1 AND status = 'queued' RETURNING id`,
        [turnId, this.d.now()],
      );
      if (done.length === 1) {
        await this.publishEnded(threadId, turnId, { status: "cancelled" });
        this.kick(threadId);
      }
    } else if (row.status === "running") {
      this.stop(row.husk_id as string, turnId, { status: "cancelled" });
    } else {
      throw new HttpError("turn-ended", "This turn has already ended.");
    }
    const [turn] = await turnViews(this.d.db, "t.id = $1", [turnId]);
    return turn;
  }

  /**
   * Fails a running turn whose sender's Anthropic credential was rejected.
   * The model proxy calls this.
   */
  async failForCredential(turnId: string, reason: string): Promise<void> {
    const row = await one(
      this.d.db,
      "SELECT husk_id FROM turns WHERE id = $1 AND status = 'running'",
      [turnId],
    );
    if (row) {
      this.stop(row.husk_id as string, turnId, { status: "failed", reason });
    }
  }

  /** Claims for a turn token, if its turn is still running and it is not expired. */
  async lookupToken(token: string): Promise<TurnTokenClaims | undefined> {
    const row = await one(
      this.d.db,
      `SELECT tt.* FROM turn_tokens tt JOIN turns t ON t.id = tt.turn_id
       WHERE tt.token_hash = $1 AND tt.revoked_at IS NULL AND tt.expires_at > $2
         AND t.status = 'running'`,
      [sha256(token), this.d.now()],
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
    const queued = await this.d.db.query<{ id: string }>(
      `UPDATE turns SET status = 'cancelled', ended_at = $2
       WHERE thread_id = $1 AND status = 'queued' RETURNING id`,
      [threadId, this.d.now()],
    );
    for (const { id } of queued) {
      await this.publishEnded(threadId, id, { status: "cancelled" });
    }
    const husks = await this.d.db.query<{ id: string; host_id: string }>(
      "SELECT id, host_id FROM husks WHERE thread_id = $1 AND state NOT IN ('deleted', 'failed') AND host_id IS NOT NULL",
      [threadId],
    );
    for (const husk of husks) {
      this.channels.get(husk.id)?.channel.close("thread deleted");
      void this.d.hub.jobs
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
                at: this.d.now().toISOString(),
              })
            : undefined,
        )
        .catch((error) =>
          this.d.log.error("husk delete failed", { huskId: husk.id, error }),
        );
    }
  }

  /** Records a husk's state. A deleted husk fails its running turn. */
  async huskState(_hostId: string, report: HuskStateReport): Promise<void> {
    const row = await one(
      this.d.db,
      `UPDATE husks SET state = $2, reason = $3, updated_at = $4
       WHERE id = $1 AND state <> 'deleted' RETURNING thread_id`,
      [report.huskId, report.state, report.reason ?? null, this.d.now()],
    );
    if (!row) return;
    const threadId = row.thread_id as string;
    if (report.state === "deleted") {
      this.channels.get(report.huskId)?.channel.close("husk deleted");
      this.channels.delete(report.huskId);
      const running = await this.d.db.query<{ id: string }>(
        "SELECT id FROM turns WHERE husk_id = $1 AND status = 'running'",
        [report.huskId],
      );
      for (const { id } of running) {
        await this.end(threadId, id, {
          status: "failed",
          reason: HUSK_DELETED_REASON,
        });
      }
    }
    this.onThreadChanged?.(threadId);
    this.kick(threadId);
  }

  /** After a host registers: reopen its channels and start waiting turns. */
  async hostRegistered(_hostId: string): Promise<void> {
    const threads = await this.d.db.query<{ thread_id: string }>(
      "SELECT DISTINCT thread_id FROM turns WHERE status IN ('queued', 'running')",
    );
    for (const { thread_id } of threads) this.kick(thread_id);
  }

  /** Answers `token.request` from a husk's helpers. */
  async token(
    _hostId: string,
    request: TokenRequest,
  ): Promise<TokenResponse["response"]> {
    const refuse = (
      code: "no-active-turn" | "repo-not-allowed" | "unavailable",
      message: string,
    ): TokenResponse["response"] => ({ ok: false, error: { code, message } });
    const husk = await one(
      this.d.db,
      `SELECT h.thread_id, t.creator_user_id, p.repo, p.github_identity, p.installation_id
       FROM husks h JOIN threads t ON t.id = h.thread_id JOIN projects p ON p.id = t.project_id
       WHERE h.id = $1 AND h.state <> 'deleted'`,
      [request.huskId],
    );
    if (!husk) return refuse("no-active-turn", "This husk has no thread.");
    if (request.request.kind === "turn") {
      const row = await one(
        this.d.db,
        `SELECT tt.turn_id, tt.token_sealed, tt.expires_at
         FROM turn_tokens tt JOIN turns t ON t.id = tt.turn_id
         WHERE t.husk_id = $1 AND t.status = 'running'
           AND tt.revoked_at IS NULL AND tt.expires_at > $2`,
        [request.huskId, this.d.now()],
      );
      if (!row?.token_sealed) {
        return refuse("no-active-turn", "No turn is running in this husk.");
      }
      return {
        ok: true,
        kind: "turn",
        token: await this.d.box.open(
          row.token_sealed as string,
          `turn:${row.turn_id}`,
        ),
        expiresAt: iso(row.expires_at) as string,
      };
    }
    const { repo, permission } = request.request;
    if (repo.toLowerCase() !== (husk.repo as string).toLowerCase()) {
      return refuse(
        "repo-not-allowed",
        `This husk may only use ${husk.repo}, not ${repo}.`,
      );
    }
    const github = this.d.github;
    if (!github) return refuse("unavailable", "No GitHub App is configured.");
    const fallbackExpiry = new Date(this.d.now().getTime() + 60 * 60 * 1000);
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
    const creator = await this.d.githubConnections.token(
      husk.creator_user_id as string,
    );
    if (!creator) {
      return refuse(
        "unavailable",
        "The thread's creator has no GitHub connection.",
      );
    }
    return {
      ok: true,
      kind: "github",
      token: creator.token,
      expiresAt: (creator.expiresAt ?? fallbackExpiry).toISOString(),
      identity: { kind: "creator", login: creator.login },
    };
  }

  /** Stops timers, as at shutdown or the end of a test. */
  close(): void {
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
    const previous = this.locks.get(threadId) ?? Promise.resolve();
    const next = previous
      .then(() => this.pump(threadId))
      .catch((error) =>
        this.d.log.error("thread pump failed", { threadId, error }),
      );
    this.locks.set(threadId, next);
    void next.then(() => {
      if (this.locks.get(threadId) === next) this.locks.delete(threadId);
    });
  }

  private async pump(threadId: string): Promise<void> {
    const thread = await one(
      this.d.db,
      `SELECT t.*, p.repo, p.base_branch, p.husk_size, p.github_identity
       FROM threads t JOIN projects p ON p.id = t.project_id
       WHERE t.id = $1 AND t.deleted_at IS NULL`,
      [threadId],
    );
    if (!thread) return;
    const running = await one(
      this.d.db,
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
        this.d.hub.isConnected(hostId)
      ) {
        this.openChannel(hostId, huskId, threadId);
        this.sendStart(huskId, thread, running);
      }
      return;
    }
    const next = await one(
      this.d.db,
      `SELECT t.*, m.text FROM turns t JOIN messages m ON m.turn_id = t.id
       WHERE t.thread_id = $1 AND t.status = 'queued'
       ORDER BY t.queued_at, t.id LIMIT 1`,
      [threadId],
    );
    if (!next) return;
    const turnId = next.id as string;
    const husk = await this.ensureHusk(thread, turnId);
    if (!husk) return;
    const token = generateTurnToken();
    const expiresAt = new Date(this.d.now().getTime() + TURN_TOKEN_TTL_MS);
    const started = await this.d.db.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE turns SET status = 'running', husk_id = $2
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
          await this.d.box.seal(token, `turn:${turnId}`),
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
    await this.publishTurn(turnId);
    this.onThreadChanged?.(threadId);
  }

  /** Makes sure the thread has a running husk. Returns undefined if the turn must wait or failed. */
  private async ensureHusk(
    thread: Row,
    turnId: string,
  ): Promise<{ id: string; hostId: string } | undefined> {
    const threadId = thread.id as string;
    const husk = await one(
      this.d.db,
      `SELECT * FROM husks WHERE thread_id = $1 AND state NOT IN ('deleted', 'failed')
       ORDER BY created_at DESC LIMIT 1`,
      [threadId],
    );
    const fail = async (reason: string) => {
      const done = await this.d.db.query(
        `UPDATE turns SET status = 'failed', reason = $2, ended_at = $3
         WHERE id = $1 AND status = 'queued' RETURNING id`,
        [turnId, reason, this.d.now()],
      );
      if (done.length === 1) {
        await this.publishEnded(threadId, turnId, { status: "failed", reason });
      }
      this.kick(threadId);
      return undefined;
    };
    if (husk?.state === "running" && husk.host_id) {
      return { id: husk.id as string, hostId: husk.host_id as string };
    }
    if (husk && (husk.state === "paused" || husk.state === "stopped")) {
      const hostId = husk.host_id as string;
      const result = await this.d.hub.jobs.run(
        hostId,
        `wake:${husk.id}:${turnId}`,
        { kind: "wake", huskId: husk.id as string },
      );
      if (!result.ok)
        return fail(`The husk did not wake: ${result.error.message}`);
      await this.setHuskState(husk.id as string, "running");
      return { id: husk.id as string, hostId };
    }
    let huskId = husk?.id as string | undefined;
    let hostId = husk?.host_id as string | undefined;
    if (!huskId || !hostId) {
      const size = thread.husk_size as HuskSize;
      hostId = this.d.hub.place({ size, gpus: 0 });
      if (!hostId) {
        this.d.log.info("no host has room; the turn waits", { threadId });
        return undefined;
      }
      huskId = crypto.randomUUID();
      await this.d.db.query(
        "INSERT INTO husks (id, thread_id, host_id, state) VALUES ($1, $2, $3, 'creating')",
        [huskId, threadId, hostId],
      );
      this.onThreadChanged?.(threadId);
    }
    const project: Project = {
      id: thread.project_id as string,
      repo: thread.repo as string,
      baseBranch: thread.base_branch as string,
      huskSize: thread.husk_size as HuskSize,
      githubIdentity: thread.github_identity as Project["githubIdentity"],
    };
    // The same job ID on a retry, so the host spawns the husk once.
    const result = await this.d.hub.jobs.run(hostId, `spawn:${huskId}`, {
      kind: "spawn",
      huskId,
      project,
      template: this.d.huskTemplate,
      size: project.huskSize,
      gpus: 0,
    });
    if (!result.ok) {
      await this.d.db.query(
        "UPDATE husks SET state = 'failed', reason = $2 WHERE id = $1",
        [huskId, result.error.message],
      );
      this.onThreadChanged?.(threadId);
      return fail(`The husk did not start: ${result.error.message}`);
    }
    await this.setHuskState(huskId, "running");
    return { id: huskId, hostId };
  }

  private async setHuskState(huskId: string, state: string): Promise<void> {
    const row = await one(
      this.d.db,
      `UPDATE husks SET state = $2, updated_at = $3
       WHERE id = $1 AND state NOT IN ('deleted', $2) RETURNING thread_id`,
      [huskId, state, this.d.now()],
    );
    if (row) this.onThreadChanged?.(row.thread_id as string);
  }

  private openChannel(hostId: string, huskId: string, threadId: string): void {
    const channel = this.d.hub.openAgentEvents(hostId, huskId);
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
            this.d.log.warn("agent event refused; closing the channel", {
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

  private stop(
    huskId: string,
    turnId: string,
    outcome: Extract<TurnOutcome, { status: "failed" | "cancelled" }>,
  ): void {
    this.write(huskId, { type: "turn.stop", turnId, outcome });
  }

  private write(huskId: string, message: unknown): void {
    const entry = this.channels.get(huskId);
    if (entry && !entry.channel.closed) {
      entry.channel.write(encodeLine(message));
    }
  }

  /** Handles one line from the runner. Every line passes AgentEventSchema. */
  private async receive(entry: AgentChannel, line: string): Promise<void> {
    const event = AgentEventSchema.parse(JSON.parse(line));
    // A husk may only speak for turns that run on it.
    const turn = await one(
      this.d.db,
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
        await this.d.db.query(
          "UPDATE turns SET started_at = coalesce(started_at, $2) WHERE id = $1",
          [event.turnId, this.d.now()],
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
          await this.d.db.query(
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

  private ack(entry: AgentChannel, turnId: string): void {
    if (!entry.channel.closed) {
      entry.channel.write(encodeLine({ type: "turn.ack", turnId }));
    }
  }

  /** Ends a turn with its first outcome, revokes its token, and tells browsers. */
  private async end(
    threadId: string,
    turnId: string,
    outcome: TurnOutcome,
  ): Promise<void> {
    const ended = await this.d.db.transaction(async (tx) => {
      const rows = await tx.query(
        `UPDATE turns SET status = $2, reason = $3, ended_at = $4
         WHERE id = $1 AND status IN ('queued', 'running') RETURNING id`,
        [
          turnId,
          outcome.status,
          outcome.status === "failed" ? outcome.reason : null,
          this.d.now(),
        ],
      );
      if (rows.length !== 1) return false;
      await tx.query(
        "UPDATE turn_tokens SET revoked_at = $2, token_sealed = NULL WHERE turn_id = $1",
        [turnId, this.d.now()],
      );
      return true;
    });
    if (!ended) return;
    await this.store(threadId, { type: "turn.ended", turnId, outcome });
    await this.publishTurn(turnId);
    this.onThreadChanged?.(threadId);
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
      this.d.db,
      `INSERT INTO turn_events (thread_id, turn_id, event) VALUES ($1, $2, $3::text::jsonb)
       RETURNING seq`,
      [threadId, event.turnId, JSON.stringify(event)],
    );
    this.d.events.publish(threadId, {
      type: "agent-event",
      seq: Number(row?.seq),
      event,
    });
  }

  private async publishTurn(turnId: string): Promise<void> {
    const [turn] = await turnViews(this.d.db, "t.id = $1", [turnId]);
    if (turn) this.d.events.publish(turn.threadId, { type: "turn", turn });
  }
}
