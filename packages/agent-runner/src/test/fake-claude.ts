#!/usr/bin/env bun
// A stand-in for Claude Code in the runner's tests. It reads one stream-json
// user message from stdin and prints events like Claude Code 2.1.337. The
// message text picks the behaviour: "hang" never ends the turn and starts a
// `sleep` child (its PID goes to $FAKE_CLAUDE_LOG.child-<pid>), "stubborn"
// also ignores SIGTERM, "tough" starts a child that ignores SIGTERM, "error" ends
// it with `is_error`, and "crash" exits without a result. Each run appends its
// arguments, the runner's turn log at start, and its environment to
// $FAKE_CLAUDE_LOG.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const resume = args.includes("--resume")
  ? args[args.indexOf("--resume") + 1]
  : null;
const sessionId = resume ?? `session-${process.pid}`;
let turnLog = "";
try {
  turnLog = readFileSync(
    `${process.env.FAKE_CLAUDE_STATE_DIR}/turns.jsonl`,
    "utf8",
  );
} catch {}
appendFileSync(
  process.env.FAKE_CLAUDE_LOG as string,
  `${JSON.stringify({ pid: process.pid, args, turnLog, envNames: Object.keys(process.env), vars: process.env })}\n`,
);

const print = (event: unknown) =>
  process.stdout.write(`${JSON.stringify(event)}\n`);
const usage = { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 7 };

let input = "";
for await (const chunk of process.stdin) {
  input += new TextDecoder().decode(chunk as Uint8Array);
  if (!input.includes("\n")) continue;
  const text: string = JSON.parse(input.split("\n")[0] as string).message
    .content;
  print({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "fake",
  });
  print({ type: "not-a-known-type", detail: 1 });
  print("not an event");
  print({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "fake",
      content: [{ type: "text", text: `echo ${text}` }],
    },
    parent_tool_use_id: null,
    session_id: sessionId,
  });
  if (text.includes("stubborn")) process.on("SIGTERM", () => {});
  if (["hang", "stubborn", "tough"].some((word) => text.includes(word))) {
    // "tough": the child ignores SIGTERM, though this process does not. The
    // child writes its PID file itself, after `trap`, so a test that reads
    // the file knows that the child already ignores SIGTERM.
    const trap = text.includes("tough") ? "trap '' TERM; " : "";
    Bun.spawn(
      [
        "sh",
        "-c",
        `${trap}echo $$ > "$1"; exec sleep 300`,
        "sh",
        `${process.env.FAKE_CLAUDE_LOG}.child-${process.pid}`,
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    await new Promise(() => {});
  }
  if (text.includes("crash")) process.exit(3);
  const isError = text.includes("error");
  print({
    type: "result",
    subtype: "success",
    is_error: isError,
    session_id: sessionId,
    result: isError ? "API Error: 401 authentication_error" : "done",
    api_error_status: isError ? 401 : null,
    usage,
  });
  input = "";
}
