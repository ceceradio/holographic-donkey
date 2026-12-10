import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOSTS_CONNECT_PATH,
  openWebSocket,
  readHostToken,
} from "./connection.ts";

const dir = mkdtempSync(join(tmpdir(), "host-token-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const TOKEN = `hdh_${"s".repeat(43)}`;

test("the host token comes from a file only its owner can read", () => {
  const path = join(dir, "token");
  writeFileSync(path, `${TOKEN}\n`);
  chmodSync(path, 0o644);
  const error = (() => {
    try {
      readHostToken(path);
    } catch (e) {
      return e as Error;
    }
  })();
  expect(error?.message).toContain("set it to 600");
  expect(error?.message).not.toContain(TOKEN);
  chmodSync(path, 0o600);
  expect(readHostToken(path)).toBe(TOKEN);
});

test("a control plane URL that is not wss:// is refused", async () => {
  for (const url of [
    `ws://cp.lan:8443${HOSTS_CONNECT_PATH}`,
    `http://cp.lan${HOSTS_CONNECT_PATH}`,
    "not a url",
  ]) {
    const error = await openWebSocket(url, { token: TOKEN }).catch((e) => e);
    expect(error.message).toContain("must start with wss://");
    expect(error.message).not.toContain(TOKEN);
  }
});

test("the WebSocket sends the host token as a bearer token and no Origin", async () => {
  const seen: { path?: string; auth?: string | null; origin?: string | null } =
    {};
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      seen.path = new URL(req.url).pathname;
      seen.auth = req.headers.get("authorization");
      seen.origin = req.headers.get("origin");
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: { message() {} },
  });
  try {
    const transport = await openWebSocket(
      `ws://127.0.0.1:${server.port}${HOSTS_CONNECT_PATH}`,
      { token: TOKEN, allowInsecure: true },
    );
    transport.close();
    expect(seen).toEqual({
      path: HOSTS_CONNECT_PATH,
      auth: `Bearer ${TOKEN}`,
      origin: null,
    });
  } finally {
    server.stop(true);
  }
});
