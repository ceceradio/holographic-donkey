import {
  type EnvAnswer,
  type EnvEntry,
  EnvNameSchema,
  EnvValueSchema,
  isReservedEnvName,
} from "@holographic-donkey/protocol";
import type { AuditLog } from "./audit.ts";
import type { SecretBox } from "./crypto.ts";
import { type Db, one } from "./db.ts";
import { HttpError, notFound } from "./http.ts";

// Secrets for husks (#80). Each value is sealed with the credential key and
// the context secret:<scope>:<owner id>:<name>, so a sealed value copied to
// another row or name does not open. Values go out only in `env.response`.
// They never go into a log, an audit row, a job, or an error message.

export type SecretScope = "user" | "project";

/** The most secrets in one scope for one owner. */
export const MAX_SECRETS = 100;

export interface SecretInfo {
  name: string;
  updatedAt: string;
}

const context = (scope: SecretScope, ownerId: string, name: string) =>
  `secret:${scope}:${ownerId}:${name}`;

const toInfo = (row: { name: unknown; updated_at: unknown }): SecretInfo => ({
  name: row.name as string,
  updatedAt: new Date(row.updated_at as string).toISOString(),
});

export class Secrets {
  constructor(
    private readonly deps: {
      db: Db;
      box: SecretBox;
      audit: AuditLog;
      now: () => Date;
    },
  ) {}

  /** Names and update times. Never values. */
  async list(scope: SecretScope, ownerId: string): Promise<SecretInfo[]> {
    const rows = await this.deps.db.query<{ name: string; updated_at: Date }>(
      "SELECT name, updated_at FROM secrets WHERE scope = $1 AND owner_id = $2 ORDER BY name",
      [scope, ownerId],
    );
    return rows.map(toInfo);
  }

  /** Adds or replaces a secret. Throws 400 or 409 errors without the value. */
  async put(
    scope: SecretScope,
    ownerId: string,
    name: string,
    value: unknown,
    actor: { userId: string; ip: string },
  ): Promise<SecretInfo> {
    checkName(name);
    if (!EnvValueSchema.safeParse(value).success) {
      throw new HttpError(
        "invalid-value",
        "A value must be 1 to 65,536 bytes of UTF-8 with no NUL byte.",
      );
    }
    const sealed = await this.deps.box.seal(
      value as string,
      context(scope, ownerId, name),
    );
    const at = this.deps.now();
    const row = await this.deps.db.transaction(async (tx) => {
      // One writer at a time for each owner, so the limit holds.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `secrets:${scope}:${ownerId}`,
      ]);
      const exists = await one(
        tx,
        "SELECT 1 FROM secrets WHERE scope = $1 AND owner_id = $2 AND name = $3",
        [scope, ownerId, name],
      );
      if (!exists) {
        const count = await one<{ n: number }>(
          tx,
          "SELECT count(*)::int AS n FROM secrets WHERE scope = $1 AND owner_id = $2",
          [scope, ownerId],
        );
        if (Number(count?.n ?? 0) >= MAX_SECRETS) {
          throw new HttpError(
            "too-many-secrets",
            `A scope can have at most ${MAX_SECRETS} secrets.`,
          );
        }
      }
      return one<{ name: string; updated_at: Date }>(
        tx,
        `INSERT INTO secrets (id, scope, owner_id, name, value_sealed, updated_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (scope, owner_id, name)
         DO UPDATE SET value_sealed = $5, updated_by = $6, updated_at = $7
         RETURNING name, updated_at`,
        [crypto.randomUUID(), scope, ownerId, name, sealed, actor.userId, at],
      );
    });
    await this.deps.audit.record({
      action: "secret.changed",
      actorUserId: actor.userId,
      subjectUserId: scope === "user" ? ownerId : null,
      ip: actor.ip,
      details: { scope, name },
    });
    return toInfo(row as { name: string; updated_at: Date });
  }

  /** Deletes a secret, or throws 404. */
  async remove(
    scope: SecretScope,
    ownerId: string,
    name: string,
    actor: { userId: string; ip: string },
  ): Promise<void> {
    const rows = await this.deps.db.query(
      "DELETE FROM secrets WHERE scope = $1 AND owner_id = $2 AND name = $3 RETURNING id",
      [scope, ownerId, name],
    );
    if (rows.length === 0) throw notFound();
    await this.deps.audit.record({
      action: "secret.removed",
      actorUserId: actor.userId,
      subjectUserId: scope === "user" ? ownerId : null,
      ip: actor.ip,
      details: { scope, name },
    });
  }

  /**
   * Answers `env.request` for a husk at spawn or wake. Only for a husk on
   * `hostId` that is not `deleted` or `failed`, in a thread that is not
   * deleted. A deleted thread's husk can run until the host deletes it. Gives the project's secrets
   * and the thread creator's personal secrets; the personal value wins.
   * Reserved names are skipped.
   */
  async envFor(hostId: string, huskId: string): Promise<EnvAnswer> {
    const husk = await one<{ project_id: string; creator_user_id: string }>(
      this.deps.db,
      `SELECT t.project_id, t.creator_user_id
       FROM husks h JOIN threads t ON t.id = h.thread_id
       WHERE h.id = $1 AND h.host_id = $2 AND h.state NOT IN ('deleted', 'failed')
         AND t.deleted_at IS NULL`,
      [huskId, hostId],
    );
    if (!husk) {
      return {
        ok: false,
        error: {
          code: "husk-not-found",
          message: "This host has no such husk.",
        },
      };
    }
    const rows = await this.deps.db.query<{
      scope: SecretScope;
      owner_id: string;
      name: string;
      value_sealed: string;
    }>(
      `SELECT scope, owner_id, name, value_sealed FROM secrets
       WHERE (scope = 'project' AND owner_id = $1) OR (scope = 'user' AND owner_id = $2)
       ORDER BY name, scope`,
      [husk.project_id, husk.creator_user_id],
    );
    const values = new Map<string, EnvEntry>();
    // Project rows sort before user rows, so a personal value replaces a
    // project value of the same name.
    for (const row of rows) {
      if (isReservedEnvName(row.name)) continue;
      values.set(row.name, {
        name: row.name,
        value: await this.deps.box.open(
          row.value_sealed,
          context(row.scope, row.owner_id, row.name),
        ),
      });
    }
    return { ok: true, entries: [...values.values()] };
  }
}

function checkName(name: string): void {
  if (!EnvNameSchema.safeParse(name).success) {
    throw new HttpError(
      "invalid-name",
      "A name starts with a letter or _, then has up to 127 letters, digits, or _.",
    );
  }
  if (isReservedEnvName(name)) {
    throw new HttpError(
      "reserved-name",
      `The name ${name} is reserved. Names cannot be HOME, PATH, USER, LOGNAME, or SHELL, or start with HD_, ANTHROPIC_, or CLAUDE_.`,
    );
  }
}
