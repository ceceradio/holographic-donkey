import { randomToken, sha256 } from "../crypto.ts";
import { type Db, one } from "../db.ts";

// Server-side sessions. The browser holds the session ID in the
// `__Host-hd_session` cookie; Postgres holds only its SHA-256 hash. A
// session's stage says how far login got (see API.md).

export type Stage = "second-factor" | "enroll" | "active";

export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000;
export const REAUTH_MS = 10 * 60 * 1000;
/** last_used_at is written at most this often. */
const TOUCH_MS = 60 * 1000;

export interface User {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
}

export interface Session {
  /** The public handle, not the secret session ID. */
  id: string;
  userId: string;
  stage: Stage;
  csrfToken: string;
  reauthUntil: Date | null;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  userAgent: string;
  ip: string;
}

export interface ClientInfo {
  userAgent: string;
  ip: string;
}

interface SessionRow {
  id: string;
  user_id: string;
  stage: Stage;
  csrf_token: string;
  reauth_until: Date | null;
  created_at: Date;
  last_used_at: Date;
  expires_at: Date;
  user_agent: string;
  ip: string;
}

const toSession = (row: SessionRow): Session => ({
  id: row.id,
  userId: row.user_id,
  stage: row.stage,
  csrfToken: row.csrf_token,
  reauthUntil: row.reauth_until ? new Date(row.reauth_until) : null,
  createdAt: new Date(row.created_at),
  lastUsedAt: new Date(row.last_used_at),
  expiresAt: new Date(row.expires_at),
  userAgent: row.user_agent,
  ip: row.ip,
});

export const toUser = (row: Record<string, unknown>): User => ({
  id: row.id as string,
  username: row.username as string,
  displayName: row.display_name as string,
  isAdmin: row.is_admin as boolean,
});

export class Sessions {
  /** Called with the handles of revoked sessions, to close their WebSockets. */
  onRevoke?: (sessionIds: string[]) => void;

  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Makes a session. `reauth` marks it as recently authenticated. */
  async create(
    userId: string,
    stage: Stage,
    client: ClientInfo,
    reauth: boolean,
  ): Promise<{ token: string; session: Session }> {
    const token = randomToken(32);
    const now = this.now();
    const row = await one<SessionRow>(
      this.db,
      `INSERT INTO sessions (id, user_id, token_hash, csrf_token, stage, reauth_until,
         created_at, last_used_at, expires_at, user_agent, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10) RETURNING *`,
      [
        crypto.randomUUID(),
        userId,
        sha256(token),
        randomToken(32),
        stage,
        reauth ? new Date(now.getTime() + REAUTH_MS) : null,
        now,
        new Date(now.getTime() + SESSION_MAX_MS),
        client.userAgent.slice(0, 300),
        client.ip,
      ],
    );
    return { token, session: toSession(row as SessionRow) };
  }

  /** Finds the live session for a cookie value, and marks it used. */
  async resolve(
    token: string | undefined,
  ): Promise<{ session: Session; user: User } | undefined> {
    if (!token) return undefined;
    const row = await one<SessionRow & Record<string, unknown>>(
      this.db,
      `SELECT s.*, u.username, u.display_name, u.is_admin
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL`,
      [sha256(token)],
    );
    if (!row) return undefined;
    const session = toSession(row);
    const now = this.now().getTime();
    if (
      now >= session.expiresAt.getTime() ||
      now >= session.lastUsedAt.getTime() + SESSION_IDLE_MS
    ) {
      return undefined;
    }
    if (now - session.lastUsedAt.getTime() > TOUCH_MS) {
      await this.db.query(
        "UPDATE sessions SET last_used_at = $2 WHERE id = $1",
        [session.id, new Date(now)],
      );
    }
    return {
      session,
      user: toUser({ ...row, id: row.user_id }),
    };
  }

  /** Replaces a session with a new session ID, as each login step does. */
  async rotate(
    session: Session,
    stage: Stage,
    client: ClientInfo,
    reauth: boolean,
  ): Promise<{ token: string; session: Session }> {
    await this.revoke([session.id]);
    return this.create(session.userId, stage, client, reauth);
  }

  async markReauth(sessionId: string): Promise<Date> {
    const until = new Date(this.now().getTime() + REAUTH_MS);
    await this.db.query("UPDATE sessions SET reauth_until = $2 WHERE id = $1", [
      sessionId,
      until,
    ]);
    return until;
  }

  hasRecentAuth(session: Session): boolean {
    return (
      session.reauthUntil !== null &&
      session.reauthUntil.getTime() > this.now().getTime()
    );
  }

  async revoke(sessionIds: string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await this.db.query(
      "UPDATE sessions SET revoked_at = $2 WHERE id = ANY($1) AND revoked_at IS NULL",
      [sessionIds, this.now()],
    );
    this.onRevoke?.(sessionIds);
  }

  /** Revokes every session of a user, except `keepId`. */
  async revokeAll(userId: string, keepId?: string): Promise<void> {
    const rows = await this.db.query<{ id: string }>(
      "SELECT id FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND id <> $2",
      [userId, keepId ?? ""],
    );
    await this.revoke(rows.map((row) => row.id));
  }

  /** A user's live sessions, newest first. */
  async list(userId: string): Promise<Session[]> {
    const now = this.now();
    const rows = await this.db.query<SessionRow>(
      `SELECT * FROM sessions WHERE user_id = $1 AND revoked_at IS NULL
         AND expires_at > $2 AND last_used_at > $3
       ORDER BY created_at DESC`,
      [userId, now, new Date(now.getTime() - SESSION_IDLE_MS)],
    );
    return rows.map(toSession);
  }
}
