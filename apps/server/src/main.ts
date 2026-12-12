#!/usr/bin/env bun
import { createApp } from "./app.ts";
import { AuditLog } from "./audit.ts";
import { hashPassword, passwordProblem } from "./auth/passwords.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { randomToken, SecretBox, sha256 } from "./crypto.ts";
import { connectPostgres, type Db, migrate } from "./db.ts";
import { RealGithubApp } from "./github.ts";
import { connectRedis } from "./kv.ts";
import { createLogger } from "./log.ts";
import { USERNAME } from "./routes/auth.ts";

// The `hd` command:
//   hd serve                    run the control plane
//   hd migrate                  apply database migrations
//   hd key create <path>        write a new credential key file
//   hd admin create <username>  make the first admin (password from stdin)
//   hd host add <hostId>        register a host and print its token one time

const USAGE = `Usage:
  hd serve
  hd migrate
  hd key create <path>
  hd admin create <username>   (reads the password from stdin)
  hd host add <hostId>`;

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new ConfigError(`${name} is not set.`);
  return value;
}

async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const db = connectPostgres(env("DATABASE_URL"));
  try {
    await migrate(db);
    return await fn(db);
  } finally {
    await db.close();
  }
}

async function readStdin(): Promise<string> {
  const text = await new Response(Bun.stdin.stream()).text();
  return text.replace(/\r?\n$/, "");
}

async function adminCreate(name: string | undefined): Promise<void> {
  const username = USERNAME.safeParse(name);
  if (!username.success) throw new ConfigError("Give a valid username.");
  const password = await readStdin();
  const problem = await passwordProblem(password);
  if (problem) throw new ConfigError(problem);
  await withDb(async (db) => {
    const admins = await db.query("SELECT 1 FROM users WHERE is_admin LIMIT 1");
    if (admins.length > 0) {
      throw new ConfigError(
        "An admin already exists. Use invites to add people.",
      );
    }
    const id = crypto.randomUUID();
    await db.query(
      "INSERT INTO users (id, username, display_name, password_hash, is_admin) VALUES ($1, $2, $2, $3, true)",
      [id, username.data, await hashPassword(password)],
    );
    await new AuditLog(db).record({
      action: "admin.created",
      subjectUserId: id,
    });
  });
  console.log(`Created admin ${username.data}. Log in to add a second factor.`);
}

async function hostAdd(hostId: string | undefined): Promise<void> {
  if (!hostId || !/^[A-Za-z0-9._-]{1,128}$/.test(hostId)) {
    throw new ConfigError("Give a host ID of letters, digits, ., _ or -.");
  }
  const token = `hdh_${randomToken(32)}`;
  await withDb(async (db) => {
    await db.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
      hostId,
      sha256(token),
    ]);
    await new AuditLog(db).record({
      action: "host.added",
      details: { hostId },
    });
  });
  console.log(
    `Host ${hostId} added. Give the host agent this token. It is shown only once:\n${token}`,
  );
}

async function serve(): Promise<void> {
  const config = await loadConfig();
  const log = createLogger();
  const db = connectPostgres(env("DATABASE_URL"));
  await migrate(db);
  const kv = connectRedis(env("REDIS_URL"));
  const box = await SecretBox.fromFile(env("CREDENTIAL_KEY_FILE"));
  const app = createApp({
    config,
    db,
    kv,
    log,
    box,
    github: config.github ? new RealGithubApp(config.github) : undefined,
  });
  app.services.turns.startSweeper();
  app.services.turns.husks.startSweeper();
  app.services.templates.startPolling(config.basePollIntervalMs);
  const web = Bun.serve({ ...config.webListen, ...app.web });
  const husk = Bun.serve({ ...config.huskListen, ...app.husk });
  log.info("listening", {
    web: `${web.hostname}:${web.port}`,
    husk: `${husk.hostname}:${husk.port}`,
  });
  const stop = async () => {
    app.close();
    web.stop();
    husk.stop();
    kv.close();
    await db.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function main(args: string[]): Promise<void> {
  const [command, sub, arg] = args;
  if (command === "serve") return serve();
  if (command === "migrate") return withDb(async () => {});
  if (command === "key" && sub === "create" && arg) {
    if (await Bun.file(arg).exists()) throw new ConfigError(`${arg} exists.`);
    await Bun.write(arg, SecretBox.newKeyFile(), { mode: 0o600 });
    return;
  }
  if (command === "admin" && sub === "create") return adminCreate(arg);
  if (command === "host" && sub === "add") return hostAdd(arg);
  console.error(USAGE);
  process.exit(2);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof ConfigError ? error.message : error);
    process.exit(1);
  });
}
