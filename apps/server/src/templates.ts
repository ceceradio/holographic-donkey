import type {
  HuskSize,
  Job,
  JobResult,
  Project,
  TokenRequest,
  TokenResponse,
} from "@holographic-donkey/protocol";
import { type Db, one, type Row } from "./db.ts";
import type { GithubApp } from "./github.ts";
import type { HostHub } from "./hub.ts";
import type { Logger } from "./log.ts";

// Setup templates (#81 part E). Each host keeps one template for each project
// that has husks on it: a stopped VM made by a `build-template` job, which a
// spawn copies. The control plane builds a template when a project is made,
// when a spawn finds none on its host, when the base branch moves, and when
// the project owner asks. It polls GitHub for the base branch, because
// GitHub cannot reach the control plane on the LAN.

/** How often the control plane looks for builds that ran too long. */
const EXPIRE_INTERVAL_MS = 60 * 1000;

/** Only projects with a thread used in this time are polled. */
export const POLL_USED_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

export type TemplateState = "building" | "ready" | "failed";

/**
 * The template a spawn copies, or "wait" while the project's first build on
 * the host runs. `templateId` is null for `HUSK_TEMPLATE`, which a spawn
 * uses when the newest build failed and no template is ready.
 */
export type TemplateChoice = { template: string; templateId: string | null };

export interface TemplatesDeps {
  db: Db;
  hub: HostHub;
  log: Logger;
  github?: GithubApp;
  /** The base VM without setup, `HUSK_TEMPLATE`. */
  huskTemplate: string;
  /** How long a build may run before it fails. */
  buildTimeoutMs: number;
  now: () => Date;
}

const iso = (value: unknown) =>
  value ? new Date(value as string).toISOString() : null;

const toJobProject = (row: Row): Project => ({
  id: row.id as string,
  repo: row.repo as string,
  baseBranch: row.base_branch as string,
  huskSize: row.husk_size as HuskSize,
  githubIdentity: row.github_identity as Project["githubIdentity"],
});

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The API's `Project.template`: the project's newest build on any host. */
export async function templateView(db: Db, projectId: string) {
  const row = await one(
    db,
    `SELECT state, base_commit, built_at, reason FROM templates
     WHERE project_id = $1 AND state <> 'gone'
     ORDER BY created_at DESC LIMIT 1`,
    [projectId],
  );
  if (!row) return null;
  return {
    state: row.state as TemplateState,
    commit: (row.base_commit as string | null) ?? null,
    builtAt: iso(row.built_at),
    reason: (row.reason as string | null) ?? null,
  };
}

export class Templates {
  /** Starts a thread's waiting turns again, such as after a build ends. */
  kick?: (threadId: string) => void;
  /** Build job IDs that this process waits on. */
  private readonly watching = new Set<string>();
  private readonly intervals = new Set<ReturnType<typeof setInterval>>();

  constructor(private readonly deps: TemplatesDeps) {}

  /**
   * The template for a new husk of the project on `hostId`: the newest ready
   * one that is not out of date, also while a newer build runs. A template
   * is out of date when its secrets version is lower than its project's
   * (#97): a spawn never copies it. If no current template is ready and the
   * newest build failed, `HUSK_TEMPLATE` without setup. Otherwise "wait": a
   * build runs, or this starts one.
   */
  async choose(
    projectId: string,
    hostId: string,
  ): Promise<TemplateChoice | "wait"> {
    await this.expireBuilds();
    const ready = await one(
      this.deps.db,
      `SELECT tp.id, tp.name FROM templates tp JOIN projects p ON p.id = tp.project_id
       WHERE tp.project_id = $1 AND tp.host_id = $2 AND tp.state = 'ready'
         AND tp.secrets_version >= p.secrets_version
       ORDER BY tp.created_at DESC LIMIT 1`,
      [projectId, hostId],
    );
    if (ready) {
      return { template: ready.name as string, templateId: ready.id as string };
    }
    const newest = await one(
      this.deps.db,
      `SELECT state FROM templates
       WHERE project_id = $1 AND host_id = $2 AND state <> 'gone'
       ORDER BY created_at DESC LIMIT 1`,
      [projectId, hostId],
    );
    if (newest?.state === "failed") {
      return { template: this.deps.huskTemplate, templateId: null };
    }
    // No build, or only an out-of-date template: build one.
    if (newest?.state !== "building") this.start(projectId, hostId);
    return "wait";
  }

  /**
   * A spawn found that the host no longer has this template: mark it gone
   * and build a new one.
   */
  async missing(templateId: string): Promise<void> {
    const row = await one(
      this.deps.db,
      "UPDATE templates SET state = 'gone' WHERE id = $1 RETURNING project_id, host_id",
      [templateId],
    );
    if (row) this.start(row.project_id as string, row.host_id as string);
  }

  /** A new project: build its template on each connected host. */
  async projectCreated(projectId: string): Promise<void> {
    for (const hostId of this.deps.hub.connectedHostIds()) {
      await this.build(projectId, hostId);
    }
  }

  /**
   * The project owner asked for a rebuild: build on each connected host that
   * has a template of the project, or on each connected host if none has.
   */
  async rebuild(projectId: string): Promise<void> {
    const hosts = await this.hostsWithTemplate(projectId);
    for (const hostId of hosts.length > 0
      ? hosts
      : this.deps.hub.connectedHostIds()) {
      await this.build(projectId, hostId);
    }
  }

  /**
   * A project secret changed, so the project's templates are out of date:
   * build again at the base branch's head on each connected host that has
   * a template of the project. A build that runs on a host builds once more
   * when it ends (see `finished`).
   */
  async secretsChanged(projectId: string): Promise<void> {
    try {
      await this.buildOnHostsWithTemplate(projectId);
    } catch (error) {
      this.deps.log.error("template rebuild after a secret change failed", {
        projectId,
        error,
      });
    }
  }

  /**
   * Sends `build-template` to each connected host that has a template of the
   * project, at `commit` or at the base branch's head. Polling calls it on a
   * new commit, and `secretsChanged` after a project secret changes.
   */
  async buildOnHostsWithTemplate(
    projectId: string,
    commit?: string,
  ): Promise<void> {
    for (const hostId of await this.hostsWithTemplate(projectId)) {
      await this.build(projectId, hostId, commit);
    }
  }

  /**
   * Reads the base branch of each project with a thread used in the last 7
   * days, one conditional request each, and builds when it moved.
   */
  async poll(): Promise<void> {
    const since = new Date(this.deps.now().getTime() - POLL_USED_WITHIN_MS);
    const projects = await this.deps.db.query(
      `SELECT p.* FROM projects p
       WHERE p.deleted_at IS NULL AND p.installation_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM threads t WHERE t.project_id = p.id AND t.deleted_at IS NULL
             AND (t.created_at > $1 OR EXISTS (
               SELECT 1 FROM turns u WHERE u.thread_id = t.id AND u.queued_at > $1)))
       ORDER BY p.created_at`,
      [since],
    );
    for (const project of projects) {
      try {
        const head = await this.head(project);
        if (head.changed) {
          await this.buildOnHostsWithTemplate(
            project.id as string,
            head.commit,
          );
        }
      } catch (error) {
        this.deps.log.warn("base branch poll failed", {
          projectId: project.id,
          error: errorText(error),
        });
      }
    }
  }

  /**
   * Fails each build that still runs after its time, so its host gets no
   * more tokens for it and its project's waiting turns spawn without setup.
   * A late result of such a build changes nothing.
   */
  async expireBuilds(): Promise<void> {
    const rows = await this.deps.db.query<{
      project_id: string;
      host_id: string;
    }>(
      `UPDATE templates SET state = 'failed', reason = $2, built_at = $1
       WHERE state = 'building' AND expires_at <= $1
       RETURNING project_id, host_id`,
      [
        this.deps.now(),
        `The build did not finish in ${Math.round(this.deps.buildTimeoutMs / 60000)} minutes.`,
      ],
    );
    for (const row of rows) {
      this.deps.log.warn("template build timed out", {
        projectId: row.project_id,
        hostId: row.host_id,
      });
    }
    for (const projectId of new Set(rows.map((row) => row.project_id))) {
      await this.kickProject(projectId);
    }
  }

  /** Runs poll every `intervalMs`, and expireBuilds every minute, until close(). */
  startPolling(intervalMs: number): void {
    const expire = setInterval(() => {
      void this.expireBuilds().catch((error) =>
        this.deps.log.error("template build expiry failed", { error }),
      );
    }, EXPIRE_INTERVAL_MS);
    this.intervals.add(expire);
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void this.poll()
        .catch((error) =>
          this.deps.log.error("base branch poll failed", { error }),
        )
        .finally(() => {
          running = false;
        });
    }, intervalMs);
    this.intervals.add(timer);
  }

  close(): void {
    for (const timer of this.intervals) clearInterval(timer);
    this.intervals.clear();
  }

  /** After a host registers: wait again for its builds that have no result. */
  async hostRegistered(hostId: string): Promise<void> {
    const rows = await this.deps.db.query(
      `SELECT tp.*, p.repo, p.base_branch, p.husk_size, p.github_identity
       FROM templates tp JOIN projects p ON p.id = tp.project_id
       WHERE tp.host_id = $1 AND tp.state = 'building'`,
      [hostId],
    );
    for (const row of rows) this.watch(row);
  }

  /**
   * Answers `token.request` with a build job's ID in `huskId`: a read token
   * for the project's repo, only while the build runs on the calling host.
   * Returns undefined if `huskId` is no build job's ID.
   */
  async token(
    hostId: string,
    request: TokenRequest,
  ): Promise<TokenResponse["response"] | undefined> {
    const build = await one(
      this.deps.db,
      `SELECT tp.host_id, tp.state, tp.expires_at, p.repo, p.installation_id
       FROM templates tp JOIN projects p ON p.id = tp.project_id
       WHERE tp.build_job_id = $1`,
      [request.huskId],
    );
    if (!build) return undefined;
    const refuse = (
      code: "no-active-turn" | "repo-not-allowed" | "unavailable",
      message: string,
    ): TokenResponse["response"] => ({ ok: false, error: { code, message } });
    if (build.host_id !== hostId) {
      this.deps.log.warn("token refused: the build is on another host", {
        hostId,
      });
      return refuse("no-active-turn", "This host has no such husk.");
    }
    if (
      build.state !== "building" ||
      new Date(build.expires_at as string) <= this.deps.now()
    ) {
      return refuse("no-active-turn", "This build is not running.");
    }
    if (
      request.request.kind !== "github" ||
      request.request.permission !== "read"
    ) {
      return refuse(
        "no-active-turn",
        "A template build gets only a read token for its repo.",
      );
    }
    const repo = build.repo as string;
    if (request.request.repo.toLowerCase() !== repo.toLowerCase()) {
      return refuse(
        "repo-not-allowed",
        `This build may only read ${repo}, not ${request.request.repo}.`,
      );
    }
    const github = this.deps.github;
    if (!github) return refuse("unavailable", "No GitHub App is configured.");
    if (!build.installation_id) {
      return refuse("unavailable", "The project has no app installation.");
    }
    const minted = await github.installationToken(
      Number(build.installation_id),
      repo,
      "read",
    );
    return {
      ok: true,
      kind: "github",
      token: minted.token,
      expiresAt: minted.expiresAt.toISOString(),
      identity: { kind: "bot", login: github.botLogin },
    };
  }

  /** Starts a build without waiting for it. */
  private start(projectId: string, hostId: string): void {
    void this.build(projectId, hostId).catch((error) =>
      this.deps.log.error("template build failed to start", {
        projectId,
        hostId,
        error,
      }),
    );
  }

  /**
   * Builds the project's template on a host at `commit`, or at the base
   * branch's head. Does nothing while a build of the project runs on the
   * host: when that build ends, it builds the head again if it moved. If the
   * control plane cannot read the head, it records a failed build.
   */
  async build(
    projectId: string,
    hostId: string,
    commit?: string,
  ): Promise<void> {
    const project = await one(
      this.deps.db,
      "SELECT * FROM projects WHERE id = $1 AND deleted_at IS NULL",
      [projectId],
    );
    if (!project) return;
    const busy = await one(
      this.deps.db,
      "SELECT 1 FROM templates WHERE project_id = $1 AND host_id = $2 AND state = 'building'",
      [projectId, hostId],
    );
    if (busy) return;
    let reason: string | undefined;
    if (!commit) {
      try {
        commit = (await this.head(project)).commit;
      } catch (error) {
        reason = `The control plane could not read the base branch ${project.base_branch}: ${errorText(error)}`;
      }
    }
    const id = crypto.randomUUID();
    if (!commit) {
      await this.deps.db.query(
        `INSERT INTO templates (id, project_id, host_id, state, reason, built_at)
         VALUES ($1, $2, $3, 'failed', $4, $5)`,
        [id, projectId, hostId, reason, this.deps.now()],
      );
      this.deps.log.warn("template build failed", { projectId, hostId });
      await this.kickProject(projectId);
      return;
    }
    // The build replaces a template that a secret change made out of date.
    const outdated = await one(
      this.deps.db,
      `SELECT 1 FROM templates
       WHERE project_id = $1 AND host_id = $2 AND state = 'ready' AND secrets_version < $3`,
      [projectId, hostId, project.secrets_version],
    );
    const row = await one(
      this.deps.db,
      `INSERT INTO templates (id, project_id, host_id, base_commit, build_job_id, state, expires_at, secrets_version, reason)
       VALUES ($1, $2, $3, $4, $5, 'building', $6, $7, $8)
       ON CONFLICT (project_id, host_id) WHERE state = 'building' DO NOTHING
       RETURNING *`,
      [
        id,
        projectId,
        hostId,
        commit,
        `build:${id}`,
        new Date(this.deps.now().getTime() + this.deps.buildTimeoutMs),
        project.secrets_version,
        outdated ? "secrets-changed" : null,
      ],
    );
    if (!row) return;
    this.deps.log.info("template build started", {
      projectId,
      hostId,
      commit,
    });
    this.watch({ ...project, ...row });
  }

  /** Waits for a build job's result. `row` is a template row with its project's fields. */
  private watch(row: Row): void {
    const jobId = row.build_job_id as string;
    if (this.watching.has(jobId)) return;
    this.watching.add(jobId);
    const job: Job = {
      kind: "build-template",
      project: toJobProject({ ...row, id: row.project_id }),
      baseCommit: row.base_commit as string,
      // The project's version when the build started. A resent job keeps
      // the version of the job in Redis.
      secretsVersion: Number(row.secrets_version),
    };
    void this.deps.hub.jobs
      .run(row.host_id as string, jobId, job)
      .then((result) => this.finished(row.id as string, result))
      .catch((error) =>
        this.deps.log.error("template build result failed", { jobId, error }),
      )
      // Also after an error, so that turns that wait for the template do not
      // stay queued until a host registers again (#142).
      .then(() => this.kickProject(row.project_id as string))
      .catch((error) =>
        this.deps.log.error("waiting turns not started", { jobId, error }),
      )
      .finally(() => this.watching.delete(jobId));
  }

  private async finished(templateId: string, result: JobResult): Promise<void> {
    const ready = result.ok && result.output.kind === "build-template";
    const done = await this.deps.db.transaction(async (tx) => {
      const row = await one(
        tx,
        `UPDATE templates SET state = $2, name = $3, reason = $4, built_at = $5
       WHERE id = $1 AND state = 'building'
       RETURNING project_id, host_id, base_commit, secrets_version`,
        [
          templateId,
          ready ? "ready" : "failed",
          result.ok && result.output.kind === "build-template"
            ? result.output.template
            : null,
          result.ok
            ? ready
              ? null
              : "The host answered with another job's output."
            : result.error.message,
          this.deps.now(),
        ],
      );
      if (row && ready) {
        // The host agent deletes the project's older template after it saves a new one.
        await tx.query(
          `UPDATE templates SET state = 'gone'
           WHERE project_id = $1 AND host_id = $2 AND state = 'ready' AND id <> $3`,
          [row.project_id, row.host_id, templateId],
        );
      }
      return row;
    });
    if (!done) return;
    const projectId = done.project_id as string;
    const hostId = done.host_id as string;
    if (ready) {
      this.deps.log.info("template ready", { projectId, hostId });
    } else {
      this.deps.log.warn("template build failed", { projectId, hostId });
    }
    // The branch moved during the build: build its newest commit. A project
    // secret changed after the build read the secrets: build again, at the
    // newest commit the poll saw, or at the same commit.
    const project = await one(
      this.deps.db,
      `SELECT secrets_version,
         CASE WHEN head_branch = base_branch THEN head_commit END AS head_commit
       FROM projects WHERE id = $1`,
      [projectId],
    );
    const moved =
      project?.head_commit && project.head_commit !== done.base_commit
        ? (project.head_commit as string)
        : undefined;
    const outdated =
      project && Number(done.secrets_version) < Number(project.secrets_version);
    if ((moved || outdated) && this.deps.hub.isConnected(hostId)) {
      await this.build(
        projectId,
        hostId,
        moved ?? (done.base_commit as string),
      );
    }
  }

  /**
   * The base branch's head commit, with one conditional request. `changed`
   * is true when it differs from the commit the last read saw.
   */
  private async head(
    project: Row,
  ): Promise<{ commit: string; changed: boolean }> {
    const github = this.deps.github;
    if (!github) throw new Error("No GitHub App is configured.");
    if (!project.installation_id) {
      throw new Error("The project has no app installation.");
    }
    const known =
      project.head_branch === project.base_branch && project.head_commit
        ? (project.head_commit as string)
        : undefined;
    const answer = await github.branchHead(
      Number(project.installation_id),
      project.repo as string,
      project.base_branch as string,
      known ? ((project.head_etag as string | null) ?? undefined) : undefined,
    );
    if (answer === "not-modified" && known) {
      return { commit: known, changed: false };
    }
    if (answer === "not-modified") {
      throw new Error("GitHub answered 304 to a request without an ETag.");
    }
    await this.deps.db.query(
      "UPDATE projects SET head_branch = $2, head_commit = $3, head_etag = $4 WHERE id = $1",
      [project.id, project.base_branch, answer.commit, answer.etag],
    );
    return { commit: answer.commit, changed: answer.commit !== known };
  }

  private async hostsWithTemplate(projectId: string): Promise<string[]> {
    const rows = await this.deps.db.query<{ host_id: string }>(
      "SELECT DISTINCT host_id FROM templates WHERE project_id = $1 ORDER BY host_id",
      [projectId],
    );
    return rows
      .map((row) => row.host_id)
      .filter((hostId) => this.deps.hub.isConnected(hostId));
  }

  private async kickProject(projectId: string): Promise<void> {
    const threads = await this.deps.db.query<{ thread_id: string }>(
      `SELECT DISTINCT u.thread_id FROM turns u JOIN threads t ON t.id = u.thread_id
       WHERE t.project_id = $1 AND u.status = 'queued'`,
      [projectId],
    );
    for (const { thread_id } of threads) this.kick?.(thread_id);
  }
}
