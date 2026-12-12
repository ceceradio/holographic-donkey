import { SQL } from "bun";

/**
 * The Postgres access the server needs. Production uses `Bun.SQL`; tests use
 * PGlite, a real Postgres compiled to WebAssembly, so CI needs no database.
 */
export interface Db {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs SQL with several statements and no parameters, such as a migration. */
  exec(text: string): Promise<void>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type Row = Record<string, unknown>;

/** The first row, or undefined. */
export async function one<T = Row>(
  db: Db,
  text: string,
  params?: unknown[],
): Promise<T | undefined> {
  return (await db.query<T>(text, params))[0];
}

export function connectPostgres(url: string): Db {
  const sql = new SQL(url);
  const wrap = (runner: SQL, inTransaction: boolean): Db => ({
    query: async <T>(text: string, params: unknown[] = []) =>
      [...(await runner.unsafe(text, params as never[]))] as T[],
    exec: async (text) => {
      await runner.unsafe(text);
    },
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> =>
      inTransaction
        ? fn(wrap(runner, true))
        : ((await sql.begin((tx) => fn(wrap(tx, true)))) as T),
    close: async () => {
      await sql.close();
    },
  });
  return wrap(sql, false);
}

/**
 * A database for tests: PGlite by default, or with `HD_TEST_DATABASE_URL`
 * set, a new database on that Postgres server, dropped on close.
 */
export async function createTestDb(): Promise<Db> {
  const serverUrl = process.env.HD_TEST_DATABASE_URL;
  if (serverUrl) {
    const name = `hd_test_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = connectPostgres(serverUrl);
    await admin.exec(`CREATE DATABASE ${name}`);
    const url = new URL(serverUrl);
    url.pathname = `/${name}`;
    const db = connectPostgres(url.toString());
    await migrate(db);
    return {
      ...db,
      close: async () => {
        await db.close();
        await admin.exec(`DROP DATABASE ${name} WITH (FORCE)`);
        await admin.close();
      },
    };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();
  type Queryable = Pick<typeof pg, "query" | "exec">;
  const wrap = (runner: Queryable, inTransaction: boolean): Db => ({
    query: async <T>(text: string, params: unknown[] = []) =>
      (await runner.query<T>(text, params)).rows,
    exec: async (text) => {
      await runner.exec(text);
    },
    transaction: (fn) =>
      inTransaction
        ? fn(wrap(runner, true))
        : pg.transaction((tx) => fn(wrap(tx, true))),
    close: () => pg.close(),
  });
  const db = wrap(pg, false);
  await migrate(db);
  return db;
}

// Each migration runs once, in order. Never edit one that has shipped; add a
// new one instead.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id text PRIMARY KEY,
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    is_admin boolean NOT NULL DEFAULT false,
    totp_secret_sealed text,
    totp_last_step bigint,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE recovery_codes (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash text NOT NULL UNIQUE,
    used_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE passkeys (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id text NOT NULL UNIQUE,
    public_key text NOT NULL,
    counter bigint NOT NULL,
    transports jsonb NOT NULL DEFAULT '[]',
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
  );

  CREATE TABLE sessions (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    csrf_token text NOT NULL,
    stage text NOT NULL,
    reauth_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    user_agent text NOT NULL DEFAULT '',
    ip text NOT NULL DEFAULT ''
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  -- Single-use, short-lived values: WebAuthn challenges, pending TOTP
  -- secrets, and GitHub OAuth state. Bound to a session, or before login to
  -- the hash of the browser's CSRF cookie.
  CREATE TABLE auth_challenges (
    id text PRIMARY KEY,
    kind text NOT NULL,
    session_id text REFERENCES sessions(id) ON DELETE CASCADE,
    anon_hash text,
    lookup_hash text,
    data jsonb NOT NULL,
    expires_at timestamptz NOT NULL
  );

  CREATE TABLE invites (
    id text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE,
    created_by text NOT NULL REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    used_by text REFERENCES users(id)
  );

  CREATE TABLE audit_log (
    id serial PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT now(),
    action text NOT NULL,
    actor_user_id text,
    subject_user_id text,
    ip text NOT NULL DEFAULT '',
    details jsonb NOT NULL DEFAULT '{}'
  );

  CREATE TABLE github_connections (
    user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    github_user_id bigint NOT NULL,
    login text NOT NULL,
    access_token_sealed text NOT NULL,
    access_expires_at timestamptz,
    refresh_token_sealed text,
    refresh_expires_at timestamptz,
    connected_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE anthropic_credentials (
    user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL,
    value_sealed text NOT NULL,
    last4 text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE projects (
    id text PRIMARY KEY,
    owner_user_id text NOT NULL REFERENCES users(id),
    repo text NOT NULL,
    base_branch text NOT NULL,
    husk_size jsonb NOT NULL,
    github_identity text NOT NULL,
    installation_id bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );

  CREATE TABLE threads (
    id text PRIMARY KEY,
    project_id text NOT NULL REFERENCES projects(id),
    creator_user_id text NOT NULL REFERENCES users(id),
    title text NOT NULL,
    claude_session_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );

  CREATE TABLE thread_members (
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    added_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (thread_id, user_id)
  );

  CREATE TABLE hosts (
    id text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz,
    capacity jsonb
  );

  CREATE TABLE husks (
    id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    host_id text REFERENCES hosts(id),
    state text NOT NULL,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX husks_thread ON husks(thread_id);

  -- The turn ID is the message's idempotency key: one message, one turn.
  CREATE TABLE messages (
    turn_id text PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    sender_user_id text NOT NULL REFERENCES users(id),
    text text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE turns (
    id text PRIMARY KEY REFERENCES messages(turn_id) ON DELETE CASCADE,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    sender_user_id text NOT NULL REFERENCES users(id),
    husk_id text REFERENCES husks(id),
    status text NOT NULL,
    reason text,
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    started_at timestamptz,
    ended_at timestamptz
  );
  CREATE INDEX turns_thread ON turns(thread_id, queued_at);

  CREATE TABLE turn_events (
    seq bigserial PRIMARY KEY,
    thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id text NOT NULL,
    event jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX turn_events_thread ON turn_events(thread_id, seq);

  -- Claims follow TurnTokenClaimsSchema. The token itself is sealed so the
  -- control plane can hand it to the husk's apiKeyHelper while the turn runs,
  -- and is wiped when the turn ends.
  CREATE TABLE turn_tokens (
    token_hash text PRIMARY KEY,
    turn_id text NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
    thread_id text NOT NULL,
    sender_user_id text NOT NULL,
    expires_at timestamptz NOT NULL,
    token_sealed text,
    revoked_at timestamptz
  );

  CREATE TABLE usage (
    id serial PRIMARY KEY,
    turn_id text NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id),
    input_tokens bigint NOT NULL,
    output_tokens bigint NOT NULL,
    cache_creation_input_tokens bigint NOT NULL DEFAULT 0,
    cache_read_input_tokens bigint NOT NULL DEFAULT 0,
    model text,
    at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX usage_user ON usage(user_id);
  CREATE INDEX usage_turn ON usage(turn_id);
  `,
  // Secrets for husks (#80). A value is sealed with the context
  // secret:<scope>:<owner_id>:<name>. owner_id is a user ID or a project ID,
  // so the triggers delete a user's or a project's secrets with it.
  `
  CREATE TABLE secrets (
    id text PRIMARY KEY,
    scope text NOT NULL CHECK (scope IN ('user', 'project')),
    owner_id text NOT NULL,
    name text NOT NULL,
    value_sealed text NOT NULL,
    updated_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (scope, owner_id, name)
  );

  CREATE FUNCTION delete_user_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM secrets WHERE scope = 'user' AND owner_id = OLD.id;
    RETURN OLD;
  END $$;
  CREATE TRIGGER users_delete_secrets AFTER DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION delete_user_secrets();

  -- A project is deleted with deleted_at, or with DELETE.
  CREATE FUNCTION delete_project_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM secrets WHERE scope = 'project' AND owner_id = OLD.id;
    RETURN OLD;
  END $$;
  CREATE TRIGGER projects_delete_secrets AFTER DELETE ON projects
    FOR EACH ROW EXECUTE FUNCTION delete_project_secrets();
  CREATE TRIGGER projects_soft_delete_secrets AFTER UPDATE OF deleted_at ON projects
    FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL)
    EXECUTE FUNCTION delete_project_secrets();
  `,
  // Husk lifecycle (#115). The server always writes the two use times; the
  // defaults only fill rows from before this migration. backup_host_id is
  // the host that keeps the husk's backup, after a stop wrote one, until a
  // spawn restores it or a thread delete removes it. restored is null for a
  // husk that had nothing to restore, false when the agent lost its earlier
  // turns. waiting says why a queued turn has not started.
  `
  ALTER TABLE husks
    ADD COLUMN last_work_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN last_interaction_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN backup_host_id text REFERENCES hosts(id),
    ADD COLUMN restored boolean;
  ALTER TABLE users ADD COLUMN max_concurrent_turns int CHECK (max_concurrent_turns > 0);
  -- Why a queued turn waits: 'cap', 'room', or 'template'. #116 adds the
  -- same column, so IF NOT EXISTS keeps one.
  ALTER TABLE turns ADD COLUMN IF NOT EXISTS waiting text;
  CREATE INDEX turns_sender_active ON turns(sender_user_id) WHERE status IN ('queued', 'running');
  `,
  // Setup templates (#81 part E). One row per build of a project on a host.
  // `build_job_id` is the build-template job's ID, which the host agent puts
  // in token.request and env.request. A row is `gone` when the host deleted
  // its template. `head_*` on projects is the base branch's head commit as
  // the last poll saw it, with GitHub's ETag for that branch.
  `
  CREATE TABLE templates (
    id text PRIMARY KEY,
    project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    host_id text NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    base_commit text,
    name text,
    build_job_id text UNIQUE,
    state text NOT NULL CHECK (state IN ('building', 'ready', 'failed', 'gone')),
    reason text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- A build still running at this time fails (BUILD_TIMEOUT_MINUTES).
    expires_at timestamptz,
    built_at timestamptz
  );
  CREATE INDEX templates_project_host ON templates(project_id, host_id, created_at);
  -- One build per project per host at a time.
  CREATE UNIQUE INDEX templates_one_build ON templates(project_id, host_id)
    WHERE state = 'building';

  ALTER TABLE projects ADD COLUMN head_branch text;
  ALTER TABLE projects ADD COLUMN head_commit text;
  ALTER TABLE projects ADD COLUMN head_etag text;
  `,
  // Secrets for setup (#97). Each change to a project secret increments
  // projects.secrets_version. templates.secrets_version is the project's
  // version when the build started, or when it read the secrets with
  // env.request. A template with a lower version than its project is out of
  // date: a spawn never copies it.
  `
  ALTER TABLE projects ADD COLUMN secrets_version int NOT NULL DEFAULT 0;
  ALTER TABLE templates ADD COLUMN secrets_version int NOT NULL DEFAULT 0;
  `,
];

export async function migrate(db: Db): Promise<void> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const done = new Set(
    (
      await db.query<{ version: number }>(
        "SELECT version FROM schema_migrations",
      )
    ).map((row) => Number(row.version)),
  );
  for (const [index, migration] of MIGRATIONS.entries()) {
    const version = index + 1;
    if (done.has(version)) continue;
    await db.transaction(async (tx) => {
      await tx.exec(migration);
      await tx.query("INSERT INTO schema_migrations (version) VALUES ($1)", [
        version,
      ]);
    });
  }
}
