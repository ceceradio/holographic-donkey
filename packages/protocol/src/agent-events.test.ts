import { expect, test } from "bun:test";
import {
  AgentEventSchema,
  ClaudeCodeEventSchema,
  TurnEventSchema,
} from "./agent-events.ts";
import { recordedAgentEvents, streamJsonExamples } from "./fixtures.ts";

for (const [name, example] of Object.entries(streamJsonExamples)) {
  test(`the #3 example ${name} parses and passes through unchanged`, () => {
    const result = TurnEventSchema.safeParse({
      type: "turn.event",
      turnId: "turn-1",
      event: example,
    });
    expect(result.success).toBe(true);
    expect(result.data?.event as unknown).toEqual(example);
  });
}

test("an unknown event type passes through unchanged", () => {
  const future = {
    type: "rate_limit_notice",
    retry_after_ms: 1200,
    nested: { anything: [1, 2, 3] },
  };
  const result = ClaudeCodeEventSchema.safeParse(future);
  expect(result.success).toBe(true);
  expect(result.data as unknown).toEqual(future);
});

test("an unknown content block type passes through", () => {
  const event = {
    ...streamJsonExamples.assistantText,
    message: {
      ...streamJsonExamples.assistantText.message,
      content: [{ type: "server_tool_use", id: "x", payload: {} }],
    },
  };
  expect(ClaudeCodeEventSchema.safeParse(event).data as unknown).toEqual(event);
});

test("a known event type with a broken shape is rejected", () => {
  const { session_id: _, ...noSession } = streamJsonExamples.resultSuccess;
  expect(ClaudeCodeEventSchema.safeParse(noSession).success).toBe(false);
  expect(
    ClaudeCodeEventSchema.safeParse({ type: "system", subtype: "init" })
      .success,
  ).toBe(false);
});

test("the recorded stream parses and covers several turns, a tool call, and a failed turn", () => {
  for (const event of recordedAgentEvents) {
    expect(AgentEventSchema.safeParse(event).success).toBe(true);
  }
  const started = recordedAgentEvents.filter((e) => e.type === "turn.started");
  expect(new Set(started.map((e) => e.senderUserId)).size).toBe(2);
  expect(started).toHaveLength(3);

  const blocks = recordedAgentEvents.flatMap((e) =>
    e.type === "turn.event" && e.event.type === "assistant"
      ? (e.event.message as { content: { type: string }[] }).content
      : [],
  );
  expect(blocks.some((b) => b.type === "tool_use")).toBe(true);

  const outcomes = recordedAgentEvents.flatMap((e) =>
    e.type === "turn.ended" ? [e.outcome.status] : [],
  );
  expect(outcomes).toEqual(["completed", "completed", "failed"]);
  const failedResult = recordedAgentEvents.find(
    (e) =>
      e.type === "turn.event" &&
      e.turnId === "turn-3" &&
      e.event.type === "result",
  );
  expect(
    failedResult?.type === "turn.event" &&
      (failedResult.event as { is_error: boolean }).is_error,
  ).toBe(true);
});

test("the recorded stream's running cost never goes down", () => {
  const costs = recordedAgentEvents.flatMap((e) =>
    e.type === "turn.event" && e.event.type === "result"
      ? [e.event.total_cost_usd as number]
      : [],
  );
  expect(costs).toHaveLength(3);
  for (let i = 1; i < costs.length; i++) {
    expect(costs[i] as number).toBeGreaterThanOrEqual(costs[i - 1] as number);
  }
});
