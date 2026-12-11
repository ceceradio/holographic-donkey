import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentEvent,
  AgentEventSchema,
  type AgentRunnerInput,
  EnvNameSchema,
  encodeLine,
  formatEnvFile,
  isReservedEnvName,
  LineDecoder,
  RUNNER_RESTARTED_REASON,
  type TurnEnded,
} from "@holographic-donkey/protocol";
import { AgentRunner, type AgentRunnerOptions } from "./runner.ts";
import { listenAgentRunner } from "./server.ts";
import { TurnLog } from "./turn-log.ts";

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
  envNames: string[];
  vars: Record<string, string | undefined>;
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

/** The PID of the `sleep` child a "hang", "stubborn", or "tough" fake started. */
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
  expect(run?.envNames).not.toContain("ANTHROPIC_API_KEY");
  expect(run?.envNames).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(run?.envNames).not.toContain("ANTHROPIC_AUTH_TOKEN");
  expect(run?.envNames).not.toContain("HD_TEST_CLAUDE_OAUTH_TOKEN");
  expect(run?.envNames).toContain("ANTHROPIC_BASE_URL");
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

test("each turn loads envFile into Claude Code's environment, and the file cannot change the runner's values", async () => {
  const envFile = join(dir, "husk.env");
  const diagnostics: string[] = [];
  const runner = makeRunner({
    envFile,
    log: (message) => {
      if (message.includes(envFile)) diagnostics.push(message);
    },
  });
  const conn = connectTo(runner);
  const first = "test-secret-not-real é ✓ 'a' \"b\" $HOME `id`\nline 2\\";
  const fromFile = "test-file-value-not-real";
  writeFileSync(
    envFile,
    formatEnvFile([
      { name: "PROBE_SECRET", value: first },
      { name: "NODE_OPTIONS", value: "--max-old-space-size=99" },
      { name: "ANTHROPIC_BASE_URL", value: `http://${fromFile}` },
      { name: "ANTHROPIC_API_KEY", value: fromFile },
      { name: "HOME", value: `/${fromFile}` },
      { name: "HD_X", value: fromFile },
    ]),
    { mode: 0o600 },
  );
  const turn = async (turnId: string) => {
    conn.send(start(turnId));
    await until(() => conn.ended(turnId).length === 1);
    expect(conn.ended(turnId)[0]?.outcome).toEqual({ status: "completed" });
    return claudeRuns().at(-1)?.vars ?? {};
  };

  const vars1 = await turn("turn-env-1");
  expect(vars1.PROBE_SECRET).toBe(first);
  expect(vars1.NODE_OPTIONS).toBe("--max-old-space-size=99");
  expect(vars1.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:1");
  expect(vars1.ANTHROPIC_API_KEY).toBeUndefined();
  expect(vars1.HOME).toBe(process.env.HOME);
  expect(vars1.HD_X).toBeUndefined();
  expect(diagnostics).toEqual([
    `turn turn-env-1: skipped reserved names in ${envFile}: ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, HOME, HD_X`,
  ]);

  // The next turn sees a change without a runner restart.
  writeFileSync(
    envFile,
    formatEnvFile([{ name: "PROBE_SECRET", value: "test-second-not-real" }]),
  );
  const vars2 = await turn("turn-env-2");
  expect(vars2.PROBE_SECRET).toBe("test-second-not-real");
  expect(vars2.NODE_OPTIONS).toBe(process.env.NODE_OPTIONS);

  // A file that does not parse gives no entries, not the lines before the error.
  writeFileSync(
    envFile,
    `PROBE_SECRET="test-third-not-real"\nOTHER="test-$X-not-real"\n`,
  );
  expect((await turn("turn-env-3")).PROBE_SECRET).toBeUndefined();
  rmSync(envFile);
  expect((await turn("turn-env-4")).PROBE_SECRET).toBeUndefined();
  expect(diagnostics.slice(1)).toEqual([
    `turn turn-env-3: the turn starts without ${envFile}: it does not parse at line 2`,
    `turn turn-env-4: the turn starts without ${envFile}: it does not exist`,
  ]);
});

test("a file that is not UTF-8 or is too large gives no entries, with a diagnostic", async () => {
  const envFile = join(dir, "husk.env");
  const diagnostics: string[] = [];
  const conn = connectTo(
    makeRunner({
      envFile,
      log: (message) => {
        if (message.includes(envFile)) diagnostics.push(message);
      },
    }),
  );
  const cases: [string, Uint8Array][] = [
    ["turn-utf8", Buffer.from('PROBE_SECRET="test-\xff-not-real"\n', "latin1")],
    [
      "turn-large",
      Buffer.from(
        `PROBE_SECRET="${"x".repeat(32 * 1024 * 1024 - 15)}"\n`,
        "utf8",
      ),
    ],
  ];
  for (const [turnId, bytes] of cases) {
    writeFileSync(envFile, bytes);
    conn.send(start(turnId));
    await until(() => conn.ended(turnId).length === 1);
    expect(conn.ended(turnId)[0]?.outcome).toEqual({ status: "completed" });
    expect(claudeRuns().at(-1)?.vars.PROBE_SECRET).toBeUndefined();
  }
  expect(diagnostics).toEqual([
    `turn turn-utf8: the turn starts without ${envFile}: it is not valid UTF-8`,
    `turn turn-large: the turn starts without ${envFile}: it has more than 33554432 bytes`,
  ]);
});

/** PIDs of the processes whose command line has each of the given words. */
function pidsWith(...words: string[]): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .filter((pid) => {
      try {
        const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        return words.every((word) => args.includes(word));
      } catch {
        return false;
      }
    })
    .map(Number);
}

test("no value runs as code, and each value reaches Claude Code exactly, also for names that a shell handles specially", async () => {
  const envFile = join(dir, "husk.env");
  const marker = join(dir, "code-ran");
  // Bash's own variables, such as RANDOM, OPTIND, and SHELLOPTS, run
  // arithmetic or fail on a shell assignment. POSIXLY_CORRECT comes first,
  // because it makes a later SHELLOPTS assignment end bash.
  const shellNames = Bun.spawnSync([
    "env",
    "-i",
    "bash",
    "--norc",
    "--noprofile",
    "-c",
    "compgen -v",
  ])
    .stdout.toString()
    .split("\n")
    .filter((name) => EnvNameSchema.safeParse(name).success);
  expect(shellNames).toContain("RANDOM");
  const names = ["POSIXLY_CORRECT", ...shellNames];
  const value = `a[$(touch ${marker})]`;
  writeFileSync(envFile, formatEnvFile(names.map((name) => ({ name, value }))));
  const conn = connectTo(makeRunner({ envFile }));
  conn.send(start("turn-shell-names"));
  await until(() => conn.ended("turn-shell-names").length === 1);
  expect(conn.ended("turn-shell-names")[0]?.outcome).toEqual({
    status: "completed",
  });
  expect(existsSync(marker)).toBe(false);
  const vars = claudeRuns().at(-1)?.vars ?? {};
  const kept = names.filter((name) => !isReservedEnvName(name));
  expect(kept.length).toBeGreaterThan(40);
  expect(
    kept
      .filter((name) => vars[name] !== value)
      .map((name) => [name, vars[name]]),
  ).toEqual([]);
});

/** Starts a turn on a runner whose env file is a FIFO, and gives the read helper's PID. */
async function startBlockedRead(
  conn: ReturnType<typeof connectTo>,
  envFile: string,
  turnId: string,
): Promise<number> {
  conn.send(start(turnId));
  await until(() => pidsWith("head", envFile).length === 1);
  return pidsWith("head", envFile)[0] as number;
}

test("a closed channel during the read fails the turn, kills the helper, and starts nothing", async () => {
  const envFile = join(dir, "husk.env");
  expect(Bun.spawnSync(["mkfifo", envFile]).exitCode).toBe(0);
  const runner = makeRunner({ envFile });
  const conn = connectTo(runner);
  const reader = await startBlockedRead(conn, envFile, "turn-closed");
  conn.close();
  // The closed channel gets nothing more; the next channel gets the outcome.
  expect(connectTo(runner).ended("turn-closed")[0]?.outcome).toEqual({
    status: "failed",
    reason: AGENT_EVENTS_CLOSED_REASON,
  });
  await until(() => !alive(reader), 2000);
  await Bun.sleep(300);
  expect(claudeRuns()).toHaveLength(0);
});

test("shutdown() during the read kills the helper, and the next runner fails the turn", async () => {
  const envFile = join(dir, "husk.env");
  expect(Bun.spawnSync(["mkfifo", envFile]).exitCode).toBe(0);
  const runner = makeRunner({ envFile });
  const conn = connectTo(runner);
  const reader = await startBlockedRead(conn, envFile, "turn-shutdown");
  await runner.shutdown();
  runners = [];
  await until(() => !alive(reader), 2000);
  await Bun.sleep(300);
  expect(claudeRuns()).toHaveLength(0);
  expect(conn.ended("turn-shutdown")).toHaveLength(0);

  const next = connectTo(makeRunner({ envFile }));
  expect(next.ended("turn-shutdown")[0]?.outcome).toEqual({
    status: "failed",
    reason: RUNNER_RESTARTED_REASON,
  });
});

test("a read that blocks or is stopped does not block the runner: the turn starts without the file, and turn.stop works during the read", async () => {
  const envFile = join(dir, "husk.env");
  expect(Bun.spawnSync(["mkfifo", envFile]).exitCode).toBe(0);
  const diagnostics: string[] = [];
  const conn = connectTo(
    makeRunner({
      envFile,
      envFileTimeoutMs: 400,
      log: (message) => {
        if (message.includes(envFile)) diagnostics.push(message);
      },
    }),
  );
  const helper = async () => {
    await until(() => pidsWith("head", envFile).length === 1);
    return pidsWith("head", envFile)[0] as number;
  };

  // A FIFO blocks the read until the deadline.
  conn.send(start("turn-fifo"));
  await until(() => conn.ended("turn-fifo").length === 1, 3000);
  expect(conn.ended("turn-fifo")[0]?.outcome).toEqual({ status: "completed" });

  // A stopped helper also gets SIGKILL at the deadline.
  conn.send(start("turn-stopped"));
  const stopped = await helper();
  process.kill(stopped, "SIGSTOP");
  await until(() => conn.ended("turn-stopped").length === 1, 3000);
  expect(conn.ended("turn-stopped")[0]?.outcome).toEqual({
    status: "completed",
  });
  await until(() => !alive(stopped), 2000);

  // turn.stop during the read ends the turn, kills the helper, and starts nothing.
  const runs = claudeRuns().length;
  conn.send(start("turn-stop-read"));
  const reading = await helper();
  conn.send({
    type: "turn.stop",
    turnId: "turn-stop-read",
    outcome: { status: "cancelled" },
  });
  expect(conn.ended("turn-stop-read")[0]?.outcome).toEqual({
    status: "cancelled",
  });
  await until(() => !alive(reading), 2000);
  await Bun.sleep(600);
  expect(claudeRuns()).toHaveLength(runs);
  expect(conn.ended("turn-stop-read")).toHaveLength(1);
  expect(diagnostics).toEqual([
    `turn turn-fifo: the turn starts without ${envFile}: it could not be read in 400 ms`,
    `turn turn-stopped: the turn starts without ${envFile}: it could not be read in 400 ms`,
  ]);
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

test("a tool that ignores SIGTERM gets SIGKILL after killGraceMs, though Claude Code exited", async () => {
  // Claude Code exits in about 30 ms. A long grace time makes sure that the
  // check below runs before the SIGKILL, even on a slow CI runner.
  const runner = makeRunner({ killGraceMs: 2000 });
  const conn = connectTo(runner);
  conn.send(start("turn-t", "tough"));
  await until(() => claudeRuns().length === 1);
  const pid = claudeRuns()[0]?.pid as number;
  const child = await childOf(pid);
  conn.send({
    type: "turn.stop",
    turnId: "turn-t",
    outcome: { status: "cancelled" },
  });
  await until(() => runner.runningTurnIds.length === 0);
  expect(alive(pid)).toBe(false);
  expect(alive(child)).toBe(true);
  await until(() => !alive(child), 4000);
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

/** True while a process exists and is not a zombie, for any user's process. */
function procAlive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return (
      stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z"
    );
  } catch {
    return false;
  }
}

/** A client on the runner's socket that checks every message with the contract. */
async function socketClient(socketPath: string) {
  const socket = connect(socketPath);
  await new Promise((resolve) => socket.once("connect", resolve));
  const lines = new LineDecoder();
  const messages: AgentEvent[] = [];
  socket.on("data", (data: Buffer) => {
    for (const line of lines.push(data)) {
      messages.push(AgentEventSchema.parse(JSON.parse(line)));
    }
  });
  return {
    messages,
    send: (message: AgentRunnerInput) => socket.write(encodeLine(message)),
    ended: (turnId: string) =>
      messages.find(
        (m): m is TurnEnded => m.type === "turn.ended" && m.turnId === turnId,
      ),
    destroy: () => socket.destroy(),
  };
}

/** The /proc status fields the sh fake wrote, by field name. */
function fakeStatus(file: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/:\s*/, 2) as [string, string]),
  );
}

// The runner runs as this (non-root) user with only the capabilities the
// husk unit gives it, as ambient capabilities, and without no_new_privs, so
// only the runner's own setpriv flags decide what Claude Code gets. Claude
// Code runs as nobody, like husk. This needs passwordless sudo, as on
// GitHub's ubuntu runners.
const canDropPrivileges =
  process.getuid?.() !== 0 && asOtherUser?.[0] === "sudo";

// A preload library that appends its process's /proc status, then "---", to
// LOG_PATH, so a test can see each process that loaded it.
const PRELOAD_SOURCE = `#include <fcntl.h>
#include <string.h>
#include <unistd.h>
__attribute__((constructor)) static void probe(void) {
  char buf[16384];
  int in = open("/proc/self/status", O_RDONLY);
  int out = open(LOG_PATH, O_WRONLY | O_APPEND | O_CREAT, 0666);
  if (in < 0 || out < 0) return;
  ssize_t n = read(in, buf, sizeof buf - 4);
  if (n < 0) n = 0;
  memcpy(buf + n, "---\\n", 4);
  write(out, buf, n + 4);
  close(in);
  close(out);
}
`;

test.skipIf(!canDropPrivileges)(
  "Claude Code runs as its own user with no capabilities, and a stop kills its whole group",
  async () => {
    const shared = join(dir, "shared");
    mkdirSync(shared);
    chmodSync(dir, 0o755);
    chmodSync(shared, 0o777);
    const fake = join(dir, "fake-claude.sh");
    writeFileSync(
      fake,
      readFileSync(join(import.meta.dir, "test", "fake-claude.sh")),
    );
    chmodSync(fake, 0o755);
    // The env file belongs to Claude Code's user, mode 0600, as
    // /home/husk/.env does, so the runner itself cannot read it.
    const envFile = join(shared, "husk.env");
    const envSource = join(dir, "env-source");
    writeFileSync(
      envSource,
      formatEnvFile([{ name: "PROBE_SECRET", value: "test-husk-not-real" }]),
    );
    const owner = ["-o", "65534", "-g", "65534", "-m", "0600"];
    expect(
      Bun.spawnSync(["sudo", "-n", "install", ...owner, envSource, envFile])
        .exitCode,
    ).toBe(0);
    expect(() => readFileSync(envFile)).toThrow("EACCES");
    const socketPath = join(dir, "runner.sock");
    const config = {
      envFile,
      socketPath,
      stateDir: join(dir, "state"),
      claudePath: fake,
      cwd: shared,
      anthropicBaseUrl: "http://127.0.0.1:1",
      apiKeyHelper: "/bin/false",
      killGraceMs: 500,
      envFileTimeoutMs: 1000,
      claudeUser: { uid: 65534, gid: 65534, home: "/nonexistent" },
      env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_DIR: shared },
    };
    const caps = "+setuid,+setgid,+setpcap";
    const harness = Bun.spawn(
      [
        "sudo",
        "-n",
        "setpriv",
        `--reuid=${process.getuid?.()}`,
        `--regid=${process.getgid?.()}`,
        "--clear-groups",
        `--inh-caps=${caps}`,
        `--ambient-caps=${caps}`,
        "--",
        process.execPath,
        join(import.meta.dir, "test", "run-runner.ts"),
        JSON.stringify(config),
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const stdout = harness.stdout.getReader();
    let first = "";
    while (!first.includes("\n")) {
      const chunk = await stdout.read();
      if (chunk.done) throw new Error("the runner did not start");
      first += new TextDecoder().decode(chunk.value);
    }
    const ready = JSON.parse(first.split("\n")[0] as string) as {
      status: string[];
    };
    const runnerPid = Number(
      readFileSync(`/proc/${harness.pid}/task/${harness.pid}/children`, "utf8")
        .trim()
        .split(" ")[0],
    );
    let child: number | undefined;
    try {
      // A control: the runner itself does have the capabilities.
      expect(ready.status.join("\n")).toMatch(/CapAmb:\s*0+1c0\b/);
      const client = await socketClient(socketPath);

      client.send(start("turn-caps", "first"));
      await until(() => client.ended("turn-caps") !== undefined);
      expect(client.ended("turn-caps")?.outcome).toEqual({
        status: "completed",
      });
      const statusFiles = () =>
        readdirSync(shared).filter((f) => f.startsWith("status-"));
      const [firstStatus] = statusFiles();
      expect(fakeStatus(join(shared, firstStatus as string))).toEqual({
        Uid: "65534\t65534\t65534\t65534",
        Gid: "65534\t65534\t65534\t65534",
        Groups: "",
        CapInh: "0000000000000000",
        CapPrm: "0000000000000000",
        CapEff: "0000000000000000",
        CapBnd: "0000000000000000",
        CapAmb: "0000000000000000",
        NoNewPrivs: "1",
      });

      const secretOf = (status: string) =>
        readFileSync(
          join(shared, status.replace("status-", "secret-")),
          "utf8",
        );
      expect(secretOf(firstStatus as string)).toBe("test-husk-not-real");

      // A symbolic link in the env file's place cannot read a file that
      // only the runner's user can read.
      const runnerOnly = join(dir, "runner-only.env");
      writeFileSync(
        runnerOnly,
        formatEnvFile([{ name: "PROBE_SECRET", value: "test-leak-not-real" }]),
        { mode: 0o600 },
      );
      rmSync(envFile);
      symlinkSync(runnerOnly, envFile);
      client.send(start("turn-link", "second"));
      await until(() => client.ended("turn-link") !== undefined);
      const linkStatus = statusFiles().find((f) => f !== firstStatus);
      expect(secretOf(linkStatus as string)).toBe("");

      // A loader variable from the file reaches only processes that run as
      // Claude Code's user with no capabilities: never setpriv, the cgroup
      // wrapper, or the runner. The library logs each process that loads it.
      const preloadLog = join(shared, "preload.log");
      const library = join(dir, "preload.so");
      writeFileSync(join(dir, "preload.c"), PRELOAD_SOURCE);
      expect(
        Bun.spawnSync([
          "cc",
          "-shared",
          "-fPIC",
          `-DLOG_PATH="${preloadLog}"`,
          "-o",
          library,
          join(dir, "preload.c"),
        ]).exitCode,
      ).toBe(0);
      chmodSync(library, 0o644);
      writeFileSync(
        envSource,
        formatEnvFile([{ name: "LD_PRELOAD", value: library }]),
      );
      rmSync(envFile);
      expect(
        Bun.spawnSync(["sudo", "-n", "install", ...owner, envSource, envFile])
          .exitCode,
      ).toBe(0);
      client.send(start("turn-preload", "third"));
      await until(() => client.ended("turn-preload") !== undefined);
      rmSync(envFile);
      const loaded = readFileSync(preloadLog, "utf8")
        .split("---\n")
        .filter(Boolean);
      expect(loaded.length).toBeGreaterThan(0);
      for (const status of loaded) {
        expect(status).toMatch(/^Uid:\t65534\t65534\t65534\t65534$/m);
        for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
          expect(status).toMatch(new RegExp(`^${set}:\\t0{16}$`, "m"));
        }
      }

      // A helper that Claude Code's user stopped, on a FIFO of that user,
      // gets SIGKILL at the deadline, through a helper that runs as that user.
      expect(
        Bun.spawnSync([...(asOtherUser as string[]), "mkfifo", envFile])
          .exitCode,
      ).toBe(0);
      client.send(start("turn-fifo", "fourth"));
      await until(() => pidsWith("head", envFile).length === 1);
      const reader = pidsWith("head", envFile)[0] as number;
      Bun.spawnSync(["sudo", "-n", "kill", "-STOP", String(reader)]);
      await until(() => client.ended("turn-fifo") !== undefined, 4000);
      expect(client.ended("turn-fifo")?.outcome).toEqual({
        status: "completed",
      });
      await until(() => !procAlive(reader), 2000);
      rmSync(envFile);

      // The stop goes through a helper that runs as Claude Code's user, to
      // the whole group: the leader exits on SIGTERM, and the child that
      // ignores it gets SIGKILL after the grace time.
      client.send(start("turn-stop", "hang"));
      const childFile = () =>
        readdirSync(shared).find((f) => f.startsWith("child-"));
      await until(() => {
        const f = childFile();
        return f !== undefined && readFileSync(join(shared, f), "utf8") !== "";
      });
      const leader = Number(childFile()?.slice("child-".length));
      child = Number(readFileSync(join(shared, childFile() as string), "utf8"));
      expect(procAlive(leader) && procAlive(child)).toBe(true);
      client.send({
        type: "turn.stop",
        turnId: "turn-stop",
        outcome: { status: "cancelled" },
      });
      await until(() => client.ended("turn-stop") !== undefined);
      await until(() => !procAlive(leader), 2000);
      expect(procAlive(child)).toBe(true);
      await until(() => !procAlive(child as number), 3000);
      client.destroy();
    } finally {
      if (child !== undefined && procAlive(child)) {
        Bun.spawnSync(["sudo", "-n", "kill", "-KILL", String(child)]);
      }
      process.kill(runnerPid, "SIGTERM");
      await harness.exited;
    }
  },
  20_000,
);

// The runner runs as this user in a transient systemd service with
// Delegate=yes, like agent-runner.service, so it can make turn cgroups. This
// needs passwordless sudo, systemd, and cgroup v2, as on GitHub's ubuntu runners.
const canDelegate =
  canDropPrivileges &&
  existsSync("/sys/fs/cgroup/cgroup.controllers") &&
  Bun.spawnSync(["sudo", "-n", "systemd-run", "--version"], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0;

/** The session ID of a process, from /proc/<pid>/stat. */
function sessionOf(pid: number): string | undefined {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3];
}

test.skipIf(!canDelegate)(
  "a stop kills a tool in a new session that ignores SIGTERM, under a Claude Code that does not exit",
  async () => {
    const shared = join(dir, "shared");
    mkdirSync(shared);
    chmodSync(dir, 0o755);
    chmodSync(shared, 0o777);
    const fake = join(dir, "fake-claude.sh");
    writeFileSync(
      fake,
      readFileSync(join(import.meta.dir, "test", "fake-claude.sh")),
    );
    chmodSync(fake, 0o755);
    const socketPath = join(dir, "runner.sock");
    const unit = `hd-runner-test-${process.pid}-${Date.now()}.service`;
    const config = {
      socketPath,
      ownCgroup: true,
      stateDir: join(dir, "state"),
      claudePath: fake,
      cwd: shared,
      anthropicBaseUrl: "http://127.0.0.1:1",
      apiKeyHelper: "/bin/false",
      // Long, so a slow runner still checks inside the grace time (see #53).
      killGraceMs: 3000,
      claudeUser: { uid: 65534, gid: 65534, home: "/nonexistent" },
      env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_DIR: shared },
    };
    const harness = Bun.spawn(
      [
        "sudo",
        "-n",
        "systemd-run",
        "--wait",
        "--pipe",
        "--quiet",
        "--collect",
        "--expand-environment=no",
        `--unit=${unit}`,
        "-p",
        "TimeoutStopSec=5",
        "-p",
        "Delegate=yes",
        "-p",
        `User=${process.getuid?.()}`,
        "-p",
        `Group=${process.getgid?.()}`,
        "-p",
        "AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_SETPCAP",
        `--setenv=HOME=${dir}`,
        "--",
        process.execPath,
        join(import.meta.dir, "test", "run-runner.ts"),
        JSON.stringify(config),
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const stdout = harness.stdout.getReader();
    let first = "";
    while (!first.includes("\n")) {
      const chunk = await stdout.read();
      if (chunk.done) throw new Error("the runner did not start");
      first += new TextDecoder().decode(chunk.value);
    }
    const { pid: runnerPid } = JSON.parse(first.split("\n")[0] as string) as {
      pid: number;
    };
    try {
      const runnerCgroup = readFileSync(`/proc/${runnerPid}/cgroup`, "utf8")
        .trim()
        .slice(3);
      const client = await socketClient(socketPath);
      client.send(start("turn-escape", "escape"));
      const escapedFile = () =>
        readdirSync(shared).find((f) => f.startsWith("escaped-"));
      await until(() => {
        const f = escapedFile();
        return f !== undefined && readFileSync(join(shared, f), "utf8") !== "";
      });
      const leader = Number(escapedFile()?.slice("escaped-".length));
      const escaped = Number(
        readFileSync(join(shared, escapedFile() as string), "utf8"),
      );
      // The tool left Claude Code's session and process group, but not the
      // turn's cgroup.
      expect(sessionOf(escaped)).not.toBe(sessionOf(leader));
      const turnCgroup = readFileSync(`/proc/${escaped}/cgroup`, "utf8")
        .trim()
        .slice(3);
      expect(turnCgroup).toStartWith(`${runnerCgroup}/turn-`);
      expect(readFileSync(`/proc/${leader}/cgroup`, "utf8").trim()).toBe(
        `0::${turnCgroup}`,
      );

      client.send({
        type: "turn.stop",
        turnId: "turn-escape",
        outcome: { status: "cancelled" },
      });
      await until(() => client.ended("turn-escape") !== undefined);
      // Both ignore SIGTERM, so both live until the grace time ends. A kill
      // at once would end them well inside these 300 ms.
      await Bun.sleep(300);
      expect(procAlive(leader) && procAlive(escaped)).toBe(true);
      await until(() => !procAlive(leader) && !procAlive(escaped), 6000);
      await until(() => !existsSync(`/sys/fs/cgroup${turnCgroup}`), 3000);
      client.destroy();
    } finally {
      // systemd sends the runner SIGTERM, and after 5 s kills what is left.
      Bun.spawnSync(["sudo", "-n", "systemctl", "stop", unit]);
      await harness.exited;
    }
  },
  20_000,
);

test("a Claude Code that cannot start fails the turn", async () => {
  // Bun 1.4.4 reports a missing executable after spawn, through `error` and
  // `close`. It throws from spawn itself for an argument with a NUL byte.
  const cases: [Partial<AgentRunnerOptions>, string | null][] = [
    [{ claudePath: join(dir, "missing") }, null],
    [{}, "session\0with-nul"],
  ];
  for (const [options, resumeSessionId] of cases) {
    const runner = makeRunner(options);
    const conn = connectTo(runner);
    conn.send(start("turn-m", "hello", resumeSessionId));
    await until(() => conn.ended("turn-m").length === 1);
    await runner.shutdown();
    runners = [];
    rmSync(join(dir, "state"), { recursive: true, force: true });
    expect(conn.messages).toEqual([
      {
        type: "turn.started",
        turnId: "turn-m",
        threadId: "thread-1",
        senderUserId: "user-a",
      },
      {
        type: "turn.ended",
        turnId: "turn-m",
        outcome: {
          status: "failed",
          reason: "The agent runner could not start Claude Code.",
        },
      },
    ]);
  }
});

test("Claude Code does not start when the turn ID cannot be saved", async () => {
  const conn = connectTo(makeRunner());
  const save = TurnLog.prototype.saveStarted;
  TurnLog.prototype.saveStarted = () => {
    throw new Error("disk full");
  };
  try {
    expect(() => conn.send(start("turn-d"))).toThrow("disk full");
  } finally {
    TurnLog.prototype.saveStarted = save;
  }
  await Bun.sleep(300);
  expect(claudeRuns()).toHaveLength(0);
  expect(conn.messages).toEqual([]);
});
