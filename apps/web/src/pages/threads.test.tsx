import { beforeEach, describe, expect, test } from "bun:test";
import type { ApiTurn, Thread, User } from "../api.ts";
import {
  button,
  type FakeFetch,
  FakeSocket,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
} from "../test-dom.tsx";
import { ThreadListPage, ThreadView } from "./threads.tsx";

setupDom();

// Hostile strings for every field that comes from an agent or a user.
const IMG = "<img src=x onerror=alert(1)>";
const JS = "javascript:alert(1)";
const hostile = (name: string) => `${IMG} ${name} ${JS}`;

const alice: User = {
  id: "user-alice",
  username: "alice",
  displayName: "Alice",
  isAdmin: false,
};
const mallory: User = {
  id: "user-mallory",
  username: hostile("username"),
  displayName: hostile("display name"),
  isAdmin: false,
};
const usage = {
  inputTokens: 10,
  outputTokens: 5,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

function thread(change: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "proj-1",
    repo: "owner/repo",
    title: hostile("thread title"),
    creatorUserId: alice.id,
    members: [alice, mallory],
    husk: {
      state: "running",
      lastUsedAt: "2026-12-10T00:00:00Z",
      stopsAt: null,
      deletesAt: null,
      restored: null,
    },
    activeTurnId: null,
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
    ...change,
  };
}

function turn(id: string, change: Partial<ApiTurn> = {}): ApiTurn {
  return {
    id,
    threadId: "thread-1",
    senderUserId: alice.id,
    text: "hello",
    status: "completed",
    reason: null,
    waiting: null,
    createdAt: "2026-12-10T00:00:00Z",
    startedAt: null,
    endedAt: null,
    usage,
    ...change,
  };
}

let seq = 0;
const agentEvent = (event: object) => ({
  type: "agent-event",
  seq: ++seq,
  event,
});
const started = (turnId: string, senderUserId = alice.id) =>
  agentEvent({
    type: "turn.started",
    turnId,
    threadId: "thread-1",
    senderUserId,
  });
const claude = (turnId: string, event: object) =>
  agentEvent({ type: "turn.event", turnId, event });
const assistant = (content: object[]) => ({
  type: "assistant",
  message: { id: `msg_${seq}`, model: "m", content },
  parent_tool_use_id: null,
});

let net: FakeFetch;
let sessionEnded = 0;
beforeEach(() => {
  net = resetNetwork();
  seq = 0;
  sessionEnded = 0;
});

async function openThread(t = thread(), turns: ApiTurn[] = []) {
  const page = await render(
    <ThreadView
      thread={t}
      initialTurns={turns}
      me={alice}
      onSessionEnded={() => sessionEnded++}
    />,
  );
  const socket = FakeSocket.all.at(-1);
  if (!socket) throw new Error("no socket");
  await step(() => socket.open());
  return { page, socket };
}

/** Fails when the DOM has anything a hostile string could have made. */
function expectNoInjectedMarkup(page: Element) {
  expect(
    page.querySelectorAll("img, iframe, script, object, embed"),
  ).toHaveLength(0);
  expect(page.querySelectorAll("[srcdoc]")).toHaveLength(0);
  for (const link of page.querySelectorAll("[href]")) {
    const href = link.getAttribute("href") ?? "";
    expect(href.startsWith("/") && !href.startsWith("//")).toBe(true);
  }
}

describe("hostile user content", () => {
  test("renders as text in every field of the thread view", async () => {
    const { page, socket } = await openThread(thread(), []);
    await step(() => {
      socket.send(started("turn-1", mallory.id));
      socket.send(
        claude("turn-1", {
          type: "user",
          message: { role: "user", content: hostile("prompt") },
          parent_tool_use_id: null,
        }),
      );
      socket.send(
        claude(
          "turn-1",
          assistant([
            { type: "thinking", thinking: hostile("thinking") },
            { type: "text", text: JS },
            {
              type: "tool_use",
              id: "toolu_1",
              name: hostile("tool name"),
              input: { file_path: JS, content: hostile("tool input") },
            },
            { type: hostile("unknown block"), value: hostile("block value") },
          ]),
        ),
      );
      socket.send(
        claude("turn-1", {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: hostile("tool result"),
              },
            ],
          },
          parent_tool_use_id: null,
        }),
      );
      socket.send(
        claude("turn-1", { type: hostile("unknown event"), x: hostile("x") }),
      );
      socket.send(
        agentEvent({
          type: "turn.ended",
          turnId: "turn-1",
          outcome: { status: "failed", reason: hostile("failure reason") },
        }),
      );
    });
    const text = page.textContent ?? "";
    for (const field of [
      "prompt",
      "thinking",
      "tool name",
      "tool input",
      "tool result",
      "unknown block",
      "unknown event",
      "failure reason",
      "display name",
      "username",
      "thread title",
    ]) {
      expect(text).toContain(hostile(field));
    }
    expect(text).toContain(`Failed`);
    expectNoInjectedMarkup(page);
  });

  test("renders as text on the thread list", async () => {
    net.answer("GET /api/threads", {
      status: 200,
      body: { threads: [thread({ activeTurnId: "t" })] },
    });
    net.answer("GET /api/projects", {
      status: 200,
      body: {
        projects: [
          {
            id: "proj-1",
            repo: hostile("repo"),
            baseBranch: "main",
            huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
            githubIdentity: "creator",
            ownerUserId: alice.id,
            createdAt: "2026-12-10T00:00:00Z",
          },
        ],
      },
    });
    const page = await render(<ThreadListPage me={alice} />);
    await settle();
    const text = page.textContent ?? "";
    expect(text).toContain(hostile("thread title"));
    expect(text).toContain(hostile("display name"));
    expect(text).toContain(hostile("repo"));
    expectNoInjectedMarkup(page);
  });
});

describe("thread stream", () => {
  test("skips a repeated seq and reconnects from the last seq it saw", async () => {
    const { page, socket } = await openThread();
    expect(socket.url).toEndWith("/api/threads/thread-1/stream?afterSeq=0");
    const first = started("turn-1");
    const text = claude("turn-1", assistant([{ type: "text", text: "once" }]));
    await step(() => {
      socket.send(first);
      socket.send(text);
      socket.send(text);
    });
    expect(page.querySelectorAll(".item-text")).toHaveLength(1);

    await step(() => socket.serverClose(1006));
    expect(page.textContent).toContain("reconnecting");
    await settle(1100);
    const next = FakeSocket.all.at(-1);
    expect(next).not.toBe(socket);
    expect(next?.url).toEndWith(`afterSeq=${text.seq}`);
    // A server that resends an event the page has must not show it twice.
    await step(() => {
      next?.open();
      next?.send(text);
    });
    expect(page.querySelectorAll(".item-text")).toHaveLength(1);
  });

  test("close code 4401 ends the session", async () => {
    const { socket } = await openThread();
    await step(() => socket.serverClose(4401));
    expect(sessionEnded).toBe(1);
    await settle(1100);
    expect(FakeSocket.all).toHaveLength(1);
  });

  for (const [code, message] of [
    [4403, "You are no longer a member of this thread."],
    [4404, "This thread was deleted."],
  ] as const) {
    test(`close code ${code} shows why and does not reconnect`, async () => {
      const { page, socket } = await openThread();
      await step(() => socket.serverClose(code));
      expect(page.querySelector("[role=alert]")?.textContent).toBe(message);
      await settle(1100);
      expect(FakeSocket.all).toHaveLength(1);
      expect(sessionEnded).toBe(0);
    });
  }

  test("skips a malformed thread frame instead of crashing", async () => {
    const { page, socket } = await openThread();
    await step(() => socket.send({ type: "thread", thread: { id: "x" } }));
    expect(page.querySelector("h1")?.textContent).toBe(hostile("thread title"));
  });
});

describe("reply box", () => {
  const messages = "POST /api/threads/thread-1/messages";
  const sentIds = () =>
    net.sent(messages).map((c) => (c.body as { turnId: string }).turnId);

  async function send(page: Element, text?: string) {
    const box = page.querySelector("textarea");
    if (!box) throw new Error("no reply box");
    if (text !== undefined) await step(() => typeInto(box, text));
    await step(() => button(page, "Send").click());
    await settle();
  }

  test("keeps the turnId after a 500, a 429, or a network error", async () => {
    const { page } = await openThread();
    net.answer(messages, {
      status: 500,
      body: { error: { code: "internal" } },
    });
    net.answer(messages, {
      status: 429,
      body: { error: { code: "rate-limited" } },
    });
    net.answer(messages, new TypeError("Failed to fetch"));
    net.answer(messages, { status: 202, body: { turn: turn("x") } });
    await send(page, "Fix the bug");
    await send(page);
    await send(page);
    await send(page);
    const ids = sentIds();
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(1);
    expect(page.querySelector("textarea")?.value).toBe("");

    // The next message gets a new ID.
    net.answer(messages, { status: 202, body: { turn: turn("y") } });
    await send(page, "Next message");
    expect(sentIds()[4]).not.toBe(ids[0]);
  });

  test("makes a new turnId after a 4xx that says the turn did not start", async () => {
    const { page } = await openThread();
    net.answer(messages, {
      status: 409,
      body: { error: { code: "anthropic-credential-missing" } },
    });
    net.answer(messages, { status: 202, body: { turn: turn("x") } });
    await send(page, "Fix the bug");
    expect(page.textContent).toContain("Add your Anthropic credential");
    await send(page);
    const [first, second] = sentIds();
    expect(second).not.toBe(first);
  });

  test("makes a new turnId when the text changes", async () => {
    const { page } = await openThread();
    net.answer(messages, new TypeError("Failed to fetch"));
    net.answer(messages, { status: 202, body: { turn: turn("x") } });
    await send(page, "Fix the bug");
    await send(page, "Fix the other bug");
    const [first, second] = sentIds();
    expect(second).not.toBe(first);
  });
});

describe("share warning", () => {
  const warning =
    "Members can read your personal secrets and this project's secrets through the terminal.";
  const secretsAnswer = (...names: string[]) => ({
    status: 200,
    body: {
      secrets: names.map((name) => ({ name, updatedAt: "2026-12-10T00:00Z" })),
    },
  });
  const note = (page: Element) =>
    page.querySelector('[role="note"]')?.textContent?.replace(/\s+/g, " ");

  test("shows when the creator has a personal secret", async () => {
    net.answer("GET /api/me/secrets", secretsAnswer("NPM_TOKEN"));
    net.answer("GET /api/projects/proj-1/secrets", secretsAnswer());
    const { page } = await openThread();
    await settle();
    expect(note(page)).toBe(warning);
    expect(button(page, "Share").disabled).toBe(false);
  });

  test("shows when the project has a secret", async () => {
    net.answer("GET /api/me/secrets", secretsAnswer());
    net.answer("GET /api/projects/proj-1/secrets", secretsAnswer("DB_URL"));
    const { page } = await openThread();
    await settle();
    expect(note(page)).toBe(warning);
  });

  test("does not show without secrets", async () => {
    net.answer("GET /api/me/secrets", secretsAnswer());
    // A creator who does not own the project gets 404: no project secrets.
    net.answer("GET /api/projects/proj-1/secrets", {
      status: 404,
      body: { error: { code: "not-found", message: "Not found." } },
    });
    const { page } = await openThread();
    await settle();
    expect(note(page)).toBeUndefined();
    expect(button(page, "Share").disabled).toBe(false);
  });

  test("shows when the secrets check fails", async () => {
    net.answer("GET /api/me/secrets", {
      status: 500,
      body: { error: { code: "internal", message: "Server error." } },
    });
    net.answer("GET /api/projects/proj-1/secrets", secretsAnswer());
    const { page } = await openThread();
    await settle();
    expect(note(page)).toBe(warning);
    expect(button(page, "Share").disabled).toBe(false);
  });

  test("keeps Share disabled until the secrets check answers", async () => {
    net.answer("GET /api/me/secrets", secretsAnswer("NPM_TOKEN"));
    net.answer("GET /api/projects/proj-1/secrets", secretsAnswer());
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fakeFetch = net.fetch;
    Object.assign(globalThis, {
      fetch: async (input: string, init?: RequestInit) => {
        if (String(input).endsWith("/api/me/secrets")) await held;
        return fakeFetch(input, init);
      },
    });
    const { page } = await openThread();
    await settle();
    expect(button(page, "Share").disabled).toBe(true);
    expect(note(page)).toBeUndefined();
    await step(() => release());
    await settle();
    expect(button(page, "Share").disabled).toBe(false);
    expect(note(page)).toBe(warning);
  });

  test("does not check secrets for a member who is not the creator", async () => {
    const { page } = await openThread(thread({ creatorUserId: mallory.id }));
    await settle();
    expect(note(page)).toBeUndefined();
    expect(net.sent("GET /api/me/secrets")).toHaveLength(0);
  });
});

describe("cancel", () => {
  const cancelPath = (id: string) =>
    `POST /api/threads/thread-1/turns/${id}/cancel`;

  test("cancels the running turn", async () => {
    const running = turn("turn-run", { status: "running" });
    const { page } = await openThread(thread({ activeTurnId: running.id }), [
      running,
    ]);
    net.answer(cancelPath(running.id), {
      status: 202,
      body: { turn: running },
    });
    await step(() => button(page, "Cancel turn").click());
    await settle();
    expect(net.sent(cancelPath(running.id))).toHaveLength(1);
  });

  test("cancels a queued turn, which then shows as cancelled", async () => {
    const queued = turn("turn-q", { status: "queued", text: "Later, please" });
    const { page, socket } = await openThread(thread(), [queued]);
    expect(page.textContent).toContain("Queued");
    net.answer(cancelPath(queued.id), { status: 202, body: { turn: queued } });
    await step(() => button(page, "Cancel").click());
    await settle();
    expect(net.sent(cancelPath(queued.id))).toHaveLength(1);

    await step(() =>
      socket.send({ type: "turn", turn: { ...queued, status: "cancelled" } }),
    );
    const card = page.querySelector('[data-turn-id="turn-q"]');
    expect(card?.textContent).toContain("Cancelled");
    expect(card?.textContent).toContain("Later, please");
    expect(card?.querySelector("button")).toBeNull();
  });
});

describe("husk lifecycle", () => {
  const HOUR = 60 * 60 * 1000;
  const husk = (change: Partial<NonNullable<Thread["husk"]>>) => ({
    state: "running" as const,
    lastUsedAt: "2026-12-10T00:00:00Z",
    stopsAt: null,
    deletesAt: null,
    restored: null,
    ...change,
  });
  const lostNote = "does not remember the earlier turns";
  const deleteNote = "Send a message to keep the husk";

  test("says that the agent forgot whenever the husk did not restore", async () => {
    const { page } = await openThread(
      thread({ husk: husk({ restored: false }) }),
    );
    expect(page.textContent).toContain(lostNote);
    const restored = await openThread(
      thread({ husk: husk({ restored: true }) }),
    );
    expect(restored.page.textContent).not.toContain(lostNote);
  });

  test("says that the agent forgot after a failed first spawn and a lost husk", async () => {
    // Turn 1 failed to spawn husk 1. Turns 2 and 3 ran in husk 2, which
    // was lost, so husk 3 could not restore it.
    const failedSpawn = turn("t-1", {
      status: "failed",
      reason: "The husk did not start: no-template",
      startedAt: null,
      createdAt: "2026-12-01T00:00:00Z",
    });
    const ran = ["t-2", "t-3"].map((id, i) =>
      turn(id, {
        startedAt: `2026-12-0${2 + i}T00:00:00Z`,
        createdAt: `2026-12-0${2 + i}T00:00:00Z`,
      }),
    );
    const { page } = await openThread(
      thread({ husk: husk({ restored: false }) }),
      [failedSpawn, ...ran],
    );
    expect(page.textContent).toContain(lostNote);
  });

  test("warns in the last 3 days before the husk is deleted, not before", async () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const stopped = (deletesIn: number) =>
      thread({ husk: husk({ state: "stopped", deletesAt: at(deletesIn) }) });
    const late = await openThread(stopped(72 * HOUR - 60_000));
    expect(late.page.textContent).toContain(deleteNote);
    expect(late.page.textContent).toContain("Husk stopped");
    const early = await openThread(stopped(72 * HOUR + 60_000));
    expect(early.page.textContent).not.toContain(deleteNote);
  });

  test("shows why each queued turn waits, and preparing the project", async () => {
    const waits = (["cap", "room", "template"] as const).map((waiting) =>
      turn(`t-${waiting}`, { status: "queued", waiting }),
    );
    const { page } = await openThread(thread({ husk: null }), waits);
    const card = (id: string) =>
      page.querySelector(`[data-turn-id="${id}"]`)?.textContent ?? "";
    expect(card("t-cap")).toContain("your maximum number of running turns");
    expect(card("t-room")).toContain("no host has room");
    expect(card("t-template")).toContain("the template is ready");
    expect(page.querySelector(".thread-head")?.textContent).toContain(
      "Preparing the project",
    );
  });
});
