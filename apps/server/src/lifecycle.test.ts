import { afterEach, expect, test } from "bun:test";
import type {
  Capacity,
  ClaudeCodeEvent,
  HuskState,
  Job,
  JobError,
} from "@holographic-donkey/protocol";
import type { LifecycleSettings } from "./config.ts";
import {
  type ActiveUser,
  activeUser,
  connectHost,
  type Harness,
  readyTemplate,
  startServer,
  until,
  WEB_ORIGIN,
} from "./test/harness.ts";

// The husk lifecycle (#115) against FakeHostAgent, with short timers. The
// clock is the harness clock, so a test moves time with h.advance().

const REPO = "scratch-org/scratch-repo";
const SHORT: Partial<LifecycleSettings> = {
  pauseAfterWorkMs: 1_000,
  pauseAfterInteractionMs: 2_000,
  stopAfterMs: 30_000,
  deleteAfterMs: 60_000,
  evictionWindowMs: 5_000,
};

let h: Harness;
afterEach(() => h?.close());

async function setup(lifecycle: Partial<LifecycleSettings> = SHORT) {
  h = await startServer({ lifecycle });
  const alice = await activeUser(h, "alice", { admin: true });
  h.github.reach.set("alice-gh", [
    { repo: REPO, private: true, defaultBranch: "main", installationId: 77 },
  ]);
  const start = await alice.client.req("POST", "/api/github/connect", {});
  const state = new URL(start.body.url).searchParams.get("state") as string;
  await alice.client.req(
    "GET",
    `/api/github/callback?code=alice-gh-oauthcode&state=${state}`,
  );
  await alice.client.req("PUT", "/api/me/anthropic-credential", {
    kind: "api-key",
    value: "sk-ant-api03-test-token-not-real",
  });
  const project = await alice.client.req("POST", "/api/projects", {
    repo: REPO,
  });
  expect(project.status).toBe(201);
  const newThread = async () => {
    const reply = await alice.client.req("POST", "/api/threads", {
      projectId: project.body.project.id,
    });
    return reply.body.thread.id as string;
  };
  return { alice, newThread };
}

const send = (user: ActiveUser, threadId: string) =>
  user.client.req("POST", `/api/threads/${threadId}/messages`, {
    turnId: crypto.randomUUID(),
    text: "Go",
  });

const turnsOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}/turns`)).body.turns;

const lastTurn = async (user: ActiveUser, threadId: string) =>
  (await turnsOf(user, threadId)).at(-1);

const threadOf = async (user: ActiveUser, threadId: string) =>
  (await user.client.req("GET", `/api/threads/${threadId}`)).body.thread;

const huskOf = async (threadId: string) =>
  (
    await h.db.query(
      "SELECT id, state FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
      [threadId],
    )
  )[0] as { id: string; state: string };

const sweep = () => h.app.services.turns.husks.sweep();

/** A host with jobs recorded, whose capacity counts its husks' sizes. */
async function host(
  options: {
    memoryMiB?: number;
    /** When false, jobs wait for `agent.completeJobs()`. Default true. */
    autoComplete?: boolean;
    /** Fails a job, as FakeHostAgent's `fail` does. The job is still recorded. */
    fail?: (job: Job) => JobError | undefined;
  } = {},
) {
  const jobs: Job[] = [];
  /** The resumeSessionId of each turn.start, in order. */
  const resumed: (string | null)[] = [];
  // Set after connect; register asks for capacity before that.
  let husks = new Map<string, HuskState>();
  const states = () => [...husks.values()];
  const capacity = (): Capacity => {
    const used = (state: HuskState) =>
      state === "stopped" ? 256 : state === "deleted" ? 0 : 4096;
    const free =
      (options.memoryMiB ?? 63_488) -
      states().reduce((sum, state) => sum + used(state), 0);
    return {
      cpus: { total: 64, free: 64 },
      memoryMiB: {
        total: options.memoryMiB ?? 63_488,
        free: Math.max(0, free),
      },
      diskGiB: { total: 1000, free: 1000 },
      gpus: [],
    };
  };
  const connected = await connectHost(h, "host-1", {
    runner: {
      autoComplete: false,
      events: (start) => {
        resumed.push(start.resumeSessionId);
        return [
          {
            type: "system",
            subtype: "init",
            session_id: "session-abc",
            model: "claude",
          } satisfies ClaudeCodeEvent,
        ];
      },
    },
    host: {
      capacity,
      autoComplete: options.autoComplete,
      fail: (job) => {
        jobs.push(job);
        return options.fail?.(job);
      },
    },
  });
  husks = connected.agent.husks;
  // Turns end only when a test says so, or with finish(). A turn can be
  // running in the database before its runner has it, so tests call
  // finish() on each poll of a wait.
  const finish = () => {
    for (const runner of connected.runners.values()) runner.finishTurns();
  };
  return { ...connected, jobs, resumed, finish };
}

const kinds = (jobs: Job[], huskId: string) =>
  jobs
    .filter((job) => "huskId" in job && job.huskId === huskId)
    .map((job) => job.kind);

test("an idle husk pauses on its timers, an open stream keeps it running, and a message wakes it", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: huskId } = await huskOf(threadId);

  // Past the agent-work timer only: the interaction timer still runs.
  h.advance(1_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("running");

  // An open thread page keeps the husk running past both timers.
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
  for (let i = 0; i < 3; i++) {
    h.advance(1_500);
    await sweep();
  }
  expect((await huskOf(threadId)).state).toBe("running");
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);

  ws.close();
  await until(() => h.app.services.events.watched().length === 0);
  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  expect(fake.agent.husks.get(huskId)).toBe("paused");
  const view = await threadOf(alice, threadId);
  expect(view.husk.state).toBe("paused");
  expect(view.husk.stopsAt).toBe(
    new Date(Date.parse(view.husk.lastUsedAt) + 30_000).toISOString(),
  );

  // A message wakes the paused husk; no new husk.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn", "pause", "wake"]);
  expect(fake.agent.husks.size).toBe(1);
});

test("a paused husk stops, a stopped one is deleted with its backup kept, and the next husk restores it", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: first } = await huskOf(threadId);

  h.advance(2_500);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  h.advance(20_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("paused");
  h.advance(10_000);
  await sweep();
  expect((await huskOf(threadId)).state).toBe("stopped");
  expect(fake.agent.backups.has(first)).toBe(true);
  h.advance(30_000);
  await sweep();
  expect(fake.agent.husks.get(first)).toBe("deleted");
  expect(fake.jobs.filter((job) => job.kind === "delete")).toEqual([
    { kind: "delete", huskId: first, keepBackup: true },
  ]);
  expect(fake.agent.backups.has(first)).toBe(true);

  // The next message makes a new husk on the backup's host, restored.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: second } = await huskOf(threadId);
  expect(second).not.toBe(first);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === second),
  ).toMatchObject({ restoreFrom: first });
  expect((await threadOf(alice, threadId)).husk.restored).toBe(true);
  // The restored husk has the session files, so the turn resumes it.
  expect(fake.resumed).toEqual([null, "session-abc"]);
});

test("a spawn that does not restore the backup clears the Claude Code session, and the thread says so", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(first)).toBe("deleted");
  // The host lost the backup, so the spawn reports restored: false.
  fake.agent.backups.delete(first);
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const { id: second } = await huskOf(threadId);
  expect(
    fake.jobs.find((job) => job.kind === "spawn" && job.huskId === second),
  ).toMatchObject({ restoreFrom: first });
  expect((await threadOf(alice, threadId)).husk.restored).toBe(false);
  // The session ID was cleared before the turn started, so the turn starts
  // a new session. (Its init event then records the new one.)
  expect(fake.resumed).toEqual([null, null]);
});

test("a husk with a queued or running turn is never paused, stopped, or deleted", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  // A second turn is queued behind the first.
  await send(alice, threadId);
  const { id: huskId } = await huskOf(threadId);
  for (let i = 0; i < 5; i++) {
    h.advance(100_000);
    await sweep();
  }
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
  expect(await h.app.services.turns.husks.evict(["host-1"], "other")).toBe(
    false,
  );
  expect(kinds(fake.jobs, huskId)).toEqual(["spawn"]);
});

test("with room for two husks, eviction stops the oldest paused husk, then deletes the oldest stopped one, and skips recent interaction", async () => {
  const { alice, newThread } = await setup();
  // Room for two 4 GiB husks, plus 512 MiB.
  const fake = await host({ memoryMiB: 8_704 });
  const [a, b, c, d] = [
    await newThread(),
    await newThread(),
    await newThread(),
    await newThread(),
  ];
  for (const threadId of [a, b]) {
    await send(alice, threadId);
    await until(
      async () => (await lastTurn(alice, threadId))?.status === "running",
    );
    await until(async () => {
      fake.finish();
      return (await lastTurn(alice, threadId))?.status === "completed";
    });
    h.advance(100);
  }
  h.advance(10_000);
  await sweep();
  const huskA = (await huskOf(a)).id;
  const huskB = (await huskOf(b)).id;
  expect(fake.agent.husks.get(huskA)).toBe("paused");
  expect(fake.agent.husks.get(huskB)).toBe("paused");
  // A terminal or portal use of b, so b is in the eviction window.
  await h.app.services.turns.husks.touch(b);
  // So that c's later use is not at the same time as b's.
  h.advance(100);

  // c has no room: the oldest paused husk (a) stops, then c starts.
  await send(alice, c);
  await until(async () => (await lastTurn(alice, c))?.status === "running");
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, c))?.status === "completed";
  });
  expect(fake.agent.husks.get(huskA)).toBe("stopped");
  expect(fake.agent.husks.get(huskB)).toBe("paused");

  // d has no room: b is in the window and c was just used, so the stopped
  // a is deleted. That frees no memory, so d waits for room.
  await send(alice, d);
  await until(async () => fake.agent.husks.get(huskA) === "deleted");
  await until(async () => (await lastTurn(alice, d))?.waiting === "room");
  await h.app.services.turns.idle();
  expect(fake.jobs.find((job) => job.kind === "delete")).toEqual({
    kind: "delete",
    huskId: huskA,
    keepBackup: true,
  });
  expect(fake.agent.husks.get(huskB)).toBe("paused");
  expect((await lastTurn(alice, d)).status).toBe("queued");

  // After the window, the sweep tries again: b, the oldest paused husk,
  // stops, and d starts with no new message.
  h.advance(10_000);
  await sweep();
  await until(async () => (await lastTurn(alice, d))?.status === "running");
  expect(fake.agent.husks.get(huskB)).toBe("stopped");
  expect((await lastTurn(alice, d)).waiting).toBeNull();
});

test("a sender at the cap waits with cap, holds no room, and starts when the first turn ends", async () => {
  const { alice, newThread } = await setup();
  const set = await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 1 },
  );
  expect(set.status).toBe(200);
  const fake = await host();
  const [first, second] = [await newThread(), await newThread()];
  await send(alice, first);
  await until(async () => (await lastTurn(alice, first))?.status === "running");
  await send(alice, second);
  await until(async () => (await lastTurn(alice, second))?.waiting === "cap");
  await h.app.services.turns.idle();
  expect((await lastTurn(alice, second)).status).toBe("queued");
  // No husk for the second thread: the turn holds no host room.
  expect(fake.agent.husks.size).toBe(1);
  expect(
    await h.db.query("SELECT 1 FROM husks WHERE thread_id = $1", [second]),
  ).toHaveLength(0);

  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, first))?.status === "completed";
  });
  await until(
    async () => (await lastTurn(alice, second))?.status === "running",
  );
  expect((await lastTurn(alice, second)).waiting).toBeNull();
  expect(fake.agent.husks.size).toBe(2);
});

test("a turn that waits for room starts when a capacity message shows room", async () => {
  const { alice, newThread } = await setup();
  let room = false;
  const full: Capacity = {
    cpus: { total: 8, free: 0 },
    memoryMiB: { total: 8192, free: 0 },
    diskGiB: { total: 100, free: 0 },
    gpus: [],
  };
  const fake = await connectHost(h, "host-1", {
    host: {
      capacity: () =>
        room
          ? {
              ...full,
              cpus: { total: 8, free: 8 },
              memoryMiB: { total: 8192, free: 8192 },
              diskGiB: { total: 100, free: 100 },
            }
          : full,
    },
  });
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.waiting === "room",
  );
  expect(fake.agent.husks.size).toBe(0);
  room = true;
  (fake.agent as unknown as { sendCapacity(): void }).sendCapacity();
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "completed",
  );
  expect(fake.agent.husks.size).toBe(1);
});

test("a thread delete sends delete without keepBackup, also for a husk the sweeper deleted", async () => {
  const { alice, newThread } = await setup();
  const fake = await host();
  const threadId = await newThread();
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  const { id: huskId } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(huskId)).toBe("deleted");
  expect(fake.agent.backups.has(huskId)).toBe(true);

  expect(
    (await alice.client.req("DELETE", `/api/threads/${threadId}`)).status,
  ).toBe(204);
  await until(() => !fake.agent.backups.has(huskId));
  expect(fake.jobs.filter((job) => job.kind === "delete").at(-1)).toEqual({
    kind: "delete",
    huskId,
  });
});

/** Fails the first job that `match` accepts, with `code`. */
const failOnce = (code: JobError["code"], match: (job: Job) => boolean) => {
  let done = false;
  return (job: Job): JobError | undefined => {
    if (done || !match(job)) return undefined;
    done = true;
    return { code, message: `test ${code}` };
  };
};

/** Runs a turn to completion, then sweeps until the husk is paused. */
async function pausedThread(
  alice: ActiveUser,
  threadId: string,
  fake: Awaited<ReturnType<typeof host>>,
) {
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  await until(async () => {
    fake.finish();
    return (await lastTurn(alice, threadId))?.status === "completed";
  });
  await h.app.services.turns.idle();
}

test("a capped turn starts when the sender's other start fails", async () => {
  const { alice, newThread } = await setup();
  await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 1 },
  );
  const [first, second] = [await newThread(), await newThread()];
  const fake = await host({
    autoComplete: false,
    fail: failOnce("internal", (job) => job.kind === "spawn"),
  });
  // A ready template, so the first job is the spawn, not a template build.
  const [project] = await h.db.query<{ id: string }>("SELECT id FROM projects");
  await readyTemplate(h, project?.id as string, "host-1");
  // The first spawn waits on the host, so it holds the only slot.
  await send(alice, first);
  await until(() => fake.agent.runningJobIds.length === 1);
  await send(alice, second);
  await until(async () => (await lastTurn(alice, second))?.waiting === "cap");
  fake.agent.completeJobs();
  await until(async () => (await lastTurn(alice, first))?.status === "failed");
  // With no new message, the second turn gets the free slot and runs.
  await until(async () => {
    fake.agent.completeJobs();
    return (await lastTurn(alice, second))?.status === "running";
  });
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(2);
});

test("a cap raised by an admin starts the turns that wait for it", async () => {
  const { alice, newThread } = await setup();
  await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 1 },
  );
  await host();
  const [first, second] = [await newThread(), await newThread()];
  await send(alice, first);
  await until(async () => (await lastTurn(alice, first))?.status === "running");
  await send(alice, second);
  await until(async () => (await lastTurn(alice, second))?.waiting === "cap");
  const set = await alice.client.req(
    "PUT",
    `/api/admin/users/${alice.id}/max-concurrent-turns`,
    { maxConcurrentTurns: 2 },
  );
  expect(set.body).toEqual({
    maxConcurrentTurns: 2,
    defaultMaxConcurrentTurns: 2,
  });
  // The first turn still runs; the second starts beside it.
  await until(
    async () => (await lastTurn(alice, second))?.status === "running",
  );
  expect((await lastTurn(alice, first)).status).toBe("running");
});

test("a failed spawn does not hide the thread's backup from the next spawn", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const fake = await host({ fail: (job) => failNext?.(job) });
  const threadId = await newThread();
  await pausedThread(alice, threadId, fake);
  const { id: first } = await huskOf(threadId);
  for (const ms of [2_500, 30_000, 60_000]) {
    h.advance(ms);
    await sweep();
  }
  expect(fake.agent.husks.get(first)).toBe("deleted");

  // The next spawn fails, so the thread's newest husk is a failed one.
  failNext = failOnce("internal", (job) => job.kind === "spawn");
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "failed",
  );
  // The spawn after it still restores the first husk's backup.
  await send(alice, threadId);
  await until(
    async () => (await lastTurn(alice, threadId))?.status === "running",
  );
  const spawns = fake.jobs.filter((job) => job.kind === "spawn");
  expect(spawns).toHaveLength(3);
  expect(spawns[1]).toMatchObject({ restoreFrom: first });
  expect(spawns[2]).toMatchObject({ restoreFrom: first });
  expect((await threadOf(alice, threadId)).husk.restored).toBe(true);
  expect(fake.resumed).toEqual([null, "session-abc"]);
});

test("a spawn that fails with no-capacity drops its husk, evicts an idle husk, and starts", async () => {
  const { alice, newThread } = await setup();
  // The host reports room, but refuses the second spawn once.
  let spawns = 0;
  const fake = await host({
    fail: (job) =>
      job.kind === "spawn" && ++spawns === 2
        ? { code: "no-capacity", message: "test no-capacity" }
        : undefined,
  });
  const [a, b] = [await newThread(), await newThread()];
  await pausedThread(alice, a, fake);
  h.advance(10_000);
  await sweep();
  const huskA = (await huskOf(a)).id;
  expect(fake.agent.husks.get(huskA)).toBe("paused");

  await send(alice, b);
  // The stop of a sends a capacity report, which starts b again.
  await until(async () => (await lastTurn(alice, b))?.status === "running");
  expect(fake.agent.husks.get(huskA)).toBe("stopped");
  const rows = await h.db.query(
    "SELECT state FROM husks WHERE thread_id = $1 ORDER BY created_at",
    [b],
  );
  // The refused husk row is gone; only the husk that runs is left.
  expect(rows.map((row) => row.state)).toEqual(["running"]);
  expect(fake.jobs.filter((job) => job.kind === "spawn")).toHaveLength(3);
});

test("ensureAwake wakes a paused husk, and a wake with no-capacity evicts and returns nothing", async () => {
  const { alice, newThread } = await setup();
  let failNext: ((job: Job) => JobError | undefined) | undefined;
  const fake = await host({ fail: (job) => failNext?.(job) });
  const [a, b] = [await newThread(), await newThread()];
  await pausedThread(alice, a, fake);
  h.advance(100);
  await pausedThread(alice, b, fake);
  h.advance(10_000);
  await sweep();
  const huskA = (await huskOf(a)).id;
  const huskB = (await huskOf(b)).id;
  expect(fake.agent.husks.get(huskA)).toBe("paused");
  expect(fake.agent.husks.get(huskB)).toBe("paused");
  const husks = h.app.services.turns.husks;

  // The host has no room to wake b: a, the other idle husk, stops.
  failNext = failOnce("no-capacity", (job) => job.kind === "wake");
  expect(await husks.ensureAwake(b)).toBeUndefined();
  await until(() => fake.agent.husks.get(huskA) === "stopped");
  expect(fake.agent.husks.get(huskB)).toBe("paused");

  // The next call wakes b, and touches it.
  h.advance(1_000);
  expect(await husks.ensureAwake(b)).toEqual({
    huskId: huskB,
    hostId: "host-1",
  });
  expect(fake.agent.husks.get(huskB)).toBe("running");
  const view = (await threadOf(alice, b)).husk;
  expect(view.state).toBe("running");
  expect(view.lastUsedAt).toBe(new Date(h.clock.t).toISOString());
  // A running husk comes back as it is, with no new job.
  const jobs = fake.jobs.length;
  expect(await husks.ensureAwake(b)).toEqual({
    huskId: huskB,
    hostId: "host-1",
  });
  expect(fake.jobs.length).toBe(jobs);
});
