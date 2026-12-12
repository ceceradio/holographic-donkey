import type { AgentEvent } from "@holographic-donkey/protocol";
import { z } from "zod";
import { toUser } from "../auth/sessions.ts";
import type { LifecycleSettings } from "../config.ts";
import { type Db, one, type Row } from "../db.ts";
import {
  type AuthedCtx,
  body,
  HttpError,
  json,
  noContent,
  notFound,
  type Route,
} from "../http.ts";
import { lastUsed } from "../husks.ts";
import type { Services } from "../services.ts";
import { turnViews } from "../turns.ts";
import { USERNAME } from "./auth.ts";
import { ownedProject } from "./projects.ts";

/** The thread if the user is a member; otherwise 404, as for a missing one. */
export async function memberThread(
  db: Db,
  userId: string,
  threadId: string,
): Promise<Row> {
  const row = await one(
    db,
    `SELECT t.* FROM threads t JOIN thread_members m ON m.thread_id = t.id
     WHERE t.id = $1 AND m.user_id = $2 AND t.deleted_at IS NULL`,
    [threadId, userId],
  );
  if (!row) throw notFound();
  return row;
}

/**
 * The API's `Thread` shape. `stopsAt` and `deletesAt` say when the sweeper
 * acts if nobody uses the husk before then; they are null while it runs.
 */
export async function threadView(
  db: Db,
  threadId: string,
  settings: LifecycleSettings,
) {
  const row = await one(
    db,
    `SELECT t.*, p.repo FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
    [threadId],
  );
  if (!row) return undefined;
  const members = await db.query(
    `SELECT u.* FROM thread_members m JOIN users u ON u.id = m.user_id
     WHERE m.thread_id = $1 ORDER BY m.added_at, u.username`,
    [threadId],
  );
  const husk = await one(
    db,
    "SELECT * FROM husks WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
    [threadId],
  );
  const used = husk ? lastUsed(husk) : 0;
  const at = (ms: number) => new Date(used + ms).toISOString();
  const idle = husk?.state === "paused" || husk?.state === "stopped";
  const active = await one<{ id: string }>(
    db,
    "SELECT id FROM turns WHERE thread_id = $1 AND status = 'running' LIMIT 1",
    [threadId],
  );
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    repo: row.repo as string,
    title: row.title as string,
    creatorUserId: row.creator_user_id as string,
    members: members.map(toUser),
    husk: husk
      ? {
          state: husk.state as string,
          lastUsedAt: new Date(used).toISOString(),
          stopsAt: husk.state === "paused" ? at(settings.stopAfterMs) : null,
          deletesAt: idle ? at(settings.deleteAfterMs) : null,
          restored: (husk.restored as boolean | null) ?? null,
        }
      : null,
    activeTurnId: active?.id ?? null,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

/** Stored agent events after `afterSeq`, oldest first. */
export async function storedEvents(
  db: Db,
  threadId: string,
  afterSeq: number,
  limit: number,
): Promise<{ seq: number; event: AgentEvent }[]> {
  const rows = await db.query<{ seq: string | number; event: AgentEvent }>(
    `SELECT seq, event FROM turn_events WHERE thread_id = $1 AND seq > $2
     ORDER BY seq LIMIT $3`,
    [threadId, afterSeq, limit],
  );
  return rows.map((row) => ({ seq: Number(row.seq), event: row.event }));
}

export function threadRoutes(s: Services): Route[] {
  const user = (ctx: unknown) => (ctx as AuthedCtx).auth.user;
  const view = async (threadId: string) => {
    const thread = await threadView(s.db, threadId, s.config.lifecycle);
    if (!thread) throw notFound();
    return thread;
  };
  const changed = async (threadId: string) => {
    const thread = await threadView(s.db, threadId, s.config.lifecycle);
    if (thread) s.events.publish(threadId, { type: "thread", thread });
    return thread;
  };
  const creatorOnly = (thread: Row, userId: string) => {
    if (thread.creator_user_id !== userId) {
      throw new HttpError(
        "forbidden",
        "Only the thread's creator can do this.",
      );
    }
  };

  return [
    {
      method: "GET",
      pattern: "/api/threads",
      access: ["active"],
      handler: async (ctx) => {
        const rows = await s.db.query<{ id: string }>(
          `SELECT t.id FROM threads t JOIN thread_members m ON m.thread_id = t.id
           WHERE m.user_id = $1 AND t.deleted_at IS NULL
           ORDER BY t.created_at DESC, t.id`,
          [user(ctx).id],
        );
        const threads = [];
        for (const row of rows) threads.push(await view(row.id));
        return json({ threads });
      },
    },
    {
      method: "POST",
      pattern: "/api/threads",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(
          ctx,
          z.object({
            projectId: z.string().min(1).max(128),
            title: z.string().trim().min(1).max(200).optional(),
          }),
        );
        const me = user(ctx);
        const project = await ownedProject(s, me.id, input.projectId);
        const id = crypto.randomUUID();
        await s.db.transaction(async (tx) => {
          await tx.query(
            `INSERT INTO threads (id, project_id, creator_user_id, title, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $5)`,
            [id, project.id, me.id, input.title ?? "New thread", s.now()],
          );
          await tx.query(
            "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2)",
            [id, me.id],
          );
        });
        return json({ thread: await view(id) }, 201);
      },
    },
    {
      method: "GET",
      pattern: "/api/threads/:id",
      access: ["active"],
      handler: async (ctx) => {
        const thread = await memberThread(
          s.db,
          user(ctx).id,
          ctx.params.id as string,
        );
        return json({ thread: await view(thread.id as string) });
      },
    },
    {
      method: "PATCH",
      pattern: "/api/threads/:id",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(
          ctx,
          z.object({ title: z.string().trim().min(1).max(200) }),
        );
        const thread = await memberThread(
          s.db,
          user(ctx).id,
          ctx.params.id as string,
        );
        creatorOnly(thread, user(ctx).id);
        await s.db.query(
          "UPDATE threads SET title = $2, updated_at = $3 WHERE id = $1",
          [thread.id, input.title, s.now()],
        );
        return json({ thread: await changed(thread.id as string) });
      },
    },
    {
      method: "DELETE",
      pattern: "/api/threads/:id",
      access: ["active"],
      handler: async (ctx) => {
        const thread = await memberThread(
          s.db,
          user(ctx).id,
          ctx.params.id as string,
        );
        creatorOnly(thread, user(ctx).id);
        await s.db.query("UPDATE threads SET deleted_at = $2 WHERE id = $1", [
          thread.id,
          s.now(),
        ]);
        await s.turns.deleteThread(thread.id as string);
        s.events.closeThread(thread.id as string, 4404);
        return noContent();
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/members",
      access: ["active"],
      handler: async (ctx) => {
        const { username } = await body(ctx, z.object({ username: USERNAME }));
        const me = user(ctx);
        const thread = await memberThread(s.db, me.id, ctx.params.id as string);
        creatorOnly(thread, me.id);
        const added = await one<{ id: string }>(
          s.db,
          "SELECT id FROM users WHERE username = $1",
          [username],
        );
        if (!added)
          throw new HttpError("user-not-found", "No user has this username.");
        await s.db.query(
          "INSERT INTO thread_members (thread_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [thread.id, added.id],
        );
        await s.audit.record({
          action: "thread.member-added",
          actorUserId: me.id,
          subjectUserId: added.id,
          ip: ctx.ip,
          details: { threadId: thread.id as string },
        });
        return json({ thread: await changed(thread.id as string) }, 201);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/threads/:id/members/:userId",
      access: ["active"],
      handler: async (ctx) => {
        const me = user(ctx);
        const thread = await memberThread(s.db, me.id, ctx.params.id as string);
        const target = ctx.params.userId as string;
        if (target !== me.id) creatorOnly(thread, me.id);
        if (target === thread.creator_user_id) {
          throw new HttpError("forbidden", "The creator cannot be removed.");
        }
        const removed = await s.db.query(
          "DELETE FROM thread_members WHERE thread_id = $1 AND user_id = $2 RETURNING user_id",
          [thread.id, target],
        );
        if (removed.length === 0) throw notFound();
        await s.audit.record({
          action: "thread.member-removed",
          actorUserId: me.id,
          subjectUserId: target,
          ip: ctx.ip,
          details: { threadId: thread.id as string },
        });
        s.events.closeMember(thread.id as string, target, 4403);
        await changed(thread.id as string);
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/threads/:id/turns",
      access: ["active"],
      handler: async (ctx) => {
        const thread = await memberThread(
          s.db,
          user(ctx).id,
          ctx.params.id as string,
        );
        return json({
          turns: await turnViews(s.db, "t.thread_id = $1", [thread.id]),
        });
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/messages",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(
          ctx,
          z.object({
            turnId: z.uuid(),
            text: z.string().min(1).max(100_000),
          }),
        );
        const me = user(ctx);
        const thread = await memberThread(s.db, me.id, ctx.params.id as string);
        const credential = await s.db.query(
          "SELECT 1 FROM anthropic_credentials WHERE user_id = $1",
          [me.id],
        );
        if (credential.length === 0) {
          throw new HttpError(
            "anthropic-credential-missing",
            "Save your Anthropic credential before you send a message.",
          );
        }
        const turn = await s.turns.send(
          thread.id as string,
          me.id,
          input.turnId,
          input.text,
        );
        return json({ turn }, 202);
      },
    },
    {
      method: "POST",
      pattern: "/api/threads/:id/turns/:turnId/cancel",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const thread = await memberThread(
          s.db,
          user(ctx).id,
          ctx.params.id as string,
        );
        const turn = await s.turns.cancel(
          thread.id as string,
          ctx.params.turnId as string,
        );
        return json({ turn }, 202);
      },
    },
    {
      method: "GET",
      pattern: "/api/threads/:id/events",
      access: ["active"],
      handler: async (ctx) => {
        const thread = await memberThread(
          s.db,
          user(ctx).id,
          ctx.params.id as string,
        );
        const query = z
          .object({
            afterSeq: z.coerce.number().int().min(0).default(0),
            limit: z.coerce.number().int().min(1).max(1000).default(500),
          })
          .safeParse(Object.fromEntries(ctx.url.searchParams));
        if (!query.success) {
          throw new HttpError(
            "invalid-request",
            "afterSeq or limit is not valid.",
          );
        }
        const events = await storedEvents(
          s.db,
          thread.id as string,
          query.data.afterSeq,
          query.data.limit,
        );
        return json({
          events,
          nextAfterSeq: events.at(-1)?.seq ?? query.data.afterSeq,
        });
      },
    },
  ];
}
