import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentEventSchema,
  type ClaudeCodeEvent,
  HUSK_DELETED_REASON,
} from "@holographic-donkey/protocol";
import {
  type ActiveUser,
  activeUser,
  Client,
  connectHost,
  type Harness,
  hostSocket,
  PASSWORD,
  readyTemplate,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { HOST_TIMEOUT_REASON } from "./turns.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

const REPO = "scratch-org/scratch-repo";

async function connectGithub(user: ActiveUser, login: string) {
  h.github.reach.set(login, [
    { repo: REPO, private: true, defaultBranch: "main", installationId: 77 },
  ]);
  const start = await user.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  const back = await user.client.req(
    "GET",
    `/api/github/callback?code=${login}-oauthcode&state=${state}`,
  );
  expect(back.status).toBe(303);
  expect(back.headers.get("location")).toBe("/settings/github?connected=1");
  return state;
}

async function saveCredential(user: ActiveUser, value: string) {
  const reply = await user.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value,
  });
  expect(reply.status).toBe(200);
}

/** alice owns a project and a thread shared with bob; both saved a credential. */
async function sharedThread(githubIdentity: "creator" | "bot" = "creator") {
  const alice = await activeUser(h, "alice");
  const bob = await activeUser(h, "bob");
  await connectGithub(alice, "alice-gh");
  await saveCredential(alice, "sk-ant-api03-alicesecret0001");
  await saveCredential(bob, "sk-ant-api03-bobsecret00002");
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
    githubIdentity,
  });
  expect(project.status).toBe(201);
  const thread = await alice.client.req("POST", "/api/threads", {
    projectId: project.body.project.id,
    title: "Fix the build",
  });
  expect(thread.status).toBe(201);
  const shared = await alice.client.req(
    "POST",
    `/api/threads/${thread.body.thread.id}/members`,
    { username: "bob" },
  );
  expect(shared.status).toBe(201);
  return {
    alice,
    bob,
    projectId: project.body.project.id as string,
    threadId: thread.body.thread.id as string,
  };
}

const turns = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;

describe("turns", () => {
  test("two users' turns on one thread carry each sender's token, and a token dies with its turn", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const sent = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId: crypto.randomUUID(),
        text: "First, from alice",
      },
    );
    expect(sent.status).toBe(202);
    const queuedByBob = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId: crypto.randomUUID(),
        text: "Second, from bob",
      },
    );
    expect(queuedByBob.body.turn.status).toBe("queued");

    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [husk] = [...host.agent.husks.keys()];
    expect(host.agent.husks.get(husk as string)).toBe("running");

    const store = h.app.modelProxyStore;
    const first = await host.agent.requestTurnToken(husk as string);
    if (!first.ok || first.kind !== "turn") throw new Error("no token");
    const firstClaims = await store.findTurnToken(first.token);
    expect(firstClaims?.claims.senderUserId).toBe(alice.id);
    expect(firstClaims?.claims.threadId).toBe(threadId);
    expect(firstClaims?.revoked).toBe(false);
    // Only a hash is stored while the turn runs, plus the sealed token.
    expect(
      JSON.stringify(await h.db.query("SELECT * FROM turn_tokens")),
    ).not.toContain(first.token);

    host.runnerFor(husk as string).finishTurns();
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "running",
    );
    expect((await store.findTurnToken(first.token))?.revoked).toBe(true);

    const second = await host.agent.requestTurnToken(husk as string);
    if (!second.ok || second.kind !== "turn") throw new Error("no token");
    expect(second.token).not.toBe(first.token);
    expect((await store.findTurnToken(second.token))?.claims.senderUserId).toBe(
      bob.id,
    );

    host.runnerFor(husk as string).finishTurns();
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "completed",
    );
    expect((await store.findTurnToken(second.token))?.revoked).toBe(true);
    const none = await host.agent.requestTurnToken(husk as string);
    expect(none).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    // Both turns ran in one husk, spawned once.
    expect(host.agent.husks.size).toBe(1);
  });

  test("a message sent twice with the same turn ID starts one turn", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1");
    const turnId = crypto.randomUUID();
    const replies = await Promise.all(
      [1, 2, 3].map(() =>
        alice.client.req("POST", `/api/threads/${threadId}/messages`, {
          turnId,
          text: "Only once",
        }),
      ),
    );
    for (const reply of replies) {
      expect(reply.status).toBe(202);
      expect(reply.body.turn.id).toBe(turnId);
    }
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "completed",
    );
    const after = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId,
        text: "Only once",
      },
    );
    expect(after.body.turn.status).toBe("completed");
    expect(await turns(alice, threadId)).toHaveLength(1);
    const runner = [...host.runners.values()][0];
    expect(runner?.starts.get(turnId)).toBe(1);
    // Another user cannot reuse the turn ID.
    const stolen = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId,
        text: "Mine now",
      },
    );
    expect(stolen.status).toBe(409);
  });

  test("every agent event reaches the browser stream and the event log, with one turn.ended", async () => {
    const event: ClaudeCodeEvent = {
      type: "system",
      subtype: "init",
      session_id: "session-abc",
      model: "claude",
    };
    const { alice, threadId } = await sharedThread();
    await connectHost(h, "host-1", { runner: { events: () => [event] } });
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const received: { type: string; seq?: number; event?: unknown }[] = [];
    ws.onmessage = (m) => received.push(JSON.parse(String(m.data)));
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Go",
    });
    await until(() =>
      received.some(
        (m) =>
          m.type === "agent-event" &&
          (m.event as { type: string }).type === "turn.ended",
      ),
    );
    const agentEvents = received.filter((m) => m.type === "agent-event");
    expect(agentEvents.map((m) => (m.event as { type: string }).type)).toEqual([
      "turn.started",
      "turn.event",
      "turn.ended",
    ]);
    for (const m of agentEvents) AgentEventSchema.parse(m.event);
    ws.close();
    const log = await alice.client.req(
      "GET",
      `/api/threads/${threadId}/events?afterSeq=0`,
    );
    expect(log.body.events.map((e: { seq: number }) => e.seq)).toEqual(
      agentEvents.map((m) => m.seq),
    );
    // The next turn resumes the Claude Code session.
    const rows = await h.db.query(
      "SELECT claude_session_id FROM threads WHERE id = $1",
      [threadId],
    );
    expect(rows[0]?.claude_session_id).toBe("session-abc");
  });

  test("cancel stops a running turn; a deleted husk fails its turn", async () => {
    const { alice, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Long",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "cancelled",
    );
    const again = await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    expect(again.body.error.code).toBe("turn-ended");

    const next = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: next,
      text: "Again",
    });
    await until(
      async () => (await turns(alice, threadId))[1]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()];
    await h.app.services.turns.huskState("host-1", {
      type: "husk.state",
      huskId: huskId as string,
      state: "deleted",
      at: new Date().toISOString(),
    });
    const ended = (await turns(alice, threadId))[1];
    expect(ended.status).toBe("failed");
    expect(ended.reason).toBe(HUSK_DELETED_REASON);
  });

  test("a turn fails when its sender's credential is rejected", async () => {
    const { alice, threadId } = await sharedThread();
    await connectHost(h, "host-1", { runner: { autoComplete: false } });
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Hi",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    await h.app.services.turns.failForCredential(
      turnId,
      "Your Anthropic credential was rejected.",
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(
      "Your Anthropic credential was rejected.",
    );
  });

  test("a message needs the sender's Anthropic credential", async () => {
    const { bob, threadId } = await sharedThread();
    await bob.client.req("DELETE", "/api/me/anthropic-credential");
    const reply = await bob.client.req(
      "POST",
      `/api/threads/${threadId}/messages`,
      {
        turnId: crypto.randomUUID(),
        text: "Hi",
      },
    );
    expect(reply.body.error.code).toBe("anthropic-credential-missing");
  });
});

describe("GitHub tokens", () => {
  test("a husk gets a token only for its project's repo, as the thread's creator", async () => {
    const { bob, threadId } = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Push it",
    });
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const ok = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "write",
    });
    // Bob sent the message, but the branch is pushed as alice, the creator.
    expect(ok).toMatchObject({
      ok: true,
      kind: "github",
      identity: { kind: "creator", login: "alice-gh" },
    });
    const other = await host.agent.requestGithubToken(huskId as string, {
      repo: "scratch-org/other-repo",
      permission: "read",
    });
    expect(other).toMatchObject({
      ok: false,
      error: { code: "repo-not-allowed" },
    });
    // The husk gets a token narrowed to the repo and permission, never the
    // creator's full user token, which stays sealed in Postgres.
    if (!ok.ok || ok.kind !== "github") throw new Error("no token");
    expect(h.github.scoped).toHaveLength(1);
    const scoped = h.github.scoped[0];
    expect(scoped).toMatchObject({
      token: ok.token,
      repo: REPO,
      permission: "write",
    });
    expect(ok.token).not.toBe(scoped?.from);
    const stored = JSON.stringify(
      await h.db.query("SELECT * FROM github_connections"),
    );
    expect(stored).not.toContain(scoped?.from as string);
    // After the turn ends, the husk gets no GitHub token.
    await bob.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "cancelled",
    );
    const late = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "read",
    });
    expect(late).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  test("while a spawn runs, a creating husk gets only a read token for its project's repo", async () => {
    const { alice, threadId, projectId } = await sharedThread("creator");
    // The spawn job stays open, as it does while a real host clones the repo.
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
    });
    await readyTemplate(h, projectId, "host-1");
    const turnId = crypto.randomUUID();
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Clone it",
    });
    await until(() => host.agent.runningJobIds.length === 1);
    const [husk] = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM husks WHERE thread_id = $1",
      [threadId],
    );
    expect(husk?.state).toBe("creating");
    expect((await turns(alice, threadId))[0]?.status).toBe("queued");
    const huskId = husk?.id as string;

    const read = await host.agent.requestGithubToken(huskId, {
      repo: REPO.toUpperCase(),
      permission: "read",
    });
    expect(read).toMatchObject({
      ok: true,
      kind: "github",
      identity: { kind: "creator", login: "alice-gh" },
    });
    expect(h.github.scoped.at(-1)).toMatchObject({
      repo: REPO,
      permission: "read",
    });

    const write = await host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "write",
    });
    expect(write).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    const other = await host.agent.requestGithubToken(huskId, {
      repo: "scratch-org/other-repo",
      permission: "read",
    });
    expect(other).toMatchObject({
      ok: false,
      error: { code: "repo-not-allowed" },
    });
    const turn = await host.agent.requestTurnToken(huskId);
    expect(turn).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
    expect(h.github.scoped).toHaveLength(1);

    // With no queued or running turn, the creating husk gets no token.
    await alice.client.req(
      "POST",
      `/api/threads/${threadId}/turns/${turnId}/cancel`,
      {},
    );
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "cancelled",
    );
    const late = await host.agent.requestGithubToken(huskId, {
      repo: REPO,
      permission: "read",
    });
    expect(late).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  /** A thread whose first turn is queued while host-1 spawns its husk. */
  async function creatingHusk() {
    const shared = await sharedThread("creator");
    const host = await connectHost(h, "host-1", {
      host: { autoComplete: false },
      runner: { autoComplete: false },
    });
    await readyTemplate(h, shared.projectId, "host-1");
    const turnId = crypto.randomUUID();
    await shared.alice.client.req(
      "POST",
      `/api/threads/${shared.threadId}/messages`,
      { turnId, text: "Clone it" },
    );
    await until(() => host.agent.runningJobIds.length === 1);
    const [husk] = await h.db.query<{ id: string; state: string }>(
      "SELECT id, state FROM husks WHERE thread_id = $1",
      [shared.threadId],
    );
    expect(husk?.state).toBe("creating");
    return { ...shared, host, turnId, huskId: husk?.id as string };
  }

  const readToken = (
    agent: Awaited<ReturnType<typeof connectHost>>["agent"],
    huskId: string,
  ) => agent.requestGithubToken(huskId, { repo: REPO, permission: "read" });

  test("a host gets no token and changes no state for a husk on another host", async () => {
    const { alice, threadId, host, huskId } = await creatingHusk();
    const other = await connectHost(h, "host-2");

    const requests = [
      { kind: "github", repo: REPO, permission: "read" },
      { kind: "github", repo: REPO, permission: "write" },
      { kind: "turn" },
    ] as const;
    /**
     * host-2 asks for each kind of token, through its connection and straight
     * to Turns, and gets the answer for an unknown husk.
     */
    const expectRefused = async () => {
      const replies = [
        await readToken(other.agent, huskId),
        await other.agent.requestGithubToken(huskId, {
          repo: REPO,
          permission: "write",
        }),
        await other.agent.requestTurnToken(huskId),
      ];
      for (const request of requests) {
        replies.push(
          await h.app.services.turns.token("host-2", {
            type: "token.request",
            requestId: crypto.randomUUID(),
            huskId,
            request,
          }),
        );
      }
      for (const reply of replies) {
        expect(reply).toEqual({
          ok: false,
          error: {
            code: "no-active-turn",
            message: "This host has no such husk.",
          },
        });
      }
    };

    // While the husk is creating, host-1 gets a read token and host-2 gets none.
    expect(await readToken(host.agent, huskId)).toMatchObject({ ok: true });
    await expectRefused();
    expect(h.github.scoped).toHaveLength(1);

    host.agent.completeJobs();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    expect(await host.agent.requestTurnToken(huskId)).toMatchObject({
      ok: true,
    });
    await expectRefused();
    expect(h.github.scoped).toHaveLength(1);
    expect(h.lines.join("\n")).toContain(
      "token refused: the husk is on another host",
    );

    // A report from host-2 does not delete host-1's husk or end its turn.
    await h.app.services.turns.huskState("host-2", {
      type: "husk.state",
      huskId,
      state: "deleted",
      at: new Date().toISOString(),
    });
    const [husk] = await h.db.query("SELECT state FROM husks WHERE id = $1", [
      huskId,
    ]);
    expect(husk?.state).toBe("running");
    expect((await turns(alice, threadId))[0]?.status).toBe("running");
  });

  test("a creating husk gets no read token after its spawn fails", async () => {
    const { alice, threadId, host, huskId } = await creatingHusk();
    // The fake host fails a spawn for a husk it already has.
    host.agent.husks.set(huskId, "running");
    host.agent.completeJobs();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect(await readToken(host.agent, huskId)).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  test("a creating husk gets no read token after its spawn times out", async () => {
    await h.close();
    h = await startServer({ jobTimeoutMs: 500 });
    const { alice, threadId, host, huskId } = await creatingHusk();
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(HOST_TIMEOUT_REASON);
    // The spawn may still finish, so the husk stays creating.
    const [husk] = await h.db.query("SELECT state FROM husks WHERE id = $1", [
      huskId,
    ]);
    expect(husk?.state).toBe("creating");
    expect(await readToken(host.agent, huskId)).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  test("a creating husk gets no read token after its thread is deleted", async () => {
    const { alice, threadId, host, huskId } = await creatingHusk();
    expect(await readToken(host.agent, huskId)).toMatchObject({ ok: true });
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    expect(await readToken(host.agent, huskId)).toMatchObject({
      ok: false,
      error: { code: "no-active-turn" },
    });
  });

  test("a bot project gets a repo-scoped installation token", async () => {
    const { alice, threadId } = await sharedThread("bot");
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "x",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const ok = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "read",
    });
    expect(ok).toMatchObject({
      ok: true,
      identity: { kind: "bot", login: "hd-test[bot]" },
    });
    expect(h.github.minted).toEqual([
      { installationId: 77, repo: REPO, permission: "read" },
    ]);
  });

  test("a project needs a repo the user's connection reaches", async () => {
    const alice = await activeUser(h, "alice");
    const none = await alice.client.req("POST", "/api/projects", {
      repo: REPO,
    });
    expect(none.body.error.code).toBe("github-not-connected");
    await connectGithub(alice, "alice-gh");
    const far = await alice.client.req("POST", "/api/projects", {
      repo: "someone/else",
    });
    expect(far.body.error.code).toBe("repo-not-reachable");
  });

  test("the OAuth state works one time and only for its session", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    const start = await alice.client.req("POST", "/api/github/connect", {});
    const state = new URL(start.body.url).searchParams.get("state");
    const stolen = await bob.client.req(
      "GET",
      `/api/github/callback?code=bob-x&state=${state}`,
    );
    expect(stolen.headers.get("location")).toBe(
      "/settings/github?error=csrf-invalid",
    );
    const ok = await alice.client.req(
      "GET",
      `/api/github/callback?code=alice-x&state=${state}`,
    );
    expect(ok.headers.get("location")).toBe("/settings/github?connected=1");
    const replay = await alice.client.req(
      "GET",
      `/api/github/callback?code=alice-y&state=${state}`,
    );
    expect(replay.headers.get("location")).toBe(
      "/settings/github?error=csrf-invalid",
    );
  });
});

describe("turn tokens are wiped on every way a turn ends", () => {
  /** Starts a turn that keeps running, and returns its token. */
  async function runningTurn() {
    const shared = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    const turnId = crypto.randomUUID();
    await shared.alice.client.req(
      "POST",
      `/api/threads/${shared.threadId}/messages`,
      {
        turnId,
        text: "Long task",
      },
    );
    await until(
      async () =>
        (await turns(shared.alice, shared.threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const reply = await host.agent.requestTurnToken(huskId as string);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    return {
      ...shared,
      host,
      turnId,
      huskId: huskId as string,
      token: reply.token,
    };
  }

  /** The turn ended, its token is wiped and revoked, and the proxy refuses it. */
  async function expectWiped(turnId: string, token: string) {
    const [row] = await h.db.query(
      "SELECT token_sealed, revoked_at FROM turn_tokens WHERE turn_id = $1",
      [turnId],
    );
    expect(row?.token_sealed).toBeNull();
    expect(row?.revoked_at).not.toBeNull();
    expect((await h.app.modelProxyStore.findTurnToken(token))?.revoked).toBe(
      true,
    );
    expect(await h.app.services.turns.lookupToken(token)).toBeUndefined();
  }

  for (const state of ["failed", "stopped"] as const) {
    test(`a ${state} husk report ends the turn, and the thread can go on`, async () => {
      const { alice, threadId, turnId, huskId, token, host } =
        await runningTurn();
      await h.app.services.turns.huskState("host-1", {
        type: "husk.state",
        huskId,
        state,
        at: new Date().toISOString(),
        ...(state === "failed" ? { reason: "disk full" } : {}),
      });
      const [turn] = await turns(alice, threadId);
      expect(turn.status).toBe("failed");
      await expectWiped(turnId, token);
      if (state === "failed") {
        expect(turn.reason).toContain("disk full");
        // The thread is not stuck: the next turn runs in a new husk.
        await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
          turnId: crypto.randomUUID(),
          text: "Again",
        });
        await until(
          async () => (await turns(alice, threadId))[1]?.status === "running",
        );
        expect(host.agent.husks.size).toBe(2);
      }
    });
  }

  test("deleting a thread while its host is away ends the turn", async () => {
    const { alice, threadId, turnId, token, host } = await runningTurn();
    host.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-1"));
    expect(
      (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(204);
    const [row] = await h.db.query(
      "SELECT status, reason FROM turns WHERE id = $1",
      [turnId],
    );
    expect(row?.status).toBe("failed");
    await expectWiped(turnId, token);
  });

  test("a cancel or a rejected credential with the channel closed ends the turn here", async () => {
    const first = await runningTurn();
    first.host.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-1"));
    await first.alice.client.req(
      "POST",
      `/api/threads/${first.threadId}/turns/${first.turnId}/cancel`,
      {},
    );
    expect((await turns(first.alice, first.threadId))[0].status).toBe(
      "cancelled",
    );
    await expectWiped(first.turnId, first.token);

    // A second turn, failed for its credential while the channel is closed.
    await first.host.connect();
    const next = crypto.randomUUID();
    await first.alice.client.req(
      "POST",
      `/api/threads/${first.threadId}/messages`,
      {
        turnId: next,
        text: "Again",
      },
    );
    await until(
      async () =>
        (await turns(first.alice, first.threadId))[1]?.status === "running",
    );
    const reply = await first.host.agent.requestTurnToken(first.huskId);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    first.host.agent.disconnect();
    await until(() => !h.app.services.hub.isConnected("host-1"));
    await h.app.services.turns.failForCredential(next, "Credential rejected.");
    expect((await turns(first.alice, first.threadId))[1].status).toBe("failed");
    await expectWiped(next, reply.token);
  });

  test("the sweep wipes tokens that have expired", async () => {
    const { turnId, token } = await runningTurn();
    expect(await h.app.services.turns.sweepExpiredTokens()).toBe(0);
    h.advance(12 * 3_600_000 + 1000);
    expect(await h.app.services.turns.sweepExpiredTokens()).toBe(1);
    const [row] = await h.db.query(
      "SELECT token_sealed FROM turn_tokens WHERE turn_id = $1",
      [turnId],
    );
    expect(row?.token_sealed).toBeNull();
    expect((await h.app.modelProxyStore.findTurnToken(token))?.revoked).toBe(
      true,
    );
  });
});

describe("access", () => {
  test("a user cannot read or change another user's thread, project, or credential", async () => {
    const { alice, projectId, threadId } = await sharedThread();
    const eve = await activeUser(h, "eve");
    const denied: [string, string, unknown?][] = [
      ["GET", `/api/threads/${threadId}`],
      ["GET", `/api/threads/${threadId}/turns`],
      ["GET", `/api/threads/${threadId}/events`],
      ["PATCH", `/api/threads/${threadId}`, { title: "mine" }],
      ["DELETE", `/api/threads/${threadId}`],
      ["POST", `/api/threads/${threadId}/members`, { username: "eve" }],
      [
        "POST",
        `/api/threads/${threadId}/messages`,
        { turnId: crypto.randomUUID(), text: "hi" },
      ],
      ["GET", `/api/projects/${projectId}`],
      ["PATCH", `/api/projects/${projectId}`, { baseBranch: "x" }],
      ["DELETE", `/api/projects/${projectId}`],
      ["POST", "/api/threads", { projectId }],
    ];
    await eve.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: "sk-ant-api03-eveeveeve",
    });
    for (const [method, path, payload] of denied) {
      const reply = await eve.client.req(method, path, payload);
      expect([method, path, reply.status]).toEqual([method, path, 404]);
    }
    expect((await eve.client.req("GET", "/api/threads")).body.threads).toEqual(
      [],
    );
    expect(
      (await eve.client.req("GET", "/api/projects")).body.projects,
    ).toEqual([]);
    // Each user sees only their own credential, and only its last 4 characters.
    const mine = await eve.client.req("GET", "/api/me/anthropic-credential");
    expect(mine.body.credential.last4).toBe("eeve");
    const alices = await alice.client.req(
      "GET",
      "/api/me/anthropic-credential",
    );
    expect(alices.body.credential).toEqual({
      kind: "api-key",
      last4: "0001",
      updatedAt: expect.any(String),
    });
    expect(JSON.stringify(alices.body)).not.toContain("alicesecret");
    const sealed = JSON.stringify(
      await h.db.query("SELECT * FROM anthropic_credentials"),
    );
    expect(sealed).not.toContain("alicesecret");
    // A stream for another user's thread does not open.
    const refused = await fetch(`${h.base}/api/threads/${threadId}/stream`, {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${eve.client.session}`,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    expect(refused.status).toBe(404);
  });

  test("a member who is not the creator cannot share, rename, or delete; a removed member loses access", async () => {
    const { alice, bob, threadId } = await sharedThread();
    await activeUser(h, "carol");
    expect(
      (await bob.client.req("GET", `/api/threads/${threadId}`)).status,
    ).toBe(200);
    expect(
      (
        await bob.client.req("POST", `/api/threads/${threadId}/members`, {
          username: "carol",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await bob.client.req("PATCH", `/api/threads/${threadId}`, {
          title: "x",
        })
      ).status,
    ).toBe(403);
    expect(
      (await bob.client.req("DELETE", `/api/threads/${threadId}`)).status,
    ).toBe(403);
    expect(
      (
        await bob.client.req(
          "DELETE",
          `/api/threads/${threadId}/members/${alice.id}`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await alice.client.req(
          "DELETE",
          `/api/threads/${threadId}/members/${bob.id}`,
        )
      ).status,
    ).toBe(204);
    expect(
      (await bob.client.req("GET", `/api/threads/${threadId}`)).status,
    ).toBe(404);
    const audit = await h.db.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE action LIKE 'thread.%'",
    );
    expect(audit.map((a) => a.action)).toEqual([
      "thread.member-added",
      "thread.member-removed",
    ]);
  });

  test("the thread stream checks Origin and the session before it opens", async () => {
    const { alice, threadId } = await sharedThread();
    const upgrade = {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    };
    const url = `${h.base}/api/threads/${threadId}/stream`;
    const badOrigin = await fetch(url, {
      headers: {
        ...upgrade,
        origin: "https://evil.example",
        cookie: `__Host-hd_session=${alice.client.session}`,
      },
    });
    expect(badOrigin.status).toBe(403);
    const noSession = await fetch(url, {
      headers: { ...upgrade, origin: WEB_ORIGIN },
    });
    expect(noSession.status).toBe(401);
  });

  test("the thread stream needs an active session, not one waiting for a second factor", async () => {
    const { threadId } = await sharedThread();
    const half = new Client(h);
    await half.req("GET", "/api/auth/csrf");
    const login = await half.req("POST", "/api/auth/login", {
      username: "alice",
      password: PASSWORD,
    });
    expect(login.body.stage).toBe("second-factor");
    const refused = await fetch(`${h.base}/api/threads/${threadId}/stream`, {
      headers: {
        origin: WEB_ORIGIN,
        cookie: `__Host-hd_session=${half.session}`,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    expect(refused.status).toBe(401);
  });

  test("an open stream closes when its session is revoked", async () => {
    const { alice, threadId } = await sharedThread();
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (event) => resolve(event.code);
    });
    await alice.client.req("POST", "/api/auth/logout", {});
    expect(await closed).toBe(4401);
  });
});

describe("listeners", () => {
  test("host and model proxy routes live only on the husk listener", async () => {
    const onWeb = await fetch(`${h.base}/hosts/connect`);
    expect(onWeb.status).toBe(404);
    expect(
      (await fetch(`${h.base}/model-proxy/v1/messages`, { method: "POST" }))
        .status,
    ).toBe(404);
    expect((await fetch(`${h.huskBase}/api/session`)).status).toBe(404);
    expect((await fetch(`${h.huskBase}/api/auth/csrf`)).status).toBe(404);
  });

  test("a host needs its token and may not send an Origin header", async () => {
    const url = `${h.huskBase}/hosts/connect`;
    expect((await fetch(url)).status).toBe(401);
    expect(
      (await fetch(url, { headers: { authorization: "Bearer hdh_wrong" } }))
        .status,
    ).toBe(401);
    const host = await connectHost(h, "host-1");
    expect(host.reply.type).toBe("register.accepted");
    const withOrigin = await fetch(url, {
      headers: { authorization: `Bearer ${host.token}`, origin: WEB_ORIGIN },
    });
    expect(withOrigin.status).toBe(403);
  });

  test("a host token works only for its own host ID", async () => {
    const host = await connectHost(h, "host-1");
    const { FakeHostAgent } = await import("@holographic-donkey/protocol");
    const impostor = new FakeHostAgent({ hostId: "host-2" });
    const reply = await impostor.connect(await hostSocket(h, host.token));
    expect(reply).toMatchObject({
      type: "register.rejected",
      reason: "unknown-host",
    });
  });
});

describe("logs", () => {
  test("never contain passwords, session IDs, tokens, credentials, or secrets from URLs", async () => {
    const { alice, threadId } = await sharedThread();
    const admin = await activeUser(h, "admin", { admin: true });
    const invite = await admin.client.req("POST", "/api/admin/invites", {});
    const inviteToken = invite.body.invite.url.split("/invite/")[1];
    const guest = new Client(h);
    await guest.req("GET", "/api/auth/csrf");
    await guest.req("GET", `/api/invites/${inviteToken}`);
    await guest.req("POST", `/api/invites/${inviteToken}/accept`, {
      username: "carol",
      displayName: "Carol",
      password: "carols very long password",
    });
    await guest.req("POST", "/api/auth/login", {
      username: "alice",
      password: "a wrong password guess",
    });
    const state = await connectGithub(alice, "alice-gh");
    await alice.client.req(
      "GET",
      "/api/github/callback?code=alice-leakedcode&state=leakedstate123",
    );
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "x",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const turn = await host.agent.requestTurnToken(huskId as string);
    const gh = await host.agent.requestGithubToken(huskId as string, {
      repo: REPO,
      permission: "write",
    });
    // A failure that carries a token in its message is masked too.
    h.app.services.log.error("upstream failed", {
      error: new Error(`bad ${turn.ok ? turn.token : ""}`),
    });

    const secrets = [
      "correct horse battery staple 42",
      "carols very long password",
      "a wrong password guess",
      alice.client.session,
      alice.client.csrf,
      guest.csrf,
      inviteToken,
      state,
      "alice-oauthcode",
      "leakedcode",
      "leakedstate123",
      host.token,
      turn.ok ? turn.token : "",
      gh.ok && gh.kind === "github" ? gh.token : "",
      "sk-ant-api03-alicesecret0001",
      "sk-ant-api03-bobsecret00002",
    ];
    const text = h.lines.join("\n");
    expect(h.lines.length).toBeGreaterThan(20);
    for (const secret of secrets) {
      expect(secret).toBeTruthy();
      expect(text).not.toContain(secret as string);
    }
    expect(text).toContain('"route":"/api/invites/:token"');
    expect(text).toContain('"route":"/api/github/callback"');
  });
});

describe("job timeout", () => {
  test("a host that does not answer fails the turn instead of holding the thread", async () => {
    await h.close();
    h = await startServer({ jobTimeoutMs: 100 });
    const { alice, threadId, projectId } = await sharedThread();
    await connectHost(h, "host-1", { host: { autoComplete: false } });
    await readyTemplate(h, projectId, "host-1");
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Spawn never ends",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toBe(HOST_TIMEOUT_REASON);
  });
});

describe("model proxy", () => {
  /** One model call from the husk, as Claude Code makes it with the turn token. */
  const call = (token: string) =>
    fetch(`${h.huskBase}/model-proxy/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token, "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-test",
        stream: true,
        messages: [],
      }),
    });

  test("a call uses the sender's credential and is billed to the sender", async () => {
    const { alice, bob, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    // Browsers watching the thread get the turn's new usage.
    const ws = new WebSocket(
      `${h.base.replace("http", "ws")}/api/threads/${threadId}/stream`,
      {
        headers: {
          origin: WEB_ORIGIN,
          cookie: `__Host-hd_session=${alice.client.session}`,
        },
      } as never,
    );
    const streamed: {
      type: string;
      turn?: { usage: { outputTokens: number } };
    }[] = [];
    ws.onmessage = (m) => streamed.push(JSON.parse(String(m.data)));
    await new Promise((resolve) => {
      ws.onopen = resolve;
    });
    const turnId = crypto.randomUUID();
    await bob.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId,
      text: "Hi",
    });
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const reply = await host.agent.requestTurnToken(huskId as string);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    const response = await call(reply.token);
    expect(response.status).toBe(200);
    await response.text();
    expect(h.anthropic.calls.at(-1)?.apiKey).toBe(
      "sk-ant-api03-bobsecret00002",
    );
    await until(
      async () => (await turns(bob, threadId))[0]?.usage.outputTokens === 11,
    );
    const [turn] = await turns(bob, threadId);
    expect(turn.usage).toEqual({
      inputTokens: 7,
      outputTokens: 11,
      cacheCreationInputTokens: 3,
      cacheReadInputTokens: 2,
    });
    expect(
      (await bob.client.req("GET", "/api/me/usage")).body.total.outputTokens,
    ).toBe(11);
    await until(() =>
      streamed.some(
        (m) => m.type === "turn" && m.turn?.usage.outputTokens === 11,
      ),
    );
    ws.close();
    expect(
      (await alice.client.req("GET", "/api/me/usage")).body.total.outputTokens,
    ).toBe(0);
    // The web listener does not serve the proxy.
    const onWeb = await fetch(`${h.base}/model-proxy/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": reply.token },
    });
    expect(onWeb.status).toBe(404);
    // After the turn ends, the token is refused.
    host.runnerFor(huskId as string).finishTurns();
    await until(
      async () => (await turns(bob, threadId))[0]?.status === "completed",
    );
    expect((await call(reply.token)).status).toBe(401);
  });

  test("a credential that Anthropic rejects fails the turn", async () => {
    const { alice, threadId } = await sharedThread();
    const host = await connectHost(h, "host-1", {
      runner: { autoComplete: false },
    });
    await alice.client.req("POST", `/api/threads/${threadId}/messages`, {
      turnId: crypto.randomUUID(),
      text: "Hi",
    });
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "running",
    );
    const [huskId] = [...host.agent.husks.keys()] as string[];
    const reply = await host.agent.requestTurnToken(huskId as string);
    if (!reply.ok || reply.kind !== "turn") throw new Error("no token");
    h.anthropic.answer = "reject";
    expect((await call(reply.token)).status).toBe(401);
    await until(
      async () => (await turns(alice, threadId))[0]?.status === "failed",
    );
    expect((await turns(alice, threadId))[0].reason).toContain(
      "Anthropic rejected the sender's credential",
    );
  });
});

describe("routing", () => {
  test("a wrong method gets the same 404 as an unknown path", async () => {
    const alice = await activeUser(h, "alice");
    for (const [method, path] of [
      ["PUT", "/api/threads"],
      ["DELETE", "/api/session"],
      ["POST", "/api/no-such-route"],
    ] as const) {
      const reply = await alice.client.req(method, path, {});
      expect([method, path, reply.status, reply.body.error.code]).toEqual([
        method,
        path,
        404,
        "not-found",
      ]);
    }
  });

  test("a static path cannot leave the web UI's directory, even into a sibling with the same prefix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hd-static-"));
    await Bun.write(join(dir, "dist", "index.html"), "INDEX");
    await Bun.write(join(dir, "dist", "app.js"), "APP");
    await Bun.write(join(dir, "dist-old", "x"), "SIBLING SECRET");
    await Bun.write(join(dir, "outside"), "OUTSIDE");
    await h.close();
    h = await startServer({ webDistDir: join(dir, "dist") });
    const get = async (path: string) =>
      (await fetch(`${h.base}${path}`)).text();
    expect(await get("/app.js")).toBe("APP");
    expect(await get("/threads/123")).toBe("INDEX");
    expect(await get("/..%2Fdist-old%2Fx")).toBe("INDEX");
    expect(await get("/..%2Foutside")).toBe("INDEX");
    await rm(dir, { recursive: true });
  });
});
