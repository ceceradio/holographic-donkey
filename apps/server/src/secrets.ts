import {
  type EnvAnswer,
  type EnvEntry,
  EnvNameSchema,
  EnvValueSchema,
  isReservedEnvName,
  RESERVED_ENV_NAME_PREFIXES,
  RESERVED_ENV_NAMES,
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

/**
 * A secret in a list. `reserved` is true for a name that became reserved
 * after the secret was stored (#119). Such a secret never goes to a husk.
 */
export interface SecretListItem extends SecretInfo {
  reserved: boolean;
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

  /** Names, update times, and reserved marks. Never values. */
  async list(scope: SecretScope, ownerId: string): Promise<SecretListItem[]> {
    const rows = await this.deps.db.query<{ name: string; updated_at: Date }>(
      "SELECT name, updated_at FROM secrets WHERE scope = $1 AND owner_id = $2 ORDER BY name",
      [scope, ownerId],
    );
    return rows.map((row) => ({
      ...toInfo(row),
      reserved: isReservedEnvName(row.name),
    }));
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
      await lockOwner(tx, scope, ownerId);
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
      if (scope === "project") await bumpVersion(tx, ownerId);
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
    await this.deps.db.transaction(async (tx) => {
      // The same lock order as put. A 404 rolls back the version change.
      await lockOwner(tx, scope, ownerId);
      if (scope === "project") await bumpVersion(tx, ownerId);
      const rows = await tx.query(
        "DELETE FROM secrets WHERE scope = $1 AND owner_id = $2 AND name = $3 RETURNING id",
        [scope, ownerId, name],
      );
      if (rows.length === 0) throw notFound();
    });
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
    const build = await one(
      this.deps.db,
      "SELECT 1 FROM templates WHERE build_job_id = $1",
      [huskId],
    );
    if (build) return this.envForBuild(hostId, huskId);
    const husk = await one<{ project_id: string; creator_user_id: string }>(
      this.deps.db,
      `SELECT t.project_id, t.creator_user_id
       FROM husks h JOIN threads t ON t.id = h.thread_id
       WHERE h.id = $1 AND h.host_id = $2 AND h.state NOT IN ('deleted', 'failed')
         AND t.deleted_at IS NULL`,
      [huskId, hostId],
    );
    if (!husk) return HUSK_NOT_FOUND;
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

  /**
   * Answers `env.request` with a build job's ID in `huskId`, by the rules of
   * `Templates.token`: only while the build runs and before its
   * `expires_at`, and only on the host that runs it. Gives the project's
   * secrets, never personal secrets, without reserved names. It saves the
   * project's secrets version on the template row in the same transaction.
   * One statement locks the template row (`FOR UPDATE`) and the project row
   * (`FOR SHARE`); it takes no advisory lock and no `secrets` row lock. A
   * secret change locks the project row with its version `UPDATE`. So a
   * change that started first makes this statement wait, and this read then
   * sees the new version and the new secrets. A change that starts later
   * waits until this transaction ends, and the template keeps the older
   * version, so it is out of date.
   */
  private async envForBuild(hostId: string, jobId: string): Promise<EnvAnswer> {
    return this.deps.db.transaction(async (tx) => {
      const build = await one<{
        id: string;
        project_id: string;
        secrets_version: number;
      }>(
        tx,
        `SELECT tp.id, tp.project_id, p.secrets_version
         FROM templates tp JOIN projects p ON p.id = tp.project_id
         WHERE tp.build_job_id = $1 AND tp.host_id = $2 AND tp.state = 'building'
           AND tp.expires_at > $3 AND p.deleted_at IS NULL
         FOR UPDATE OF tp FOR SHARE OF p`,
        [jobId, hostId, this.deps.now()],
      );
      if (!build) return HUSK_NOT_FOUND;
      const rows = await tx.query<{ name: string; value_sealed: string }>(
        `SELECT name, value_sealed FROM secrets
         WHERE scope = 'project' AND owner_id = $1 ORDER BY name`,
        [build.project_id],
      );
      const entries: EnvEntry[] = [];
      for (const row of rows) {
        if (isReservedEnvName(row.name)) continue;
        entries.push({
          name: row.name,
          value: await this.deps.box.open(
            row.value_sealed,
            context("project", build.project_id, row.name),
          ),
        });
      }
      await tx.query(
        "UPDATE templates SET secrets_version = $2 WHERE id = $1",
        [build.id, build.secrets_version],
      );
      return { ok: true, entries };
    });
  }
}

const HUSK_NOT_FOUND: EnvAnswer = {
  ok: false,
  error: { code: "husk-not-found", message: "This host has no such husk." },
};

/**
 * One writer at a time for each owner, so the limit holds. A change takes
 * its locks in this order: this lock, the project row (`bumpVersion`), then
 * the `secrets` row. Another order can deadlock with a concurrent change.
 */
async function lockOwner(
  tx: Db,
  scope: SecretScope,
  ownerId: string,
): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `secrets:${scope}:${ownerId}`,
  ]);
}

/** Makes the project's templates out of date. Call it in the change's transaction. */
async function bumpVersion(tx: Db, projectId: string): Promise<void> {
  await tx.query(
    "UPDATE projects SET secrets_version = secrets_version + 1 WHERE id = $1",
    [projectId],
  );
}

/** "a, b, or c" */
const orList = (items: readonly string[]) =>
  new Intl.ListFormat("en-US", { type: "disjunction" }).format(items);

const RESERVED_NAMES_RULE = `Names cannot be ${orList(RESERVED_ENV_NAMES)}, or start with ${orList(RESERVED_ENV_NAME_PREFIXES)}.`;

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
      `The name ${name} is reserved. ${RESERVED_NAMES_RULE}`,
    );
  }
}
