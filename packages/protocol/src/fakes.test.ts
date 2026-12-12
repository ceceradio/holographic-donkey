import { describe, expect, test } from "bun:test";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentEvent,
  AgentEventSchema,
  type TurnStart,
} from "./agent-events.ts";
import { FakeAgentRunner, FakeControlPlane, FakeHostAgent } from "./fakes.ts";
import type { Job } from "./host-protocol.ts";
import { STREAM_INITIAL_WINDOW } from "./host-protocol.ts";
import { checkProtocolVersion, PROTOCOL_VERSION } from "./versioning.ts";
import {
  createTransportPair,
  decodeStreamFrame,
  encodeControl,
  encodeLine,
  encodeStreamFrame,
  LineDecoder,
  StreamChannel,
} from "./wire.ts";

/** Lets every queued frame arrive. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function connect(host: FakeHostAgent, cp: FakeControlPlane) {
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  return host.connect(hostEnd);
}

const project = {
  id: "project-1",
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator" as const,
};
const spawn: Job = {
  kind: "spawn",
  huskId: "husk-1",
  project,
  template: "template-project-1",
  size: project.huskSize,
  gpus: 0,
};

test("a build-template job returns the template it made, or the reason it failed", async () => {
  const baseCommit = "0123456789abcdef0123456789abcdef01234567";
  const build: Job = {
    kind: "build-template",
    project,
    baseCommit,
    secretsVersion: 0,
  };
  const host = new FakeHostAgent({
    hostId: "chocolate",
    buildTemplate: (job) =>
      job.baseCommit === baseCommit
        ? { ok: true, output: { kind: "build-template", template: "t-good" } }
        : {
            ok: false,
            error: {
              code: "internal",
              message: "agent-runner.service differs from husk/",
            },
          },
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  expect(await cp.sendJob("chocolate", build, "build-1")).toEqual({
    ok: true,
    output: { kind: "build-template", template: "t-good" },
  });
  expect(
    await cp.sendJob("chocolate", { ...build, baseCommit: "f".repeat(40) }),
  ).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: "agent-runner.service differs from husk/",
    },
  });
  // A retried build runs once, like every job.
  await cp.sendJob("chocolate", build, "build-1");
  expect(host.runs.get("build-1")).toBe(1);
  expect(cp.stateReports).toEqual([]);
});

test("by default a build-template job names its template after the project, commit, and secrets version", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  const result = await cp.sendJob("chocolate", {
    kind: "build-template",
    project,
    baseCommit: "0123456789abcdef0123456789abcdef01234567",
    secretsVersion: 7,
  });
  expect(result).toEqual({
    ok: true,
    output: {
      kind: "build-template",
      template: "template-project-1-0123456789ab-s7",
    },
  });
});

test("the control plane sends a heartbeat every interval until the connection closes", async () => {
  const cp = new FakeControlPlane({ heartbeatIntervalMs: 100 });
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  const received: string[] = [];
  hostEnd.onFrame = (frame) => {
    if (typeof frame === "string") received.push(JSON.parse(frame).type);
  };
  hostEnd.send(
    encodeControl({
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.0.0-test",
      protocolVersion: PROTOCOL_VERSION,
      husks: [],
    }),
  );
  await new Promise((r) => setTimeout(r, 350));
  const heartbeats = received.filter((type) => type === "heartbeat").length;
  expect(received[0]).toBe("register.accepted");
  expect(heartbeats).toBeGreaterThanOrEqual(2);
  expect(heartbeats).toBeLessThanOrEqual(4);

  hostEnd.close();
  await settle();
  const before = received.length;
  await new Promise((r) => setTimeout(r, 250));
  expect(received.length).toBe(before);
});

test("a control plane with heartbeats off stays silent but still resends jobs", async () => {
  const cp = new FakeControlPlane({
    heartbeatIntervalMs: 100,
    heartbeats: false,
  });
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  await connect(host, cp);
  const result = cp.sendJob("chocolate", spawn, "job-quiet");
  await settle();
  host.disconnect();
  await settle();
  const [hostEnd, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  const types: string[] = [];
  const reply = host.connect(hostEnd);
  const onFrame = hostEnd.onFrame;
  hostEnd.onFrame = (frame) => {
    if (typeof frame === "string") types.push(JSON.parse(frame).type);
    onFrame?.(frame);
  };
  await reply;
  await new Promise((r) => setTimeout(r, 350));
  expect(types).toEqual(["register.accepted", "job"]);
  host.completeJobs();
  expect((await result).ok).toBe(true);
});

test("a husk goes through spawn, exec, pause, wake, and delete", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  expect((await connect(host, cp)).type).toBe("register.accepted");
  await settle();
  expect(cp.capacity.get("chocolate")?.cpus.total).toBe(16);

  expect(await cp.sendJob("chocolate", spawn)).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(
    await cp.sendJob("chocolate", {
      kind: "exec",
      huskId: "husk-1",
      command: ["echo", "hi"],
    }),
  ).toEqual({
    ok: true,
    output: {
      kind: "exec",
      huskId: "husk-1",
      exitCode: 0,
      stdout: "echo hi\n",
      stderr: "",
    },
  });
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const execWhilePaused = await cp.sendJob("chocolate", {
    kind: "exec",
    huskId: "husk-1",
    command: ["true"],
  });
  expect(execWhilePaused.ok).toBe(false);
  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  await settle();

  expect(cp.stateReports.map((r) => r.state)).toEqual([
    "creating",
    "running",
    "paused",
    "running",
    "deleted",
  ]);
  expect(host.husks.get("husk-1")).toBe("deleted");
});

test("a stopped husk's backup comes back in the next husk of its thread", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);

  expect(
    await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" }),
  ).toEqual({
    ok: true,
    output: {
      kind: "stop",
      huskId: "husk-1",
      backup: { bytes: 1024, dropped: [] },
    },
  });
  expect(host.husks.get("husk-1")).toBe("stopped");
  // A lifecycle delete keeps the backup.
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  const restore = { ...spawn, huskId: "husk-2", restoreFrom: "husk-1" };
  expect(await cp.sendJob("chocolate", restore)).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  // The restore used the backup up.
  expect(
    await cp.sendJob("chocolate", { ...restore, huskId: "husk-3" }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-3", restored: false },
  });
});

test("a thread delete removes the backup, and a stopped husk cannot stop again", async () => {
  const host = new FakeHostAgent({
    hostId: "chocolate",
    backup: () => ({ bytes: 100, dropped: ["untracked"] }),
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const stop = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(stop.ok && stop.output.kind === "stop" && stop.output.backup).toEqual({
    bytes: 100,
    dropped: ["untracked"],
  });
  const again = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(again.ok || again.error.code).toBe("invalid-state");

  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  expect(host.backups.has("husk-1")).toBe(false);
  const restore = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(restore.ok && restore.output).toEqual({
    kind: "spawn",
    huskId: "husk-2",
    restored: false,
  });
});

test("a thread delete after a lifecycle delete removes the kept backup", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(host.backups.has("husk-1")).toBe(true);

  expect(
    await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" }),
  ).toEqual({ ok: true, output: { kind: "delete", huskId: "husk-1" } });
  // A delete of a husk the host never had also succeeds.
  expect(
    (await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-9" })).ok,
  ).toBe(true);
  // With keepBackup, a missing husk is still an error.
  const keep = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-9",
    keepBackup: true,
  });
  expect(keep.ok || keep.error.code).toBe("husk-not-found");

  const restore = await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  expect(restore.ok && restore.output).toEqual({
    kind: "spawn",
    huskId: "husk-2",
    restored: false,
  });
});

test("a wake fails with no-capacity until a stop frees room, and the host reports the new capacity", async () => {
  let freeMiB = 2048;
  const capacity = () => ({
    cpus: { total: 4, free: 2 },
    memoryMiB: { total: 4096, free: freeMiB },
    diskGiB: { total: 50, free: 30 },
    gpus: [],
  });
  const host = new FakeHostAgent({
    hostId: "chocolate",
    capacity,
    fail: (job) =>
      job.kind === "wake" && freeMiB < 4096
        ? { code: "no-capacity", message: "no room to set the size back" }
        : undefined,
  });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await settle();
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(2048);
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });

  const wake = { kind: "wake", huskId: "husk-1" } as const;
  const refused = await cp.sendJob("chocolate", wake);
  expect(refused.ok || refused.error.code).toBe("no-capacity");
  expect(host.husks.get("husk-1")).toBe("stopped");

  // The control plane evicts another husk; the host then has room.
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });
  freeMiB = 4096;
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-2" });
  await settle();
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(4096);
  expect((await cp.sendJob("chocolate", wake)).ok).toBe(true);
});

test("a spawn from a template the host does not have fails with no-template until a build makes it", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", templates: [] });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  expect(await cp.sendJob("chocolate", spawn)).toEqual({
    ok: false,
    error: { code: "no-template", message: "no template template-project-1" },
  });
  const build = await cp.sendJob("chocolate", {
    kind: "build-template",
    project,
    baseCommit: "0123456789abcdef0123456789abcdef01234567",
    secretsVersion: 0,
  });
  const template =
    build.ok && build.output.kind === "build-template"
      ? build.output.template
      : "";
  const result = await cp.sendJob("chocolate", { ...spawn, template });
  expect(result.ok).toBe(true);
});

test("a build gets only a read token for its project's repo, only while it runs, and only on its host", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const other = new FakeHostAgent({ hostId: "vanilla" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await connect(other, cp);
  const build = cp.sendJob(
    "chocolate",
    {
      kind: "build-template",
      project,
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      secretsVersion: 0,
    },
    "build-1",
  );
  await settle();
  const code = (
    answer: Awaited<ReturnType<FakeHostAgent["requestTurnToken"]>>,
  ) => (answer.ok ? answer.kind : answer.error.code);

  const read = { repo: project.repo, permission: "read" as const };
  expect(code(await host.requestGithubToken("build-1", read))).toBe("github");
  expect(
    code(
      await host.requestGithubToken("build-1", {
        ...read,
        permission: "write",
      }),
    ),
  ).toBe("repo-not-allowed");
  expect(
    code(
      await host.requestGithubToken("build-1", {
        ...read,
        repo: "ceceradio/other",
      }),
    ),
  ).toBe("repo-not-allowed");
  expect(code(await host.requestTurnToken("build-1"))).toBe("no-active-turn");
  expect(code(await other.requestGithubToken("build-1", read))).toBe(
    "no-active-turn",
  );

  host.completeJobs();
  await build;
  expect(code(await host.requestGithubToken("build-1", read))).toBe(
    "no-active-turn",
  );
});

test("a job survives a dropped connection mid-job and runs once", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  const result = cp.sendJob("chocolate", spawn, "job-spawn");
  await settle();
  expect(host.runningJobIds).toEqual(["job-spawn"]);

  host.disconnect();
  await settle();
  expect(cp.isConnected("chocolate")).toBe(false);

  // The job finishes while the host is offline, so its result has nowhere to go.
  host.completeJobs();
  await settle();
  expect(cp.results).toHaveLength(0);

  // After reconnecting, the control plane resends the job and the host agent
  // answers with the result it already has instead of spawning again.
  await connect(host, cp);
  expect(await result).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(host.runs.get("job-spawn")).toBe(1);
  expect(cp.stateReports.filter((r) => r.state === "creating")).toHaveLength(0);
});

test("a retried job ID runs once", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  const first = cp.sendJob("chocolate", spawn, "job-1");
  const retry = cp.sendJob("chocolate", spawn, "job-1");
  await settle();
  host.completeJobs();
  const late = cp.sendJob("chocolate", spawn, "job-1");

  const results = await Promise.all([first, retry, late]);
  for (const result of results) expect(result.ok).toBe(true);
  expect(host.runs.get("job-1")).toBe(1);
});

test("two stream channels on one connection keep their data apart", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);

  const terminal = cp.openStream("chocolate", {
    kind: "terminal",
    huskId: "husk-1",
    session: "dev",
    cols: 80,
    rows: 24,
  });
  const portal = cp.openStream("chocolate", {
    kind: "portal",
    huskId: "husk-1",
    port: 3000,
  });
  expect(terminal.channelId).not.toBe(portal.channelId);

  const received = { terminal: "", portal: "" };
  const decoder = new TextDecoder();
  terminal.onData = (d) => {
    received.terminal += decoder.decode(d);
  };
  portal.onData = (d) => {
    received.portal += decoder.decode(d);
  };

  const encoder = new TextEncoder();
  for (let i = 0; i < 3; i++) {
    terminal.write(encoder.encode(`t${i};`));
    portal.write(encoder.encode(`GET /${i};`));
  }
  await settle();

  expect(received.terminal).toBe("t0;t1;t2;");
  expect(received.portal).toBe("GET /0;GET /1;GET /2;");
});

test("a stream channel stops sending at its window until the peer grants credit", () => {
  const frames: Uint8Array[] = [];
  const sender = new StreamChannel(
    1,
    (frame) => frames.push(frame as Uint8Array),
    () => {},
  );
  const extra = 1000;
  sender.write(new Uint8Array(STREAM_INITIAL_WINDOW + extra));

  const sent = () => frames.reduce((sum, f) => sum + f.length - 4, 0);
  expect(sent()).toBe(STREAM_INITIAL_WINDOW);
  expect(sender.bufferedBytes).toBe(extra);

  sender.granted(400);
  expect(sent()).toBe(STREAM_INITIAL_WINDOW + 400);
  sender.granted(600);
  expect(sender.bufferedBytes).toBe(0);
});

test("a receiver closes a channel whose peer overruns its credit", () => {
  const controls: string[] = [];
  const receiver = new StreamChannel(
    1,
    () => {},
    (message) => controls.push(encodeControl(message)),
    true,
  );
  receiver.receive(new Uint8Array(STREAM_INITIAL_WINDOW));
  expect(receiver.closed).toBe(false);
  receiver.receive(new Uint8Array(1));
  expect(receiver.closed).toBe(true);
  expect(controls.at(-1)).toContain("stream.close");
});

test("a dropped connection closes every open channel", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  await cp.sendJob("chocolate", spawn);
  const channel = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-1",
  });
  let reason: string | undefined;
  channel.onClose = (r) => {
    reason = r;
  };
  host.disconnect();
  await settle();
  expect(channel.closed).toBe(true);
  expect(reason).toBe("connection dropped");
});

test("token requests from a husk reach the control plane and come back", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);

  const turn = await host.requestTurnToken("husk-1");
  expect(turn.ok && turn.kind === "turn" && turn.token.startsWith("hdt_")).toBe(
    true,
  );
  const github = await host.requestGithubToken("husk-1", {
    repo: "ceceradio/holographic-donkey",
    permission: "write",
  });
  expect(github.ok && github.kind === "github" && github.identity.kind).toBe(
    "creator",
  );
});

test("env requests reach the control plane and come back with the test's entries", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const seen: string[] = [];
  const cp = new FakeControlPlane({
    env: (request) => {
      seen.push(request.huskId);
      return request.huskId === "husk-1"
        ? {
            ok: true,
            entries: [{ name: "NPM_TOKEN", value: "test-token-not-real" }],
          }
        : {
            ok: false,
            error: {
              code: "husk-not-found",
              message: "This host has no such husk.",
            },
          };
    },
  });
  await connect(host, cp);

  expect(await host.requestEnv("husk-1")).toEqual({
    ok: true,
    entries: [{ name: "NPM_TOKEN", value: "test-token-not-real" }],
  });
  expect(await host.requestEnv("husk-2")).toEqual({
    ok: false,
    error: { code: "husk-not-found", message: "This host has no such husk." },
  });
  expect(seen).toEqual(["husk-1", "husk-2"]);
});

test("by default the control plane answers env requests with no entries", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  expect(await host.requestEnv("husk-1")).toEqual({ ok: true, entries: [] });
});

test("a host agent with the protocol version before this one is rejected", async () => {
  const host = new FakeHostAgent({
    hostId: "chocolate",
    protocolVersion: PROTOCOL_VERSION - 1,
  });
  const cp = new FakeControlPlane();
  const reply = await connect(host, cp);
  expect(reply.type).toBe("register.rejected");
  expect(PROTOCOL_VERSION).toBe(4);
});

test("a host agent with an incompatible protocol version is rejected with a clear message", async () => {
  const host = new FakeHostAgent({
    hostId: "chocolate",
    protocolVersion: PROTOCOL_VERSION + 1,
  });
  const cp = new FakeControlPlane();
  const reply = await connect(host, cp);
  await settle();

  expect(reply).toEqual({
    type: "register.rejected",
    reason: "incompatible-protocol",
    requiredProtocolVersion: PROTOCOL_VERSION,
    message: `This control plane needs host protocol version ${PROTOCOL_VERSION}, but the host agent speaks version ${PROTOCOL_VERSION + 1}. Upgrade the control plane, or run an older host agent.`,
  });
  expect(host.connected).toBe(false);
  expect(cp.isConnected("chocolate")).toBe(false);
});

test("an older host agent is told to upgrade", () => {
  const check = checkProtocolVersion(1, 2);
  expect(check).toEqual({
    ok: false,
    message:
      "This control plane needs host protocol version 2, but the host agent speaks version 1. Upgrade the host agent.",
  });
});

test("a job still running when the host reconnects runs once", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate", autoComplete: false });
  const cp = new FakeControlPlane();
  await connect(host, cp);
  const result = cp.sendJob("chocolate", spawn, "job-running");
  await settle();
  host.disconnect();
  await settle();

  await connect(host, cp);
  await settle();
  expect(host.runningJobIds).toEqual(["job-running"]);
  host.completeJobs();
  expect((await result).ok).toBe(true);
  expect(host.runs.get("job-running")).toBe(1);
});

test("a lost job.ack leads to one resent result and no rerun", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  // A control plane that answers by hand and never acks.
  const [hostEnd, rawCp] = createTransportPair();
  const fromHost: string[] = [];
  rawCp.onFrame = (frame) => fromHost.push(frame as string);
  const registered = host.connect(hostEnd);
  await settle();
  rawCp.send(
    encodeControl({ type: "register.accepted", heartbeatIntervalMs: 10000 }),
  );
  await registered;
  rawCp.send(encodeControl({ type: "job", jobId: "job-noack", job: spawn }));
  await settle();
  expect(fromHost.filter((f) => f.includes('"job.result"'))).toHaveLength(1);
  host.disconnect();
  await settle();

  const cp = new FakeControlPlane();
  await connect(host, cp);
  await settle();
  expect(cp.results.map((r) => r.jobId)).toEqual(["job-noack"]);
  expect(host.runs.get("job-noack")).toBe(1);

  // Once acked, the result is not sent again on the next reconnect.
  host.disconnect();
  await settle();
  await connect(host, cp);
  await settle();
  expect(cp.results).toHaveLength(1);
});

test("an open for a channel ID already used on the connection is refused", async () => {
  const host = new FakeHostAgent({ hostId: "chocolate" });
  const [hostEnd, rawCp] = createTransportPair();
  const closes: string[] = [];
  const echoed: number[] = [];
  rawCp.onFrame = (frame) => {
    if (typeof frame === "string") {
      if (frame.includes('"stream.close"')) closes.push(frame);
    } else {
      echoed.push(decodeStreamFrame(frame).channelId);
    }
  };
  const registered = host.connect(hostEnd);
  await settle();
  rawCp.send(
    encodeControl({ type: "register.accepted", heartbeatIntervalMs: 10000 }),
  );
  await registered;
  rawCp.send(encodeControl({ type: "job", jobId: "j", job: spawn }));
  await settle();

  const open = {
    type: "stream.open",
    kind: "portal",
    channelId: 5,
    huskId: "husk-1",
    port: 3000,
  } as const;
  rawCp.send(encodeControl(open));
  rawCp.send(encodeControl({ type: "stream.close", channelId: 5 }));
  rawCp.send(encodeControl(open));
  await settle();
  expect(closes).toHaveLength(1);
  expect(closes[0]).toContain("already used");

  // Data for channel 5 no longer reaches anything on the host.
  rawCp.send(encodeStreamFrame(5, new Uint8Array([1, 2, 3])));
  await settle();
  expect(echoed).toEqual([]);
  expect(host.connected).toBe(true);
});

test("close discards data waiting for credit; onDrain says when it is safe to close", () => {
  const frames: Uint8Array[] = [];
  const sent = () => frames.reduce((sum, f) => sum + f.length - 4, 0);
  const channel = new StreamChannel(
    1,
    (frame) => frames.push(frame as Uint8Array),
    () => {},
  );
  let drained = false;
  channel.onDrain = () => {
    drained = true;
  };
  channel.write(new Uint8Array(STREAM_INITIAL_WINDOW + 100));
  expect(drained).toBe(false);
  channel.granted(100);
  expect(drained).toBe(true);
  expect(sent()).toBe(STREAM_INITIAL_WINDOW + 100);

  const discarding = new StreamChannel(
    1,
    () => {},
    () => {},
  );
  discarding.write(new Uint8Array(STREAM_INITIAL_WINDOW + 100));
  discarding.close();
  expect(discarding.bufferedBytes).toBe(0);
});

describe("turns over an agent-events channel", () => {
  async function setup() {
    const runner = new FakeAgentRunner({ autoComplete: false });
    const host = new FakeHostAgent({
      hostId: "chocolate",
      onStream: (open, channel) => {
        if (open.kind === "agent-events") runner.attach(channel);
      },
    });
    const cp = new FakeControlPlane();
    await connect(host, cp);
    await cp.sendJob("chocolate", spawn);
    return { runner, host, cp };
  }

  function openEvents(cp: FakeControlPlane) {
    const channel = cp.openStream("chocolate", {
      kind: "agent-events",
      huskId: "husk-1",
    });
    const received: AgentEvent[] = [];
    const lines = new LineDecoder();
    channel.onData = (data) => {
      for (const line of lines.push(data)) {
        received.push(AgentEventSchema.parse(JSON.parse(line)));
      }
    };
    return { channel, received };
  }

  const start: TurnStart = {
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-alice",
    text: "Fix the login bug",
    resumeSessionId: null,
  };

  test("a dropped channel stops the turn, and its outcome is resent until acked", async () => {
    const { runner, host, cp } = await setup();
    const first = openEvents(cp);
    first.channel.write(encodeLine(start));
    await settle();
    expect(runner.running.has("turn-1")).toBe(true);
    expect(first.received.map((e) => e.type)).toEqual(["turn.started"]);

    host.disconnect();
    await settle();
    // The runner stopped the turn's Claude Code process.
    expect(runner.running.size).toBe(0);

    await connect(host, cp);
    const second = openEvents(cp);
    await settle();
    const failed: AgentEvent = {
      type: "turn.ended",
      turnId: "turn-1",
      outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
    };
    expect(second.received).toEqual([failed]);

    // A resent turn.start for an ended turn answers with its outcome again.
    second.channel.write(encodeLine(start));
    await settle();
    expect(second.received).toEqual([failed, failed]);
    expect(runner.starts.get("turn-1")).toBe(1);

    // After turn.ack, a new channel gets nothing resent.
    second.channel.write(encodeLine({ type: "turn.ack", turnId: "turn-1" }));
    await settle();
    second.channel.close();
    const third = openEvents(cp);
    await settle();
    expect(third.received).toEqual([]);
  });

  test("turn.stop ends a running turn with its outcome and ignores other turns", async () => {
    const { runner, cp } = await setup();
    const events = openEvents(cp);
    events.channel.write(encodeLine(start));
    events.channel.write(
      encodeLine({ ...start, turnId: "turn-2", senderUserId: "user-bob" }),
    );
    await settle();
    expect([...runner.running].sort()).toEqual(["turn-1", "turn-2"]);

    const failed = { status: "failed", reason: "credential rejected" } as const;
    events.channel.write(
      encodeLine({ type: "turn.stop", turnId: "turn-1", outcome: failed }),
    );
    events.channel.write(
      encodeLine({
        type: "turn.stop",
        turnId: "turn-2",
        outcome: { status: "cancelled" },
      }),
    );
    // A stop for an unknown or already ended turn changes nothing.
    events.channel.write(
      encodeLine({
        type: "turn.stop",
        turnId: "turn-1",
        outcome: { status: "cancelled" },
      }),
    );
    events.channel.write(
      encodeLine({
        type: "turn.stop",
        turnId: "turn-9",
        outcome: { status: "cancelled" },
      }),
    );
    await settle();

    expect(runner.running.size).toBe(0);
    expect(events.received.filter((e) => e.type === "turn.ended")).toEqual([
      { type: "turn.ended", turnId: "turn-1", outcome: failed },
      {
        type: "turn.ended",
        turnId: "turn-2",
        outcome: { status: "cancelled" },
      },
    ]);
  });

  test("a resent turn.start for a running turn starts nothing", async () => {
    const { runner, cp } = await setup();
    const events = openEvents(cp);
    events.channel.write(encodeLine(start));
    events.channel.write(encodeLine(start));
    await settle();
    expect(runner.starts.get("turn-1")).toBe(1);
    runner.finishTurns();
    await settle();
    expect(events.received.map((e) => e.type)).toEqual([
      "turn.started",
      "turn.ended",
    ]);
  });
});

test("LineDecoder joins a line split across frames, including inside a UTF-8 character", () => {
  const bytes = new TextEncoder().encode('{"text":"café ☕"}\n{"n":2}\n');
  const e = bytes.indexOf(0xc3); // first byte of the 2-byte "é"
  const cup = bytes.indexOf(0xe2); // first byte of the 3-byte "☕"
  const newline = bytes.indexOf(0x0a);
  const cuts = [3, e + 1, cup + 1, cup + 2, newline + 3, bytes.length - 1];
  const decoder = new LineDecoder();
  const lines: string[] = [];
  let from = 0;
  for (const to of [...cuts, bytes.length]) {
    const got = decoder.push(bytes.subarray(from, to));
    if (to <= newline) expect(got).toEqual([]);
    lines.push(...got);
    from = to;
  }
  expect(lines).toEqual(['{"text":"café ☕"}', '{"n":2}']);
});
