import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  JOB_ID_RETENTION_MS,
  type JobResult,
} from "../../../packages/protocol/src/index.ts";

interface Entry {
  /** Missing while the job runs. */
  result?: JobResult;
  /** When the control plane sent `job.ack`, in milliseconds since the epoch. */
  ackedAt?: number;
}

/** The result of a job that was running when the host agent stopped. */
export const RESTARTED_RESULT: JobResult = {
  ok: false,
  error: {
    code: "internal",
    message:
      "The host agent restarted while the job ran, so the job may be incomplete.",
  },
};

/**
 * Every job ID this host agent has seen, with its result. A job ID runs at
 * most once, so the store writes a job ID to disk before the job starts, and
 * its result before the result is sent. It keeps each job ID for
 * JOB_ID_RETENTION_MS after `job.ack`.
 */
export class JobStore {
  private readonly entries = new Map<string, Entry>();

  /** Keeps the store in the JSON file at `path`, or only in memory without one. */
  constructor(
    private readonly path?: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!path) return;
    let saved: Record<string, Entry> = {};
    try {
      saved = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const [jobId, entry] of Object.entries(saved)) {
      this.entries.set(
        jobId,
        entry.result ? entry : { result: RESTARTED_RESULT },
      );
    }
    this.prune();
  }

  has(jobId: string): boolean {
    return this.entries.has(jobId);
  }

  result(jobId: string): JobResult | undefined {
    return this.entries.get(jobId)?.result;
  }

  start(jobId: string): void {
    this.entries.set(jobId, {});
    this.save();
  }

  finish(jobId: string, result: JobResult): void {
    this.entries.set(jobId, { result });
    this.save();
  }

  ack(jobId: string): void {
    const entry = this.entries.get(jobId);
    if (!entry?.result || entry.ackedAt) return;
    entry.ackedAt = this.now();
    this.prune();
    this.save();
  }

  /** Results the control plane has not acknowledged yet. */
  unacked(): [string, JobResult][] {
    const out: [string, JobResult][] = [];
    for (const [jobId, entry] of this.entries) {
      if (entry.result && !entry.ackedAt) out.push([jobId, entry.result]);
    }
    return out;
  }

  private prune(): void {
    const cutoff = this.now() - JOB_ID_RETENTION_MS;
    for (const [jobId, entry] of this.entries) {
      if (entry.ackedAt !== undefined && entry.ackedAt < cutoff) {
        this.entries.delete(jobId);
      }
    }
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    const fd = openSync(temp, "w");
    try {
      writeFileSync(fd, JSON.stringify(Object.fromEntries(this.entries)));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.path);
  }
}
