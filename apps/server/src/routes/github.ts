import { z } from "zod";
import { randomToken } from "../crypto.ts";
import { GithubConnections } from "../github.ts";
import {
  type AuthedCtx,
  body,
  HttpError,
  json,
  noContent,
  type Route,
} from "../http.ts";
import type { Services } from "../services.ts";

const STATE_TTL_MS = 10 * 60 * 1000;

export function githubConnections(
  s: Pick<Services, "db" | "box" | "github" | "now">,
): GithubConnections {
  return new GithubConnections(s.db, s.box, s.github, s.now);
}

/** The repos a user's connection reaches, or 409 github-not-connected. */
export async function reachableRepos(s: Services, userId: string) {
  const connections = githubConnections(s);
  const token = await connections.token(userId);
  if (!token || !s.github) {
    throw new HttpError("github-not-connected", "Connect GitHub first.");
  }
  return s.github.repos(token.token);
}

export function githubRoutes(s: Services): Route[] {
  const connections = githubConnections(s);
  const authed = (ctx: unknown) => (ctx as AuthedCtx).auth;
  const requireApp = () => {
    if (!s.github) {
      throw new HttpError(
        "github-not-connected",
        "No GitHub App is configured.",
      );
    }
    return s.github;
  };
  return [
    {
      method: "GET",
      pattern: "/api/github/connection",
      access: ["active"],
      handler: async (ctx) =>
        json({
          connection: await connections.info(authed(ctx).user.id),
          installUrl: s.github?.installUrl ?? null,
        }),
    },
    {
      method: "POST",
      pattern: "/api/github/connect",
      access: ["active"],
      handler: async (ctx) => {
        await body(ctx, z.object({}));
        const app = requireApp();
        const state = randomToken(32);
        await s.challenges.put(
          "github-state",
          { sessionId: authed(ctx).session.id },
          {},
          { ttlMs: STATE_TTL_MS, lookup: state },
        );
        return json({ url: app.authorizeUrl(state) });
      },
    },
    {
      // GitHub sends the browser here with GET, which has no CSRF header.
      // The single-use `state`, bound to this session, stands in for it.
      method: "GET",
      pattern: "/api/github/callback",
      access: ["active"],
      handler: async (ctx) => {
        const { user, session } = authed(ctx);
        const code = ctx.url.searchParams.get("code");
        const state = ctx.url.searchParams.get("state");
        const back = (query: string) =>
          new Response(null, {
            status: 303,
            headers: { Location: `/settings/github?${query}` },
          });
        if (!code || !state) return back("error=invalid-request");
        const valid = await s.challenges.take(
          "github-state",
          { sessionId: session.id },
          state,
        );
        if (!valid) return back("error=csrf-invalid");
        try {
          const tokens = await requireApp().exchangeCode(code);
          const { login } = await connections.save(user.id, tokens);
          await s.audit.record({
            action: "github.connected",
            actorUserId: user.id,
            subjectUserId: user.id,
            ip: ctx.ip,
            details: { login },
          });
          return back("connected=1");
        } catch (error) {
          s.log.warn("GitHub connection failed", { userId: user.id, error });
          return back("error=github-failed");
        }
      },
    },
    {
      method: "DELETE",
      pattern: "/api/github/connection",
      access: ["active"],
      reauth: true,
      handler: async (ctx) => {
        const { user } = authed(ctx);
        await connections.remove(user.id);
        await s.audit.record({
          action: "github.disconnected",
          actorUserId: user.id,
          subjectUserId: user.id,
          ip: ctx.ip,
        });
        return noContent();
      },
    },
    {
      method: "GET",
      pattern: "/api/github/repos",
      access: ["active"],
      handler: async (ctx) => {
        const repos = await reachableRepos(s, authed(ctx).user.id);
        return json({
          repos: repos.map(({ repo, private: isPrivate, defaultBranch }) => ({
            repo,
            private: isPrivate,
            defaultBranch,
          })),
        });
      },
    },
  ];
}
