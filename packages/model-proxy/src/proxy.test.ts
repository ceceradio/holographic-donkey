import { beforeEach, expect, test } from "bun:test";
import {
  generateTurnToken,
  type TurnTokenClaims,
} from "@holographic-donkey/protocol";
import { createModelProxy, type ProxyLogEntry, UsageReader } from "./proxy.ts";
import { type CredentialRejection, MemoryModelProxyStore } from "./store.ts";

const OAUTH = "sk-ant-oat01-test-subscription-token";
const API_KEY = "sk-ant-api03-test-api-key";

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
  headers: Headers;
  body: string;
}

let store: MemoryModelProxyStore;
let upstreamCalls: UpstreamCall[];
let upstreamStatus: number;
let rejections: CredentialRejection[];
let logs: ProxyLogEntry[];
let proxy: (request: Request) => Promise<Response>;

beforeEach(() => {
  store = new MemoryModelProxyStore();
  store.credentials.set("user-oauth", { kind: "oauth", accessToken: OAUTH });
  store.credentials.set("user-key", { kind: "api-key", apiKey: API_KEY });
  upstreamCalls = [];
  upstreamStatus = 200;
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
      upstreamCalls.push({
        url: String(input),
        headers: new Headers(init.headers),
        body: new TextDecoder().decode(init.body as ArrayBuffer),
      });
      if (upstreamStatus !== 200) {
        return new Response(
          `{"type":"error","error":{"type":"authentication_error","message":"invalid ${OAUTH}"}}`,
          {
            status: upstreamStatus,
          },
        );
      }
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          for (const chunk of sse) controller.enqueue(encoder.encode(chunk));
          controller.close();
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
  init: { path?: string; headers?: Record<string, string> } = {},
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
  return proxy(
    new Request(`http://cp.lan/model${init.path ?? "/v1/messages?beta=true"}`, {
      method: "POST",
      headers,
      body: '{"model":"claude-sonnet-5-5","stream":true}',
    }),
  );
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
  const live = generateTurnToken();
  store.addToken(live, claims("turn-live", "user-oauth"));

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
  const token = generateTurnToken();
  store.addToken(token, claims("turn-1", "user-oauth"));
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
  const token = generateTurnToken();
  store.addToken(token, claims("turn-1", "user-key"));
  await (await call(token)).text();
  const [sent] = upstreamCalls;
  expect(sent?.headers.get("x-api-key")).toBe(API_KEY);
  expect(sent?.headers.get("authorization")).toBeNull();
  expect(sent?.headers.get("anthropic-beta")).toBe(
    "claude-code-20250219,interleaved-thinking-2025-05-14",
  );
});

test("records each call's usage from the SSE stream against its turn and sender", async () => {
  const first = generateTurnToken();
  store.addToken(first, claims("turn-1", "user-oauth"));
  const second = generateTurnToken();
  store.addToken(second, claims("turn-2", "user-key"));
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

test("a rejected sender credential tells the control plane, and the husk never sees the credential", async () => {
  for (const status of [401, 403]) {
    upstreamStatus = status;
    const token = generateTurnToken();
    store.addToken(token, claims(`turn-${status}`, "user-oauth"));
    const response = await call(token);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain(OAUTH);
  }
  expect(rejections).toEqual([
    {
      turnId: "turn-401",
      threadId: "thread-1",
      senderUserId: "user-oauth",
      status: 401,
      reason:
        "Anthropic rejected the sender's credential (HTTP 401). Update it in settings.",
    },
    {
      turnId: "turn-403",
      threadId: "thread-1",
      senderUserId: "user-oauth",
      status: 403,
      reason:
        "Anthropic rejected the sender's credential (HTTP 403). Update it in settings.",
    },
  ]);
  expect(store.calls).toHaveLength(0);
});

test("a sender with no credential fails the turn without a call to Anthropic", async () => {
  const token = generateTurnToken();
  store.addToken(token, claims("turn-1", "user-none"));
  expect((await call(token)).status).toBe(401);
  expect(upstreamCalls).toHaveLength(0);
  expect(rejections[0]).toMatchObject({ turnId: "turn-1", status: null });
});

test("forwards only /v1 API paths, and only under the mount path", async () => {
  const token = generateTurnToken();
  store.addToken(token, claims("turn-1", "user-oauth"));
  for (const path of ["/v1/../admin", "/oauth/token", "/v1/messages/%2e%2e"]) {
    expect((await call(token, { path })).status).toBe(404);
  }
  const outside = await proxy(
    new Request("http://cp.lan/other/v1/messages", { method: "POST" }),
  );
  expect(outside.status).toBe(404);
  expect(upstreamCalls).toHaveLength(0);
});

test("the log never holds a token or a credential", async () => {
  const token = generateTurnToken();
  store.addToken(token, claims("turn-1", "user-oauth"));
  await (await call(token)).text();
  await call(generateTurnToken());
  upstreamStatus = 401;
  await call(token);
  const text = JSON.stringify(logs);
  expect(logs.map((entry) => entry.status)).toEqual([200, 401, 401]);
  expect(text).not.toContain("hdt_");
  expect(text).not.toContain(OAUTH);
});

test("UsageReader reads a JSON body", () => {
  const reader = new UsageReader();
  reader.push('{"model":"m","usage":{"input_tokens":1,');
  reader.push('"output_tokens":2}}');
  expect(reader.finish()).toEqual({ input_tokens: 1, output_tokens: 2 });
  expect(reader.model).toBe("m");
});
