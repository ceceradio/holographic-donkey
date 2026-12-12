import { describe, expect, test } from "bun:test";
import { createFakeApi, FAKE_PASSWORD } from "../dev/fake-api.ts";
import {
  type AnthropicCredential,
  Api,
  ApiError,
  type AuthResult,
} from "./api.ts";

const ORIGIN = "http://localhost";

/** An Api on the fake server, with a cookie jar in place of a browser's. */
function setup({ githubApp = true } = {}) {
  const fake = createFakeApi({ webOrigin: ORIGIN, githubApp });
  const jar = new Map<string, string>();
  const sent: { path: string; csrf: string | null }[] = [];
  /** The text of each response body, in order. */
  const received: string[] = [];
  const api = new Api("", async (path, init) => {
    const headers = new Headers(init.headers);
    headers.set("Origin", ORIGIN);
    headers.set(
      "Cookie",
      [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    );
    sent.push({ path, csrf: headers.get("X-CSRF-Token") });
    const response = await fake.handle(
      new Request(ORIGIN + path, { ...init, headers }),
      // Only the stream WebSocket uses the server.
      {} as never,
    );
    if (!response) throw new Error("unexpected upgrade");
    received.push(await response.clone().text());
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return response;
  });
  return { api, fake, jar, sent, received };
}

async function logIn(api: Api, username = "alice") {
  await api.post<AuthResult>("/api/auth/login", {
    username,
    password: FAKE_PASSWORD,
  });
  await api.post("/api/auth/second-factor/totp", { code: "123456" });
  await api.get("/api/session");
}

const credentialPath = "/api/me/anthropic-credential";
const putCredential = (api: Api, value: string) =>
  api.put<{ credential: AnthropicCredential }>(credentialPath, {
    kind: "api-key",
    value,
  });

describe("Api", () => {
  test("sends the right CSRF token on every request that changes data", async () => {
    const { api, sent } = setup();
    await logIn(api);
    // Before login there is no session, so the client gets the pre-login
    // token first. Each stage change gives a new token, and GETs send none.
    expect(sent.map((r) => r.path)).toEqual([
      "/api/auth/csrf",
      "/api/auth/login",
      "/api/auth/second-factor/totp",
      "/api/session",
    ]);
    const [csrf, login, totp, session] = sent;
    expect(csrf?.csrf).toBeNull();
    expect(login?.csrf).toBeString();
    expect(totp?.csrf).toBeString();
    expect(totp?.csrf).not.toBe(login?.csrf);
    expect(session?.csrf).toBeNull();
    await api.post("/api/threads/thread-1/members", { username: "carol" });
  });

  test("asks for reauthentication and retries a sensitive action", async () => {
    const { api, fake } = setup();
    await logIn(api);
    let prompts = 0;
    api.onReauthRequired = async () => {
      prompts++;
      await api.post("/api/auth/reauth", { password: FAKE_PASSWORD });
      return true;
    };

    // Login counts as recent authentication, so no prompt.
    await api.sensitive(() => putCredential(api, "sk-ant-first-1111"));
    expect(prompts).toBe(0);

    // The client still thinks it is fresh: the server's 403 asks and retries.
    fake.expireRecentAuth();
    const { credential } = await putCredential(api, "sk-ant-second-2222");
    expect(prompts).toBe(1);
    expect(credential.last4).toBe("2222");

    // The client knows it is stale after a reload: it asks before sending.
    fake.expireRecentAuth();
    await api.get("/api/session");
    await api.sensitive(() => api.delete(credentialPath));
    expect(prompts).toBe(2);
    const after = await api.get<{ credential: null }>(credentialPath);
    expect(after.credential).toBeNull();
  });

  test("fails with reauth-required when the user cancels the prompt", async () => {
    const { api, fake } = setup();
    await logIn(api);
    fake.expireRecentAuth();
    api.onReauthRequired = async () => false;
    const error = await putCredential(api, "sk-ant-third-3333").catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("reauth-required");
    const { credential } = await api.get<{ credential: AnthropicCredential }>(
      credentialPath,
    );
    expect(credential.last4).toBe("x9Qa");
  });
});

describe("fake API secrets", () => {
  /** null if the request worked, else "<status> <code>". */
  const outcome = (request: Promise<unknown>) =>
    request.then(
      () => null,
      (error: ApiError) => `${error.status} ${error.code}`,
    );

  test("adds, replaces, and deletes secrets, and never sends a value back", async () => {
    const { api, received } = setup();
    await logIn(api);
    const names = async (base: string) =>
      (await api.get<{ secrets: { name: string }[] }>(base)).secrets.map(
        (s) => s.name,
      );
    for (const base of ["/api/me/secrets", "/api/projects/proj-1/secrets"]) {
      await api.put(`${base}/PROBE_TOKEN`, { value: "first-not-real" });
      await api.put(`${base}/PROBE_TOKEN`, { value: "second-not-real" });
      expect(await names(base)).toContain("PROBE_TOKEN");
      await api.delete(`${base}/PROBE_TOKEN`);
      expect(await names(base)).not.toContain("PROBE_TOKEN");
    }
    expect(received.join("\n")).not.toContain("not-real");
  });

  test("lists names in code point order, as ORDER BY name on the server", async () => {
    const { api } = setup();
    await logIn(api);
    for (const name of ["b", "B", "_a"]) {
      await api.put(`/api/me/secrets/${name}`, { value: "v-not-real" });
    }
    const { secrets } = await api.get<{ secrets: { name: string }[] }>(
      "/api/me/secrets",
    );
    expect(secrets.map((s) => s.name)).toEqual(["B", "_a", "b"]);
  });

  test("refuses names and values as the spec says", async () => {
    const { api } = setup();
    await logIn(api);
    const code = (path: string, value: unknown = "value-not-real") =>
      outcome(api.put(path, { value }));
    expect(await code("/api/me/secrets/1BAD")).toBe("400 invalid-name");
    expect(await code("/api/me/secrets/ANTHROPIC_API_KEY")).toBe(
      "400 reserved-name",
    );
    expect(await code("/api/me/secrets/PATH")).toBe("400 reserved-name");
    expect(await code("/api/me/secrets/OK", "")).toBe("400 invalid-value");
    expect(await code("/api/me/secrets/OK", "a\0b")).toBe("400 invalid-value");
    for (let i = 0; i < 100; i++) {
      expect(await code(`/api/me/secrets/S${i}`)).toBeNull();
    }
    expect(await code("/api/me/secrets/S100")).toBe("409 too-many-secrets");
    expect(await code("/api/me/secrets/S5")).toBeNull();
  });

  test("answers 404 to a user who does not own the project", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    const base = "/api/projects/proj-1/secrets";
    expect(await outcome(api.get(base))).toBe("404 not-found");
    expect(await outcome(api.put(`${base}/OK`, { value: "v-not-real" }))).toBe(
      "404 not-found",
    );
    expect(await outcome(api.delete(`${base}/NPM_TOKEN`))).toBe(
      "404 not-found",
    );
  });
});

describe("fake API with no GitHub App", () => {
  test("answers like the server: no installUrl, and connect is 409", async () => {
    const { api } = setup({ githubApp: false });
    await logIn(api);
    const { installUrl } = await api.get<{ installUrl: string | null }>(
      "/api/github/connection",
    );
    expect(installUrl).toBeNull();
    const error = await api
      .post("/api/github/connect")
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      code: "github-not-connected",
      message: "No GitHub App is configured.",
    });
  });
});

describe("web UI source", () => {
  test("never stores tokens, reads cookies, or renders raw HTML", async () => {
    const forbidden =
      /localStorage|sessionStorage|document\.cookie|dangerouslySetInnerHTML|innerHTML|srcDoc/;
    const glob = new Bun.Glob("**/*.{ts,tsx}");
    const offenders: string[] = [];
    for await (const file of glob.scan(import.meta.dir)) {
      if (file.endsWith(".test.ts")) continue;
      const text = await Bun.file(`${import.meta.dir}/${file}`).text();
      if (forbidden.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test("builds pages with no inline scripts or styles", async () => {
    const { build } = await import("../build.ts");
    const result = await build();
    const html = result.outputs.find((o) => o.path.endsWith(".html"));
    const text = (await html?.text()) ?? "";
    expect(text).toContain('<script type="module"');
    // Every script loads from a file, and no element has a style attribute.
    expect(text).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
    expect(text).not.toMatch(/<style|\sstyle=/);
  }, 30_000);
});

describe("fake API lifecycle", () => {
  test("an admin changes a cap, and a user who is not an admin cannot", async () => {
    const { api } = setup();
    await logIn(api, "bob");
    const path = "/api/admin/users/user-bob/max-concurrent-turns";
    const error = await api
      .put(path, { maxConcurrentTurns: 5 })
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 403, code: "forbidden" });

    const admin = setup().api;
    await logIn(admin, "alice");
    expect(await admin.put(path, { maxConcurrentTurns: 5 })).toEqual({
      maxConcurrentTurns: 5,
      defaultMaxConcurrentTurns: 2,
    });
    const bad = await admin
      .put(path, { maxConcurrentTurns: 0 })
      .catch((cause: unknown) => cause);
    expect(bad).toMatchObject({ status: 400, code: "invalid-request" });
  });

  test("a higher cap starts a turn that waits for the cap", async () => {
    const { api } = setup();
    await logIn(api, "alice");
    type T = { id: string; status: string; waiting: string | null };
    const waitingTurn = async () =>
      (await api.get<{ turns: T[] }>("/api/threads/thread-7/turns")).turns.find(
        (t) => t.id === "turn-7",
      );
    expect(await waitingTurn()).toMatchObject({
      status: "queued",
      waiting: "cap",
    });
    await api.put("/api/admin/users/user-bob/max-concurrent-turns", {
      maxConcurrentTurns: 2,
    });
    expect(await waitingTurn()).toMatchObject({
      status: "running",
      waiting: null,
    });
  });
});
