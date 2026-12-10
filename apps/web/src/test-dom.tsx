import { afterAll, afterEach, beforeAll } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";

// Helpers for tests that render into a DOM. Each test file that imports this
// gets happy-dom for its own tests only, because happy-dom replaces `fetch`
// and `Response`, which other test files use.

type Call = { method: string; path: string; body: unknown };
type Answer = { status: number; body?: unknown } | Error;

/** A stand-in for the browser's fetch: answers from a queue per route. */
export class FakeFetch {
  calls: Call[] = [];
  private answers = new Map<string, Answer[]>();

  /** Queues the answer to the next `METHOD path` request. */
  answer(route: string, answer: Answer) {
    const queue = this.answers.get(route) ?? [];
    queue.push(answer);
    this.answers.set(route, queue);
  }

  readonly fetch = async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const path = String(input);
    const body =
      typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path, body });
    const route = `${method} ${path.split("?")[0]}`;
    const answer = route.endsWith("/api/auth/csrf")
      ? { status: 200, body: { csrfToken: "test-csrf" } }
      : (this.answers.get(route)?.shift() ?? { status: 404, body: {} });
    if (answer instanceof Error) throw answer;
    return new Response(
      answer.status === 204 ? null : JSON.stringify(answer.body ?? {}),
      {
        status: answer.status,
        headers: { "Content-Type": "application/json" },
      },
    );
  };

  sent(route: string) {
    return this.calls.filter((c) => `${c.method} ${c.path}` === route);
  }
}

/** A stand-in for the browser's WebSocket that the test drives. */
export class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  open() {
    this.onopen?.();
  }
  send(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  serverClose(code: number) {
    this.closed = true;
    this.onclose?.({ code });
  }
  close() {
    this.closed = true;
  }
}

let fake = new FakeFetch();
let root: { render(node: ReactNode): void; unmount(): void } | null = null;
let container: HTMLElement | null = null;

/** Sets up happy-dom, a fake fetch, and a fake WebSocket for this file. */
export function setupDom() {
  beforeAll(() => {
    GlobalRegistrator.register({ url: "http://localhost/" });
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  });
  afterEach(async () => {
    const { act } = await import("react");
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
  });
  afterAll(async () => {
    await GlobalRegistrator.unregister();
  });
}

/** A new fake fetch and socket list, installed as the globals. */
export function resetNetwork() {
  fake = new FakeFetch();
  FakeSocket.all = [];
  Object.assign(globalThis, { fetch: fake.fetch, WebSocket: FakeSocket });
  return fake;
}

export async function render(node: ReactNode) {
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  container = document.createElement("div");
  document.body.append(container);
  const target = container;
  root = createRoot(target);
  await act(async () => root?.render(node));
  return target;
}

/** Runs a change inside React's `act`, so the DOM is up to date after it. */
export async function step(change: () => unknown) {
  const { act } = await import("react");
  await act(async () => {
    await change();
  });
}

/** Lets pending promises, such as fetch answers, settle. */
export function settle(ms = 0) {
  return step(() => new Promise((resolve) => setTimeout(resolve, ms)));
}

/** Types into a textarea or input the way a user does, for React. */
export function typeInto(element: Element, value: string) {
  const proto = Object.getPrototypeOf(element);
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The button whose text is `label`. */
export function button(container: Element, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button "${label}"`);
  return found as HTMLButtonElement;
}
