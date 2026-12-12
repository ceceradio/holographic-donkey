import { z } from "zod";
import { type AuthedCtx, body, json, noContent, type Route } from "../http.ts";
import type { SecretScope } from "../secrets.ts";
import type { Services } from "../services.ts";
import { ownedProject } from "./projects.ts";

// Personal and project secrets (#80). Values go in, and never come back.
// A project secret change rebuilds the project's templates (#97).

// The value is checked in Secrets.put, so its error never echoes it.
const VALUE_BODY = z.object({ value: z.unknown().optional() });

export function secretRoutes(s: Services): Route[] {
  const auth = (ctx: unknown) => (ctx as AuthedCtx).auth;
  const actor = (ctx: unknown) => ({
    userId: auth(ctx).user.id,
    ip: (ctx as AuthedCtx).ip,
  });
  const projectId = async (ctx: unknown) =>
    (
      await ownedProject(
        s,
        auth(ctx).user.id,
        (ctx as AuthedCtx).params.id as string,
      )
    ).id as string;

  /** List, put, and delete routes for one scope under `base`. */
  const scoped = (
    scope: SecretScope,
    base: string,
    ownerId: (ctx: unknown) => string | Promise<string>,
  ): Route[] => [
    {
      method: "GET",
      pattern: base,
      access: ["active"],
      handler: async (ctx) =>
        json({ secrets: await s.secrets.list(scope, await ownerId(ctx)) }),
    },
    {
      method: "PUT",
      pattern: `${base}/:name`,
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const owner = await ownerId(ctx);
        const { value } = await body(ctx, VALUE_BODY);
        const secret = await s.secrets.put(
          scope,
          owner,
          ctx.params.name as string,
          value,
          actor(ctx),
        );
        if (scope === "project") await s.templates.secretsChanged(owner);
        return json({ secret });
      },
    },
    {
      method: "DELETE",
      pattern: `${base}/:name`,
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const owner = await ownerId(ctx);
        await s.secrets.remove(
          scope,
          owner,
          ctx.params.name as string,
          actor(ctx),
        );
        if (scope === "project") await s.templates.secretsChanged(owner);
        return noContent();
      },
    },
  ];

  return [
    ...scoped("user", "/api/me/secrets", (ctx) => auth(ctx).user.id),
    ...scoped("project", "/api/projects/:id/secrets", projectId),
  ];
}
