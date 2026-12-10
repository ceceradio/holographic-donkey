// Driver for spike #3. Throwaway: never import from product code.
//
// Runs Claude Code headless with stream-json in and out, through the stub
// proxy, and switches the turn token between turns.
//
//   node driver.mjs <scenario>
//
// Scenarios:
//   long-lived      one process for three turns, new token before each turn;
//                   then kill it and --resume with another new token
//   ttl-long        long-lived, with CLAUDE_CODE_API_KEY_HELPER_TTL_MS=1h
//   ttl-short       long-lived, with CLAUDE_CODE_API_KEY_HELPER_TTL_MS=1s
//   restart-per-turn  the plan's fallback: a new process per turn with --resume
//
// Writes everything under state/<scenario>/: events.jsonl (every stream-json
// line), proxy.jsonl, helper.log, summary.json.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scenario = process.argv[2] ?? "long-lived";
const stateDir = join(here, "state", scenario);
const workDir = join(stateDir, "work");
const port =
  8790 +
  ["long-lived", "ttl-long", "ttl-short", "restart-per-turn"].indexOf(scenario);
const claudeBin = join(here, "node_modules", ".bin", "claude");

rmSync(stateDir, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });
writeFileSync(join(stateDir, "helper.log"), "");

const ttl = { "ttl-long": "3600000", "ttl-short": "1000" }[scenario];
const settingsFile = join(stateDir, "settings.json");
writeFileSync(
  settingsFile,
  JSON.stringify({
    apiKeyHelper: `STATE_DIR=${stateDir} ${join(here, "api-key-helper.sh")}`,
  }),
);

const tokenFp = [];
const rotateToken = (label) => {
  const token = `turn-${label}-${randomBytes(12).toString("hex")}`;
  writeFileSync(join(stateDir, "current-token"), token);
  return token;
};

const timeline = [];
const note = (what) => {
  const entry = { at: new Date().toISOString(), what };
  timeline.push(entry);
  console.log(`[${entry.at}] ${what}`);
};

const proxy = spawn(process.execPath, [join(here, "proxy.mjs")], {
  env: {
    ...process.env,
    PORT: String(port),
    STATE_DIR: stateDir,
    MODE: "forward",
  },
  stdio: ["ignore", "ignore", "inherit"],
});
await new Promise((r) => setTimeout(r, 500));

const claudeEnv = {
  ...process.env,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
  CLAUDE_CONFIG_DIR: join(stateDir, "config"),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  ...(ttl ? { CLAUDE_CODE_API_KEY_HELPER_TTL_MS: ttl } : {}),
};
// Claude Code never sees the real subscription token.
delete claudeEnv.HD_SPIKE_ANTHROPIC_API_KEY;
delete claudeEnv.ANTHROPIC_API_KEY;
delete claudeEnv.CLAUDE_CODE_OAUTH_TOKEN;

const flags = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--replay-user-messages",
  "--settings",
  settingsFile,
  "--model",
  "sonnet",
  "--allowedTools",
  "Read,Write,Edit,Bash",
];

// Starts Claude Code and returns a function that sends one user message and
// resolves with the turn's result event.
const startClaude = (extraFlags = []) => {
  note(`spawn claude ${[...flags, ...extraFlags].join(" ")}`);
  const child = spawn(claudeBin, [...flags, ...extraFlags], {
    cwd: workDir,
    env: claudeEnv,
  });
  child.stderr.on("data", (d) =>
    appendFileSync(join(stateDir, "claude-stderr.log"), d),
  );
  let waiting = null;
  let sessionId = null;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    appendFileSync(join(stateDir, "events.jsonl"), `${line}\n`);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.session_id) sessionId = event.session_id;
    if (event.type === "system" && event.subtype !== "init")
      note(`system/${event.subtype}`);
    if (event.type === "result" && waiting) {
      const done = waiting;
      waiting = null;
      done(event);
    }
  });
  const exited = new Promise((r) =>
    child.on("exit", (code, signal) => r({ code, signal })),
  );
  return {
    child,
    exited,
    session: () => sessionId,
    send: (text) =>
      new Promise((resolve) => {
        waiting = resolve;
        child.stdin.write(
          `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`,
        );
      }),
  };
};

const prompts = [
  "My codeword is periwinkle. Create a file notes.txt containing the single word apple. Reply in one short sentence.",
  "Append a line with the word banana to notes.txt, then show me the file with cat. Reply in one short sentence.",
  "Append a line with the word cherry to notes.txt. How many lines does it have now? Reply in one short sentence.",
];
const resumePrompt =
  "Without reading any files: what is my codeword, and which three fruit words did I ask you to write, in order? One sentence.";

const helperCalls = () =>
  readFileSync(join(stateDir, "helper.log"), "utf8").split("\n").filter(Boolean)
    .length;
const turns = [];

const runTurn = async (session, label, text) => {
  const token = rotateToken(label);
  const helperBefore = helperCalls();
  note(`turn ${label}: token switched, sending message`);
  const started = Date.now();
  const result = await session.send(text);
  const turn = {
    label,
    ms: Date.now() - started,
    helperCallsDuringTurn: helperCalls() - helperBefore,
    isError: result.is_error,
    apiErrorStatus: result.api_error_status ?? null,
    result: result.result,
    usage: result.usage && {
      input_tokens: result.usage.input_tokens,
      output_tokens: result.usage.output_tokens,
      cache_read_input_tokens: result.usage.cache_read_input_tokens,
      cache_creation_input_tokens: result.usage.cache_creation_input_tokens,
    },
    totalCostUsd: result.total_cost_usd,
  };
  turns.push(turn);
  tokenFp.push({ label, tokenPrefix: token.slice(0, 7) });
  note(
    `turn ${label}: done in ${turn.ms}ms, helper calls ${turn.helperCallsDuringTurn}, error=${turn.isError}: ${turn.result}`,
  );
  return turn;
};

let sessionId;
if (scenario === "restart-per-turn") {
  for (const [i, text] of prompts.entries()) {
    const s = startClaude(sessionId ? ["--resume", sessionId] : []);
    await runTurn(s, String(i + 1), text);
    sessionId = s.session();
    s.child.stdin.end();
    note(`closed stdin, exit ${JSON.stringify(await s.exited)}`);
  }
} else {
  const s = startClaude();
  for (const [i, text] of prompts.entries()) {
    if (i === 1) {
      // Let the helper's cache expire in ttl-short, and model idle time between turns.
      await new Promise((r) => setTimeout(r, 2000));
    }
    await runTurn(s, String(i + 1), text);
  }
  sessionId = s.session();
  s.child.kill("SIGTERM");
  note(`killed claude, exit ${JSON.stringify(await s.exited)}`);
}

// Resume in a new process with another new token.
const resumed = startClaude(["--resume", sessionId]);
await runTurn(resumed, "resume", resumePrompt);
const resumedSession = resumed.session();
resumed.child.stdin.end();
note(`closed stdin, exit ${JSON.stringify(await resumed.exited)}`);
proxy.kill();

// Event catalogue: one example of each type, keyed by type/subtype.
const examples = {};
for (const line of readFileSync(join(stateDir, "events.jsonl"), "utf8").split(
  "\n",
)) {
  if (!line) continue;
  const event = JSON.parse(line);
  let key = event.type;
  if (event.subtype) key += `/${event.subtype}`;
  if (event.type === "stream_event") key += `/${event.event?.type}`;
  if (
    event.type === "user" &&
    event.message?.content?.[0]?.type === "tool_result"
  )
    key += " (tool_result)";
  if (event.type === "assistant")
    key += ` (${event.message?.content?.map((c) => c.type).join("+")})`;
  examples[key] ??= event;
}
writeFileSync(
  join(stateDir, "event-examples.json"),
  JSON.stringify(examples, null, 2),
);

const proxyLog = readFileSync(join(stateDir, "proxy.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const summary = {
  scenario,
  ttl: ttl ?? "default",
  sessionId,
  resumedSessionId: resumedSession,
  turns,
  proxy: {
    calls: proxyLog.length,
    rejected401: proxyLog.filter((e) => e.status === 401).length,
    byStatus: Object.fromEntries(
      Object.entries(Object.groupBy(proxyLog, (e) => e.status)).map(
        ([s, es]) => [s, es.length],
      ),
    ),
  },
  helperCallsTotal: helperCalls(),
  eventTypes: Object.keys(examples),
  timeline,
};
writeFileSync(join(stateDir, "summary.json"), JSON.stringify(summary, null, 2));
console.log(
  JSON.stringify(
    { turns, proxy: summary.proxy, helperCallsTotal: summary.helperCallsTotal },
    null,
    2,
  ),
);
