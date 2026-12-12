import type { AgentEvent } from "@holographic-donkey/protocol";

/** One message on the browser's thread WebSocket (see API.md). */
export type StreamMessage =
  | { type: "agent-event"; seq: number; event: AgentEvent }
  | { type: "turn"; turn: unknown }
  | { type: "thread"; thread: unknown };

/** A browser watching a thread. */
export interface Subscriber {
  userId: string;
  sessionId: string;
  send(message: StreamMessage): void;
  close(code: number, reason: string): void;
}

/**
 * Fans thread updates out to the browsers watching each thread, and closes
 * their sockets when they lose access.
 */
export class ThreadEvents {
  private readonly subscribers = new Map<string, Set<Subscriber>>();

  subscribe(threadId: string, subscriber: Subscriber): () => void {
    const set = this.subscribers.get(threadId) ?? new Set<Subscriber>();
    this.subscribers.set(threadId, set);
    set.add(subscriber);
    return () => {
      set.delete(subscriber);
      if (set.size === 0) this.subscribers.delete(threadId);
    };
  }

  /** The threads that have at least one open stream. Only members open one. */
  watched(): string[] {
    return [...this.subscribers.keys()];
  }

  publish(threadId: string, message: StreamMessage): void {
    for (const subscriber of this.subscribers.get(threadId) ?? []) {
      subscriber.send(message);
    }
  }

  /** 4404: the thread was deleted. */
  closeThread(threadId: string, code: number): void {
    for (const subscriber of [...(this.subscribers.get(threadId) ?? [])]) {
      subscriber.close(code, "thread deleted");
    }
  }

  /** 4403: the user is no longer a member. */
  closeMember(threadId: string, userId: string, code: number): void {
    for (const subscriber of [...(this.subscribers.get(threadId) ?? [])]) {
      if (subscriber.userId === userId) subscriber.close(code, "not a member");
    }
  }

  /** 4401: the session ended. */
  closeSessions(sessionIds: string[], code: number): void {
    const ids = new Set(sessionIds);
    for (const set of this.subscribers.values()) {
      for (const subscriber of [...set]) {
        if (ids.has(subscriber.sessionId))
          subscriber.close(code, "session ended");
      }
    }
  }
}
