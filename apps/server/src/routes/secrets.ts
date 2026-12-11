import { z } from "zod";
import { type AuthedCtx, body, json, noContent, type Route } from "../http.ts";
import type { Services } from "../services.ts";
import { ownedProject } from "./projects.ts";

// Personal and project secrets (#80). Values go in, and never come back.

// The value is checked in Secrets.put, so its error never echoes it.
const VALUE_BODY = z.object({ value: z.unknown().optional() });

export function secretRoutes(s: Services): Route[] {
  const auth = (ctx: unknown) => (ctx as AuthedCtx).auth;
  const actor = (ctx: unknown) => ({
    userId: auth(ctx).user.id,
    ip: (ctx as AuthedCtx).ip,
  });
  const project = async (ctx: unknown) =>
    (
      await ownedProject(
        s,
        auth(ctx).user.id,
        (ctx as AuthedCtx).params.id as string,
      )
    ).id as string;

  return [
    {
      method: "GET",
      pattern: "/api/me/secrets",
      access: ["active"],
      handler: async (ctx) =>
        json({ secrets: await s.secrets.list("user", auth(ctx).user.id) }),
    },
    {
      method: "PUT",
      pattern: "/api/me/secrets/:name",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const { value } = await body(ctx, VALUE_BODY);
        const userId = auth(ctx).user.id;
        const secret = await s.secrets.put(
          "user",
          userId,
          ctx.params.name as string,
          value,
          actor(ctx),
        );
        return json({ secret });
      },
    },
    {
      method: "DELETE",
      pattern: "/api/me/secrets/:name",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        await s.secrets.remove(
          "user",
          auth(ctx).user.id,
          ctx.params.name as string,
          actor(ctx),
        );
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/projects/:id/secrets",
      access: ["active"],
      handler: async (ctx) =>
        json({ secrets: await s.secrets.list("project", await project(ctx)) }),
    },
    {
      method: "PUT",
      pattern: "/api/projects/:id/secrets/:name",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const projectId = await project(ctx);
        const { value } = await body(ctx, VALUE_BODY);
        const secret = await s.secrets.put(
          "project",
          projectId,
          ctx.params.name as string,
          value,
          actor(ctx),
        );
        return json({ secret });
      },
    },
    {
      method: "DELETE",
      pattern: "/api/projects/:id/secrets/:name",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        await s.secrets.remove(
          "project",
          await project(ctx),
          ctx.params.name as string,
          actor(ctx),
        );
        return noContent();
      },
    },
  ];
}
