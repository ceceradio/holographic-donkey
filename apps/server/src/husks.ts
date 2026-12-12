import type {
  HuskStateReport,
  Job,
  JobResult,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import { type Db, one, type Row } from "./db.ts";
import type { ThreadEvents } from "./events.ts";
import type { HostHub } from "./hub.ts";
import type { Logger } from "./log.ts";

// The husk lifecycle. Each husk has two use times: the last agent work (a
// turn on its thread ended) and the last interaction (a message, an open
// thread stream, the terminal, or a portal). The sweeper pauses, stops, and
// deletes idle husks on timers, and eviction stops or deletes idle husks
// when a spawn or a wake needs room. Neither touches a husk whose thread has
// a queued or running turn. Each action runs under the thread's lock, so it
// never runs at the same time as the thread's turn pump.

const JOB_TIMEOUT_MS = 10 * 60 * 1000;
/** An eviction that got no `capacity` report in this time stops blocking the next one. */
const EVICTION_SETTLE_MS = 60 * 1000;

export type LifecycleAction = "pause" | "stop" | "delete";

export interface HusksDeps {
  db: Db;
  hub: HostHub;
  events: ThreadEvents;
  log: Logger;
  settings: LifecycleSettings;
  /** How long to wait for a job result. Default 10 minutes. */
  jobTimeoutMs?: number;
  now: () => Date;
  /** Runs `fn` after every pump and action already queued for the thread. */
  lock<T>(threadId: string, fn: () => Promise<T>): Promise<T>;
  /** Records a husk state, as a host's `husk.state` report does. */
  huskState(hostId: string, report: HuskStateReport): Promise<void>;
  /** Room may have come back: start the turns that wait for it. */
  onRoom(): void;
  onThreadChanged(threadId: string): void;
}

/** What a wake did: the husk runs, it waits for room, or it failed. */
export type WakeOutcome = "running" | "no-room" | "timeout" | { error: string };

/** Runs a job, or gives up waiting after `timeoutMs`. The job stays queued. */
export async function runJob(
  hub: HostHub,
  timeoutMs: number | undefined,
  hostId: string,
  jobId: string,
  job: Job,
): Promise<JobResult | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs ?? JOB_TIMEOUT_MS);
  });
  try {
    return await Promise.race([hub.jobs.run(hostId, jobId, job), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const ms = (value: unknown) => new Date(value as string).getTime();

/** The later of a husk's two use times. */
export const lastUsed = (husk: Row) =>
  Math.max(ms(husk.last_work_at), ms(husk.last_interaction_at));

/** A husk with no queued or running turn on its thread. */
const IDLE = `NOT EXISTS (SELECT 1 FROM turns q WHERE q.thread_id = h.thread_id AND q.status IN ('queued', 'running'))`;

/** The thread's newest husk that is not deleted or failed. */
const CURRENT = `SELECT id FROM husks WHERE thread_id = $1 AND state NOT IN ('deleted', 'failed') ORDER BY created_at DESC LIMIT 1`;

export class Husks {
  /**
   * Hosts with an eviction in flight, or done but not yet shown in a
   * `capacity` report. A turn waits for it, and does not start a second one.
   */
  private readonly evicting = new Map<string, { since: number }>();
  /** How many `capacity` reports each host sent. */
  private readonly reports = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: HusksDeps) {}

  /**
   * Records an interaction with the thread's husk, such as a message, a
   * terminal keystroke, or a portal request. It wakes nothing.
   */
  async touch(threadId: string): Promise<void> {
    await this.deps.db.query(
      `UPDATE husks SET last_interaction_at = $2 WHERE id = (${CURRENT})`,
      [threadId, this.deps.now()],
    );
  }

  /** Records agent work on the thread's husk, as when a turn starts or ends. */
  async worked(threadId: string): Promise<void> {
    await this.deps.db.query(
      `UPDATE husks SET last_work_at = $2 WHERE id = (${CURRENT})`,
      [threadId, this.deps.now()],
    );
  }

  /**
   * Touches the thread's husk and wakes it if it is paused or stopped, as
   * the terminal and portals need. Returns the running husk, or undefined if
   * the thread has no husk that can run now: none, a deleted or failed one,
   * or one that waits for room on its host.
   */
  async ensureAwake(
    threadId: string,
  ): Promise<{ huskId: string; hostId: string } | undefined> {
    await this.touch(threadId);
    return this.deps.lock(threadId, async () => {
      const husk = await one(
        this.deps.db,
        `SELECT h.* FROM husks h JOIN threads t ON t.id = h.thread_id
         WHERE h.id = (${CURRENT}) AND t.deleted_at IS NULL`,
        [threadId],
      );
      if (!husk?.host_id) return undefined;
      const target = {
        huskId: husk.id as string,
        hostId: husk.host_id as string,
      };
      if (husk.state === "running") return target;
      if (husk.state !== "paused" && husk.state !== "stopped") return undefined;
      const outcome = await this.wake(target.huskId, target.hostId, threadId);
      return outcome === "running" ? target : undefined;
    });
  }

  /**
   * Wakes a paused or stopped husk. Call it under the thread's lock. A wake
   * that fails with `no-capacity` starts an eviction on the husk's host.
   */
  async wake(
    huskId: string,
    hostId: string,
    threadId: string,
    /** Names the job, so a retry joins the same wake. Default: a new one. */
    key: string = crypto.randomUUID(),
  ): Promise<WakeOutcome> {
    const result = await runJob(
      this.deps.hub,
      this.deps.jobTimeoutMs,
      hostId,
      `wake:${huskId}:${key}`,
      { kind: "wake", huskId },
    );
    if (result === "timeout") return "timeout";
    if (!result.ok) {
      if (result.error.code === "no-capacity") {
        await this.evict([hostId], threadId);
        return "no-room";
      }
      return { error: result.error.message };
    }
    const row = await one(
      this.deps.db,
      `UPDATE husks SET state = 'running', updated_at = $2
       WHERE id = $1 AND state NOT IN ('deleted', 'running') RETURNING thread_id`,
      [huskId, this.deps.now()],
    );
    if (row) this.deps.onThreadChanged(row.thread_id as string);
    return "running";
  }

  /** A host's `capacity` report shows the room an eviction made. */
  capacityReported(hostId: string): void {
    this.reports.set(hostId, (this.reports.get(hostId) ?? 0) + 1);
    this.evicting.delete(hostId);
  }

  /**
   * Frees room on one of `hostIds`: stops the paused husk with the oldest
   * last use, or else deletes the stopped husk with the oldest last use. It
   * skips a husk with a queued or running turn, or with an interaction in
   * the eviction window, and the husks of `forThreadId`. Returns false if
   * nothing can go. The eviction runs in the background; the host's next
   * `capacity` report shows the room and starts the waiting turns.
   */
  async evict(hostIds: string[], forThreadId: string): Promise<boolean> {
    const hosts = hostIds.filter((id) => this.deps.hub.isConnected(id));
    const now = this.deps.now().getTime();
    for (const id of hosts) {
      const entry = this.evicting.get(id);
      if (entry && now - entry.since < EVICTION_SETTLE_MS) return true;
      if (entry) this.evicting.delete(id);
    }
    if (hosts.length === 0) return false;
    const husk = await one(
      this.deps.db,
      `SELECT h.* FROM husks h
       WHERE h.host_id = ANY($1::text[]) AND h.state IN ('paused', 'stopped')
         AND h.last_interaction_at <= $2 AND h.thread_id <> $3 AND ${IDLE}
       ORDER BY h.state = 'paused' DESC,
         greatest(h.last_work_at, h.last_interaction_at), h.id
       LIMIT 1`,
      [hosts, this.evictionCutoff(), forThreadId],
    );
    if (!husk) return false;
    const hostId = husk.host_id as string;
    const entry = { since: now };
    const reportsBefore = this.reports.get(hostId) ?? 0;
    this.evicting.set(hostId, entry);
    this.deps.log.info("evicting an idle husk to make room", {
      huskId: husk.id,
      hostId,
      state: husk.state,
    });
    void (async () => {
      let done = false;
      try {
        done = await this.act(
          husk.id as string,
          husk.thread_id as string,
          (current) =>
            ms(current.last_interaction_at) <= this.evictionCutoff().getTime()
              ? current.state === "paused"
                ? "stop"
                : current.state === "stopped"
                  ? "delete"
                  : undefined
              : undefined,
        );
      } catch (error) {
        this.deps.log.error("eviction failed", { huskId: husk.id, error });
      }
      // After a done eviction, wait for the capacity report, unless it came.
      // A failed one blocks nothing; the next sweep starts the turns again.
      const reported = (this.reports.get(hostId) ?? 0) !== reportsBefore;
      if ((!done || reported) && this.evicting.get(hostId) === entry) {
        this.evicting.delete(hostId);
      }
    })();
    return true;
  }

  /**
   * Pauses, stops, and deletes idle husks whose timers ran out. A thread
   * with an open stream counts as an interaction with a running husk, so an
   * open thread page keeps it running. It does not wake a paused one.
   */
  async sweep(): Promise<void> {
    const watched = this.deps.events.watched();
    if (watched.length > 0) {
      await this.deps.db.query(
        `UPDATE husks SET last_interaction_at = $2
         WHERE thread_id = ANY($1::text[]) AND state = 'running'`,
        [watched, this.deps.now()],
      );
    }
    const husks = await this.deps.db.query(
      `SELECT h.* FROM husks h JOIN threads t ON t.id = h.thread_id
       WHERE t.deleted_at IS NULL AND h.host_id IS NOT NULL
         AND h.state IN ('running', 'paused', 'stopped') AND ${IDLE}`,
    );
    const due = husks.filter(
      (husk) =>
        this.due(husk) && this.deps.hub.isConnected(husk.host_id as string),
    );
    await Promise.all(
      due.map((husk) =>
        this.act(husk.id as string, husk.thread_id as string, (current) =>
          this.due(current),
        ).catch((error) =>
          this.deps.log.error("husk sweep failed", { huskId: husk.id, error }),
        ),
      ),
    );
    // Retries the turns that wait for room, such as after a failed eviction.
    this.deps.onRoom();
  }

  /** Runs sweep every `sweepIntervalMs` until close(). */
  startSweeper(): void {
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      void this.sweep().catch((error) =>
        this.deps.log.error("husk sweep failed", { error }),
      );
    }, this.deps.settings.sweepIntervalMs);
  }

  close(): void {
    clearInterval(this.timer);
  }

  /** The sweeper's action for a husk whose timer ran out, if any. */
  private due(husk: Row): LifecycleAction | undefined {
    const s = this.deps.settings;
    const now = this.deps.now().getTime();
    switch (husk.state) {
      case "running":
        return now - ms(husk.last_work_at) >= s.pauseAfterWorkMs &&
          now - ms(husk.last_interaction_at) >= s.pauseAfterInteractionMs
          ? "pause"
          : undefined;
      case "paused":
        return now - lastUsed(husk) >= s.stopAfterMs ? "stop" : undefined;
      case "stopped":
        return now - lastUsed(husk) >= s.deleteAfterMs ? "delete" : undefined;
      default:
        return undefined;
    }
  }

  private evictionCutoff(): Date {
    return new Date(
      this.deps.now().getTime() - this.deps.settings.evictionWindowMs,
    );
  }

  /**
   * Under the thread's lock, reads the husk again and runs the action that
   * `choose` picks, if the thread still has no queued or running turn.
   * Returns true if the host did it.
   */
  private act(
    huskId: string,
    threadId: string,
    choose: (husk: Row) => LifecycleAction | undefined,
  ): Promise<boolean> {
    return this.deps.lock(threadId, async () => {
      const husk = await one(
        this.deps.db,
        `SELECT h.* FROM husks h WHERE h.id = $1 AND h.host_id IS NOT NULL AND ${IDLE}`,
        [huskId],
      );
      const action = husk && choose(husk);
      if (!husk || !action) return false;
      const hostId = husk.host_id as string;
      // A lifecycle delete keeps the backup for the thread's next husk.
      const job: Job =
        action === "delete"
          ? { kind: "delete", huskId, keepBackup: true }
          : { kind: action, huskId };
      const result = await runJob(
        this.deps.hub,
        this.deps.jobTimeoutMs,
        hostId,
        `${action}:${huskId}:${crypto.randomUUID()}`,
        job,
      );
      if (result === "timeout" || !result.ok) {
        this.deps.log.warn("husk lifecycle job failed", {
          huskId,
          action,
          error: result === "timeout" ? "timeout" : result.error.message,
        });
        return false;
      }
      if (result.output.kind === "stop" && result.output.backup) {
        await this.deps.db.query(
          "UPDATE husks SET backup_host_id = $2 WHERE id = $1",
          [huskId, hostId],
        );
      }
      await this.deps.huskState(hostId, {
        type: "husk.state",
        huskId,
        state:
          action === "pause"
            ? "paused"
            : action === "stop"
              ? "stopped"
              : "deleted",
        at: this.deps.now().toISOString(),
      });
      return true;
    });
  }
}
