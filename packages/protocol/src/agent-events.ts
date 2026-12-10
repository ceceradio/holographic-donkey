import { z } from "zod";
import { IdSchema } from "./projects.ts";

// Claude Code stream-json events, as Claude Code 2.1.337 prints them with
// `--output-format stream-json --verbose`. Only the fields the web UI needs are
// typed. Every object keeps its other fields, and an event or content block
// whose `type` is not listed here passes through as it is, so a Claude Code
// upgrade that adds one cannot break parsing. An event whose `type` is listed
// must match its schema.

/**
 * Matches an object whose `field` is a string other than `known`, keeping
 * every field. Put it last in a union of the known shapes.
 */
function unknownBy(field: string, known: readonly string[]) {
  return z.looseObject({
    [field]: z
      .string()
      .refine((value) => !known.includes(value), `known ${field}`),
  });
}

const TextBlockSchema = z.looseObject({
  type: z.literal("text"),
  text: z.string(),
});
const ThinkingBlockSchema = z.looseObject({
  type: z.literal("thinking"),
  thinking: z.string(),
});
const ToolUseBlockSchema = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
});
const ToolResultBlockSchema = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
  is_error: z.boolean().optional(),
});

/** One block of a message's content. Unknown block types pass through. */
export const ContentBlockSchema = z.union([
  TextBlockSchema,
  ThinkingBlockSchema,
  ToolUseBlockSchema,
  ToolResultBlockSchema,
  unknownBy("type", ["text", "thinking", "tool_use", "tool_result"]),
]);
export type ContentBlock = z.infer<typeof ContentBlockSchema>;

/** Token counts for one model call, or for a whole turn in `result`. */
export const UsageSchema = z.looseObject({
  input_tokens: z.int().min(0),
  output_tokens: z.int().min(0),
  cache_creation_input_tokens: z.int().min(0).optional(),
  cache_read_input_tokens: z.int().min(0).optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

/** `system/init` starts each Claude Code process and names the session to resume. */
export const SystemInitEventSchema = z.looseObject({
  type: z.literal("system"),
  subtype: z.literal("init"),
  session_id: z.string().min(1),
  model: z.string(),
  claude_code_version: z.string().optional(),
});
const OtherSystemEventSchema = z.looseObject({
  type: z.literal("system"),
  subtype: z.string().refine((value) => value !== "init", "known subtype"),
});

/** One assistant content block per event: `text`, `tool_use`, or `thinking`. */
export const AssistantEventSchema = z.looseObject({
  type: z.literal("assistant"),
  message: z.looseObject({
    id: z.string(),
    model: z.string(),
    content: z.array(ContentBlockSchema),
  }),
  parent_tool_use_id: z.string().nullable(),
});

/** A user message: the replayed prompt, or a `tool_result`. */
export const UserEventSchema = z.looseObject({
  type: z.literal("user"),
  message: z.looseObject({
    role: z.literal("user"),
    content: z.union([z.string(), z.array(ContentBlockSchema)]),
  }),
  parent_tool_use_id: z.string().nullable(),
  isReplay: z.boolean().optional(),
});

/**
 * Ends each turn. A turn that failed in Claude Code also has
 * `subtype: "success"`, so read `is_error`. `usage` covers only this turn;
 * `total_cost_usd` keeps adding up across turns.
 */
export const ResultEventSchema = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  session_id: z.string().min(1),
  result: z.string().optional(),
  usage: UsageSchema,
  terminal_reason: z.string().optional(),
  api_error_status: z.int().nullable().optional(),
});

/** A raw Messages API SSE event, with `--include-partial-messages`. */
export const StreamEventSchema = z.looseObject({
  type: z.literal("stream_event"),
  event: z.looseObject({ type: z.string() }),
});

/** One Claude Code stream-json event. Unknown event types pass through. */
export const ClaudeCodeEventSchema = z.union([
  SystemInitEventSchema,
  OtherSystemEventSchema,
  AssistantEventSchema,
  UserEventSchema,
  ResultEventSchema,
  StreamEventSchema,
  unknownBy("type", ["system", "assistant", "user", "result", "stream_event"]),
]);
export type ClaudeCodeEvent = z.infer<typeof ClaudeCodeEventSchema>;

// Turn messages. They travel as newline-delimited JSON, one message per line,
// on a husk's `agent-events` stream channel: `turn.start`, `turn.stop`, and
// `turn.ack` from the control plane to the agent runner, and `turn.started`,
// `turn.event`, and `turn.ended` back. The control plane forwards the last
// three to the browser unchanged.
//
// A turn's outcome is delivered the way a job's result is:
//
// - The runner keeps each turn's `turn.ended` until the control plane sends
//   `turn.ack` for it, and remembers every turn ID for the life of the husk.
//   It keeps both on the husk's disk, so they survive a husk stop and a
//   restart of the runner. It writes in this order, waiting for each write to
//   reach the disk: a turn's ID before it starts that turn's Claude Code
//   process, and a turn's outcome before it sends `turn.ended`. A crash then
//   never leaves a started turn the runner has no record of, so a resent
//   `turn.start` cannot run a turn twice.
// - A turn that was running when the runner's process ended (a husk stop, a
//   crash) ends as `failed` with the reason `RUNNER_RESTARTED_REASON` when the
//   runner starts again. A husk pause is not a stop: it keeps the runner's
//   processes and memory, and a running turn carries on after the wake.
// - A deleted husk takes this memory with it. The control plane fails any
//   turn on it that has no outcome itself, with the reason
//   `HUSK_DELETED_REASON`.
// - When the `agent-events` channel closes, for any reason, the host agent
//   closes its local connection to the runner, and the runner stops the
//   Claude Code process of any running turn and ends that turn as `failed`
//   with the reason `AGENT_EVENTS_CLOSED_REASON`. Events not yet sent are
//   lost; the Claude Code session keeps everything, so the next turn resumes
//   it.
// - On every new `agent-events` channel, the runner first sends every
//   `turn.ended` not yet acked, oldest first.
// - The control plane may resend `turn.start` for a turn it has no outcome
//   for. The runner starts a turn ID it has not seen, and answers a turn ID
//   that has ended with its `turn.ended` again. A running turn ID starts
//   nothing.
// - The control plane stores the first `turn.ended` for each turn ID, acks
//   every copy, and forwards only the first to browsers, so a browser never
//   sees the same `turn.ended` twice.

/** The `failed` reason for a turn whose `agent-events` channel closed. */
export const AGENT_EVENTS_CLOSED_REASON =
  "The connection to the husk dropped while the turn was running.";

/** The `failed` reason for a turn that was running when the runner's process ended. */
export const RUNNER_RESTARTED_REASON =
  "The husk stopped or the agent runner restarted while the turn was running.";

/** The `failed` reason the control plane uses for a turn whose husk was deleted. */
export const HUSK_DELETED_REASON =
  "The husk was deleted before the turn finished.";

/** Starts a turn, unless the runner has already seen `turnId`. */
export const TurnStartSchema = z.strictObject({
  type: z.literal("turn.start"),
  threadId: IdSchema,
  turnId: IdSchema,
  senderUserId: IdSchema,
  text: z.string().min(1),
  /** The Claude Code session to `--resume`, or null for a thread's first turn. */
  resumeSessionId: z.string().min(1).nullable(),
});
export type TurnStart = z.infer<typeof TurnStartSchema>;

const FailedSchema = z.strictObject({
  status: z.literal("failed"),
  reason: z.string().min(1),
});
const CancelledSchema = z.strictObject({ status: z.literal("cancelled") });

/** How a turn ended. */
export const TurnOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed") }),
  FailedSchema,
  CancelledSchema,
]);
export type TurnOutcome = z.infer<typeof TurnOutcomeSchema>;

/**
 * Stops a running turn: cancelled by a user, or failed by the control plane,
 * such as when the sender's Anthropic credential is rejected. The runner stops
 * that turn's Claude Code process and ends the turn with this outcome.
 */
export const TurnStopSchema = z.strictObject({
  type: z.literal("turn.stop"),
  turnId: IdSchema,
  outcome: z.discriminatedUnion("status", [FailedSchema, CancelledSchema]),
});
export type TurnStop = z.infer<typeof TurnStopSchema>;

/** The control plane stored a turn's outcome; the runner may forget it. */
export const TurnAckSchema = z.strictObject({
  type: z.literal("turn.ack"),
  turnId: IdSchema,
});
export type TurnAck = z.infer<typeof TurnAckSchema>;

export const TurnStartedSchema = z.strictObject({
  type: z.literal("turn.started"),
  turnId: IdSchema,
  threadId: IdSchema,
  senderUserId: IdSchema,
});
export type TurnStarted = z.infer<typeof TurnStartedSchema>;

/** One Claude Code event, unchanged. */
export const TurnEventSchema = z.strictObject({
  type: z.literal("turn.event"),
  turnId: IdSchema,
  event: ClaudeCodeEventSchema,
});
export type TurnEvent = z.infer<typeof TurnEventSchema>;

export const TurnEndedSchema = z.strictObject({
  type: z.literal("turn.ended"),
  turnId: IdSchema,
  outcome: TurnOutcomeSchema,
});
export type TurnEnded = z.infer<typeof TurnEndedSchema>;

/** What the control plane sends the agent runner. */
export const AgentRunnerInputSchema = z.discriminatedUnion("type", [
  TurnStartSchema,
  TurnStopSchema,
  TurnAckSchema,
]);
export type AgentRunnerInput = z.infer<typeof AgentRunnerInputSchema>;

/** What the agent runner sends back, and what the browser receives. */
export const AgentEventSchema = z.discriminatedUnion("type", [
  TurnStartedSchema,
  TurnEventSchema,
  TurnEndedSchema,
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;
