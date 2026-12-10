import {
  recordedAgentEvents,
  streamJsonExamples,
} from "@holographic-donkey/protocol";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ThreadTimeline } from "../src/thread/ThreadTimeline.tsx";
import { applyMessage, emptyTimeline } from "../src/thread/timeline.ts";

// Replays the recorded agent events one at a time, then a fourth turn with an
// unknown event, an unknown content block, and text that streams in and stays
// running. For checking the renderer in a browser without a server.

const names: Record<string, string> = {
  "user-alice": "Alice",
  "user-bob": "Bob",
};

const turn4 = (event: object) => ({
  type: "turn.event",
  turnId: "turn-4",
  event,
});
const delta = (text: string) =>
  turn4({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text },
    },
  });

const extra: unknown[] = [
  {
    type: "turn.started",
    turnId: "turn-4",
    threadId: "thread-1",
    senderUserId: "user-bob",
  },
  turn4({
    ...streamJsonExamples.userReplay,
    message: {
      role: "user",
      content: "Look up the weather, then summarise notes.txt.",
    },
  }),
  turn4({ type: "rate_limit_event", retry_in_ms: 500 }),
  turn4({
    type: "stream_event",
    event: { type: "message_start", message: { id: "msg_4" } },
  }),
  turn4({
    ...streamJsonExamples.assistantText,
    message: {
      ...streamJsonExamples.assistantText.message,
      id: "msg_4",
      content: [
        {
          type: "server_tool_use",
          id: "srv_1",
          name: "web_search",
          input: { query: "weather" },
        },
      ],
    },
  }),
  delta("notes.txt holds one word: "),
  delta("apple. I will"),
  delta(" add a summary"),
];

const messages = [...recordedAgentEvents, ...extra];

function Preview() {
  const [timeline, setTimeline] = useState(emptyTimeline);
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (count >= messages.length) return;
    const timer = setTimeout(() => {
      setTimeline((current) => applyMessage(current, messages[count]));
      setCount(count + 1);
    }, 40);
    return () => clearTimeout(timer);
  }, [count]);
  return (
    <main className="page">
      <h1>Agent events preview</h1>
      <ThreadTimeline timeline={timeline} userName={(id) => names[id] ?? id} />
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Preview />
    </StrictMode>,
  );
}
