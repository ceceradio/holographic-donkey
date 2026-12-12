import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EnvAnswer, Job } from "@holographic-donkey/protocol";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  DEFAULT_HEAD,
  type Harness,
  readyTemplate,
  startServer,
  until,
} from "./test/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";
const NEW_HEAD = "b".repeat(40);

async function owner(name = "alice"): Promise<ActiveUser> {
  const user = await activeUser(h, name);
  h.github.reach.set(`${name}-gh`, [
    { repo: REPO, private: true, defaultBranch: "main", installationId: 77 },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state");
  await user.client.req(
    "GET",
    `/api/github/callback?code=${name}-gh-x&state=${state}`,
  );
  const saved = await user.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-not-real",
  });
  expect(saved.status).toBe(200);
  return user;
}

async function project(user: ActiveUser): Promise<string> {
  const reply = await user.client.req("POST", "/api/projects", { repo: REPO });
  expect(reply.status).toBe(201);
  return reply.body.project.id;
}

async function thread(user: ActiveUser, projectId: string): Promise<string> {
  const reply = await user.client.req("POST", "/api/threads", { projectId });
  expect(reply.status).toBe(201);
  return reply.body.thread.id;
}

const send = (user: ActiveUser, threadId: string) =>
  user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Do the work",
  });

const turns = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;

/** The job the control plane stored in Redis for a job ID. */
async function job(jobId: string): Promise<Job> {
  const text = await h.app.services.kv.get(`hd:job:${jobId}`);
  if (!text) throw new Error(`no job ${jobId}`);
  return JSON.parse(text).job;
}

const builds = (agent: { runs: Map<string, number> }) =>
  [...agent.runs.keys()].filter((id) => id.startsWith("build:"));
const spawns = (agent: { runs: Map<string, number> }) =>
  [...agent.runs.keys()].filter((id) => id.startsWith("spawn:"));

const getTemplate = async (user: ActiveUser, projectId: string) =>
  (await user.client.req("GET", `/api/projects/${projectId}`)).body.project
    .template;

describe("template builds", () => {
  test("a new project builds once on each connected host, and its first turn waits for the template", async () => {
    const alice = await owner();
    const one = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const two = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(
      () => builds(one.agent).length === 1 && builds(two.agent).length === 1,
    );
    const built = await job(builds(one.agent)[0] as string);
    expect(built).toMatchObject({
      kind: "build-template",
      project: { id: projectId, repo: REPO, baseBranch: "main" },
      baseCommit: DEFAULT_HEAD,
      secretsVersion: 0,
    });
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "building",
      commit: DEFAULT_HEAD,
      builtAt: null,
      reason: null,
    });

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    expect(spawns(one.agent)).toHaveLength(0);
    expect(spawns(two.agent)).toHaveLength(0);

    // The builds end; the turn spawns from the new template, with no new message.
    await until(async () => {
      one.agent.completeJobs();
      two.agent.completeJobs();
      return (await turns(alice, threadId))[0]?.status === "completed";
    });
    const [spawn] = [...spawns(one.agent), ...spawns(two.agent)];
    expect((await job(spawn as string)) as unknown).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s0`,
    });
    expect(builds(one.agent)).toHaveLength(1);
    expect(builds(two.agent)).toHaveLength(1);
    expect((await turns(alice, threadId))[0].waiting).toBeNull();
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "ready",
      builtAt: expect.any(String),
    });
  });

  test("a spawn during a rebuild uses the older ready template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    const rebuilt = await alice.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(rebuilt.status).toBe(202);
    expect(rebuilt.body.project.template.state).toBe("building");
    await until(() => builds(host.agent).length === 1);

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(() => spawns(host.agent).length === 1);
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({ template: "tpl-old" });
  });

  test("a failed first build lets the husk spawn from HUSK_TEMPLATE, and the project shows why", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: {
        buildTemplate: () => ({
          ok: false,
          error: { code: "internal", message: ".agents/setup exited with 1" },
        }),
      },
    });
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({ template: "husk-template" });
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "failed",
      commit: DEFAULT_HEAD,
      reason: ".agents/setup exited with 1",
    });
    // One build: the next spawn does not build again.
    await send(alice, threadId);
    await until(async () =>
      (await turns(alice, threadId)).every(
        (turn: { status: string }) => turn.status === "completed",
      ),
    );
    expect(builds(host.agent)).toHaveLength(1);
  });

  test("a no-template spawn failure builds a new template, and the turn waits and then starts", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    // The host has no templates, as after husk-base changed.
    const host = await connectHost(h, "host-1", { host: { templates: [] } });
    const old = await readyTemplate(h, projectId, "host-1", "tpl-old");
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const used = await Promise.all(
      spawns(host.agent).map(
        async (id) => ((await job(id)) as { template: string }).template,
      ),
    );
    expect(used).toEqual([
      "tpl-old",
      `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s0`,
    ]);
    expect(builds(host.agent)).toHaveLength(1);
    const rows = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM templates WHERE project_id = $1 ORDER BY created_at",
      [projectId],
    );
    expect(rows.map((row) => row.state)).toEqual(["gone", "ready"]);
    expect(rows[0]?.id).toBe(old);
    // The husk that never existed is gone; the thread has one running husk.
    const husks = await h.db.query<{ state: string }>(
      "SELECT state FROM husks WHERE thread_id = $1",
      [threadId],
    );
    expect(husks.map((husk) => husk.state)).toEqual(["running"]);
  });

  test("a build that never answers fails after its timeout, and the waiting turn spawns from HUSK_TEMPLATE", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.waiting === "template",
    );
    // The turn can wait before the build job gets to the host.
    await until(() => builds(host.agent).length === 1);
    const buildId = builds(host.agent)[0] as string;
    const templates = h.app.services.templates;

    // Before the timeout, nothing changes.
    h.advance(59 * 60 * 1000);
    await templates.expireBuilds();
    expect((await getTemplate(alice, projectId)).state).toBe("building");
    expect(spawns(host.agent)).toHaveLength(0);

    h.advance(2 * 60 * 1000);
    await templates.expireBuilds();
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "failed",
      reason: "The build did not finish in 60 minutes.",
    });
    expect(
      await host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      }),
    ).toMatchObject({ ok: false, error: { code: "no-active-turn" } });
    await until(() => spawns(host.agent).length === 1);
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({ template: "husk-template" });

    // The late build result changes nothing.
    await until(async () => {
      host.agent.completeJobs();
      return (await turns(alice, threadId))[0]?.status !== "queued";
    });
    await until(() => !host.agent.runningJobIds.includes(buildId));
    await h.app.services.turns.idle();
    expect((await getTemplate(alice, projectId)).state).toBe("failed");
  });

  test("POST /api/projects/:id/rebuild works for the owner and is 404 for another user", async () => {
    const alice = await owner();
    const bob = await activeUser(h, "bob");
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1");
    const denied = await bob.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(denied.status).toBe(404);
    expect(builds(host.agent)).toHaveLength(0);
    const ok = await alice.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(ok.status).toBe(202);
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "ready",
    );
    expect(builds(host.agent)).toHaveLength(1);
  });
});

describe("base branch polling", () => {
  test("polling sends one conditional request per project, builds nothing on 304, and builds a new commit", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1");
    const used = await project(alice);
    await until(
      async () => (await getTemplate(alice, used))?.state === "ready",
    );
    await send(alice, await thread(alice, used));
    // A second project whose only thread was last used 8 days ago.
    const stale = await project(alice);
    const staleThread = await thread(alice, stale);
    await h.db.query("UPDATE threads SET created_at = $2 WHERE id = $1", [
      staleThread,
      new Date(h.clock.t - 8 * 24 * 3600 * 1000),
    ]);
    await until(() => builds(host.agent).length === 2);
    await until(
      async () => (await getTemplate(alice, stale))?.state === "ready",
    );

    const templates = h.app.services.templates;
    h.github.headCalls.length = 0;
    await templates.poll();
    expect(h.github.headCalls).toEqual([
      { repo: REPO, branch: "main", etag: `"${DEFAULT_HEAD}"` },
    ]);
    expect(builds(host.agent)).toHaveLength(2);

    h.github.heads.set(REPO, NEW_HEAD);
    h.github.headCalls.length = 0;
    await templates.poll();
    expect(h.github.headCalls).toHaveLength(1);
    await until(() => builds(host.agent).length === 3);
    const [newest] = builds(host.agent).slice(-1);
    expect(await job(newest as string)).toMatchObject({
      project: { id: used },
      baseCommit: NEW_HEAD,
    });
    await until(
      async () => (await getTemplate(alice, used))?.commit === NEW_HEAD,
    );
    // The older template is gone; one ready template is left on the host.
    // The build result marks the new template ready before it marks the
    // older one gone, so wait for both.
    await until(async () => {
      const ready = await h.db.query<{ base_commit: string }>(
        "SELECT base_commit FROM templates WHERE project_id = $1 AND state = 'ready'",
        [used],
      );
      return ready.length === 1 && ready[0]?.base_commit === NEW_HEAD;
    });
  });

  test("a branch move during a build builds the newest commit after it", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await send(alice, await thread(alice, projectId));
    await until(() => builds(host.agent).length === 1);
    h.github.heads.set(REPO, NEW_HEAD);
    await h.app.services.templates.poll();
    // One build per project per host at a time.
    expect(builds(host.agent)).toHaveLength(1);
    host.agent.completeJobs();
    await until(() => builds(host.agent).length === 2);
    const [second] = builds(host.agent).slice(-1);
    expect(await job(second as string)).toMatchObject({ baseCommit: NEW_HEAD });
  });

  test("an error after a build ends still starts the turns that wait for the template", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    await until(() => builds(host.agent).length === 1);
    // The branch moves, so the end of the build starts a second build, and
    // that INSERT fails.
    h.github.heads.set(REPO, NEW_HEAD);
    await h.app.services.templates.poll();
    await h.db.exec(`
      CREATE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'probe142 insert failed'; END $$;
      CREATE TRIGGER fail_insert BEFORE INSERT ON templates
        FOR EACH ROW EXECUTE FUNCTION fail_insert();
    `);
    await until(async () => {
      host.agent.completeJobs();
      return spawns(host.agent).length === 1;
    });
    expect(h.lines.some((line) => line.includes("probe142"))).toBe(true);
    expect(builds(host.agent)).toHaveLength(1);
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s0`,
    });
  });

  test("an error in the update that marks older templates gone also undoes the ready update", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    await connectHost(h, "host-1");
    const old = await readyTemplate(h, projectId, "host-1", "tpl-old");
    await h.db.exec(`
      CREATE FUNCTION fail_gone() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'probe142 gone failed'; END $$;
      CREATE TRIGGER fail_gone BEFORE UPDATE ON templates
        FOR EACH ROW WHEN (NEW.state = 'gone') EXECUTE FUNCTION fail_gone();
    `);
    const ok = await alice.client.req(
      "POST",
      `/api/projects/${projectId}/rebuild`,
      {},
    );
    expect(ok.status).toBe(202);
    await until(() => h.lines.some((line) => line.includes("probe142")));
    const rows = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM templates WHERE project_id = $1 ORDER BY created_at",
      [projectId],
    );
    expect(rows.map((row) => row.state)).toEqual(["ready", "building"]);
    expect(rows[0]?.id).toBe(old);
  });
});

describe("build tokens", () => {
  test("a build gets no token after its expires_at, also before the sweep fails it", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    const buildId = builds(host.agent)[0] as string;
    const read = () =>
      host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      });
    expect(await read()).toMatchObject({ ok: true });
    const minted = h.github.minted.length;

    // Past expires_at. The harness starts no sweep, and nothing calls expireBuilds.
    h.advance(60 * 60 * 1000 + 1);
    expect(await read()).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    expect(h.github.minted).toHaveLength(minted);
    expect((await getTemplate(alice, projectId)).state).toBe("building");
  });

  test("a build gets only a read token for its repo, only from its host, and only while it runs", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const other = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    await until(() => builds(host.agent).length === 1);
    const buildId = builds(host.agent)[0] as string;
    expect(buildId).toContain(":");

    const read = await host.agent.requestGithubToken(buildId, {
      repo: REPO,
      permission: "read",
    });
    expect(read).toMatchObject({
      ok: true,
      kind: "github",
      identity: { kind: "bot" },
    });
    expect(h.github.minted.at(-1)).toEqual({
      installationId: 77,
      repo: REPO,
      permission: "read",
    });
    const minted = h.github.minted.length;

    const refused = async (
      reply: Promise<unknown>,
      code: "no-active-turn" | "repo-not-allowed",
    ) => expect(await reply).toMatchObject({ ok: false, error: { code } });
    await refused(
      host.agent.requestGithubToken(buildId, {
        repo: "scratch-org/other-repo",
        permission: "read",
      }),
      "repo-not-allowed",
    );
    await refused(
      host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "write",
      }),
      "no-active-turn",
    );
    await refused(host.agent.requestTurnToken(buildId), "no-active-turn");
    await refused(
      other.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      }),
      "no-active-turn",
    );
    await refused(
      host.agent.requestGithubToken("build:unknown", {
        repo: REPO,
        permission: "read",
      }),
      "no-active-turn",
    );

    host.agent.completeJobs();
    other.agent.completeJobs();
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "ready",
    );
    await refused(
      host.agent.requestGithubToken(buildId, {
        repo: REPO,
        permission: "read",
      }),
      "no-active-turn",
    );
    expect(h.github.minted).toHaveLength(minted);
  });
});

describe("secrets for setup", () => {
  // Test values only.
  const PROJECT_VALUE = "probe97-project-value-not-real";
  const PERSONAL_VALUE = "probe97-personal-value-not-real";

  const putProject = (
    user: ActiveUser,
    projectId: string,
    name: string,
    value: string,
  ) =>
    user.client.req("PUT", `/api/projects/${projectId}/secrets/${name}`, {
      value,
    });

  const version = async (projectId: string) =>
    Number(
      (
        await h.db.query<{ secrets_version: number }>(
          "SELECT secrets_version FROM projects WHERE id = $1",
          [projectId],
        )
      )[0]?.secrets_version,
    );

  const notFound: EnvAnswer = {
    ok: false,
    error: { code: "husk-not-found", message: "This host has no such husk." },
  };

  test("a running build gets the project's secrets and no personal secret, only from its host and before it ends or expires", async () => {
    const alice = await owner();
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const other = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const projectId = await project(alice);
    expect(
      (await putProject(alice, projectId, "SHARED", PROJECT_VALUE)).status,
    ).toBe(200);
    expect(
      (await putProject(alice, projectId, "PROJECT_ONLY", "p2")).status,
    ).toBe(200);
    // The creator's personal secrets never go to setup, also with the same name.
    await alice.client.req("PUT", "/api/me/secrets/SHARED", {
      value: PERSONAL_VALUE,
    });
    await alice.client.req("PUT", "/api/me/secrets/PERSONAL_ONLY", {
      value: PERSONAL_VALUE,
    });
    await until(
      () => builds(host.agent).length === 1 && builds(other.agent).length === 1,
    );
    const buildId = builds(host.agent)[0] as string;
    expect(buildId).toContain(":");

    expect(await host.agent.requestEnv(buildId)).toEqual({
      ok: true,
      entries: [
        { name: "PROJECT_ONLY", value: "p2" },
        { name: "SHARED", value: PROJECT_VALUE },
      ],
    });
    const saved = await h.db.query<{ secrets_version: number }>(
      "SELECT secrets_version FROM templates WHERE build_job_id = $1",
      [buildId],
    );
    expect(Number(saved[0]?.secrets_version)).toBe(2);

    // Another host, or an unknown build ID.
    expect(await other.agent.requestEnv(buildId)).toEqual(notFound);
    expect(await host.agent.requestEnv("build:unknown")).toEqual(notFound);

    // Past expires_at, before the sweep fails the build.
    h.advance(60 * 60 * 1000 + 1);
    expect(await host.agent.requestEnv(buildId)).toEqual(notFound);
    h.advance(-(60 * 60 * 1000 + 1));
    expect((await host.agent.requestEnv(buildId)).ok).toBe(true);

    // A finished build.
    host.agent.completeJobs();
    await until(async () => {
      const rows = await h.db.query(
        "SELECT 1 FROM templates WHERE build_job_id = $1 AND state = 'ready'",
        [buildId],
      );
      return rows.length === 1;
    });
    expect(await host.agent.requestEnv(buildId)).toEqual(notFound);

    // host-2's build started before the secrets changed and never read
    // them, so its template is out of date and it builds once more.
    other.agent.completeJobs();
    await until(() => builds(other.agent).length === 2);
    expect(await job(builds(other.agent)[1] as string)).toMatchObject({
      secretsVersion: 2,
    });

    // No value in Redis (the build job and its result), the logs, or the audit log.
    const redis = h.kvWrites.join("\n");
    const logs = h.lines.join("\n");
    const audit = JSON.stringify(await h.db.query("SELECT * FROM audit_log"));
    expect(redis).toContain(buildId);
    expect(logs).toContain("env request refused");
    for (const value of [PROJECT_VALUE, PERSONAL_VALUE]) {
      expect(redis).not.toContain(value);
      expect(logs).not.toContain(value);
      expect(audit).not.toContain(value);
    }
  });

  test("adding, replacing, and deleting a project secret each increment the version; a personal secret does not", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    expect(await version(projectId)).toBe(0);
    await putProject(alice, projectId, "TOKEN", "one");
    expect(await version(projectId)).toBe(1);
    await putProject(alice, projectId, "TOKEN", "two");
    expect(await version(projectId)).toBe(2);
    const removed = await alice.client.req(
      "DELETE",
      `/api/projects/${projectId}/secrets/TOKEN`,
    );
    expect(removed.status).toBe(204);
    expect(await version(projectId)).toBe(3);
    // A refused change does not count.
    await putProject(alice, projectId, "HOME", "x");
    await alice.client.req("DELETE", `/api/projects/${projectId}/secrets/NONE`);
    await alice.client.req("PUT", "/api/me/secrets/TOKEN", { value: "x" });
    await alice.client.req("DELETE", "/api/me/secrets/TOKEN");
    expect(await version(projectId)).toBe(3);
  });

  test("a secret change sends one build with the new version to each connected host with a template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const one = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    const two = await connectHost(h, "host-2", {
      host: { autoComplete: false },
    });
    const none = await connectHost(h, "host-3", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-1");
    await readyTemplate(h, projectId, "host-2", "tpl-2");

    await putProject(alice, projectId, "TOKEN", PROJECT_VALUE);
    expect(builds(one.agent)).toHaveLength(1);
    expect(builds(two.agent)).toHaveLength(1);
    expect(builds(none.agent)).toHaveLength(0);
    for (const agent of [one.agent, two.agent]) {
      expect(await job(builds(agent)[0] as string)).toMatchObject({
        kind: "build-template",
        baseCommit: DEFAULT_HEAD,
        secretsVersion: 1,
      });
    }
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "building",
      reason: "secrets-changed",
    });
    // A second change while the builds run starts no second build now.
    await putProject(alice, projectId, "TOKEN", "probe97-second-not-real");
    expect(builds(one.agent)).toHaveLength(1);
    expect(builds(two.agent)).toHaveLength(1);
  });

  test("a spawn while the only ready template is out of date waits with template, then spawns from the new template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    // The change happens while no host is connected for the rebuild.
    await h.db.query(
      "UPDATE projects SET secrets_version = secrets_version + 1 WHERE id = $1",
      [projectId],
    );

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(async () => {
      const [turn] = await turns(alice, threadId);
      return turn?.status === "queued" && turn.waiting === "template";
    });
    expect(spawns(host.agent)).toHaveLength(0);
    // The spawn started the rebuild.
    await until(() => builds(host.agent).length === 1);
    expect(await job(builds(host.agent)[0] as string)).toMatchObject({
      secretsVersion: 1,
    });

    await until(async () => {
      host.agent.completeJobs();
      return spawns(host.agent).length === 1;
    });
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s1`,
    });
  });

  test("a failed rebuild after a secret change spawns from HUSK_TEMPLATE, never from the out-of-date template", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: {
        buildTemplate: () => ({
          ok: false,
          error: { code: "internal", message: ".agents/setup exited with 1" },
        }),
      },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    await putProject(alice, projectId, "TOKEN", PROJECT_VALUE);
    await until(
      async () => (await getTemplate(alice, projectId))?.state === "failed",
    );
    expect(builds(host.agent)).toHaveLength(1);

    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const used = await Promise.all(
      spawns(host.agent).map(
        async (id) => ((await job(id)) as { template: string }).template,
      ),
    );
    expect(used).toEqual(["husk-template"]);
    // The failed build is the newest: the spawn starts no other build.
    expect(builds(host.agent)).toHaveLength(1);
  });

  test("a secret change after a build read the secrets makes its template out of date, and builds once more", async () => {
    const alice = await owner();
    const projectId = await project(alice);
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1", "tpl-old");
    await putProject(alice, projectId, "TOKEN", "probe97-first-not-real");
    expect(builds(host.agent)).toHaveLength(1);
    const first = builds(host.agent)[0] as string;
    expect((await host.agent.requestEnv(first)).ok).toBe(true);

    await putProject(alice, projectId, "TOKEN", PROJECT_VALUE);
    expect(builds(host.agent)).toHaveLength(1);
    host.agent.completeJobs();
    await until(() => builds(host.agent).length === 2);
    const second = builds(host.agent)[1] as string;
    expect(await job(second)).toMatchObject({
      baseCommit: DEFAULT_HEAD,
      secretsVersion: 2,
    });
    const rows = await h.db.query<{ state: string; secrets_version: number }>(
      "SELECT state, secrets_version FROM templates WHERE build_job_id = $1",
      [first],
    );
    expect(rows[0]?.state).toBe("ready");
    expect(Number(rows[0]?.secrets_version)).toBe(1);
    expect(await getTemplate(alice, projectId)).toMatchObject({
      state: "building",
      reason: "secrets-changed",
    });

    // A spawn now waits: the first build's template is out of date.
    const threadId = await thread(alice, projectId);
    await send(alice, threadId);
    await until(
      async () => (await turns(alice, threadId))[0]?.waiting === "template",
    );
    expect(spawns(host.agent)).toHaveLength(0);
    expect((await host.agent.requestEnv(second)).ok).toBe(true);
    await until(async () => {
      host.agent.completeJobs();
      return spawns(host.agent).length === 1;
    });
    expect(
      (await job(spawns(host.agent)[0] as string)) as unknown,
    ).toMatchObject({
      template: `template-${projectId}-${DEFAULT_HEAD.slice(0, 12)}-s2`,
    });
    // The second build read the newest secrets: no third build.
    expect(builds(host.agent)).toHaveLength(2);
  });
});
