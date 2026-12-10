import { useEffect, useState } from "react";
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
    let stopped = false;

    const connect = () => {
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(
        `${scheme}//${location.host}/api/threads/${encodeURIComponent(threadId)}/stream?afterSeq=${lastSeq}`,
      );
      socket.onopen = () => {
        delay = 1000;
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
        const reason = closeReasons[event.code];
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

function parseFrame(data: unknown): StreamFrame | null {
  if (typeof data !== "string") return null;
  try {
    const frame = JSON.parse(data) as Partial<StreamFrame> | null;
    if (frame?.type === "agent-event" && typeof frame.seq === "number") {
      return frame as StreamFrame;
    }
    if (frame?.type === "turn" && typeof frame.turn?.id === "string") {
      return frame as StreamFrame;
    }
    if (frame?.type === "thread" && typeof frame.thread?.id === "string") {
      return frame as StreamFrame;
    }
  } catch {
    // Not JSON: skip it.
  }
  return null;
}
