import {
  type AgentEvent,
  AgentEventSchema,
  type Usage as ClaudeUsage,
  type ContentBlock,
  type TurnOutcome,
} from "@holographic-donkey/protocol";

// Turns the agent event stream of one thread into the turns the thread view
// shows. Every message is checked with `AgentEventSchema` first. Nothing here
// throws on input: a message that fails the check becomes a notice, and a
// Claude Code event or content block of a type we do not know is kept as a
// generic item.

export type ToolResult = {
  content: ContentBlock[] | string;
  isError: boolean;
};

export type TimelineItem =
  | { kind: "prompt"; key: string; text: string }
  | { kind: "text"; key: string; text: string }
  | { kind: "thinking"; key: string; text: string }
  | {
      kind: "tool";
      key: string;
      id: string;
      name: string;
      input: Record<string, unknown>;
      result: ToolResult | null;
    }
  /** A content block or Claude Code event of a type this UI does not know. */
  | { kind: "unknown"; key: string; label: string; value: unknown }
  /** Claude Code ended the turn with an error, such as a rejected credential. */
  | { kind: "error"; key: string; detail: string };

/** Text that streams in from `stream_event` before its `assistant` event. */
export type PartialBlock = {
  messageId: string;
  index: number;
  kind: "text" | "thinking";
  text: string;
};

export type TurnStatus = "running" | TurnOutcome["status"];

export type Turn = {
  turnId: string;
  /** Null when the stream started after this turn's `turn.started`. */
  senderUserId: string | null;
  status: TurnStatus;
  /** Set when the turn failed. */
  reason: string | null;
  items: TimelineItem[];
  partial: PartialBlock[];
  /** Token counts for this turn, from Claude Code's `result` event. */
  usage: ClaudeUsage | null;
};

export type Timeline = {
  turns: Turn[];
  /** Messages that failed `AgentEventSchema`. They are not shown in a turn. */
  invalidCount: number;
  /** Per assistant message ID, how many content blocks arrived in full. */
  completedBlocks: Record<string, number>;
  /** The message each turn is streaming, from `message_start`. */
  streamingMessage: Record<string, string>;
};

export const emptyTimeline: Timeline = {
  turns: [],
  invalidCount: 0,
  completedBlocks: {},
  streamingMessage: {},
};

/** Checks one message from the server and adds it to the timeline. */
export function applyMessage(timeline: Timeline, message: unknown): Timeline {
  const parsed = AgentEventSchema.safeParse(message);
  if (!parsed.success) {
    return { ...timeline, invalidCount: timeline.invalidCount + 1 };
  }
  return applyEvent(timeline, parsed.data);
}

/** Builds a timeline from a list of messages, such as a thread's history. */
export function buildTimeline(messages: readonly unknown[]): Timeline {
  return messages.reduce<Timeline>(applyMessage, emptyTimeline);
}

function applyEvent(timeline: Timeline, event: AgentEvent): Timeline {
  switch (event.type) {
    case "turn.started": {
      const existing = findTurn(timeline, event.turnId);
      if (existing) {
        return updateTurn(timeline, event.turnId, (turn) => ({
          ...turn,
          senderUserId: event.senderUserId,
        }));
      }
      return {
        ...timeline,
        turns: [
          ...timeline.turns,
          newTurn(event.turnId, event.senderUserId, "running"),
        ],
      };
    }
    case "turn.ended":
      return updateTurn(
        ensureTurn(timeline, event.turnId),
        event.turnId,
        (turn) => ({
          ...turn,
          status: event.outcome.status,
          reason:
            event.outcome.status === "failed" ? event.outcome.reason : null,
          partial: [],
        }),
      );
    case "turn.event":
      return applyClaudeEvent(
        ensureTurn(timeline, event.turnId),
        event.turnId,
        event.event,
      );
  }
}

type ClaudeEvent = Extract<AgentEvent, { type: "turn.event" }>["event"];

function applyClaudeEvent(
  timeline: Timeline,
  turnId: string,
  event: ClaudeEvent,
): Timeline {
  // The schema keeps unknown event types as `{ type: string }`, so narrow
  // with type guards rather than the union's discriminant.
  const raw = event as Record<string, unknown>;
  switch (raw.type) {
    case "system":
      // `init` and `status` say nothing a reader needs.
      return timeline;
    case "stream_event":
      return applyStreamEvent(timeline, turnId, raw.event);
    case "user":
      return applyUserEvent(timeline, turnId, raw);
    case "assistant":
      return applyAssistantEvent(timeline, turnId, raw);
    case "result":
      return applyResultEvent(timeline, turnId, raw);
    default:
      return appendItems(timeline, turnId, (key) => [
        {
          kind: "unknown",
          key,
          label: `event ${String(raw.type)}`,
          value: raw,
        },
      ]);
  }
}

function applyUserEvent(
  timeline: Timeline,
  turnId: string,
  event: Record<string, unknown>,
): Timeline {
  const message = event.message as { content: string | ContentBlock[] };
  if (typeof message.content === "string") {
    const text = message.content;
    return appendItems(timeline, turnId, (key) => [
      { kind: "prompt", key, text },
    ]);
  }
  const blocks = message.content;
  let next = timeline;
  for (const block of blocks) {
    if (isBlock(block, "tool_result")) {
      next = updateTurn(next, turnId, (turn) =>
        attachToolResult(turn, block.tool_use_id, {
          content: block.content as ContentBlock[] | string,
          isError: block.is_error === true,
        }),
      );
    } else if (isBlock(block, "text")) {
      const text = block.text;
      next = appendItems(next, turnId, (key) => [
        { kind: "prompt", key, text },
      ]);
    } else {
      next = appendItems(next, turnId, (key) => [blockItem(key, block)]);
    }
  }
  return next;
}

function applyAssistantEvent(
  timeline: Timeline,
  turnId: string,
  event: Record<string, unknown>,
): Timeline {
  const message = event.message as { id: string; content: ContentBlock[] };
  const done =
    (timeline.completedBlocks[message.id] ?? 0) + message.content.length;
  const next = appendItems(timeline, turnId, (key) =>
    message.content.map((block, i) => blockItem(`${key}.${i}`, block)),
  );
  // Each full block replaces the partial text streamed for it. Blocks of one
  // message arrive in order, so the first `done` indexes are complete.
  return updateTurn(
    {
      ...next,
      completedBlocks: { ...next.completedBlocks, [message.id]: done },
    },
    turnId,
    (turn) => ({
      ...turn,
      partial: turn.partial.filter(
        (p) => p.messageId !== message.id || p.index >= done,
      ),
    }),
  );
}

function applyResultEvent(
  timeline: Timeline,
  turnId: string,
  event: Record<string, unknown>,
): Timeline {
  const usage = event.usage as ClaudeUsage;
  const withUsage = updateTurn(timeline, turnId, (turn) => ({
    ...turn,
    usage,
  }));
  if (event.is_error !== true) return withUsage;
  const parts = [
    typeof event.terminal_reason === "string" ? event.terminal_reason : "error",
  ];
  if (typeof event.api_error_status === "number") {
    parts.push(`HTTP ${event.api_error_status}`);
  }
  if (typeof event.api_error_type === "string")
    parts.push(event.api_error_type);
  const detail = parts.join(", ");
  return appendItems(withUsage, turnId, (key) => [
    { kind: "error", key, detail },
  ]);
}

function applyStreamEvent(
  timeline: Timeline,
  turnId: string,
  value: unknown,
): Timeline {
  const event = value as Record<string, unknown>;
  if (event.type === "message_start") {
    const message = event.message as { id?: unknown } | undefined;
    if (typeof message?.id !== "string") return timeline;
    return {
      ...timeline,
      streamingMessage: { ...timeline.streamingMessage, [turnId]: message.id },
    };
  }
  if (event.type !== "content_block_delta") return timeline;
  const messageId = timeline.streamingMessage[turnId];
  const index = event.index;
  const delta = event.delta as Record<string, unknown> | undefined;
  if (messageId === undefined || typeof index !== "number" || !delta) {
    return timeline;
  }
  if (index < (timeline.completedBlocks[messageId] ?? 0)) return timeline;
  let kind: PartialBlock["kind"];
  let piece: string;
  if (delta.type === "text_delta" && typeof delta.text === "string") {
    kind = "text";
    piece = delta.text;
  } else if (
    delta.type === "thinking_delta" &&
    typeof delta.thinking === "string"
  ) {
    kind = "thinking";
    piece = delta.thinking;
  } else {
    return timeline;
  }
  return updateTurn(timeline, turnId, (turn) => {
    const found = turn.partial.find(
      (p) => p.messageId === messageId && p.index === index,
    );
    const partial = found
      ? turn.partial.map((p) =>
          p === found ? { ...p, text: p.text + piece } : p,
        )
      : [...turn.partial, { messageId, index, kind, text: piece }];
    return { ...turn, partial };
  });
}

function blockItem(key: string, block: ContentBlock): TimelineItem {
  if (isBlock(block, "text")) return { kind: "text", key, text: block.text };
  if (isBlock(block, "thinking")) {
    return { kind: "thinking", key, text: block.thinking };
  }
  if (isBlock(block, "tool_use")) {
    return {
      kind: "tool",
      key,
      id: block.id,
      name: block.name,
      input: block.input,
      result: null,
    };
  }
  return { kind: "unknown", key, label: `block ${block.type}`, value: block };
}

type KnownBlock<T extends string> = Extract<ContentBlock, { type: T }> & {
  type: T;
};

function isBlock<T extends "text" | "thinking" | "tool_use" | "tool_result">(
  block: ContentBlock,
  type: T,
): block is KnownBlock<T> {
  return block.type === type;
}

function attachToolResult(
  turn: Turn,
  toolUseId: string,
  result: ToolResult,
): Turn {
  const index = turn.items.findIndex(
    (item) => item.kind === "tool" && item.id === toolUseId,
  );
  if (index === -1) {
    // A result for a tool call we did not see: show it on its own.
    return {
      ...turn,
      items: [
        ...turn.items,
        {
          kind: "tool",
          key: `${turn.turnId}.${turn.items.length}`,
          id: toolUseId,
          name: "unknown tool",
          input: {},
          result,
        },
      ],
    };
  }
  const items = turn.items.map((item, i) =>
    i === index && item.kind === "tool" ? { ...item, result } : item,
  );
  return { ...turn, items };
}

function newTurn(
  turnId: string,
  senderUserId: string | null,
  status: TurnStatus,
): Turn {
  return {
    turnId,
    senderUserId,
    status,
    reason: null,
    items: [],
    partial: [],
    usage: null,
  };
}

function findTurn(timeline: Timeline, turnId: string): Turn | undefined {
  return timeline.turns.find((turn) => turn.turnId === turnId);
}

function ensureTurn(timeline: Timeline, turnId: string): Timeline {
  if (findTurn(timeline, turnId)) return timeline;
  return {
    ...timeline,
    turns: [...timeline.turns, newTurn(turnId, null, "running")],
  };
}

function updateTurn(
  timeline: Timeline,
  turnId: string,
  change: (turn: Turn) => Turn,
): Timeline {
  return {
    ...timeline,
    turns: timeline.turns.map((turn) =>
      turn.turnId === turnId ? change(turn) : turn,
    ),
  };
}

function appendItems(
  timeline: Timeline,
  turnId: string,
  make: (key: string) => TimelineItem[],
): Timeline {
  return updateTurn(timeline, turnId, (turn) => ({
    ...turn,
    items: [...turn.items, ...make(`${turnId}.${turn.items.length}`)],
  }));
}
