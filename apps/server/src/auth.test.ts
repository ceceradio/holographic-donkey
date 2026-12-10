import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sha256 } from "./crypto.ts";
import {
  activeUser,
  Client,
  createUser,
  type Harness,
  PASSWORD,
  reauth,
  startServer,
  totp,
  WEB_ORIGIN,
} from "./test/harness.ts";
import { SoftPasskey } from "./test/soft-passkey.ts";

let h: Harness;
beforeEach(async () => {
  h = await startServer();
});
afterEach(() => h.close());

async function login(username: string, password = PASSWORD) {
  const client = new Client(h);
  await client.req("GET", "/api/auth/csrf");
  const reply = await client.req("POST", "/api/auth/login", {
    username,
    password,
  });
  return { client, reply };
}

describe("sessions", () => {
  test("the session cookie is a __Host- cookie, and Postgres keeps only its hash", async () => {
    await createUser(h, "alice");
    const { client, reply } = await login("alice");
    expect(reply.status).toBe(200);
    expect(reply.body.stage).toBe("enroll");
    const set = client.setCookies.find((c) =>
      c.startsWith("__Host-hd_session="),
    );
    expect(set).toBeDefined();
    for (const part of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"]) {
      expect(set).toContain(part);
    }
    expect(set).not.toMatch(/Domain=/i);
    const token = client.session as string;
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    const rows = await h.db.query<{ token_hash: string }>(
      "SELECT token_hash FROM sessions",
    );
    expect(rows.map((r) => r.token_hash)).toEqual([sha256(token)]);
    const all = JSON.stringify(await h.db.query("SELECT * FROM sessions"));
    expect(all).not.toContain(token);
  });

  test("each login step makes a new session ID and the old one stops working", async () => {
    const user = await activeUser(h, "alice");
    const before = user.client.session;
    // Log in again through the second factor.
    const { client, reply } = await login("alice");
    expect(reply.body.stage).toBe("second-factor");
    const afterPassword = client.session;
    h.advance(30_000);
    const done = await client.req("POST", "/api/auth/second-factor/totp", {
      code: await totp(h, user.totpSecret),
    });
    expect(done.status).toBe(200);
    expect(done.body.stage).toBe("active");
    expect(client.session).not.toBe(afterPassword);
    expect(client.session).not.toBe(before);
    const stale = new Client(h);
    stale.cookies.set("__Host-hd_session", afterPassword as string);
    expect((await stale.req("GET", "/api/session")).status).toBe(401);
  });

  test("a session ends after 7 idle days and after 30 days in total", async () => {
    const user = await activeUser(h, "alice");
    h.advance(6 * 24 * 3_600_000);
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    h.advance(6 * 24 * 3_600_000);
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    h.advance(8 * 24 * 3_600_000);
    expect((await user.client.req("GET", "/api/session")).status).toBe(401);

    const other = await activeUser(h, "bob");
    // Used every 6 days: 24 days in, it still works; at 30 days it ends.
    for (let day = 6; day <= 24; day += 6) {
      h.advance(6 * 24 * 3_600_000);
      expect((await other.client.req("GET", "/api/session")).status).toBe(200);
    }
    h.advance(6 * 24 * 3_600_000);
    expect((await other.client.req("GET", "/api/session")).status).toBe(401);
  });

  test("a user lists and revokes sessions; a password change revokes all others", async () => {
    const user = await activeUser(h, "alice");
    const second = await login("alice");
    h.advance(30_000);
    await second.client.req("POST", "/api/auth/second-factor/totp", {
      code: await totp(h, user.totpSecret),
    });
    const third = await login("alice");
    const list = await user.client.req("GET", "/api/me/sessions");
    expect(list.body.sessions).toHaveLength(3);
    expect(
      list.body.sessions.filter((s: { current: boolean }) => s.current),
    ).toHaveLength(1);
    // The public handle is not the session ID.
    for (const s of list.body.sessions) {
      expect([user.client.session, second.client.session]).not.toContain(s.id);
    }
    const target = (
      await second.client.req("GET", "/api/me/sessions")
    ).body.sessions.find((s: { current: boolean }) => s.current).id;
    expect(
      (await user.client.req("DELETE", `/api/me/sessions/${target}`)).status,
    ).toBe(204);
    expect((await second.client.req("GET", "/api/session")).status).toBe(401);

    const changed = await user.client.req("PUT", "/api/me/password", {
      currentPassword: PASSWORD,
      newPassword: "a brand new long password",
    });
    expect(changed.status).toBe(204);
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
    expect((await third.client.req("GET", "/api/session")).status).toBe(401);
    expect((await login("alice")).reply.status).toBe(401);
    expect(
      (await login("alice", "a brand new long password")).reply.status,
    ).toBe(200);
  });

  test("another user's session cannot be revoked", async () => {
    const alice = await activeUser(h, "alice");
    const bob = await activeUser(h, "bob");
    const bobs = (await bob.client.req("GET", "/api/me/sessions")).body
      .sessions;
    const reply = await alice.client.req(
      "DELETE",
      `/api/me/sessions/${bobs[0].id}`,
    );
    expect(reply.status).toBe(404);
    expect((await bob.client.req("GET", "/api/session")).status).toBe(200);
  });

  test("logout revokes the session", async () => {
    const user = await activeUser(h, "alice");
    const token = user.client.session as string;
    expect((await user.client.req("POST", "/api/auth/logout", {})).status).toBe(
      204,
    );
    const replay = new Client(h);
    replay.cookies.set("__Host-hd_session", token);
    expect((await replay.req("GET", "/api/session")).status).toBe(401);
  });
});

describe("a session in the request never carries over to another user", () => {
  test("accepting an invite with a victim's half-logged-in session gives no session to the victim", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    await reauth(h, admin);
    const victim = await activeUser(h, "victim");
    const invite = await admin.client.req("POST", "/api/admin/invites", {});
    const token = invite.body.invite.url.split("/invite/")[1];

    // The attacker knows only the victim's password.
    const { client: attacker, reply } = await login("victim");
    expect(reply.body.stage).toBe("second-factor");
    const accepted = await attacker.req(
      "POST",
      `/api/invites/${token}/accept`,
      {
        username: "mallory",
        displayName: "Mallory",
        password: "mallory's long password",
      },
    );
    expect(accepted.status).toBe(201);
    const session = await attacker.req("GET", "/api/session");
    expect(session.body.user.username).toBe("mallory");
    expect(session.body.user.id).not.toBe(victim.id);

    // The attack's next steps must not reach the victim's account.
    const setup = await attacker.req("POST", "/api/me/totp/setup", {});
    await attacker.req("POST", "/api/me/totp/confirm", {
      code: await totp(h, setup.body.secret),
    });
    const after = await attacker.req("GET", "/api/session");
    expect(after.body.user.username).toBe("mallory");
    const victimSessions = await h.db.query(
      "SELECT stage FROM sessions WHERE user_id = $1 AND revoked_at IS NULL",
      [victim.id],
    );
    expect(victimSessions.map((row) => row.stage)).toEqual(["active"]);
    const status = await victim.client.req("GET", "/api/me/second-factors");
    expect(status.body.recoveryCodesLeft).toBe(10);
  });

  test("a login with another user's session in the request makes a session for the new user", async () => {
    await activeUser(h, "victim");
    await createUser(h, "bob");
    const { client } = await login("victim");
    const bob = await client.req("POST", "/api/auth/login", {
      username: "bob",
      password: PASSWORD,
    });
    expect(bob.body.user.username).toBe("bob");
    expect((await client.req("GET", "/api/session")).body.user.username).toBe(
      "bob",
    );
  });
});

describe("Origin and CSRF", () => {
  test("a request that changes data needs the web UI's Origin", async () => {
    const user = await activeUser(h, "alice");
    for (const origin of [
      null,
      "https://evil.example",
      "https://hd.example.lan.evil.example",
    ]) {
      const reply = await user.client.req(
        "POST",
        "/api/threads",
        { projectId: "x" },
        { origin },
      );
      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe("origin-mismatch");
    }
  });

  test("a request that changes data needs the session's CSRF token", async () => {
    const user = await activeUser(h, "alice");
    for (const csrf of [null, "wrong", "x".repeat(43)]) {
      const reply = await user.client.req(
        "POST",
        "/api/auth/logout",
        {},
        { csrf },
      );
      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe("csrf-invalid");
    }
    expect((await user.client.req("GET", "/api/session")).status).toBe(200);
  });

  test("before login, the CSRF token must match the __Host-hd_csrf cookie", async () => {
    await createUser(h, "alice");
    const client = new Client(h);
    const noCookie = await client.req(
      "POST",
      "/api/auth/login",
      { username: "alice", password: PASSWORD },
      { csrf: "made-up" },
    );
    expect(noCookie.body.error.code).toBe("csrf-invalid");
    await client.req("GET", "/api/auth/csrf");
    const wrong = await client.req(
      "POST",
      "/api/auth/login",
      { username: "alice", password: PASSWORD },
      { csrf: "made-up" },
    );
    expect(wrong.body.error.code).toBe("csrf-invalid");
    const csrfCookie = client.setCookies.find((c) =>
      c.startsWith("__Host-hd_csrf="),
    );
    expect(csrfCookie).toContain("Secure");
    expect(csrfCookie).toContain("HttpOnly");
  });

  test("a body that is not JSON is refused", async () => {
    const user = await activeUser(h, "alice");
    const reply = await user.client.req("POST", "/api/threads", "x", {
      headers: { "content-type": "text/plain" },
    });
    expect(reply.status).toBe(415);
  });

  test("responses have a strict CSP, frame denial, and no CORS headers", async () => {
    const user = await activeUser(h, "alice");
    const reply = await user.client.req("GET", "/api/session", undefined, {
      headers: { origin: "https://evil.example" },
    });
    const csp = reply.headers.get("content-security-policy") as string;
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(reply.headers.get("x-frame-options")).toBe("DENY");
    expect(reply.headers.get("cache-control")).toBe("no-store");
    for (const [name] of reply.headers) {
      expect(name.toLowerCase().startsWith("access-control-")).toBe(false);
    }
    const preflight = await fetch(`${h.base}/api/threads`, {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
      },
    });
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("login", () => {
  test("an unknown user and a wrong password get the same answer", async () => {
    await createUser(h, "alice");
    const wrong = (await login("alice", "not the password at all")).reply;
    const unknown = (await login("nobody", "not the password at all")).reply;
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  test("failures per account get a growing wait, and the account is not locked for good", async () => {
    await createUser(h, "alice");
    const client = (await login("alice", "wrong password number 0")).client;
    for (let i = 1; i < 6; i++) {
      const reply = await client.req("POST", "/api/auth/login", {
        username: "alice",
        password: `wrong password number ${i}`,
      });
      expect(reply.status).toBe(401);
    }
    const limited = await client.req("POST", "/api/auth/login", {
      username: "alice",
      password: PASSWORD,
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("rate-limited");
    const first = Number(limited.headers.get("retry-after"));
    expect(first).toBeGreaterThan(0);
    h.advance(first * 1000);
    // One more failure doubles the wait.
    await client.req("POST", "/api/auth/login", {
      username: "alice",
      password: "wrong again 1234",
    });
    const second = await client.req("POST", "/api/auth/login", {
      username: "alice",
      password: PASSWORD,
    });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(first);
    // An unknown account is limited the same way.
    for (let i = 0; i < 6; i++) {
      await client.req("POST", "/api/auth/login", {
        username: "ghost",
        password: `guess number ${i}`,
      });
    }
    expect(
      (
        await client.req("POST", "/api/auth/login", {
          username: "ghost",
          password: "x".repeat(12),
        })
      ).status,
    ).toBe(429);
    h.advance(16 * 60_000);
    const later = await client.req("POST", "/api/auth/login", {
      username: "alice",
      password: PASSWORD,
    });
    expect(later.status).toBe(200);
  });

  test("failures per IP address are limited across accounts", async () => {
    const client = new Client(h);
    await client.req("GET", "/api/auth/csrf");
    let status = 0;
    for (let i = 0; i < 22; i++) {
      status = (
        await client.req("POST", "/api/auth/login", {
          username: `user${i}`,
          password: "wrong password 12",
        })
      ).status;
    }
    expect(status).toBe(429);
  });

  test("an account without a second factor can do nothing but enroll", async () => {
    await createUser(h, "alice");
    const { client } = await login("alice");
    for (const [method, path] of [
      ["GET", "/api/threads"],
      ["GET", "/api/projects"],
      ["GET", "/api/me/sessions"],
    ] as const) {
      const reply = await client.req(method, path);
      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe("second-factor-required");
    }
    expect((await client.req("GET", "/api/me/second-factors")).status).toBe(
      200,
    );
  });

  test("a session in stage second-factor can do nothing but verify it", async () => {
    await activeUser(h, "alice");
    const { client, reply } = await login("alice");
    expect(reply.body.stage).toBe("second-factor");
    expect((await client.req("GET", "/api/threads")).status).toBe(403);
    expect((await client.req("POST", "/api/me/totp/setup", {})).status).toBe(
      403,
    );
  });
});

describe("passwords", () => {
  test("follow the length and common-password rules", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    await reauth(h, admin);
    const accept = async (password: string) => {
      const invite = await admin.client.req("POST", "/api/admin/invites", {});
      const token = invite.body.invite.url.split("/invite/")[1];
      const guest = new Client(h);
      await guest.req("GET", "/api/auth/csrf");
      return guest.req("POST", `/api/invites/${token}/accept`, {
        username: `u${crypto.randomUUID().slice(0, 8)}`,
        displayName: "U",
        password,
      });
    };
    expect((await accept("elevenchars")).body.error.code).toBe("weak-password");
    expect((await accept("password1234")).body.error.code).toBe(
      "weak-password",
    );
    expect((await accept("x".repeat(129))).body.error.code).toBe(
      "weak-password",
    );
    // No character class rules; any Unicode.
    expect((await accept("ünïcødé pässwörd 🦄")).status).toBe(201);
    expect((await accept("lowercase only words here")).status).toBe(201);
  });

  test("are stored as Argon2id hashes with 64 MiB and 3 passes", async () => {
    await createUser(h, "alice");
    const row = await h.db.query<{ password_hash: string }>(
      "SELECT password_hash FROM users",
    );
    expect(row[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,/);
  });
});

describe("second factors", () => {
  test("a TOTP code works one time in its time window", async () => {
    const user = await activeUser(h, "alice");
    const first = await login("alice");
    h.advance(30_000);
    const code = await totp(h, user.totpSecret);
    expect(
      (await first.client.req("POST", "/api/auth/second-factor/totp", { code }))
        .status,
    ).toBe(200);
    const second = await login("alice");
    const replay = await second.client.req(
      "POST",
      "/api/auth/second-factor/totp",
      { code },
    );
    expect(replay.status).toBe(401);
    // The same code also fails for reauth.
    const again = await user.client.req("POST", "/api/auth/reauth", {
      totpCode: code,
    });
    expect(again.status).toBe(401);
  });

  test("setup gives 10 recovery codes, each works one time", async () => {
    const user = await activeUser(h, "alice");
    expect(user.recoveryCodes).toHaveLength(10);
    expect(new Set(user.recoveryCodes).size).toBe(10);
    const stored = JSON.stringify(
      await h.db.query("SELECT * FROM recovery_codes"),
    );
    for (const code of user.recoveryCodes) expect(stored).not.toContain(code);
    const code = user.recoveryCodes[0] as string;
    const first = await login("alice");
    const ok = await first.client.req(
      "POST",
      "/api/auth/second-factor/recovery",
      { code },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.recoveryCodesLeft).toBe(9);
    const second = await login("alice");
    expect(
      (
        await second.client.req("POST", "/api/auth/second-factor/recovery", {
          code,
        })
      ).status,
    ).toBe(401);
  });

  test("passkeys need user verification, and a passkey can replace the password", async () => {
    const user = await activeUser(h, "alice");
    await reauth(h, user);
    const key = await SoftPasskey.create(WEB_ORIGIN);
    const options = await user.client.req(
      "POST",
      "/api/me/passkeys/options",
      {},
    );
    expect(options.body.options.authenticatorSelection.userVerification).toBe(
      "required",
    );
    // Without user verification (no PIN or biometric), registration fails.
    const unverified = await user.client.req("POST", "/api/me/passkeys", {
      response: await key.register(options.body.options, false),
      name: "laptop",
    });
    expect(unverified.status).toBe(401);
    const options2 = await user.client.req(
      "POST",
      "/api/me/passkeys/options",
      {},
    );
    const added = await user.client.req("POST", "/api/me/passkeys", {
      response: await key.register(options2.body.options),
      name: "laptop",
    });
    expect(added.status).toBe(201);

    // Sign in with the passkey alone, no password.
    const guest = new Client(h);
    await guest.req("GET", "/api/auth/csrf");
    const login1 = await guest.req("POST", "/api/auth/passkey/options", {});
    expect(login1.body.options.userVerification).toBe("required");
    const noUv = await guest.req("POST", "/api/auth/passkey", {
      response: await key.authenticate(login1.body.options, false),
    });
    expect(noUv.status).toBe(401);
    const login2 = await guest.req("POST", "/api/auth/passkey/options", {});
    const signedIn = await guest.req("POST", "/api/auth/passkey", {
      response: await key.authenticate(login2.body.options),
    });
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.stage).toBe("active");
    expect(signedIn.body.user.username).toBe("alice");
    // A challenge works one time.
    const replay = await guest.req("POST", "/api/auth/passkey", {
      response: await key.authenticate(login2.body.options),
    });
    expect(replay.status).toBe(401);
  });

  test("the last second factor cannot be removed", async () => {
    const user = await activeUser(h, "alice");
    await reauth(h, user);
    const reply = await user.client.req("DELETE", "/api/me/totp");
    expect(reply.status).toBe(409);
    expect(reply.body.error.code).toBe("last-second-factor");
  });

  test("an admin resets another user's second factor, and the audit log records it", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    const bob = await activeUser(h, "bob");
    await reauth(h, admin);
    const reset = await admin.client.req(
      "POST",
      `/api/admin/users/${bob.id}/reset-second-factor`,
      {},
    );
    expect(reset.status).toBe(204);
    expect((await bob.client.req("GET", "/api/session")).status).toBe(401);
    expect((await login("bob")).reply.body.stage).toBe("enroll");
    const audit = await h.db.query(
      "SELECT * FROM audit_log WHERE action = 'second-factor.reset'",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_user_id).toBe(admin.id);
    expect(audit[0]?.subject_user_id).toBe(bob.id);
  });

  test("a user who is not an admin cannot use admin routes", async () => {
    const bob = await activeUser(h, "bob");
    await reauth(h, bob);
    const reply = await bob.client.req("POST", "/api/admin/invites", {});
    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe("forbidden");
  });
});

describe("recent authentication", () => {
  test("sensitive actions need reauth within the last 10 minutes", async () => {
    const user = await activeUser(h, "alice", { admin: true });
    // Enrollment counted as recent authentication; let it lapse.
    h.advance(11 * 60_000);
    const sensitive: [string, string, unknown?][] = [
      ["POST", "/api/me/passkeys/options", {}],
      ["POST", "/api/me/totp/setup", {}],
      ["DELETE", "/api/me/totp"],
      ["DELETE", "/api/me/passkeys/x"],
      ["POST", "/api/me/recovery-codes", {}],
      [
        "PUT",
        "/api/me/anthropic-credential",
        { kind: "api-key", value: "sk-ant-api03-abcdefgh" },
      ],
      ["DELETE", "/api/me/anthropic-credential"],
      ["DELETE", "/api/github/connection"],
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/invites", {}],
      ["GET", "/api/admin/invites"],
    ];
    for (const [method, path, payload] of sensitive) {
      const reply = await user.client.req(method, path, payload);
      expect([path, reply.status, reply.body?.error?.code]).toEqual([
        path,
        403,
        "reauth-required",
      ]);
    }
    expect(
      (await user.client.req("GET", "/api/session")).body.reauthUntil,
    ).toBeNull();
    const wrong = await user.client.req("POST", "/api/auth/reauth", {
      password: "not my password!",
    });
    expect(wrong.status).toBe(401);
    const ok = await user.client.req("POST", "/api/auth/reauth", {
      password: PASSWORD,
    });
    expect(ok.status).toBe(200);
    expect(
      (await user.client.req("POST", "/api/me/recovery-codes", {})).status,
    ).toBe(200);
    expect((await user.client.req("GET", "/api/admin/users")).status).toBe(200);
    h.advance(10 * 60_000 + 1000);
    expect(
      (await user.client.req("POST", "/api/me/recovery-codes", {})).status,
    ).toBe(403);
  });

  test("a stolen session cannot add its own passkey without reauth", async () => {
    const user = await activeUser(h, "alice");
    h.advance(11 * 60_000);
    const thief = new Client(h);
    thief.cookies.set("__Host-hd_session", user.client.session as string);
    thief.csrf = user.client.csrf;
    const reply = await thief.req("POST", "/api/me/passkeys/options", {});
    expect(reply.body.error.code).toBe("reauth-required");
  });
});

describe("invites", () => {
  test("an invite works one time and expires after 24 hours; there is no open sign-up", async () => {
    const admin = await activeUser(h, "admin", { admin: true });
    await reauth(h, admin);
    const made = await admin.client.req("POST", "/api/admin/invites", {});
    expect(made.status).toBe(201);
    const token = made.body.invite.url.split("/invite/")[1];
    expect(made.body.invite.url.startsWith(`${WEB_ORIGIN}/invite/`)).toBe(true);
    const stored = JSON.stringify(await h.db.query("SELECT * FROM invites"));
    expect(stored).not.toContain(token);

    const guest = new Client(h);
    await guest.req("GET", "/api/auth/csrf");
    expect((await guest.req("GET", `/api/invites/${token}`)).status).toBe(200);
    const accepted = await guest.req("POST", `/api/invites/${token}/accept`, {
      username: "carol",
      displayName: "Carol",
      password: PASSWORD,
    });
    expect(accepted.status).toBe(201);
    expect(accepted.body.stage).toBe("enroll");
    const again = new Client(h);
    await again.req("GET", "/api/auth/csrf");
    const reuse = await again.req("POST", `/api/invites/${token}/accept`, {
      username: "dave",
      displayName: "Dave",
      password: PASSWORD,
    });
    expect(reuse.status).toBe(404);
    expect(reuse.body.error.code).toBe("invite-invalid");

    const late = await admin.client.req("POST", "/api/admin/invites", {});
    const lateToken = late.body.invite.url.split("/invite/")[1];
    h.advance(24 * 3_600_000 + 1000);
    expect((await guest.req("GET", `/api/invites/${lateToken}`)).status).toBe(
      404,
    );

    expect((await guest.req("POST", "/api/users", {})).status).toBe(404);
    expect((await guest.req("POST", "/api/auth/signup", {})).status).toBe(404);
    const audit = await h.db.query<{ action: string }>(
      "SELECT action FROM audit_log",
    );
    const actions = audit.map((row) => row.action);
    expect(actions).toContain("invite.created");
    expect(actions).toContain("invite.accepted");
  });
});

describe("audit log", () => {
  test("records logins, failed logins, second-factor changes, session revokes, and credential changes", async () => {
    const user = await activeUser(h, "alice");
    await login("alice", "a wrong password!");
    await reauth(h, user);
    const login2 = await login("alice");
    h.advance(30_000);
    await login2.client.req("POST", "/api/auth/second-factor/totp", {
      code: await totp(h, user.totpSecret),
    });
    await user.client.req("PUT", "/api/me/anthropic-credential", {
      kind: "api-key",
      value: "sk-ant-api03-secretvalue1234",
    });
    const sessions = (await user.client.req("GET", "/api/me/sessions")).body
      .sessions;
    const other = sessions.find((s: { current: boolean }) => !s.current);
    await user.client.req("DELETE", `/api/me/sessions/${other.id}`);
    const actions = (
      await h.db.query<{ action: string }>("SELECT action FROM audit_log")
    ).map((row) => row.action);
    for (const action of [
      "second-factor.added",
      "login.failed",
      "login",
      "credential.changed",
      "session.revoked",
    ]) {
      expect(actions).toContain(action);
    }
  });
});
