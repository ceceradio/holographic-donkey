import { useEffect, useState } from "react";
import { z } from "zod";
import type { ApiTurn, StreamFrame, Thread } from "../api.ts";
import { applyMessage, emptyTimeline, type Timeline } from "./timeline.ts";

export type StreamState = {
  timeline: Timeline;
  /** Turns from the `turn` frames, by turn ID. */
  turns: Record<string, ApiTurn>;
  /** The latest thread from a `thread` frame. */
  thread: Thread | null;
  connected: boolean;
  /** Set when the server closed the stream for good. */
  closedReason: string | null;
};

/** Tries before giving up on a socket that never opens, such as one the server refused. */
const MAX_FAILED_OPENS = 4;
const NEVER_OPENED =
  "The live stream could not connect. Reload the page to try again.";

const closeReasons: Record<number, string> = {
  4401: "Your session ended. Log in again.",
  4403: "You are no longer a member of this thread.",
  4404: "This thread was deleted.",
};

/**
 * Follows one thread's stream WebSocket. The server first sends every stored
 * event after `afterSeq`, then live frames. On a dropped connection it opens a
 * new socket with the last `seq` it saw, so no event shows twice.
 */
export function useThreadStream(
  threadId: string,
  onSessionEnded: () => void,
): StreamState {
  const [state, setState] = useState<StreamState>(initial);

  useEffect(() => {
    setState(initial());
    let lastSeq = 0;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let failedOpens = 0;
    let stopped = false;

    const connect = () => {
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(
        `${scheme}//${location.host}/api/threads/${encodeURIComponent(threadId)}/stream?afterSeq=${lastSeq}`,
      );
      let opened = false;
      socket.onopen = () => {
        opened = true;
        delay = 1000;
        failedOpens = 0;
        setState((s) => ({ ...s, connected: true }));
      };
      socket.onmessage = (message) => {
        const frame = parseFrame(message.data);
        if (!frame) return;
        if (frame.type === "agent-event") {
          if (frame.seq <= lastSeq) return;
          lastSeq = frame.seq;
          // `applyMessage` checks the event with `AgentEventSchema`.
          setState((s) => ({
            ...s,
            timeline: applyMessage(s.timeline, frame.event),
          }));
        } else if (frame.type === "turn") {
          setState((s) => ({
            ...s,
            turns: { ...s.turns, [frame.turn.id]: frame.turn },
          }));
        } else {
          setState((s) => ({ ...s, thread: frame.thread }));
        }
      };
      socket.onclose = (event) => {
        if (stopped) return;
        setState((s) => ({ ...s, connected: false }));
        if (event.code === 4401) {
          onSessionEnded();
          return;
        }
        if (!opened) failedOpens++;
        const reason =
          closeReasons[event.code] ??
          (failedOpens >= MAX_FAILED_OPENS ? NEVER_OPENED : undefined);
        if (reason) {
          setState((s) => ({ ...s, closedReason: reason }));
          return;
        }
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15_000);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, [threadId, onSessionEnded]);

  return state;
}

function initial(): StreamState {
  return {
    timeline: emptyTimeline,
    turns: {},
    thread: null,
    connected: false,
    closedReason: null,
  };
}

const UserSchema = z.looseObject({
  id: z.string(),
  username: z.string(),
  displayName: z.string(),
  isAdmin: z.boolean(),
});
const UsageSchema = z.looseObject({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheCreationInputTokens: z.number(),
  cacheReadInputTokens: z.number(),
});
const TurnSchema = z.looseObject({
  id: z.string(),
  threadId: z.string(),
  senderUserId: z.string(),
  text: z.string(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  reason: z.string().nullable(),
  usage: UsageSchema,
});
const ThreadSchema = z.looseObject({
  id: z.string(),
  projectId: z.string(),
  repo: z.string(),
  title: z.string(),
  creatorUserId: z.string(),
  members: z.array(UserSchema),
  husk: z.looseObject({ state: z.string() }).nullable(),
  activeTurnId: z.string().nullable(),
});

/**
 * Checks a frame's shape. The `event` of an `agent-event` frame is checked
 * later with `AgentEventSchema`. A frame that fails is skipped.
 */
const FrameSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("agent-event"),
    seq: z.int(),
    event: z.unknown(),
  }),
  z.looseObject({ type: z.literal("turn"), turn: TurnSchema }),
  z.looseObject({ type: z.literal("thread"), thread: ThreadSchema }),
]);

function parseFrame(data: unknown): StreamFrame | null {
  if (typeof data !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  const frame = FrameSchema.safeParse(value);
  return frame.success ? (frame.data as StreamFrame) : null;
}
