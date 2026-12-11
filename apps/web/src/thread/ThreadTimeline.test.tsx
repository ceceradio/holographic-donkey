import { describe, expect, test } from "bun:test";
import {
  recordedAgentEvents,
  streamJsonExamples,
} from "@holographic-donkey/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { ThreadTimeline } from "./ThreadTimeline.tsx";
import { buildTimeline } from "./timeline.ts";

const names: Record<string, string> = {
  "user-alice": "Alice",
  "user-bob": "Bob",
};
const userName = (id: string) => names[id] ?? id;

function render(messages: readonly unknown[]) {
  const markup = renderToStaticMarkup(
    <ThreadTimeline timeline={buildTimeline(messages)} userName={userName} />,
  );
  // One string per turn, so a test can look inside one turn.
  const turns = markup.split("<article").slice(1);
  return { markup, turns };
}

const turnEvent = (turnId: string, event: object) => ({
  type: "turn.event",
  turnId,
  event,
});
const started = (turnId: string) => ({
  type: "turn.started",
  turnId,
  threadId: "thread-1",
  senderUserId: "user-bob",
});

describe("ThreadTimeline", () => {
  test("renders the recorded thread as three turns", () => {
    const { turns } = render(recordedAgentEvents);
    expect(turns).toHaveLength(3);
    const [first, second, third] = turns as [string, string, string];

    expect(first).toContain("Alice");
    expect(first).toContain("Completed");
    expect(first).toContain("My codeword is periwinkle.");
    // The Write call, with its result inside the same tool block.
    const tool = first.slice(first.indexOf("item-tool"));
    expect(tool).toContain("Write");
    expect(tool).toContain("File created successfully at: …/notes.txt");
    expect(first).toContain("I created `notes.txt` containing the word");

    expect(second).toContain("Bob");
    expect(second).toContain("Your codeword is periwinkle.");

    expect(third).toContain("Alice");
    expect(third).toContain("Failed");
    expect(third).toContain(
      "Your Anthropic credential was rejected. Reconnect it in settings.",
    );
    expect(third).toContain("api_error, HTTP 401, authentication_error");
  });

  test("shows an unknown event type and an unknown content block generically", () => {
    const { turns } = render([
      started("turn-1"),
      turnEvent("turn-1", { type: "rate_limit_event", retry_in_ms: 500 }),
      turnEvent("turn-1", {
        ...streamJsonExamples.assistantText,
        message: {
          ...streamJsonExamples.assistantText.message,
          content: [
            { type: "server_tool_use", id: "srv_1", name: "web_search" },
          ],
        },
      }),
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain("Unsupported event rate_limit_event");
    expect(turns[0]).toContain("Unsupported block server_tool_use");
  });

  test("skips messages that fail AgentEventSchema and says so", () => {
    const { markup, turns } = render([
      started("turn-1"),
      { type: "turn.paused", turnId: "turn-1" },
      // A listed Claude Code type that does not match its schema.
      turnEvent("turn-1", { type: "assistant", message: "not an object" }),
      { type: "turn.ended", turnId: "turn-1", outcome: { status: "done" } },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain("Running");
    expect(markup).toContain("Skipped 3 messages");
  });

  test("streams partial text, then replaces it with the full block", () => {
    const messageStart = {
      type: "stream_event",
      event: { type: "message_start", message: { id: "msg_1" } },
    };
    const delta = (text: string) => ({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
    });
    const partial = [
      started("turn-1"),
      turnEvent("turn-1", messageStart),
      turnEvent("turn-1", delta("Hello, ")),
      turnEvent("turn-1", delta("wor")),
    ];
    const streaming = render(partial).turns[0] ?? "";
    expect(streaming).toContain("Hello, wor");
    expect(streaming).toContain("streaming");

    const done = render([
      ...partial,
      turnEvent("turn-1", {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "Hello, world." }],
        },
        parent_tool_use_id: null,
      }),
    ]).turns[0];
    expect(done).toContain("Hello, world.");
    expect(done).not.toContain("Hello, wor<");
    expect(done).not.toContain("streaming");
  });

  test("never renders agent output as HTML", () => {
    const { markup } = render([
      started("turn-1"),
      turnEvent("turn-1", {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: '<img src=x onerror="alert(1)">' }],
        },
        parent_tool_use_id: null,
      }),
    ]);
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;img src=x onerror=");
  });

  test("names the sender of a turn that failed before it started", () => {
    // A failed spawn sends turn.ended without turn.started.
    const ended = {
      type: "turn.ended",
      turnId: "turn-1",
      outcome: { status: "failed", reason: "The husk did not start." },
    };
    const markup = renderToStaticMarkup(
      <ThreadTimeline
        timeline={buildTimeline([ended])}
        userName={userName}
        sender={(turnId) => (turnId === "turn-1" ? "user-alice" : undefined)}
      />,
    );
    expect(markup).toContain("Alice");
    expect(markup).not.toContain("Unknown sender");
    expect(markup).toContain("The husk did not start.");
    // Without the page's sender, the turn still renders.
    expect(render([ended]).markup).toContain("Unknown sender");
  });
});
