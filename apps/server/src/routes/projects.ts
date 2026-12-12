import {
  GithubIdentityKindSchema,
  HuskSizeSchema,
  RepoSchema,
} from "@holographic-donkey/protocol";
import { z } from "zod";
import { one, type Row } from "../db.ts";
import {
  type AuthedCtx,
  body,
  HttpError,
  json,
  noContent,
  notFound,
  type Route,
} from "../http.ts";
import type { Services } from "../services.ts";
import { templateView } from "../templates.ts";
import { reachableRepos } from "./github.ts";

const DEFAULT_SIZE = { cpus: 2, memoryMiB: 4096, diskGiB: 20 };
const BRANCH = z.string().min(1).max(255);

export const toProject = (row: Row) => ({
  id: row.id as string,
  repo: row.repo as string,
  baseBranch: row.base_branch as string,
  huskSize: row.husk_size,
  githubIdentity: row.github_identity as "creator" | "bot",
  ownerUserId: row.owner_user_id as string,
  createdAt: new Date(row.created_at as string).toISOString(),
});

/** The API's `Project`, with its template. */
const projectView = async (s: Services, row: Row) => ({
  ...toProject(row),
  template: await templateView(s.db, row.id as string),
});

/** The project if the user owns it; otherwise 404, as for a missing one. */
export async function ownedProject(s: Services, userId: string, id: string) {
  const row = await one(
    s.db,
    "SELECT * FROM projects WHERE id = $1 AND owner_user_id = $2 AND deleted_at IS NULL",
    [id, userId],
  );
  if (!row) throw notFound();
  return row;
}

export function projectRoutes(s: Services): Route[] {
  const user = (ctx: unknown) => (ctx as AuthedCtx).auth.user;
  return [
    {
      method: "GET",
      pattern: "/api/projects",
      access: ["active"],
      handler: async (ctx) => {
        const rows = await s.db.query(
          "SELECT * FROM projects WHERE owner_user_id = $1 AND deleted_at IS NULL ORDER BY created_at",
          [user(ctx).id],
        );
        const projects = [];
        for (const row of rows) projects.push(await projectView(s, row));
        return json({ projects });
      },
    },
    {
      method: "POST",
      pattern: "/api/projects",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(
          ctx,
          z.object({
            repo: RepoSchema,
            baseBranch: BRANCH.optional(),
            huskSize: HuskSizeSchema.optional(),
            githubIdentity: GithubIdentityKindSchema.optional(),
          }),
        );
        const repos = await reachableRepos(s, user(ctx).id);
        const found = repos.find(
          (repo) => repo.repo.toLowerCase() === input.repo.toLowerCase(),
        );
        if (!found) {
          throw new HttpError(
            "repo-not-reachable",
            "Your GitHub connection cannot reach this repo through the app.",
          );
        }
        const row = await one(
          s.db,
          `INSERT INTO projects (id, owner_user_id, repo, base_branch, husk_size, github_identity, installation_id, created_at)
           VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, $7, $8) RETURNING *`,
          [
            crypto.randomUUID(),
            user(ctx).id,
            found.repo,
            input.baseBranch ?? found.defaultBranch,
            JSON.stringify(input.huskSize ?? DEFAULT_SIZE),
            input.githubIdentity ?? "creator",
            found.installationId,
            s.now(),
          ],
        );
        await s.templates.projectCreated(row?.id as string);
        return json({ project: await projectView(s, row as Row) }, 201);
      },
    },
    {
      method: "GET",
      pattern: "/api/projects/:id",
      access: ["active"],
      handler: async (ctx) =>
        json({
          project: await projectView(
            s,
            await ownedProject(s, user(ctx).id, ctx.params.id as string),
          ),
        }),
    },
    {
      method: "PATCH",
      pattern: "/api/projects/:id",
      access: ["active"],
      handler: async (ctx) => {
        const input = await body(
          ctx,
          z.object({
            baseBranch: BRANCH.optional(),
            huskSize: HuskSizeSchema.optional(),
            githubIdentity: GithubIdentityKindSchema.optional(),
          }),
        );
        const row = await ownedProject(
          s,
          user(ctx).id,
          ctx.params.id as string,
        );
        const updated = await one(
          s.db,
          `UPDATE projects SET base_branch = $2, husk_size = $3::text::jsonb, github_identity = $4
           WHERE id = $1 RETURNING *`,
          [
            row.id,
            input.baseBranch ?? row.base_branch,
            JSON.stringify(input.huskSize ?? row.husk_size),
            input.githubIdentity ?? row.github_identity,
          ],
        );
        return json({ project: await projectView(s, updated as Row) });
      },
    },
    {
      method: "POST",
      pattern: "/api/projects/:id/rebuild",
      access: ["active"],
      handler: async (ctx) => {
        const row = await ownedProject(
          s,
          user(ctx).id,
          ctx.params.id as string,
        );
        await s.templates.rebuild(row.id as string);
        return json({ project: await projectView(s, row) }, 202);
      },
    },
    {
      method: "DELETE",
      pattern: "/api/projects/:id",
      access: ["active"],
      handler: async (ctx) => {
        const row = await ownedProject(
          s,
          user(ctx).id,
          ctx.params.id as string,
        );
        const threads = await s.db.query(
          "SELECT 1 FROM threads WHERE project_id = $1 AND deleted_at IS NULL LIMIT 1",
          [row.id],
        );
        if (threads.length > 0) {
          throw new HttpError(
            "project-has-threads",
            "Delete the project's threads first.",
          );
        }
        // Kept for the usage history of its old threads.
        await s.db.query("UPDATE projects SET deleted_at = $2 WHERE id = $1", [
          row.id,
          s.now(),
        ]);
        return noContent();
      },
    },
  ];
}
