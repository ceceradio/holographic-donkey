import {
  type TurnTokenClaims,
  TurnTokenSchema,
  type Usage,
} from "@holographic-donkey/protocol";
import {
  type AnthropicCredential,
  type CredentialRejection,
  type ModelProxyStore,
  USAGE_FIELDS,
} from "./store.ts";

/** The beta flag Anthropic needs with a subscription OAuth token (spike #3). */
export const OAUTH_BETA = "oauth-2025-04-20";

export const DEFAULT_UPSTREAM = "https://api.anthropic.com";

// Request headers the proxy never forwards. `x-api-key` and `authorization`
// hold the turn token. `fetch` sets the connection headers itself, and without
// `accept-encoding` it decompresses the response, so the proxy can read usage.
const DROPPED_REQUEST_HEADERS = new Set([
  "x-api-key",
  "authorization",
  "host",
  "content-length",
  "connection",
  "accept-encoding",
  "cookie",
  "proxy-authorization",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
]);

// Response headers the proxy never returns: the body is already decompressed,
// and the server sets the connection headers itself.
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
]);

/** Only these calls reach Anthropic with a user's credential, all as POST. */
const FORWARDED_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

/** One line of the proxy's log. It never holds a token or a credential. */
export interface ProxyLogEntry {
  method: string;
  path: string;
  status: number;
  turnId?: string;
  senderUserId?: string;
  /** Why the proxy answered the call itself, without Anthropic. */
  reason?: string;
}

export interface ModelProxyOptions {
  store: ModelProxyStore;
  /** Tells the control plane that the sender's credential was rejected, so it can fail the turn. */
  onCredentialRejected: (
    rejection: CredentialRejection,
  ) => void | Promise<void>;
  /** Default: https://api.anthropic.com */
  upstream?: string;
  /** The path prefix the control plane mounts the proxy at, such as `/model`. Default: none. */
  basePath?: string;
  log?: (entry: ProxyLogEntry) => void;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => Date;
}

/**
 * Makes the model proxy's request handler. Claude Code in a husk reaches it
 * through `ANTHROPIC_BASE_URL` and sends the turn token from `apiKeyHelper`.
 * The proxy checks the token, forwards the call to Anthropic with the turn
 * sender's credential, and records the call's usage against the turn and the
 * sender. The control plane mounts the handler in its HTTP server.
 */
export function createModelProxy(
  options: ModelProxyOptions,
): (request: Request) => Promise<Response> {
  const upstream = new URL(options.upstream ?? DEFAULT_UPSTREAM);
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

  return async (request) => {
    const url = new URL(request.url);
    let path = url.pathname;
    if (basePath) {
      if (path !== basePath && !path.startsWith(`${basePath}/`)) {
        return notFound();
      }
      path = path.slice(basePath.length) || "/";
    }
    const entry = { method: request.method, path };

    // Claude Code sends this unauthenticated check unless
    // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set.
    if (path === "/api/hello" && ["HEAD", "GET"].includes(request.method)) {
      log({ ...entry, status: 200 });
      return new Response(null, { status: 200 });
    }

    const claims = await checkToken(request, options.store, now());
    if (!claims.ok) {
      log({ ...entry, status: 401, reason: claims.reason });
      return authError(claims.reason);
    }
    const turn = {
      turnId: claims.claims.turnId,
      threadId: claims.claims.threadId,
      senderUserId: claims.claims.senderUserId,
    };
    const logTurn = {
      ...entry,
      turnId: turn.turnId,
      senderUserId: turn.senderUserId,
    };

    if (request.method !== "POST" || !FORWARDED_PATHS.has(path)) {
      log({ ...logTurn, status: 404, reason: "path is not forwarded" });
      return notFound();
    }

    const credential = await options.store.getCredential(turn.senderUserId);
    if (!credential) {
      const reason =
        "The sender has no Anthropic credential. Add one in settings.";
      log({ ...logTurn, status: 401, reason });
      await options.onCredentialRejected({ ...turn, status: null, reason });
      return authError(reason);
    }

    const target = new URL(upstream);
    target.pathname = path;
    target.search = url.search;
    const requestBody = await request.arrayBuffer();

    let response: Response;
    try {
      response = await doFetch(target, {
        method: request.method,
        headers: upstreamHeaders(request.headers, credential),
        body: requestBody,
        redirect: "manual",
      });
    } catch {
      log({ ...logTurn, status: 502, reason: "upstream unreachable" });
      return errorResponse(
        502,
        "api_error",
        "The model proxy could not reach Anthropic.",
      );
    }

    if (await isCredentialRejection(response)) {
      // Anthropic's body is not passed back: the husk needs only the outcome.
      const reason = `Anthropic rejected the sender's credential (HTTP ${response.status}). Update it in settings.`;
      log({ ...logTurn, status: response.status, reason });
      await options.onCredentialRejected({
        ...turn,
        status: response.status,
        reason,
      });
      return authError(reason, response.status);
    }

    // Any other error, such as a 403 for another reason or a 429, goes back
    // to Claude Code unchanged, so the turn ends with Anthropic's error.
    log({ ...logTurn, status: response.status });
    const headers = new Headers();
    response.headers.forEach((value, name) => {
      if (!DROPPED_RESPONSE_HEADERS.has(name)) headers.set(name, value);
    });
    if (!response.body || !response.ok) {
      return new Response(response.body, { status: response.status, headers });
    }

    // Pass the body through as it arrives, and read usage from a copy. The
    // usage is recorded when the stream ends, fails, or is cancelled, such as
    // when `turn.stop` kills Claude Code partway, so input tokens Anthropic
    // bills are never lost.
    const reader = new UsageReader();
    const decoder = new TextDecoder();
    const upstreamBody = response.body.getReader();
    let recorded = false;
    const record = async () => {
      if (recorded) return;
      recorded = true;
      reader.push(decoder.decode());
      const usage = reader.finish();
      if (!usage) return;
      await options.store.recordUsage({
        ...turn,
        model: reader.model,
        usage,
        at: now().toISOString(),
      });
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let chunk: Awaited<ReturnType<typeof upstreamBody.read>>;
        try {
          chunk = await upstreamBody.read();
        } catch (error) {
          await record();
          controller.error(error);
          return;
        }
        if (chunk.done) {
          await record();
          controller.close();
          return;
        }
        reader.push(decoder.decode(chunk.value, { stream: true }));
        controller.enqueue(chunk.value);
      },
      async cancel(reason) {
        await record();
        await upstreamBody.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, headers });
  };
}

/**
 * True for a 401, and for a 403 whose error type says the credential is not
 * allowed. A 403 for another reason is not about the credential.
 */
async function isCredentialRejection(response: Response): Promise<boolean> {
  if (response.status === 401) {
    await response.body?.cancel();
    return true;
  }
  if (response.status !== 403) return false;
  const text = await response.clone().text();
  let type: unknown;
  try {
    type = (JSON.parse(text) as { error?: { type?: unknown } }).error?.type;
  } catch {
    return false;
  }
  if (type !== "authentication_error" && type !== "permission_error") {
    return false;
  }
  await response.body?.cancel();
  return true;
}

type TokenCheck =
  | { ok: true; claims: TurnTokenClaims }
  | { ok: false; reason: string };

async function checkToken(
  request: Request,
  store: ModelProxyStore,
  now: Date,
): Promise<TokenCheck> {
  const apiKey = request.headers.get("x-api-key");
  const authorization = request.headers.get("authorization");
  const bearer = authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : null;
  if (apiKey && bearer && apiKey !== bearer) {
    return { ok: false, reason: "The request has two different turn tokens." };
  }
  const presented = apiKey ?? bearer;
  if (!presented)
    return { ok: false, reason: "The request has no turn token." };
  const token = TurnTokenSchema.safeParse(presented);
  if (!token.success)
    return { ok: false, reason: "The turn token is not valid." };
  const record = await store.findTurnToken(token.data);
  if (!record) return { ok: false, reason: "The turn token is not valid." };
  if (record.revoked) return { ok: false, reason: "The turn has ended." };
  if (Date.parse(record.claims.expiresAt) <= now.getTime()) {
    return { ok: false, reason: "The turn token has expired." };
  }
  return { ok: true, claims: record.claims };
}

function upstreamHeaders(
  incoming: Headers,
  credential: AnthropicCredential,
): Headers {
  const headers = new Headers();
  incoming.forEach((value, name) => {
    if (!DROPPED_REQUEST_HEADERS.has(name)) headers.set(name, value);
  });
  if (credential.kind === "api-key") {
    headers.set("x-api-key", credential.apiKey);
    return headers;
  }
  headers.set("authorization", `Bearer ${credential.accessToken}`);
  const betas = (headers.get("anthropic-beta") ?? "")
    .split(",")
    .map((beta) => beta.trim())
    .filter(Boolean);
  if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA);
  headers.set("anthropic-beta", betas.join(","));
  return headers;
}

/** An error in the shape Anthropic sends, so Claude Code reports it the same way. */
function errorResponse(
  status: number,
  type: string,
  message: string,
): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type, message } }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

function authError(message: string, status = 401): Response {
  const type = status === 403 ? "permission_error" : "authentication_error";
  return errorResponse(status, type, message);
}

function notFound(): Response {
  return errorResponse(404, "not_found_error", "Not found.");
}

/**
 * Reads a Messages API response's usage from its JSON body or its SSE events.
 * `message_start` has the input and cache tokens; `message_delta` has the
 * final `output_tokens`. A later value of a field replaces an earlier one.
 */
export class UsageReader {
  private text = "";
  private buffered = "";
  private sawSse = false;
  private readonly usage: Partial<
    Record<(typeof USAGE_FIELDS)[number], number>
  > = {};
  model: string | null = null;

  push(chunk: string): void {
    // Keep a JSON body to parse at the end. An SSE body is read line by line.
    if (!this.sawSse && this.text.length < 10_000_000) this.text += chunk;
    this.buffered += chunk;
    const lines = this.buffered.split("\n");
    this.buffered = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  finish(): Usage | null {
    if (this.buffered) this.line(this.buffered);
    this.buffered = "";
    if (!this.sawSse) {
      try {
        const body = JSON.parse(this.text) as {
          usage?: unknown;
          model?: unknown;
        };
        this.merge(body.usage);
        if (typeof body.model === "string") this.model = body.model;
      } catch {
        return null;
      }
    }
    if (
      this.usage.input_tokens === undefined &&
      this.usage.output_tokens === undefined
    ) {
      return null;
    }
    const usage: Usage = {
      input_tokens: this.usage.input_tokens ?? 0,
      output_tokens: this.usage.output_tokens ?? 0,
    };
    if (this.usage.cache_creation_input_tokens !== undefined) {
      usage.cache_creation_input_tokens =
        this.usage.cache_creation_input_tokens;
    }
    if (this.usage.cache_read_input_tokens !== undefined) {
      usage.cache_read_input_tokens = this.usage.cache_read_input_tokens;
    }
    return usage;
  }

  private line(line: string): void {
    if (!line.startsWith("data:")) return;
    this.sawSse = true;
    this.text = "";
    try {
      const event = JSON.parse(line.slice(5).trim()) as {
        type?: string;
        message?: { usage?: unknown; model?: unknown };
        usage?: unknown;
      };
      if (event.type === "message_start") {
        this.merge(event.message?.usage);
        if (typeof event.message?.model === "string")
          this.model = event.message.model;
      } else if (event.type === "message_delta") {
        this.merge(event.usage);
      }
    } catch {
      // Not JSON: not a usage event.
    }
  }

  private merge(usage: unknown): void {
    if (!usage || typeof usage !== "object") return;
    for (const field of USAGE_FIELDS) {
      const value = (usage as Record<string, unknown>)[field];
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        this.usage[field] = value;
      }
    }
  }
}
