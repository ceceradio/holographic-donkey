import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateTurnToken } from "@holographic-donkey/protocol";

// husk/api-key-helper.sh against a fake token relay (issue #25's interface).
const helper = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "husk",
  "api-key-helper.sh",
);
const dir = mkdtempSync(join(tmpdir(), "hd-helper-"));
const socket = join(dir, "relay.sock");
const token = generateTurnToken();
let reply: { status: number; body: unknown } = { status: 200, body: {} };
const requests: { method: string; path: string; body: string }[] = [];

const relay = Bun.serve({
  unix: socket,
  async fetch(request) {
    requests.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.text(),
    });
    return Response.json(reply.body, { status: reply.status });
  },
});

afterAll(() => {
  relay.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function runHelper() {
  const child = Bun.spawn([helper], {
    env: { PATH: process.env.PATH, HD_RELAY_SOCKET: socket },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("prints the turn token the relay sends, asking with POST /token and {kind: turn}", async () => {
  reply = {
    status: 200,
    body: {
      ok: true,
      kind: "turn",
      token,
      expiresAt: "2026-12-10T05:00:00.000Z",
    },
  };
  expect(await runHelper()).toEqual({
    stdout: `${token}\n`,
    stderr: "",
    code: 0,
  });
  expect(requests.at(-1)).toEqual({
    method: "POST",
    path: "/token",
    body: '{"kind":"turn"}',
  });
});

test("fails with no output on stdout when there is no turn or no valid token", async () => {
  const cases = [
    {
      status: 403,
      body: {
        ok: false,
        error: { code: "no-active-turn", message: "No turn is running." },
      },
      stderr:
        "apiKeyHelper: the token relay refused (HTTP 403, no-active-turn)\n",
    },
    {
      status: 503,
      body: {
        ok: false,
        error: { code: "unavailable", message: "No control plane." },
      },
      stderr: "apiKeyHelper: the token relay refused (HTTP 503, unavailable)\n",
    },
    {
      status: 200,
      body: {
        ok: true,
        kind: "turn",
        token: "not-a-turn-token",
        expiresAt: "x",
      },
      stderr: "apiKeyHelper: the token relay sent no turn token\n",
    },
  ];
  for (const { stderr, ...rest } of cases) {
    reply = rest;
    expect(await runHelper()).toEqual({ stdout: "", stderr, code: 1 });
  }
});

test("fails when the relay does not answer", async () => {
  const child = Bun.spawn([helper], {
    env: { PATH: process.env.PATH, HD_RELAY_SOCKET: join(dir, "missing.sock") },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
});
