import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Job } from "@holographic-donkey/protocol";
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
