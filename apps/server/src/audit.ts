import type { Db } from "./db.ts";

/** What the audit log records. Details never hold secrets. */
export type AuditAction =
  | "login"
  | "login.failed"
  | "second-factor.added"
  | "second-factor.removed"
  | "second-factor.reset"
  | "recovery-codes.created"
  | "session.revoked"
  | "password.changed"
  | "credential.changed"
  | "credential.removed"
  | "secret.changed"
  | "secret.removed"
  | "github.connected"
  | "github.disconnected"
  | "invite.created"
  | "invite.deleted"
  | "invite.accepted"
  | "thread.member-added"
  | "thread.member-removed"
  | "admin.created"
  | "user.cap-changed"
  | "host.added";

export interface AuditEntry {
  action: AuditAction;
  actorUserId?: string | null;
  subjectUserId?: string | null;
  ip?: string;
  details?: Record<string, string | number | boolean | null>;
}

export class AuditLog {
  constructor(private readonly db: Db) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO audit_log (action, actor_user_id, subject_user_id, ip, details)
       VALUES ($1, $2, $3, $4, $5::text::jsonb)`,
      [
        entry.action,
        entry.actorUserId ?? null,
        entry.subjectUserId ?? null,
        entry.ip ?? "",
        JSON.stringify(entry.details ?? {}),
      ],
    );
  }
}
