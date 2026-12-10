import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { z } from "zod";
import {
  hashPassword,
  passwordProblem,
  verifyPassword,
} from "../auth/passwords.ts";
import { type LimitKey, RateLimiter } from "../auth/rate-limit.ts";
import type { Binding } from "../auth/second-factor.ts";
import {
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
  type Session,
  type Stage,
  toUser,
  type User,
} from "../auth/sessions.ts";
import { randomToken, sha256 } from "../crypto.ts";
import { one } from "../db.ts";
import {
  type AuthedCtx,
  body,
  CSRF_COOKIE,
  type Ctx,
  clearCookie,
  HttpError,
  hostCookie,
  json,
  noContent,
  parseCookies,
  type Route,
  SESSION_COOKIE,
} from "../http.ts";
import type { Services } from "../services.ts";

export const USERNAME = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{1,31}$/i, "Use 2 to 32 letters, digits, - or _.")
  .transform((name) => name.toLowerCase());

const SECRET_INPUT = z.string().min(1).max(1024);
export const ALL_STAGES: Stage[] = ["second-factor", "enroll", "active"];
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;

/** The response body after a login step. */
export function sessionBody(user: User, session: Session) {
  return { user, stage: session.stage, csrfToken: session.csrfToken };
}

/**
 * Starts a session for `userId` with a new session ID and sets its cookie.
 * Any session the request already had is revoked, so each login step
 * changes the ID. The new session is always for `userId`, never for the
 * old session's user: the old one may belong to someone else, such as a
 * victim whose password an attacker knows.
 */
export async function startSession(
  s: Services,
  ctx: Ctx,
  userId: string,
  stage: Stage,
  reauth: boolean,
): Promise<Session> {
  const client = { userAgent: ctx.userAgent, ip: ctx.ip };
  if (ctx.auth) await s.sessions.revoke([ctx.auth.session.id]);
  const { token, session } = await s.sessions.create(
    userId,
    stage,
    client,
    reauth,
  );
  ctx.cookies.push(
    hostCookie(SESSION_COOKIE, token, Math.floor(SESSION_MAX_MS / 1000)),
  );
  return session;
}

/** Runs `check` under the rate limits; counts a failure when it returns false. */
export async function limited(
  s: Services,
  keys: LimitKey[],
  check: () => Promise<boolean>,
  clearOnSuccess?: LimitKey,
): Promise<void> {
  await s.limiter.check(keys);
  if (!(await check())) {
    await s.limiter.fail(keys);
    throw new HttpError(
      "invalid-credentials",
      "The credentials are not valid.",
    );
  }
  if (clearOnSuccess) await s.limiter.clear(clearOnSuccess);
}

const secondFactorKey = (userId: string): LimitKey => ({
  key: `hd:rl:second-factor:${userId}`,
  free: 5,
});

async function loadUser(s: Services, userId: string): Promise<User> {
  const row = await one(s.db, "SELECT * FROM users WHERE id = $1", [userId]);
  if (!row) throw new HttpError("unauthenticated", "Log in again.");
  return toUser(row);
}

/** The challenge binding for passkey sign-in: the session, or the CSRF cookie before login. */
function passkeyBinding(ctx: Ctx): Binding {
  if (ctx.auth) return { sessionId: ctx.auth.session.id };
  const csrf = parseCookies(ctx.req.headers.get("cookie"))[CSRF_COOKIE];
  if (!csrf) throw new HttpError("csrf-invalid", "Get a CSRF token first.");
  return { anonHash: sha256(csrf) };
}

export function authRoutes(s: Services): Route[] {
  const now = () => s.now();
  const fail = async (ctx: Ctx, subject: string | null, method: string) =>
    s.audit.record({
      action: "login.failed",
      subjectUserId: subject,
      ip: ctx.ip,
      details: { method },
    });
  const loggedIn = async (ctx: Ctx, userId: string, method: string) =>
    s.audit.record({
      action: "login",
      actorUserId: userId,
      subjectUserId: userId,
      ip: ctx.ip,
      details: { method },
    });

  return [
    {
      method: "GET",
      pattern: "/api/auth/csrf",
      access: "public",
      handler: (ctx) => {
        const existing = parseCookies(ctx.req.headers.get("cookie"))[
          CSRF_COOKIE
        ];
        const token =
          existing && existing.length >= 32 ? existing : randomToken(32);
        ctx.cookies.push(hostCookie(CSRF_COOKIE, token));
        return json({ csrfToken: token });
      },
    },
    {
      method: "GET",
      pattern: "/api/session",
      access: ALL_STAGES,
      handler: (ctx) => {
        const { session, user } = (ctx as AuthedCtx).auth;
        const expiresAt = new Date(
          Math.min(
            session.expiresAt.getTime(),
            Math.max(session.lastUsedAt.getTime(), now().getTime() - 60_000) +
              SESSION_IDLE_MS,
          ),
        );
        return json({
          user,
          stage: session.stage,
          csrfToken: session.csrfToken,
          expiresAt: expiresAt.toISOString(),
          reauthUntil: s.sessions.hasRecentAuth(session)
            ? session.reauthUntil?.toISOString()
            : null,
        });
      },
    },
    {
      method: "POST",
      pattern: "/api/auth/login",
      access: "public",
      handler: async (ctx) => {
        const input = await body(
          ctx,
          z.object({ username: z.string().max(64), password: SECRET_INPUT }),
        );
        const name = input.username.toLowerCase();
        const keys = [RateLimiter.account(name), RateLimiter.ip(ctx.ip)];
        let row: Record<string, unknown> | undefined;
        await s.limiter.check(keys);
        row = await one(s.db, "SELECT * FROM users WHERE username = $1", [
          name,
        ]);
        const ok = await verifyPassword(
          input.password,
          row?.password_hash as string | undefined,
        );
        if (!ok || !row) {
          await s.limiter.fail(keys);
          await fail(ctx, (row?.id as string) ?? null, "password");
          throw new HttpError(
            "invalid-credentials",
            "The username or password is wrong.",
          );
        }
        await s.limiter.clear(RateLimiter.account(name));
        const user = toUser(row);
        const stage = (await s.secondFactors.hasAny(user.id))
          ? "second-factor"
          : "enroll";
        const session = await startSession(
          s,
          ctx,
          user.id,
          stage,
          stage === "enroll",
        );
        return json(sessionBody(user, session));
      },
    },
    {
      method: "POST",
      pattern: "/api/auth/second-factor/totp",
      access: ["second-factor"],
      handler: async (ctx) => {
        const { user } = (ctx as AuthedCtx).auth;
        const { code } = await body(
          ctx,
          z.object({ code: z.string().max(16) }),
        );
        await limited(
          s,
          [secondFactorKey(user.id), RateLimiter.ip(ctx.ip)],
          async () => {
            const ok = await s.secondFactors.verifyTotp(user.id, code);
            if (!ok) await fail(ctx, user.id, "totp");
            return ok;
          },
          secondFactorKey(user.id),
        );
        const session = await startSession(s, ctx, user.id, "active", true);
        await loggedIn(ctx, user.id, "totp");
        return json(sessionBody(user, session));
      },
    },
    {
      method: "POST",
      pattern: "/api/auth/second-factor/recovery",
      access: ["second-factor"],
      handler: async (ctx) => {
        const { user } = (ctx as AuthedCtx).auth;
        const { code } = await body(
          ctx,
          z.object({ code: z.string().max(64) }),
        );
        await limited(
          s,
          [secondFactorKey(user.id), RateLimiter.ip(ctx.ip)],
          async () => {
            const ok = await s.secondFactors.useRecoveryCode(user.id, code);
            if (!ok) await fail(ctx, user.id, "recovery-code");
            return ok;
          },
          secondFactorKey(user.id),
        );
        const session = await startSession(s, ctx, user.id, "active", true);
        await loggedIn(ctx, user.id, "recovery-code");
        const { recoveryCodesLeft } = await s.secondFactors.status(user.id);
        return json({ ...sessionBody(user, session), recoveryCodesLeft });
      },
    },
    {
      method: "POST",
      pattern: "/api/auth/passkey/options",
      access: "public",
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        if (ctx.auth?.session.stage === "enroll") {
          throw new HttpError(
            "second-factor-required",
            "Add a second factor first.",
          );
        }
        const options = await s.secondFactors.authenticationOptions(
          passkeyBinding(ctx),
          ctx.auth?.user.id,
        );
        return json({ options });
      },
    },
    {
      method: "POST",
      pattern: "/api/auth/passkey",
      access: "public",
      handler: async (ctx) => {
        const { response } = await body(
          ctx,
          z.object({ response: z.looseObject({ id: z.string().max(1024) }) }),
        );
        const binding = passkeyBinding(ctx);
        const keys = [RateLimiter.ip(ctx.ip)];
        if (ctx.auth) keys.push(secondFactorKey(ctx.auth.user.id));
        let userId: string | undefined;
        await limited(s, keys, async () => {
          userId = await s.secondFactors.authenticate(
            binding,
            response as unknown as AuthenticationResponseJSON,
          );
          if (!userId) await fail(ctx, ctx.auth?.user.id ?? null, "passkey");
          return userId !== undefined;
        });
        const id = userId as string;
        await s.limiter.clear(secondFactorKey(id));
        const user = await loadUser(s, id);
        const session = await startSession(s, ctx, id, "active", true);
        await loggedIn(ctx, id, "passkey");
        return json(sessionBody(user, session));
      },
    },
    {
      method: "POST",
      pattern: "/api/auth/reauth",
      access: ["active"],
      handler: async (ctx) => {
        const { session, user } = (ctx as AuthedCtx).auth;
        const input = await body(
          ctx,
          z.union([
            z.strictObject({ password: SECRET_INPUT }),
            z.strictObject({ totpCode: z.string().max(16) }),
            z.strictObject({
              passkey: z.looseObject({ id: z.string().max(1024) }),
            }),
          ]),
        );
        await limited(
          s,
          [secondFactorKey(user.id), RateLimiter.ip(ctx.ip)],
          async () => {
            let ok: boolean;
            if ("password" in input) {
              const row = await one<{ password_hash: string }>(
                s.db,
                "SELECT password_hash FROM users WHERE id = $1",
                [user.id],
              );
              ok = await verifyPassword(input.password, row?.password_hash);
            } else if ("totpCode" in input) {
              ok = await s.secondFactors.verifyTotp(user.id, input.totpCode);
            } else {
              ok =
                (await s.secondFactors.authenticate(
                  { sessionId: session.id },
                  input.passkey as unknown as AuthenticationResponseJSON,
                )) === user.id;
            }
            if (!ok) await fail(ctx, user.id, "reauth");
            return ok;
          },
          secondFactorKey(user.id),
        );
        const until = await s.sessions.markReauth(session.id);
        return json({ reauthUntil: until.toISOString() });
      },
    },
    {
      method: "POST",
      pattern: "/api/auth/logout",
      access: ALL_STAGES,
      handler: async (ctx) => {
        await s.sessions.revoke([(ctx as AuthedCtx).auth.session.id]);
        ctx.cookies.push(clearCookie(SESSION_COOKIE));
        return noContent();
      },
    },
    // Invites
    {
      method: "GET",
      pattern: "/api/invites/:token",
      access: "public",
      handler: async (ctx) => {
        const invite = await liveInvite(s, ctx.params.token as string);
        return json({ expiresAt: new Date(invite.expires_at).toISOString() });
      },
    },
    {
      method: "POST",
      pattern: "/api/invites/:token/accept",
      access: "public",
      handler: async (ctx) => {
        const input = await body(
          ctx,
          z.object({
            username: USERNAME,
            displayName: z.string().trim().min(1).max(64),
            password: z.string().max(1024),
          }),
        );
        const problem = await passwordProblem(input.password);
        if (problem) throw new HttpError("weak-password", problem);
        const hash = await hashPassword(input.password);
        const invite = await liveInvite(s, ctx.params.token as string);
        const userId = crypto.randomUUID();
        await s.db.transaction(async (tx) => {
          const claimed = await tx.query(
            "UPDATE invites SET used_at = $2 WHERE id = $1 AND used_at IS NULL RETURNING id",
            [invite.id, now()],
          );
          if (claimed.length !== 1) {
            throw new HttpError("invite-invalid", "This invite is not valid.");
          }
          const taken = await tx.query(
            "SELECT 1 FROM users WHERE username = $1",
            [input.username],
          );
          if (taken.length > 0) {
            throw new HttpError("username-taken", "Choose another username.");
          }
          await tx.query(
            "INSERT INTO users (id, username, display_name, password_hash) VALUES ($1, $2, $3, $4)",
            [userId, input.username, input.displayName, hash],
          );
          await tx.query("UPDATE invites SET used_by = $2 WHERE id = $1", [
            invite.id,
            userId,
          ]);
        });
        await s.audit.record({
          action: "invite.accepted",
          actorUserId: userId,
          subjectUserId: userId,
          ip: ctx.ip,
          details: { inviteId: invite.id },
        });
        const session = await startSession(s, ctx, userId, "enroll", true);
        return json(sessionBody(await loadUser(s, userId), session), 201);
      },
    },
  ];
}

async function liveInvite(s: Services, token: string) {
  const invite = await one<{ id: string; expires_at: Date }>(
    s.db,
    "SELECT id, expires_at FROM invites WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2",
    [sha256(token), s.now()],
  );
  if (!invite)
    throw new HttpError("invite-invalid", "This invite is not valid.");
  return invite;
}

export async function createInvite(
  s: Services,
  createdBy: string,
): Promise<{ id: string; url: string; expiresAt: string }> {
  const token = randomToken(32);
  const id = crypto.randomUUID();
  const expiresAt = new Date(s.now().getTime() + INVITE_TTL_MS);
  await s.db.query(
    "INSERT INTO invites (id, token_hash, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)",
    [id, sha256(token), createdBy, s.now(), expiresAt],
  );
  return {
    id,
    url: `${s.config.webOrigin}/invite/${token}`,
    expiresAt: expiresAt.toISOString(),
  };
}
