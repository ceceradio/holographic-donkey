import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentEvent,
  AgentEventSchema,
  type AgentRunnerInput,
  encodeLine,
  LineDecoder,
  RUNNER_RESTARTED_REASON,
  type TurnEnded,
} from "@holographic-donkey/protocol";
import { AgentRunner, type AgentRunnerOptions } from "./runner.ts";
import { listenAgentRunner } from "./server.ts";

const fakeClaude = join(import.meta.dir, "test", "fake-claude.ts");
chmodSync(fakeClaude, 0o755);

let dir: string;
let runners: AgentRunner[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-runner-"));
  runners = [];
});

afterEach(async () => {
  for (const runner of runners) await runner.shutdown().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

function makeRunner(options: Partial<AgentRunnerOptions> = {}): AgentRunner {
  const stateDir = join(dir, "state");
  const runner = new AgentRunner({
    stateDir,
    claudePath: fakeClaude,
    cwd: dir,
    anthropicBaseUrl: "http://127.0.0.1:1",
    apiKeyHelper: "/bin/false",
    killGraceMs: 500,
    env: {
      ...process.env,
      FAKE_CLAUDE_LOG: join(dir, "claude.jsonl"),
      FAKE_CLAUDE_STATE_DIR: stateDir,
      ANTHROPIC_API_KEY: "must-not-reach-claude",
      CLAUDE_CODE_OAUTH_TOKEN: "must-not-reach-claude",
      ANTHROPIC_AUTH_TOKEN: "must-not-reach-claude",
      HD_TEST_CLAUDE_OAUTH_TOKEN: "must-not-reach-claude",
    },
    ...options,
  });
  runners.push(runner);
  return runner;
}

interface ClaudeRun {
  pid: number;
  args: string[];
  turnLog: string;
  env: string[];
}
const claudeRuns = (): ClaudeRun[] => {
  try {
    return readFileSync(join(dir, "claude.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};

/** A connection that parses every message the runner sends with the contract's schema. */
function connectTo(runner: AgentRunner) {
  const messages: AgentEvent[] = [];
  const lines = new LineDecoder();
  const connection = runner.attach((data) => {
    for (const line of lines.push(data)) {
      messages.push(AgentEventSchema.parse(JSON.parse(line)));
    }
  });
  return {
    messages,
    send: (message: AgentRunnerInput) =>
      connection.receive(encodeLine(message)),
    close: () => connection.closed(),
    ended: (turnId: string) =>
      messages.filter(
        (m): m is TurnEnded => m.type === "turn.ended" && m.turnId === turnId,
      ),
  };
}

const start = (
  turnId: string,
  text = "hello",
  resumeSessionId: string | null = null,
) =>
  ({
    type: "turn.start",
    threadId: "thread-1",
    turnId,
    senderUserId: "user-a",
    text,
    resumeSessionId,
  }) as const;

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

/** The PID of the `sleep` child a "hang" or "stubborn" fake started. */
async function childOf(pid: number): Promise<number> {
  const file = join(dir, `claude.jsonl.child-${pid}`);
  await until(() => existsSync(file) && readFileSync(file, "utf8").length > 0);
  return Number(readFileSync(file, "utf8"));
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a turn sends turn.started, each event unchanged, and turn.ended", async () => {
  const runner = makeRunner();
  const conn = connectTo(runner);
  conn.send(start("turn-1", "first"));
  await until(() => conn.ended("turn-1").length === 1);

  expect(conn.messages.map((m) => m.type)).toEqual([
    "turn.started",
    "turn.event",
    "turn.event",
    "turn.event",
    "turn.event",
    "turn.ended",
  ]);
  expect(conn.messages[0]).toEqual({
    type: "turn.started",
    turnId: "turn-1",
    threadId: "thread-1",
    senderUserId: "user-a",
  });
  const events = conn.messages.flatMap((m) =>
    m.type === "turn.event" ? [m.event] : [],
  );
  // An unknown event type passes through; a line that is not an event does not.
  expect(events.map((e) => e.type)).toEqual([
    "system",
    "not-a-known-type",
    "assistant",
    "result",
  ]);
  expect(events[1] as unknown).toEqual({ type: "not-a-known-type", detail: 1 });
  expect(conn.ended("turn-1")[0]).toMatchObject({
    outcome: { status: "completed" },
  });

  const [run] = claudeRuns();
  expect(run?.args).not.toContain("--resume");
  expect(run?.args.slice(0, 6)).toEqual([
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
  ]);
  // Claude Code never gets a credential from the runner's environment.
  expect(run?.env).not.toContain("ANTHROPIC_API_KEY");
  expect(run?.env).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(run?.env).not.toContain("ANTHROPIC_AUTH_TOKEN");
  expect(run?.env).not.toContain("HD_TEST_CLAUDE_OAUTH_TOKEN");
  expect(run?.env).toContain("ANTHROPIC_BASE_URL");
});

test("a turn with resumeSessionId runs claude with --resume", async () => {
  const conn = connectTo(makeRunner());
  conn.send(start("turn-2", "again", "session-abc"));
  await until(() => conn.ended("turn-2").length === 1);
  const args = claudeRuns()[0]?.args ?? [];
  expect(args[args.indexOf("--resume") + 1]).toBe("session-abc");
  const init = conn.messages.find((m) => m.type === "turn.event");
  expect(init).toMatchObject({
    event: { subtype: "init", session_id: "session-abc" },
  });
});

test("a repeated turn.start starts nothing, and an unacked one gets its turn.ended again", async () => {
  const conn = connectTo(makeRunner());
  conn.send(start("turn-1", "hang"));
  conn.send(start("turn-1", "hang"));
  await until(() => claudeRuns().length === 1);
  await Bun.sleep(100);
  expect(claudeRuns()).toHaveLength(1);
  expect(conn.messages.filter((m) => m.type === "turn.started")).toHaveLength(
    1,
  );

  conn.send({
    type: "turn.stop",
    turnId: "turn-1",
    outcome: { status: "cancelled" },
  });
  await until(() => conn.ended("turn-1").length === 1);
  conn.send(start("turn-1", "hang"));
  await until(() => conn.ended("turn-1").length === 2);
  conn.send({ type: "turn.ack", turnId: "turn-1" });
  conn.send(start("turn-1", "hang"));
  await Bun.sleep(100);
  expect(conn.ended("turn-1")).toHaveLength(2);
  expect(claudeRuns()).toHaveLength(1);
  expect(conn.messages.filter((m) => m.type === "turn.started")).toHaveLength(
    1,
  );
});

test("turn.stop kills the process and ends the turn with the given outcome", async () => {
  const runner = makeRunner();
  const conn = connectTo(runner);
  conn.send(start("turn-c", "hang"));
  conn.send(start("turn-f", "hang"));
  await until(() => claudeRuns().length === 2);
  const pids = claudeRuns().map((run) => run.pid);
  const children = await Promise.all(pids.map(childOf));

  conn.send({
    type: "turn.stop",
    turnId: "turn-c",
    outcome: { status: "cancelled" },
  });
  const reason = "Anthropic rejected the sender's credential (HTTP 401).";
  conn.send({
    type: "turn.stop",
    turnId: "turn-f",
    outcome: { status: "failed", reason },
  });
  await until(() => runner.runningTurnIds.length === 0);

  expect(pids.some(alive)).toBe(false);
  // The stop reaches the whole process group, so tool processes end too.
  await until(() => !children.some(alive));
  expect(conn.ended("turn-c")).toEqual([
    { type: "turn.ended", turnId: "turn-c", outcome: { status: "cancelled" } },
  ]);
  expect(conn.ended("turn-f")).toEqual([
    {
      type: "turn.ended",
      turnId: "turn-f",
      outcome: { status: "failed", reason },
    },
  ]);
});

test("a turn fails when Claude Code reports an error or exits without a result", async () => {
  const conn = connectTo(makeRunner());
  conn.send(start("turn-e", "error"));
  conn.send(start("turn-x", "crash"));
  await until(
    () => conn.ended("turn-e").length + conn.ended("turn-x").length === 2,
  );
  expect(conn.ended("turn-e")[0]?.outcome).toEqual({
    status: "failed",
    reason:
      "Claude Code ended the turn with an error (HTTP 401): API Error: 401 authentication_error",
  });
  expect(conn.ended("turn-x")[0]?.outcome).toEqual({
    status: "failed",
    reason: "Claude Code exited before it finished the turn (exit code 3).",
  });
});

test("a closed channel stops the running turn and fails it; a new channel gets unacked outcomes first", async () => {
  const runner = makeRunner();
  const first = connectTo(runner);
  first.send(start("turn-1", "first"));
  await until(() => first.ended("turn-1").length === 1);
  first.send(start("turn-2", "hang"));
  await until(() => claudeRuns().length === 2);
  first.close();
  await until(() => runner.runningTurnIds.length === 0);
  expect(alive(claudeRuns()[1]?.pid as number)).toBe(false);
  // The channel is gone, so this outcome waits for the next one.
  expect(first.ended("turn-2")).toHaveLength(0);

  const second = connectTo(runner);
  expect(second.messages).toEqual([
    { type: "turn.ended", turnId: "turn-1", outcome: { status: "completed" } },
    {
      type: "turn.ended",
      turnId: "turn-2",
      outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
    },
  ]);
  second.send({ type: "turn.ack", turnId: "turn-1" });
  second.send({ type: "turn.ack", turnId: "turn-2" });
  expect(connectTo(runner).messages).toEqual([]);
});

test("the turn ID reaches the disk before Claude Code starts, and the outcome before turn.ended", async () => {
  // A state directory left open by an older image is closed to other users.
  mkdirSync(join(dir, "state"), { mode: 0o755 });
  chmodSync(join(dir, "state"), 0o755);
  const runner = makeRunner();
  const log = join(dir, "state", "turns.jsonl");
  const onDiskWhenSent: string[] = [];
  runner
    .attach((data) => {
      const message = JSON.parse(new TextDecoder().decode(data));
      if (message.type === "turn.ended")
        onDiskWhenSent.push(readFileSync(log, "utf8"));
    })
    .receive(encodeLine(start("turn-1")));
  await until(() => onDiskWhenSent.length === 1);
  expect(claudeRuns()[0]?.turnLog).toContain(
    '"op":"started","turnId":"turn-1"',
  );
  expect(onDiskWhenSent[0]).toContain('"op":"ended"');
  expect(statSync(log).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
});

test("after a restart, a turn that was running fails, and no seen turn ID starts again", async () => {
  const before = makeRunner();
  const conn = connectTo(before);
  conn.send(start("turn-done", "first"));
  await until(() => conn.ended("turn-done").length === 1);
  conn.send({ type: "turn.ack", turnId: "turn-done" });
  conn.send(start("turn-running", "hang"));
  await until(() => claudeRuns().length === 2);
  // A runner process that ends while a turn runs leaves no outcome on disk.
  await before.shutdown();
  runners = [];
  // A torn last line, as a crash in the middle of a write leaves it.
  appendFileSync(join(dir, "state", "turns.jsonl"), '{"op":"sta');

  const after = makeRunner();
  const next = connectTo(after);
  expect(next.messages).toEqual([
    {
      type: "turn.ended",
      turnId: "turn-running",
      outcome: { status: "failed", reason: RUNNER_RESTARTED_REASON },
    },
  ]);
  next.send(start("turn-done", "first"));
  next.send(start("turn-new", "first"));
  await until(() => next.ended("turn-new").length === 1);
  expect(claudeRuns()).toHaveLength(3);
  expect(
    next.messages.filter((m) => m.type === "turn.started").map((m) => m.turnId),
  ).toEqual(["turn-new"]);
});

test("the Unix socket has mode 0600, carries one channel per connection, and a close fails the turn", async () => {
  const runner = makeRunner();
  const socketPath = join(dir, "run", "agent-runner.sock");
  const server = await listenAgentRunner(runner, socketPath);
  try {
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    const socket = connect(socketPath);
    const lines = new LineDecoder();
    const messages: AgentEvent[] = [];
    socket.on("data", (data: Buffer) => {
      for (const line of lines.push(data))
        messages.push(AgentEventSchema.parse(JSON.parse(line)));
    });
    socket.write(encodeLine(start("turn-s", "hang")));
    await until(() => messages.length >= 2);
    expect(messages[0]?.type).toBe("turn.started");
    socket.destroy();
    await until(() => runner.runningTurnIds.length === 0);

    const again = connect(socketPath);
    const replay = new LineDecoder();
    const resent: AgentEvent[] = [];
    again.on("data", (data: Buffer) => {
      for (const line of replay.push(data))
        resent.push(AgentEventSchema.parse(JSON.parse(line)));
    });
    await until(() => resent.length === 1);
    expect(resent[0]).toEqual({
      type: "turn.ended",
      turnId: "turn-s",
      outcome: { status: "failed", reason: AGENT_EVENTS_CLOSED_REASON },
    });
    again.destroy();
  } finally {
    server.close();
  }
});

test("a Claude Code process that ignores SIGTERM gets SIGKILL after killGraceMs", async () => {
  const runner = makeRunner({ killGraceMs: 400 });
  const conn = connectTo(runner);
  conn.send(start("turn-k", "stubborn"));
  await until(() => claudeRuns().length === 1);
  const pid = claudeRuns()[0]?.pid as number;
  await childOf(pid);
  conn.send({
    type: "turn.stop",
    turnId: "turn-k",
    outcome: { status: "cancelled" },
  });
  await until(() => conn.ended("turn-k").length === 1);
  await Bun.sleep(150);
  expect(alive(pid)).toBe(true);
  await until(() => !alive(pid), 3000);
  await until(() => runner.runningTurnIds.length === 0);
});

// A test can switch users if it runs as root, or with passwordless sudo, as
// on GitHub's ubuntu runners.
const asOtherUser = (() => {
  const setpriv = [
    "setpriv",
    "--reuid=nobody",
    "--regid=nogroup",
    "--clear-groups",
  ];
  if (process.getuid?.() === 0) return setpriv;
  const sudo = Bun.spawnSync(["sudo", "-n", "true"], { stderr: "ignore" });
  return sudo.exitCode === 0 ? ["sudo", "-n", ...setpriv] : null;
})();

test.skipIf(asOtherUser === null)(
  "another user, such as husk, cannot connect to the runner socket",
  async () => {
    const runner = makeRunner();
    const runDir = join(dir, "run");
    const socketPath = join(runDir, "agent-runner.sock");
    const server = await listenAgentRunner(runner, socketPath);
    // Let every user reach the socket's directory, so only its mode decides.
    chmodSync(dir, 0o755);
    chmodSync(runDir, 0o755);
    const probe = [
      "python3",
      "-I",
      "-c",
      "import errno, socket, sys\ns = socket.socket(socket.AF_UNIX)\ntry:\n  s.connect(sys.argv[1]); print('ok')\nexcept OSError as e:\n  print(errno.errorcode[e.errno])",
      socketPath,
    ];
    const connectAs = (prefix: string[]) =>
      Bun.spawnSync([...prefix, ...probe])
        .stdout.toString()
        .trim();
    try {
      expect(connectAs([])).toBe("ok");
      expect(connectAs(asOtherUser as string[])).toBe("EACCES");
    } finally {
      server.close();
    }
  },
);
