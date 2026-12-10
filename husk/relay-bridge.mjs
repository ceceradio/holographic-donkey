#!/usr/bin/env node
// The token relay endpoint inside a husk. The host agent runs this with
// `incus exec` and keeps it running while the husk runs. It serves
// `POST /token` on a Unix socket for the git credential helper and
// `apiKeyHelper`, and passes each request to the host agent as one JSON line
// on stdout. The host agent answers with one JSON line on stdin. Because the
// host agent started this process in one husk, it knows which husk asks, so
// requests never name a husk.
//
// Usage: relay-bridge.mjs [socket] [owner]
//   socket: default /run/holographic-donkey/relay.sock
//   owner:  the user who may connect, default husk. When this runs as root,
//           it gives the socket to that user with mode 0600.
// stdout lines: {"id": 1, "request": <body of POST /token>}
// stdin lines:  {"id": 1, "status": 200, "body": <response>}

import { chmodSync, chownSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const socket = process.argv[2] ?? "/run/holographic-donkey/relay.sock";
const owner = process.argv[3] ?? "husk";
const MAX_BODY_BYTES = 64 * 1024;

const pending = new Map();
let nextId = 1;

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/token") {
    reply(res, 404, {
      ok: false,
      error: { code: "unavailable", message: "Use POST /token." },
    });
    return;
  }
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) req.destroy();
    else chunks.push(chunk);
  });
  req.on("end", () => {
    let request;
    try {
      request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      reply(res, 400, {
        ok: false,
        error: { code: "unavailable", message: "The body is not JSON." },
      });
      return;
    }
    const id = nextId++;
    pending.set(id, res);
    res.on("close", () => pending.delete(id));
    process.stdout.write(`${JSON.stringify({ id, request })}\n`);
  });
});

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, status, body } = JSON.parse(line);
  const res = pending.get(id);
  pending.delete(id);
  if (res) reply(res, status, body);
});

// The host agent closes stdin when it stops serving this husk.
process.stdin.on("end", () => {
  server.close();
  rmSync(socket, { force: true });
  process.exit(0);
});

/** The UID and GID of `name`, from /etc/passwd. */
function lookUp(name) {
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const fields = line.split(":");
    if (fields[0] === name) return [Number(fields[2]), Number(fields[3])];
  }
  throw new Error(`no user ${name}`);
}

mkdirSync(dirname(socket), { recursive: true, mode: 0o755 });
rmSync(socket, { force: true });
// The socket starts as 0600 and owned by this process, so nobody else can
// connect before it belongs to the owner.
process.umask(0o177);
server.listen(socket, () => {
  chmodSync(socket, 0o600);
  if (process.getuid?.() === 0) chownSync(socket, ...lookUp(owner));
});
