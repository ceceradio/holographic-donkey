import { beforeEach, expect, test } from "bun:test";

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

import {
  generateTurnToken,
  type TurnTokenClaims,
} from "@holographic-donkey/protocol";
import { createModelProxy, type ProxyLogEntry, UsageReader } from "./proxy.ts";
import { type CredentialRejection, MemoryModelProxyStore } from "./store.ts";

const OAUTH = "sk-ant-oat01-test-subscription-token";
const API_KEY = "sk-ant-api03-test-api-key";
/** Each kind of sender, with the credential the proxy must never leak. */
const SENDERS = [
  ["user-oauth", OAUTH],
  ["user-key", API_KEY],
] as const;

const claims = (
  turnId: string,
  senderUserId: string,
  expiresInMs = 60_000,
): TurnTokenClaims => ({
  turnId,
  threadId: "thread-1",
  senderUserId,
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
});

// The SSE body of one Messages API call, split across chunks the way a
// network delivers it.
const sse = [
  'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":2,"cache_creation_input_tokens":18039,"cache_read_input_tokens":0,"output_tokens":1}}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\nevent: message_del',
  'ta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":105}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

interface UpstreamCall {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** How the fake Anthropic answers the next calls. */
type Upstream =
  | { kind: "ok" }
  | { kind: "error"; status: number; type: string }
  /** An error whose body is this text, not JSON. */
  | { kind: "raw"; status: number; body: string }
  | { kind: "unreachable" }
  /** Sends `message_start`, then nothing more until the reader cancels. */
  | { kind: "stalls" }
  /** Sends `message_start`, then the connection fails. */
  | { kind: "breaks" };

let store: MemoryModelProxyStore;
let upstreamCalls: UpstreamCall[];
let upstream: Upstream;
let rejections: CredentialRejection[];
let logs: ProxyLogEntry[];
let proxy: (request: Request) => Promise<Response>;

/** The credential the fake Anthropic received, which it echoes in errors. */
const received = (headers: Headers) =>
  headers.get("x-api-key") ?? headers.get("authorization") ?? "";

beforeEach(() => {
  store = new MemoryModelProxyStore();
  store.credentials.set("user-oauth", { kind: "oauth", accessToken: OAUTH });
  store.credentials.set("user-key", { kind: "api-key", apiKey: API_KEY });
  upstreamCalls = [];
  upstream = { kind: "ok" };
  rejections = [];
  logs = [];
  proxy = createModelProxy({
    store,
    basePath: "/model",
    onCredentialRejected: (rejection) => {
      rejections.push(rejection);
    },
    log: (entry) => logs.push(entry),
    fetch: (async (input: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      upstreamCalls.push({
        url: String(input),
        method: String(init.method),
        headers,
        body: new TextDecoder().decode(init.body as ArrayBuffer),
      });
      if (upstream.kind === "unreachable") {
        throw new Error(`connect failed for ${received(headers)}`);
      }
      if (upstream.kind === "raw") {
        return new Response(upstream.body, { status: upstream.status });
      }
      if (upstream.kind === "error") {
        return new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: upstream.type,
              message: `refused ${received(headers)}`,
            },
          }),
          { status: upstream.status },
        );
      }
      const encoder = new TextEncoder();
      const kind = upstream.kind;
      const body = new ReadableStream({
        start(controller) {
          const chunks = kind === "ok" ? sse : sse.slice(0, 1);
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          if (kind === "ok") controller.close();
        },
        pull(controller) {
          if (kind === "breaks")
            controller.error(new Error("connection reset"));
        },
      });
      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "content-encoding": "gzip",
          "content-length": "999",
          "request-id": "req_1",
        },
      });
    }) as unknown as typeof fetch,
  });
});

/** A call as Claude Code makes it with `apiKeyHelper`: the token as both headers. */
function call(
  token: string | null,
  init: {
    path?: string;
    method?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
    "x-app": "cli",
    "accept-encoding": "gzip",
    ...(token ? { "x-api-key": token, authorization: `Bearer ${token}` } : {}),
    ...init.headers,
  };
  const method = init.method ?? "POST";
  return proxy(
    new Request(`http://cp.lan/model${init.path ?? "/v1/messages?beta=true"}`, {
      method,
      headers,
      body:
        method === "GET" || method === "HEAD"
          ? undefined
          : '{"model":"claude-sonnet-5-5","stream":true}',
    }),
  );
}

function liveToken(turnId: string, senderUserId: string): string {
  const token = generateTurnToken();
  store.addToken(token, claims(turnId, senderUserId));
  return token;
}

test("answers HEAD /api/hello without a token", async () => {
  const response = await proxy(
    new Request("http://cp.lan/model/api/hello", { method: "HEAD" }),
  );
  expect(response.status).toBe(200);
  expect(upstreamCalls).toHaveLength(0);
});

test("rejects a missing, malformed, unknown, ended, or expired token with 401 and forwards nothing", async () => {
  const ended = generateTurnToken();
  store.addToken(ended, claims("turn-ended", "user-oauth"));
  store.revoke(ended);
  const expired = generateTurnToken();
  store.addToken(expired, claims("turn-expired", "user-oauth", -1));
  const live = liveToken("turn-live", "user-oauth");

  const cases: [string | null, Record<string, string>, string][] = [
    [null, {}, "The request has no turn token."],
    ["not-a-token", {}, "The turn token is not valid."],
    [generateTurnToken(), {}, "The turn token is not valid."],
    [ended, {}, "The turn has ended."],
    [expired, {}, "The turn token has expired."],
    // A live token in one header does not cover a different one in the other.
    [
      live,
      { authorization: `Bearer ${ended}` },
      "The request has two different turn tokens.",
    ],
  ];
  for (const [token, headers, message] of cases) {
    const response = await call(token, { headers });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      type: "error",
      error: { type: "authentication_error", message },
    });
  }
  expect(upstreamCalls).toHaveLength(0);
  expect(rejections).toHaveLength(0);
});

test("forwards with the sender's subscription token and the OAuth beta, never the turn token", async () => {
  const token = liveToken("turn-1", "user-oauth");
  const response = await call(token);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(sse.join(""));

  const [sent] = upstreamCalls;
  expect(sent?.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
  expect(sent?.body).toBe('{"model":"claude-sonnet-5-5","stream":true}');
  expect(sent?.headers.get("authorization")).toBe(`Bearer ${OAUTH}`);
  expect(sent?.headers.get("x-api-key")).toBeNull();
  expect(sent?.headers.get("anthropic-beta")).toBe(
    "claude-code-20250219,interleaved-thinking-2025-05-14,oauth-2025-04-20",
  );
  expect(sent?.headers.get("anthropic-version")).toBe("2023-06-01");
  expect(sent?.headers.get("x-app")).toBe("cli");
  expect(sent?.headers.get("accept-encoding")).toBeNull();
  for (const [, value] of sent?.headers ?? [])
    expect(value).not.toContain(token);

  // The body is already decompressed, so its encoding and length headers go.
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(response.headers.get("content-length")).toBeNull();
  expect(response.headers.get("request-id")).toBe("req_1");
});

test("forwards an API key as x-api-key, without the OAuth beta", async () => {
  const token = liveToken("turn-1", "user-key");
  await (await call(token)).text();
  const [sent] = upstreamCalls;
  expect(sent?.headers.get("x-api-key")).toBe(API_KEY);
  expect(sent?.headers.get("authorization")).toBeNull();
  expect(sent?.headers.get("anthropic-beta")).toBe(
    "claude-code-20250219,interleaved-thinking-2025-05-14",
  );
});

test("records each call's usage from the SSE stream against its turn and sender", async () => {
  const first = liveToken("turn-1", "user-oauth");
  const second = liveToken("turn-2", "user-key");
  await (await call(first)).text();
  await (await call(first)).text();
  await (await call(second)).text();

  expect(store.calls[0]).toMatchObject({
    turnId: "turn-1",
    threadId: "thread-1",
    senderUserId: "user-oauth",
    model: "claude-sonnet-5-5",
    // input and cache tokens from message_start, output_tokens from message_delta
    usage: {
      input_tokens: 2,
      output_tokens: 105,
      cache_creation_input_tokens: 18039,
      cache_read_input_tokens: 0,
    },
  });
  expect(store.totals("turnId").get("turn-1")).toEqual({
    input_tokens: 4,
    output_tokens: 210,
    cache_creation_input_tokens: 36078,
    cache_read_input_tokens: 0,
  });
  expect(store.totals("senderUserId").get("user-key")?.output_tokens).toBe(105);
});

test("records the usage seen so far when the husk cancels a stream partway", async () => {
  upstream = { kind: "stalls" };
  const token = liveToken("turn-1", "user-oauth");
  const response = await call(token);
  const reader = response.body?.getReader();
  await reader?.read();
  // As when turn.stop kills Claude Code during the call.
  await reader?.cancel();
  expect(store.calls).toHaveLength(1);
  expect(store.calls[0]).toMatchObject({
    turnId: "turn-1",
    senderUserId: "user-oauth",
    usage: {
      input_tokens: 2,
      output_tokens: 1,
      cache_creation_input_tokens: 18039,
    },
  });
});

test("records the usage seen so far when the upstream stream fails partway", async () => {
  upstream = { kind: "breaks" };
  const response = await call(liveToken("turn-1", "user-key"));
  await expect(response.text()).rejects.toThrow();
  await until(() => store.calls.length === 1);
  expect(store.calls[0]).toMatchObject({
    turnId: "turn-1",
    senderUserId: "user-key",
    usage: { input_tokens: 2, cache_creation_input_tokens: 18039 },
  });
});

for (const [sender, secret] of SENDERS) {
  test(`${sender}: a rejected credential tells the control plane, and nothing the husk or the turn sees holds it`, async () => {
    const cases = [
      { status: 401, type: "authentication_error" },
      { status: 403, type: "permission_error" },
      { status: 403, type: "authentication_error" },
    ];
    for (const { status, type } of cases) {
      upstream = { kind: "error", status, type };
      const response = await call(liveToken(`turn-${status}-${type}`, sender));
      expect(response.status).toBe(status);
      const body = await response.text();
      expect(body).not.toContain(secret);
      expect(body).toContain("Anthropic rejected the sender's credential");
    }
    expect(rejections).toEqual(
      cases.map(({ status, type }) => ({
        turnId: `turn-${status}-${type}`,
        threadId: "thread-1",
        senderUserId: sender,
        status,
        reason: `Anthropic rejected the sender's credential (HTTP ${status}). Update it in settings.`,
      })),
    );
    expect(JSON.stringify(rejections)).not.toContain(secret);
    expect(store.calls).toHaveLength(0);
  });

  test(`${sender}: an unreachable Anthropic gets 502 without the credential`, async () => {
    upstream = { kind: "unreachable" };
    const response = await call(liveToken("turn-1", sender));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      type: "error",
      error: {
        type: "api_error",
        message: "The model proxy could not reach Anthropic.",
      },
    });
    expect(rejections).toHaveLength(0);
    expect(JSON.stringify(logs)).not.toContain(secret);
  });

  test(`${sender}: the log never holds a token or a credential`, async () => {
    const token = liveToken("turn-1", sender);
    await (await call(token)).text();
    await call(generateTurnToken());
    upstream = { kind: "error", status: 401, type: "authentication_error" };
    await call(token);
    upstream = { kind: "unreachable" };
    await call(token);
    const text = JSON.stringify(logs);
    expect(logs.map((entry) => entry.status)).toEqual([200, 401, 401, 502]);
    expect(text).not.toContain("hdt_");
    expect(text).not.toContain(secret);
  });
}

test("a 403 that is not about the credential goes back unchanged and fails nothing", async () => {
  for (const type of ["rate_limit_error", "invalid_request_error"]) {
    upstream = { kind: "error", status: 403, type };
    const response = await call(liveToken(`turn-${type}`, "user-oauth"));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { type } });
  }
  upstream = { kind: "raw", status: 403, body: "<html>Forbidden</html>" };
  const html = await call(liveToken("turn-html", "user-oauth"));
  expect(html.status).toBe(403);
  expect(await html.text()).toBe("<html>Forbidden</html>");
  expect(rejections).toHaveLength(0);
});

test("a sender with no credential fails the turn without a call to Anthropic", async () => {
  const token = liveToken("turn-1", "user-none");
  expect((await call(token)).status).toBe(401);
  expect(upstreamCalls).toHaveLength(0);
  expect(rejections[0]).toMatchObject({ turnId: "turn-1", status: null });
});

test("forwards only POST /v1/messages and /v1/messages/count_tokens, under the mount path", async () => {
  const token = liveToken("turn-1", "user-oauth");
  const refused: { path: string; method?: string }[] = [
    { path: "/v1/messages/batches" },
    { path: "/v1/files" },
    { path: "/v1/models" },
    { path: "/v1/messages", method: "GET" },
    { path: "/v1/messages/count_tokens", method: "PUT" },
    { path: "/v1/../admin" },
    { path: "/oauth/token" },
    { path: "/v1/messages/%2e%2e" },
  ];
  for (const init of refused) {
    expect((await call(token, init)).status).toBe(404);
  }
  const outside = await proxy(
    new Request("http://cp.lan/other/v1/messages", { method: "POST" }),
  );
  expect(outside.status).toBe(404);
  expect(upstreamCalls).toHaveLength(0);

  for (const path of ["/v1/messages?beta=true", "/v1/messages/count_tokens"]) {
    await (await call(token, { path })).text();
  }
  expect(upstreamCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "POST https://api.anthropic.com/v1/messages?beta=true",
    "POST https://api.anthropic.com/v1/messages/count_tokens",
  ]);
});

test("UsageReader reads a JSON body", () => {
  const reader = new UsageReader();
  reader.push('{"model":"m","usage":{"input_tokens":1,');
  reader.push('"output_tokens":2}}');
  expect(reader.finish()).toEqual({ input_tokens: 1, output_tokens: 2 });
  expect(reader.model).toBe("m");
});
