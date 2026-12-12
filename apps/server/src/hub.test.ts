import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  createTransportPair,
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  encodeControl,
  FakeHostAgent,
  type FakeHostAgentOptions,
  type Frame,
  type HuskStateReport,
  PROTOCOL_VERSION,
  type Transport,
} from "@holographic-donkey/protocol";
import { createTestDb, type Db } from "./db.ts";
import { HostHub } from "./hub.ts";
import { MemoryKv } from "./kv.ts";
import { createLogger } from "./log.ts";

let db: Db;
let hub: HostHub;
let reports: HuskStateReport[];
/** Every frame on every connection, checked against the validators. */
let frames: { from: "host" | "control-plane"; frame: Frame }[];

beforeEach(async () => {
  db = await createTestDb();
  reports = [];
  frames = [];
  hub = new HostHub(
    db,
    new MemoryKv(),
    createLogger(() => {}),
  );
  hub.handlers = {
    env: async () => ({ ok: true, entries: [] }),
    token: async () => ({
      ok: false,
      error: { code: "no-active-turn", message: "none" },
    }),
    huskState: async (_hostId, report) => {
      reports.push(report);
    },
    registered: async () => {},
    capacity: () => {},
    disconnected: () => {},
  };
  await db.query("INSERT INTO hosts (id, token_hash) VALUES ('host-1', 'x')");
});

afterEach(async () => {
  hub.closeAll();
  // Every frame either side sent passes the packages/protocol validators.
  for (const { from, frame } of frames) {
    if (typeof frame === "string") {
      if (from === "host") decodeHostMessage(frame);
      else decodeControlPlaneMessage(frame);
    } else {
      decodeStreamFrame(frame);
    }
  }
  await db.close();
});

/** A transport pair that records frames, with the hub on one end. */
function pair(hostId = "host-1"): Transport {
  const [hostEnd, hubEnd] = createTransportPair();
  const tap = (end: Transport, from: "host" | "control-plane"): void => {
    const send = end.send.bind(end);
    end.send = (frame) => {
      frames.push({ from, frame });
      send(frame);
    };
  };
  tap(hostEnd, "host");
  tap(hubEnd, "control-plane");
  hub.accept(hubEnd, hostId);
  return hostEnd;
}

async function connect(options: Partial<FakeHostAgentOptions> = {}) {
  const agent = new FakeHostAgent({ hostId: "host-1", ...options });
  const reply = await agent.connect(pair());
  return { agent, reply };
}

async function huskRow(huskId: string, state = "creating") {
  await db.query(
    "INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity) SELECT 'p', id, 'o/r', 'main', '{}'::jsonb, 'creator' FROM users LIMIT 1 ON CONFLICT DO NOTHING",
  );
  await db.query(
    "INSERT INTO threads (id, project_id, creator_user_id, title) SELECT $1, 'p', owner_user_id, 't' FROM projects WHERE id = 'p'",
    [`thread-${huskId}`],
  );
  await db.query(
    "INSERT INTO husks (id, thread_id, host_id, state) VALUES ($1, $2, 'host-1', $3)",
    [huskId, `thread-${huskId}`, state],
  );
}

const project = {
  id: "p",
  repo: "o/r",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
  githubIdentity: "creator" as const,
};
const spawn = (huskId: string) => ({
  kind: "spawn" as const,
  huskId,
  project,
  template: "husk-template",
  size: project.huskSize,
  gpus: 0,
});

test("runs spawn, exec, pause, wake, and delete against FakeHostAgent", async () => {
  const { agent, reply } = await connect({
    exec: (job) => ({ exitCode: 3, stdout: job.command.join(","), stderr: "" }),
  });
  expect(reply.type).toBe("register.accepted");
  await Bun.sleep(1);
  expect(hub.capacity("host-1")?.cpus.total).toBe(16);
  expect(await hub.jobs.run("host-1", "j-spawn", spawn("h1"))).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "h1", restored: false },
  });
  expect(
    await hub.jobs.run("host-1", "j-exec", {
      kind: "exec",
      huskId: "h1",
      command: ["git", "status"],
    }),
  ).toEqual({
    ok: true,
    output: {
      kind: "exec",
      huskId: "h1",
      exitCode: 3,
      stdout: "git,status",
      stderr: "",
    },
  });
  expect(
    (await hub.jobs.run("host-1", "j-pause", { kind: "pause", huskId: "h1" }))
      .ok,
  ).toBe(true);
  expect(agent.husks.get("h1")).toBe("paused");
  expect(
    (await hub.jobs.run("host-1", "j-wake", { kind: "wake", huskId: "h1" })).ok,
  ).toBe(true);
  expect(agent.husks.get("h1")).toBe("running");
  expect(
    (await hub.jobs.run("host-1", "j-delete", { kind: "delete", huskId: "h1" }))
      .ok,
  ).toBe(true);
  expect(agent.husks.get("h1")).toBe("deleted");
  const failed = await hub.jobs.run("host-1", "j-exec2", {
    kind: "exec",
    huskId: "h1",
    command: ["ls"],
  });
  expect(failed).toMatchObject({
    ok: false,
    error: { code: "husk-not-found" },
  });
  // Every result was acked once stored.
  const acks = frames.filter(
    (f) => typeof f.frame === "string" && f.frame.includes('"job.ack"'),
  );
  expect(acks).toHaveLength(6);
});

test("a job survives a dropped connection mid-job and runs once", async () => {
  const { agent } = await connect({ autoComplete: false });
  const result = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  await Bun.sleep(1);
  expect(agent.runningJobIds).toEqual(["j-spawn"]);
  agent.disconnect();
  await Bun.sleep(1);
  expect(hub.isConnected("host-1")).toBe(false);
  // The host finishes the job while disconnected, then reconnects.
  agent.completeJobs();
  const reply = await agent.connect(pair());
  expect(reply.type).toBe("register.accepted");
  expect(await result).toMatchObject({ ok: true });
  expect(agent.runs.get("j-spawn")).toBe(1);
});

test("a job sent while the host is away is sent after it registers", async () => {
  const { agent } = await connect();
  agent.disconnect();
  await Bun.sleep(1);
  const result = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  await agent.connect(pair());
  expect(await result).toMatchObject({ ok: true });
});

test("a retried job ID runs once and gets the first result", async () => {
  const { agent } = await connect({ autoComplete: false });
  const first = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  const retry = hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  await Bun.sleep(1);
  agent.completeJobs();
  expect(await first).toEqual(await retry);
  const late = await hub.jobs.run("host-1", "j-spawn", spawn("h1"));
  expect(late).toEqual(await first);
  expect(agent.runs.get("j-spawn")).toBe(1);
  // A second spawn of the same husk with a new job ID would fail; the retry did not.
  expect((await first).ok).toBe(true);
});

test("a host agent with another protocol version is rejected with the version it needs", async () => {
  for (const version of [
    PROTOCOL_VERSION - 1 || 0,
    PROTOCOL_VERSION + 1,
  ].filter((v) => v >= 1)) {
    const { reply } = await connect({ protocolVersion: version });
    expect(reply).toMatchObject({
      type: "register.rejected",
      reason: "incompatible-protocol",
      requiredProtocolVersion: PROTOCOL_VERSION,
    });
    expect((reply as { message: string }).message).toContain(
      `version ${PROTOCOL_VERSION}`,
    );
    expect(hub.isConnected("host-1")).toBe(false);
  }
});

test("a frame that fails the validators closes the connection", async () => {
  const [hostEnd, hubEnd] = createTransportPair();
  hub.accept(hubEnd, "host-1");
  let closed = false;
  hostEnd.onClose = () => {
    closed = true;
  };
  hostEnd.send(JSON.stringify({ type: "register", hostId: "host-1" }));
  await Bun.sleep(5);
  expect(closed).toBe(true);

  const { agent } = await connect();
  expect(hub.isConnected("host-1")).toBe(true);
  // A job.result for a job ID never sent to this host completes nothing.
  (agent as unknown as { transport: Transport }).transport.send(
    encodeControl({
      type: "job.result",
      jobId: "never-sent",
      result: { ok: true, output: { kind: "pause", huskId: "x" } },
    }),
  );
  await Bun.sleep(5);
  expect(hub.isConnected("host-1")).toBe(true);
});

test("register.husks reconciles husk state", async () => {
  await db.query(
    "INSERT INTO users (id, username, display_name, password_hash) VALUES ('u', 'u', 'u', 'x')",
  );
  await huskRow("h-paused", "running");
  await huskRow("h-gone", "running");
  // The host lists h-paused as paused and does not list h-gone.
  const agent = new FakeHostAgent({ hostId: "host-1" });
  agent.husks.set("h-paused", "paused");
  await agent.connect(pair());
  await Bun.sleep(5);
  expect(reports.map((r) => [r.huskId, r.state]).sort()).toEqual([
    ["h-gone", "deleted"],
    ["h-paused", "paused"],
  ]);
});

test("the scheduler places a husk on the host with the most free memory and keeps reservations", async () => {
  await db.query("INSERT INTO hosts (id, token_hash) VALUES ('host-2', 'y')");
  const small = new FakeHostAgent({
    hostId: "host-1",
    capacity: {
      cpus: { total: 8, free: 8 },
      memoryMiB: { total: 8192, free: 6000 },
      diskGiB: { total: 100, free: 100 },
      gpus: [],
    },
  });
  const big = new FakeHostAgent({
    hostId: "host-2",
    capacity: {
      cpus: { total: 8, free: 8 },
      memoryMiB: { total: 16384, free: 9000 },
      diskGiB: { total: 100, free: 100 },
      gpus: [],
    },
  });
  await small.connect(pair("host-1"));
  await big.connect(pair("host-2"));
  await Bun.sleep(1);
  const need = { size: { cpus: 2, memoryMiB: 4096, diskGiB: 20 }, gpus: 0 };
  expect(hub.place(need)).toBe("host-2");
  // host-2 now has 4904 MiB reserved-free, less than host-1's 6000.
  expect(hub.place(need)).toBe("host-1");
  expect(hub.place(need)).toBe("host-2");
  expect(hub.place(need)).toBeUndefined();
  expect(hub.place({ ...need, gpus: 1 })).toBeUndefined();
});
