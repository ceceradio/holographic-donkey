// Stub model proxy for spike #3. Throwaway: never import from product code.
//
// Claude Code reaches this proxy through ANTHROPIC_BASE_URL and authenticates
// with a turn token that apiKeyHelper reads from state/current-token. The proxy
// accepts only the current turn token, then forwards the call to Anthropic with
// the subscription OAuth token from HD_SPIKE_ANTHROPIC_API_KEY.
//
// MODE=forward (default): check the turn token, forward, record usage.
// MODE=capture: forward nothing; log the headers Claude Code sends (secrets
// redacted) and answer 401. Used to learn how Claude Code itself sends an
// OAuth token, by running it with a dummy CLAUDE_CODE_OAUTH_TOKEN.

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const stateDir = process.env.STATE_DIR ?? join(here, "state");
const tokenFile = join(stateDir, "current-token");
const logFile = join(stateDir, "proxy.jsonl");
const port = Number(process.env.PORT ?? 8787);
const mode = process.env.MODE ?? "forward";
const upstream = "https://api.anthropic.com";

// The headers Claude Code 2.1.337 sends with CLAUDE_CODE_OAUTH_TOKEN, as
// recorded in capture mode: a bearer token and the OAuth beta flag.
const OAUTH_BETA = "oauth-2025-04-20";

const oauthToken = process.env.HD_SPIKE_ANTHROPIC_API_KEY;
if (mode === "forward" && !oauthToken) {
  console.error("HD_SPIKE_ANTHROPIC_API_KEY is not set");
  process.exit(1);
}

mkdirSync(stateDir, { recursive: true });

// A short fingerprint, so logs can tell tokens apart without holding them.
const fingerprint = (value) =>
  value ? createHash("sha256").update(value).digest("hex").slice(0, 8) : null;

const log = (entry) => {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  appendFileSync(logFile, `${line}\n`);
  console.log(line);
};

const redactHeaders = (headers) => {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name === "authorization") {
      const [scheme, token] = String(value).split(" ");
      out[name] =
        `${scheme} <redacted ${token?.slice(0, 13)}… fp=${fingerprint(token)}>`;
    } else if (name === "x-api-key") {
      out[name] = `<redacted fp=${fingerprint(String(value))}>`;
    } else {
      out[name] = value;
    }
  }
  return out;
};

const incomingToken = (req) => {
  const key = req.headers["x-api-key"];
  if (key) return String(key);
  const auth = req.headers.authorization;
  return auth?.startsWith("Bearer ") ? auth.slice(7) : null;
};

const currentToken = () => {
  try {
    return readFileSync(tokenFile, "utf8").trim();
  } catch {
    return null;
  }
};

const reject = (res, message) => {
  res.writeHead(401, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      type: "error",
      error: { type: "authentication_error", message },
    }),
  );
};

// Pull usage out of a JSON body or an SSE stream of message events.
const readUsage = (text) => {
  const usage = {};
  const merge = (u) => {
    if (u)
      for (const [k, v] of Object.entries(u))
        if (typeof v === "number") usage[k] = v;
  };
  try {
    merge(JSON.parse(text).usage);
  } catch {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        const event = JSON.parse(line.slice(6));
        merge(event.message?.usage);
        merge(event.usage);
      } catch {}
    }
  }
  return Object.keys(usage).length ? usage : null;
};

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const presented = incomingToken(req);
  const base = {
    method: req.method,
    path: req.url,
    tokenFp: fingerprint(presented),
  };

  if (mode === "capture") {
    log({ ...base, mode, headers: redactHeaders(req.headers) });
    return reject(res, "capture mode: request recorded, not forwarded");
  }

  const current = currentToken();
  if (!presented || presented !== current) {
    log({
      ...base,
      status: 401,
      reason: "stale or missing turn token",
      currentFp: fingerprint(current),
    });
    return reject(res, "turn token is not current");
  }

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (
      [
        "host",
        "connection",
        "content-length",
        "x-api-key",
        "authorization",
        "accept-encoding",
      ].includes(name)
    )
      continue;
    headers[name] = value;
  }
  headers.authorization = `Bearer ${oauthToken}`;
  const betas = new Set(
    String(headers["anthropic-beta"] ?? "")
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean),
  );
  betas.add(OAUTH_BETA);
  headers["anthropic-beta"] = [...betas].join(",");

  let upstreamRes;
  try {
    upstreamRes = await fetch(upstream + req.url, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
    });
  } catch (error) {
    log({ ...base, status: 502, error: String(error) });
    res.writeHead(502);
    return res.end();
  }

  const responseHeaders = {};
  upstreamRes.headers.forEach((value, name) => {
    if (
      ![
        "content-encoding",
        "content-length",
        "transfer-encoding",
        "connection",
      ].includes(name)
    ) {
      responseHeaders[name] = value;
    }
  });
  res.writeHead(upstreamRes.status, responseHeaders);

  const decoder = new TextDecoder();
  let text = "";
  if (upstreamRes.body) {
    for await (const chunk of upstreamRes.body) {
      res.write(chunk);
      text += decoder.decode(chunk, { stream: true });
    }
  }
  res.end();

  const entry = { ...base, status: upstreamRes.status, usage: readUsage(text) };
  if (upstreamRes.status >= 400) entry.error = text.slice(0, 500);
  log(entry);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`stub proxy (${mode}) on http://127.0.0.1:${port}`);
});
