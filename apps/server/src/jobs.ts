import {
  JOB_ID_RETENTION_MS,
  type Job,
  type JobResult,
} from "@holographic-donkey/protocol";
import type { Kv } from "./kv.ts";

// The job queue, in Redis. Each job has an ID chosen by its caller, such as
// `spawn:<huskId>`, so a retry sends the same ID and the host agent runs it
// once. A job stays pending until its result arrives; pending jobs are resent
// whenever their host registers. Results are kept for JOB_ID_RETENTION_MS.

interface JobRecord {
  hostId: string;
  job: Job;
  result?: JobResult;
}

const jobKey = (jobId: string) => `hd:job:${jobId}`;
const pendingKey = (hostId: string) => `hd:host-jobs:${hostId}`;

export class JobQueue {
  private readonly waiters = new Map<string, ((result: JobResult) => void)[]>();

  /**
   * @param send Sends a job to a host, if it is connected. Returns false if not;
   * the job is then sent when the host registers.
   */
  constructor(
    private readonly kv: Kv,
    private readonly send: (hostId: string, jobId: string, job: Job) => void,
  ) {}

  /** Queues a job, or joins the job already queued with this ID. Resolves with its result. */
  async run(hostId: string, jobId: string, job: Job): Promise<JobResult> {
    const existing = await this.read(jobId);
    if (existing?.result) return existing.result;
    const result = new Promise<JobResult>((resolve) => {
      const list = this.waiters.get(jobId) ?? [];
      list.push(resolve);
      this.waiters.set(jobId, list);
    });
    const record = existing ?? { hostId, job };
    if (!existing) {
      await this.kv.set(jobKey(jobId), JSON.stringify(record));
      await this.kv.hset(pendingKey(record.hostId), jobId, "1");
    }
    this.send(record.hostId, jobId, record.job);
    return result;
  }

  /**
   * Stores a result. Returns true when it is the job's first result. The
   * caller sends `job.ack` after this returns, so a result is never acked
   * before it is stored.
   */
  async complete(jobId: string, result: JobResult): Promise<boolean> {
    const record = await this.read(jobId);
    if (!record || record.result) return false;
    record.result = result;
    await this.kv.set(
      jobKey(jobId),
      JSON.stringify(record),
      JOB_ID_RETENTION_MS / 1000,
    );
    await this.kv.hdel(pendingKey(record.hostId), jobId);
    const waiters = this.waiters.get(jobId) ?? [];
    this.waiters.delete(jobId);
    for (const resolve of waiters) resolve(result);
    return true;
  }

  /** Resends every job of `hostId` that has no result. */
  async resendPending(hostId: string): Promise<void> {
    for (const jobId of Object.keys(
      await this.kv.hgetall(pendingKey(hostId)),
    )) {
      const record = await this.read(jobId);
      if (record && !record.result) this.send(hostId, jobId, record.job);
      else await this.kv.hdel(pendingKey(hostId), jobId);
    }
  }

  /** The host a pending or finished job belongs to. */
  async hostOf(jobId: string): Promise<string | undefined> {
    return (await this.read(jobId))?.hostId;
  }

  private async read(jobId: string): Promise<JobRecord | undefined> {
    const text = await this.kv.get(jobKey(jobId));
    return text ? (JSON.parse(text) as JobRecord) : undefined;
  }
}
