import { z } from "zod";
import {
  type AuthedCtx,
  body,
  json,
  noContent,
  notFound,
  type Route,
} from "../http.ts";
import type { Services } from "../services.ts";
import { createInvite } from "./auth.ts";

// Every admin route needs an active admin session with a recent authentication.
const admin = { access: ["active" as const], admin: true, reauth: true };

export function adminRoutes(s: Services): Route[] {
  const actor = (ctx: unknown) => (ctx as AuthedCtx).auth.user.id;
  return [
    {
      ...admin,
      method: "GET",
      pattern: "/api/admin/users",
      handler: async () => {
        const rows = await s.db.query<Record<string, unknown>>(
          `SELECT u.id, u.username, u.display_name, u.is_admin, u.created_at, u.max_concurrent_turns,
             (u.totp_secret_sealed IS NOT NULL OR EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id)) AS has_second_factor
           FROM users u ORDER BY u.created_at`,
        );
        return json({
          users: rows.map((row) => ({
            id: row.id,
            username: row.username,
            displayName: row.display_name,
            isAdmin: row.is_admin,
            hasSecondFactor: row.has_second_factor,
            maxConcurrentTurns: row.max_concurrent_turns ?? null,
            createdAt: new Date(row.created_at as string).toISOString(),
          })),
        });
      },
    },
    {
      ...admin,
      method: "PUT",
      pattern: "/api/admin/users/:id/max-concurrent-turns",
      handler: async (ctx) => {
        const { maxConcurrentTurns } = await body(
          ctx,
          z.object({
            maxConcurrentTurns: z.int().min(1).max(100).nullable(),
          }),
        );
        const id = ctx.params.id as string;
        const rows = await s.db.query(
          "UPDATE users SET max_concurrent_turns = $2 WHERE id = $1 RETURNING id",
          [id, maxConcurrentTurns],
        );
        if (rows.length === 0) throw notFound();
        await s.audit.record({
          action: "user.cap-changed",
          actorUserId: actor(ctx),
          subjectUserId: id,
          ip: ctx.ip,
          details: { maxConcurrentTurns },
        });
        // A higher cap can start the user's turns that wait for it.
        s.turns.capChanged(id);
        return json({
          maxConcurrentTurns,
          defaultMaxConcurrentTurns: s.config.lifecycle.maxConcurrentTurns,
        });
      },
    },
    {
      ...admin,
      method: "POST",
      pattern: "/api/admin/users/:id/reset-second-factor",
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const id = ctx.params.id as string;
        const found = await s.db.query("SELECT 1 FROM users WHERE id = $1", [
          id,
        ]);
        if (found.length === 0) throw notFound();
        await s.secondFactors.resetAll(id);
        await s.sessions.revokeAll(id);
        await s.audit.record({
          action: "second-factor.reset",
          actorUserId: actor(ctx),
          subjectUserId: id,
          ip: ctx.ip,
        });
        return noContent();
      },
    },
    {
      ...admin,
      method: "GET",
      pattern: "/api/admin/invites",
      handler: async () => {
        const rows = await s.db.query<Record<string, unknown>>(
          "SELECT id, created_at, expires_at, used_at, used_by FROM invites ORDER BY created_at DESC",
        );
        const iso = (value: unknown) =>
          value ? new Date(value as string).toISOString() : null;
        return json({
          invites: rows.map((row) => ({
            id: row.id,
            createdAt: iso(row.created_at),
            expiresAt: iso(row.expires_at),
            usedAt: iso(row.used_at),
            usedByUserId: row.used_by ?? null,
          })),
        });
      },
    },
    {
      ...admin,
      method: "POST",
      pattern: "/api/admin/invites",
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const invite = await createInvite(s, actor(ctx));
        await s.audit.record({
          action: "invite.created",
          actorUserId: actor(ctx),
          ip: ctx.ip,
          details: { inviteId: invite.id },
        });
        return json({ invite }, 201);
      },
    },
    {
      ...admin,
      method: "DELETE",
      pattern: "/api/admin/invites/:id",
      handler: async (ctx) => {
        const rows = await s.db.query(
          "DELETE FROM invites WHERE id = $1 AND used_at IS NULL RETURNING id",
          [ctx.params.id],
        );
        if (rows.length === 0) throw notFound();
        await s.audit.record({
          action: "invite.deleted",
          actorUserId: actor(ctx),
          ip: ctx.ip,
          details: { inviteId: ctx.params.id as string },
        });
        return noContent();
      },
    },
  ];
}
