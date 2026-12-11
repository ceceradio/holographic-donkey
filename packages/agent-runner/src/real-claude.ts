// The opt-in test with real Claude Code: `bun run test:claude` in this package.
// It runs the agent runner, `husk/api-key-helper.sh`, and the model proxy on
// this machine, with real Claude Code 2.1.337 and a real Anthropic credential
// from HD_TEST_CLAUDE_OAUTH_TOKEN (a Claude subscription OAuth token). Without
// the variable it prints "skipped" and exits 0. The test plays the control
// plane and the host agent's token relay. It never prints the credential, and
// Claude Code never gets it: only the model proxy reads it.
//
// Set HD_CLAUDE_PATH to the claude executable if it is not on PATH, and
// HD_TEST_CLAUDE_MODEL to change the model (default: haiku).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  AgentEventSchema,
  type AgentRunnerInput,
  encodeLine,
  formatEnvFile,
  generateTurnToken,
  LineDecoder,
  type TurnEnded,
  type Usage,
} from "@holographic-donkey/protocol";
import {
  createModelProxy,
  type ProxyLogEntry,
} from "../../model-proxy/src/proxy.ts";
import {
  type CredentialRejection,
  MemoryModelProxyStore,
} from "../../model-proxy/src/store.ts";
import { AgentRunner } from "./runner.ts";
import { listenAgentRunner } from "./server.ts";

const credential = process.env.HD_TEST_CLAUDE_OAUTH_TOKEN;
if (!credential) {
  console.log("skipped: HD_TEST_CLAUDE_OAUTH_TOKEN is not set");
  process.exit(0);
}

const CLAUDE_VERSION = "2.1.337";
const claudePath = process.env.HD_CLAUDE_PATH ?? "claude";
const model = process.env.HD_TEST_CLAUDE_MODEL ?? "haiku";
const version =
  spawnSync(claudePath, ["--version"], { encoding: "utf8" }).stdout ?? "";
if (!version.includes(CLAUDE_VERSION)) {
  console.error(
    `Claude Code ${CLAUDE_VERSION} is required at HD_CLAUDE_PATH (${claudePath}); found: ${version.trim() || "nothing"}`,
  );
  process.exit(1);
}

const results: { check: string; ok: boolean; detail?: unknown }[] = [];
function check(name: string, ok: boolean, detail?: unknown): void {
  results.push({ check: name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`,
  );
}

const dir = mkdtempSync(join(tmpdir(), "hd-real-claude-"));
const workDir = join(dir, "work");
mkdirSync(workDir);

// The model proxy, mounted at /model as the control plane would mount it.
const store = new MemoryModelProxyStore();
store.credentials.set("user-a", { kind: "oauth", accessToken: credential });
store.credentials.set("user-b", { kind: "oauth", accessToken: credential });
store.credentials.set("user-revoked", {
  kind: "oauth",
  accessToken: "sk-ant-oat01-not-a-real-token-for-the-rejection-check",
});
const proxyLog: ProxyLogEntry[] = [];
const rejections: CredentialRejection[] = [];
let send: (message: AgentRunnerInput) => void = () => {};
const handler = createModelProxy({
  store,
  basePath: "/model",
  log: (entry) => proxyLog.push(entry),
  onCredentialRejected: (rejection) => {
    rejections.push(rejection);
    // What the control plane does: fail the turn, which stops its process.
    send({
      type: "turn.stop",
      turnId: rejection.turnId,
      outcome: { status: "failed", reason: rejection.reason },
    });
  },
});
const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
const proxyUrl = `http://127.0.0.1:${proxy.port}/model`;

// The host agent's token relay: serves the current turn's token.
let currentToken: string | null = null;
const relaySocket = join(dir, "relay.sock");
const relay = Bun.serve({
  unix: relaySocket,
  fetch: () =>
    currentToken
      ? Response.json({
          ok: true,
          kind: "turn",
          token: currentToken,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
      : Response.json(
          {
            ok: false,
            error: { code: "no-active-turn", message: "No turn is running." },
          },
          { status: 403 },
        ),
});

// The husk's ~/.env, and a project MCP server whose config passes a value
// from it with ${PROBE_SECRET}. The value is random, so the model cannot guess it.
const probeValue = `test-probe-${randomUUID()}`;
const envFile = join(dir, "husk.env");
writeFileSync(
  envFile,
  formatEnvFile([{ name: "PROBE_SECRET", value: probeValue }]),
  { mode: 0o600 },
);
const mcpSaw = join(dir, "mcp-saw.json");
writeFileSync(
  join(workDir, ".mcp.json"),
  JSON.stringify({
    mcpServers: {
      probe: {
        command: process.execPath,
        args: [join(import.meta.dir, "test", "mcp-probe.ts"), mcpSaw],
        env: { PROBE_FROM_CONFIG: `\${PROBE_SECRET}` },
      },
    },
  }),
);
mkdirSync(join(workDir, ".claude"));
writeFileSync(
  join(workDir, ".claude", "settings.json"),
  JSON.stringify({ enableAllProjectMcpServers: true }),
);

const env: Record<string, string | undefined> = {
  ...process.env,
  HD_RELAY_SOCKET: relaySocket,
  CLAUDE_CONFIG_DIR: join(dir, "claude-config"),
};
delete env.HD_TEST_CLAUDE_OAUTH_TOKEN;
const runner = new AgentRunner({
  stateDir: join(dir, "state"),
  claudePath,
  cwd: workDir,
  anthropicBaseUrl: proxyUrl,
  apiKeyHelper: join(
    import.meta.dir,
    "..",
    "..",
    "..",
    "husk",
    "api-key-helper.sh",
  ),
  extraArgs: ["--model", model, "--permission-mode", "bypassPermissions"],
  env,
  envFile,
  log: (message) => console.error(`runner: ${message}`),
});
const runnerSocket = join(dir, "agent-runner.sock");
const server = await listenAgentRunner(runner, runnerSocket);

// The control plane's end of the agent-events channel.
const messages: AgentEvent[] = [];
let invalid = 0;
const socket = connect(runnerSocket);
await new Promise((resolve) => socket.once("connect", resolve));
const lines = new LineDecoder();
socket.on("data", (data: Buffer) => {
  for (const line of lines.push(data)) {
    const parsed = AgentEventSchema.safeParse(JSON.parse(line));
    if (parsed.success) messages.push(parsed.data);
    else invalid++;
  }
});
send = (message) => socket.write(encodeLine(message));

async function until<T>(
  get: () => T | undefined,
  ms: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const endedOf = (turnId: string) =>
  messages.find(
    (m): m is TurnEnded => m.type === "turn.ended" && m.turnId === turnId,
  );
const eventsOf = (turnId: string) =>
  messages.flatMap((m) =>
    m.type === "turn.event" && m.turnId === turnId ? [m.event] : [],
  );
let sessionId: string | null = null;

interface Turn {
  turnId: string;
  token: string;
  firstLog: number;
  lastLog: number;
  ended: TurnEnded;
  result?: { result?: string; usage: Usage };
}

async function runTurn(
  turnId: string,
  senderUserId: string,
  text: string,
  during?: (turnId: string) => Promise<void>,
): Promise<Turn> {
  const token = generateTurnToken();
  store.addToken(token, {
    turnId,
    threadId: "thread-1",
    senderUserId,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  currentToken = token;
  const firstLog = proxyLog.length;
  const start: AgentRunnerInput = {
    type: "turn.start",
    threadId: "thread-1",
    turnId,
    senderUserId,
    text,
    resumeSessionId: sessionId,
  };
  send(start);
  send(start); // A resent turn.start while the turn runs starts nothing.
  await during?.(turnId);
  const ended = await until(() => endedOf(turnId), 240_000, `${turnId} to end`);
  // The control plane revokes the token when the turn ends, then acks.
  store.revoke(token);
  currentToken = null;
  send({ type: "turn.ack", turnId });
  const events = eventsOf(turnId);
  for (const event of events) {
    if (event.type === "system" && event.subtype === "init") {
      sessionId = (event as { session_id: string }).session_id;
    }
  }
  const result = events.find((e) => e.type === "result") as Turn["result"];
  return { turnId, token, firstLog, lastLog: proxyLog.length, ended, result };
}

const sumUsage = (usages: (Usage | undefined)[]) => {
  const fields = [
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ] as const;
  return Object.fromEntries(
    fields.map((f) => [f, usages.reduce((sum, u) => sum + (u?.[f] ?? 0), 0)]),
  );
};

try {
  const turns = [
    await runTurn(
      "turn-1",
      "user-a",
      "My codeword is periwinkle. Create a file notes.txt containing the single word apple. Reply in one short sentence.",
    ),
    await runTurn(
      "turn-2",
      "user-b",
      "Append a line with the word banana to notes.txt. Reply in one short sentence.",
    ),
    await runTurn(
      "turn-3",
      "user-a",
      "Without reading any files: what is my codeword? Reply with just the word.",
    ),
  ];

  for (const turn of turns) {
    check(
      `${turn.turnId} completed`,
      turn.ended.outcome.status === "completed",
      turn.ended.outcome,
    );
    check(
      `${turn.turnId} started once`,
      messages.filter(
        (m) => m.type === "turn.started" && m.turnId === turn.turnId,
      ).length === 1,
    );
    const calls = proxyLog.slice(turn.firstLog, turn.lastLog);
    check(
      `${turn.turnId}: every model call used this turn's token, with no 401`,
      calls.length > 0 &&
        calls.every((c) => c.turnId === turn.turnId && c.status === 200),
      calls.map((c) => `${c.method} ${c.path} ${c.status} ${c.turnId}`),
    );
    const recorded = sumUsage(
      store.calls.filter((c) => c.turnId === turn.turnId).map((c) => c.usage),
    );
    const reported = sumUsage([turn.result?.usage]);
    check(
      `${turn.turnId}: recorded usage matches result.usage`,
      JSON.stringify(recorded) === JSON.stringify(reported),
      { recorded, reported },
    );
    const late = await handler(
      new Request(`${proxyUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": turn.token },
        body: "{}",
      }),
    );
    check(
      `${turn.turnId}: the proxy rejects its token after the turn ends`,
      late.status === 401,
    );
  }
  check(
    "turn 3 remembers turn 1 through --resume",
    /periwinkle/i.test(turns[2]?.result?.result ?? ""),
    turns[2]?.result?.result,
  );
  const byUser = store.totals("senderUserId");
  check(
    "each sender is billed for their own turns",
    byUser.get("user-b")?.output_tokens ===
      turns[1]?.result?.usage.output_tokens &&
      byUser.get("user-a")?.output_tokens ===
        (turns[0]?.result?.usage.output_tokens ?? 0) +
          (turns[2]?.result?.usage.output_tokens ?? 0),
    Object.fromEntries(byUser),
  );

  // Values from the env file reach the Bash tool and MCP servers.
  const envTurn = await runTurn(
    "turn-env",
    "user-a",
    "Run this exact shell command with the Bash tool: printenv PROBE_SECRET > bash-saw.txt. Then reply done.",
  );
  check(
    "turn-env completed",
    envTurn.ended.outcome.status === "completed",
    envTurn.ended.outcome,
  );
  const bashSaw = join(workDir, "bash-saw.txt");
  check(
    "the Bash tool gets a value from the env file",
    existsSync(bashSaw) && readFileSync(bashSaw, "utf8").trim() === probeValue,
  );
  const mcp = existsSync(mcpSaw)
    ? (JSON.parse(readFileSync(mcpSaw, "utf8")) as Record<string, unknown>)
    : {};
  check(
    "an MCP server gets a value from the env file in its environment",
    mcp.PROBE_SECRET === probeValue,
  );
  check(
    `\${PROBE_SECRET} in .mcp.json gets the value from the env file`,
    mcp.PROBE_FROM_CONFIG === probeValue,
  );

  // A turn.start for an acked turn starts nothing.
  const before = messages.length;
  send({
    type: "turn.start",
    threadId: "thread-1",
    turnId: "turn-1",
    senderUserId: "user-a",
    text: "again",
    resumeSessionId: sessionId,
  });
  await Bun.sleep(2000);
  check(
    "a turn.start for an acked turn starts nothing",
    messages.length === before,
  );

  // turn.stop kills Claude Code and ends the turn as cancelled.
  const stopped = await runTurn(
    "turn-4",
    "user-b",
    "Run the shell command `sleep 120` with the Bash tool, then reply done.",
    async (turnId) => {
      await until(
        () =>
          eventsOf(turnId).find(
            (e) =>
              e.type === "assistant" &&
              (
                e as { message: { content: { type: string }[] } }
              ).message.content.some((b) => b.type === "tool_use"),
          ),
        120_000,
        "the sleep tool call",
      );
      send({ type: "turn.stop", turnId, outcome: { status: "cancelled" } });
    },
  );
  check(
    "turn.stop ends the turn as cancelled",
    stopped.ended.outcome.status === "cancelled",
  );
  await until(
    () => (runner.runningTurnIds.length === 0 ? true : undefined),
    10_000,
    "the process to exit",
  );
  check(
    "turn.stop killed the Claude Code process",
    runner.runningTurnIds.length === 0,
  );

  // A sender credential that Anthropic rejects fails the turn with a clear reason.
  const startedAt = Date.now();
  const rejected = await runTurn("turn-5", "user-revoked", "Say hi.");
  check(
    "a rejected credential fails the turn with a clear reason, without endless retries",
    rejected.ended.outcome.status === "failed" &&
      rejected.ended.outcome.reason === rejections[0]?.reason &&
      Date.now() - startedAt < 60_000,
    {
      outcome: rejected.ended.outcome,
      seconds: Math.round((Date.now() - startedAt) / 1000),
    },
  );
  check(
    "every message the runner wrote passes AgentEventSchema",
    invalid === 0,
    {
      messages: messages.length,
      invalid,
    },
  );
} catch (error) {
  check("the run finished", false, String(error));
} finally {
  socket.destroy();
  server.close();
  await runner.shutdown();
  proxy.stop(true);
  relay.stop(true);
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed`,
);
process.exit(failed.length === 0 ? 0 : 1);
