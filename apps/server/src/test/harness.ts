import {
  FakeAgentRunner,
  type FakeAgentRunnerOptions,
  FakeHostAgent,
  type FakeHostAgentOptions,
  type Frame,
  type Transport,
} from "@holographic-donkey/protocol";
import { generate } from "otplib";
import { type App, createApp } from "../app.ts";
import { hashPassword } from "../auth/passwords.ts";
import {
  type Config,
  DEFAULT_LIFECYCLE,
  type LifecycleSettings,
} from "../config.ts";
import { randomToken, SecretBox, sha256 } from "../crypto.ts";
import { createTestDb, type Db } from "../db.ts";
import type { GithubApp, ReachableRepo, UserTokens } from "../github.ts";
import { MemoryKv } from "../kv.ts";
import { createLogger } from "../log.ts";

export const WEB_ORIGIN = "https://hd.example.lan";
export const PASSWORD = "correct horse battery staple 42";

/** The base branch head of a repo that FakeGithub has no head for. */
export const DEFAULT_HEAD = "a".repeat(40);

/** A GitHub App in memory. Tokens look like GitHub's, so the log test can look for them. */
export class FakeGithub implements GithubApp {
  readonly botLogin = "hd-test[bot]";
  readonly installUrl = "https://github.test/apps/hd-test/installations/new";
  /** Repos each GitHub login can reach. */
  readonly reach = new Map<string, ReachableRepo[]>();
  /** Every installation token minted. */
  readonly minted: {
    installationId: number;
    repo: string;
    permission: string;
  }[] = [];
  private readonly tokens = new Map<string, string>();

  authorizeUrl(state: string): string {
    return `https://github.test/login/oauth/authorize?client_id=x&state=${state}`;
  }

  /** The code is `<login>-<anything without a hyphen>`. */
  async exchangeCode(code: string): Promise<UserTokens> {
    const login = code.slice(0, code.lastIndexOf("-"));
    const accessToken = `ghu_${crypto.randomUUID().replaceAll("-", "")}`;
    this.tokens.set(accessToken, login);
    return {
      accessToken,
      accessExpiresAt: null,
      refreshToken: null,
      refreshExpiresAt: null,
    };
  }

  async refresh(): Promise<UserTokens> {
    throw new Error("not used");
  }

  async user(accessToken: string) {
    const login = this.tokens.get(accessToken);
    if (!login) throw new Error("bad token");
    return { id: login.length * 1000 + 7, login };
  }

  async repos(accessToken: string) {
    return this.reach.get(this.tokens.get(accessToken) ?? "") ?? [];
  }

  /** Every scoped user token made, with the user token it came from. */
  readonly scoped: {
    from: string;
    token: string;
    repo: string;
    permission: string;
  }[] = [];

  async scopeUserToken(
    accessToken: string,
    repo: string,
    permission: "read" | "write",
  ) {
    if (!this.tokens.has(accessToken)) throw new Error("bad token");
    const token = `ghu_${crypto.randomUUID().replaceAll("-", "")}`;
    this.scoped.push({ from: accessToken, token, repo, permission });
    return { token, expiresAt: new Date(Date.now() + 3_600_000) };
  }

  /** Each repo's base branch head. Default: `DEFAULT_HEAD`. */
  readonly heads = new Map<string, string>();
  /** Every branchHead call, with the ETag it sent. */
  readonly headCalls: { repo: string; branch: string; etag?: string }[] = [];

  async branchHead(
    _installationId: number,
    repo: string,
    branch: string,
    etag?: string,
  ) {
    this.headCalls.push({ repo, branch, etag });
    const commit = this.heads.get(repo) ?? DEFAULT_HEAD;
    const current = `"${commit}"`;
    return etag === current
      ? ("not-modified" as const)
      : { commit, etag: current };
  }

  async installationToken(
    installationId: number,
    repo: string,
    permission: "read" | "write",
  ) {
    this.minted.push({ installationId, repo, permission });
    return {
      token: `ghs_${crypto.randomUUID().replaceAll("-", "")}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    };
  }
}

/** A stub of Anthropic's Messages API for the model proxy. */
export class FakeAnthropic {
  /** Each call's credential header, as the proxy forwarded it. */
  readonly calls: { apiKey: string | null; authorization: string | null }[] =
    [];
  /** The next answers: `ok` streams one message with usage; `reject` is a 401. */
  answer: "ok" | "reject" = "ok";

  readonly fetch = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const headers = new Headers(init?.headers);
    this.calls.push({
      apiKey: headers.get("x-api-key"),
      authorization: headers.get("authorization"),
    });
    if (this.answer === "reject") {
      return Response.json(
        {
          type: "error",
          error: { type: "authentication_error", message: "invalid x-api-key" },
        },
        { status: 401 },
      );
    }
    const events = [
      {
        type: "message_start",
        message: {
          model: "claude-test",
          usage: {
            input_tokens: 7,
            output_tokens: 1,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 2,
          },
        },
      },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 11 },
      },
      { type: "message_stop" },
    ];
    const body = events
      .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join("");
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

export interface Harness {
  app: App;
  db: Db;
  clock: { t: number };
  /** Every log line the server wrote. */
  lines: string[];
  /** Every key and value the server wrote to Redis. */
  kvWrites: string[];
  github: FakeGithub;
  anthropic: FakeAnthropic;
  base: string;
  huskBase: string;
  advance(ms: number): void;
  close(): Promise<void>;
}

export async function startServer(
  options: {
    jobTimeoutMs?: number;
    webDistDir?: string;
    lifecycle?: Partial<LifecycleSettings>;
  } = {},
): Promise<Harness> {
  const clock = { t: Date.parse("2026-12-10T12:00:00Z") };
  const now = () => new Date(clock.t);
  const lines: string[] = [];
  const db = await createTestDb();
  const kv = new MemoryKv();
  kv.now = () => clock.t;
  const kvWrites: string[] = [];
  const set = kv.set.bind(kv);
  const hset = kv.hset.bind(kv);
  kv.set = (key, value, ttl) => {
    kvWrites.push(key, value);
    return set(key, value, ttl);
  };
  kv.hset = (key, field, value) => {
    kvWrites.push(key, field, value);
    return hset(key, field, value);
  };
  const config: Config = {
    webOrigin: WEB_ORIGIN,
    portalDomain: "husks.example-portals.lan",
    webListen: { hostname: "127.0.0.1", port: 0 },
    huskListen: { hostname: "127.0.0.1", port: 0 },
    trustProxy: false,
    huskTemplate: "husk-template",
    lifecycle: { ...DEFAULT_LIFECYCLE, ...options.lifecycle },
    basePollIntervalMs: 300_000,
    buildTimeoutMs: 3_600_000,
    webDistDir: options.webDistDir,
  };
  const github = new FakeGithub();
  const anthropic = new FakeAnthropic();
  const app = createApp({
    config,
    db,
    kv,
    log: createLogger((line) => lines.push(line)),
    box: await SecretBox.fromKey(crypto.getRandomValues(new Uint8Array(32))),
    github,
    now,
    heartbeatIntervalMs: 3_600_000,
    jobTimeoutMs: options.jobTimeoutMs,
    anthropic: { upstream: "https://anthropic.test", fetch: anthropic.fetch },
  });
  const web = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.web });
  const husk = Bun.serve({ hostname: "127.0.0.1", port: 0, ...app.husk });
  return {
    app,
    db,
    clock,
    lines,
    kvWrites,
    github,
    anthropic,
    base: `http://127.0.0.1:${web.port}`,
    huskBase: `http://127.0.0.1:${husk.port}`,
    advance: (ms) => {
      clock.t += ms;
    },
    async close() {
      app.close();
      web.stop(true);
      husk.stop(true);
      await db.close();
    },
  };
}

export interface Reply {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test responses are read loosely
  body: any;
  headers: Headers;
}

/** A browser: keeps cookies and the CSRF token, and sends the web UI's Origin. */
export class Client {
  readonly cookies = new Map<string, string>();
  csrf?: string;
  /** Every Set-Cookie header received. */
  readonly setCookies: string[] = [];

  constructor(private readonly h: Harness) {}

  async req(
    method: string,
    path: string,
    payload?: unknown,
    options: {
      origin?: string | null;
      csrf?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Reply> {
    const headers: Record<string, string> = { ...options.headers };
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookie) headers.cookie = cookie;
    if (method !== "GET") {
      const origin = options.origin === undefined ? WEB_ORIGIN : options.origin;
      if (origin !== null) headers.origin = origin;
      const csrf = options.csrf === undefined ? this.csrf : options.csrf;
      if (csrf) headers["x-csrf-token"] = csrf;
    }
    if (payload !== undefined) headers["content-type"] ??= "application/json";
    const response = await fetch(`${this.h.base}${path}`, {
      method,
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      redirect: "manual",
    });
    for (const set of response.headers.getSetCookie()) {
      this.setCookies.push(set);
      const [pair] = set.split(";");
      const at = (pair as string).indexOf("=");
      const name = (pair as string).slice(0, at);
      const value = (pair as string).slice(at + 1);
      if (/Max-Age=0/.test(set)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {}
    const reply: Reply = {
      status: response.status,
      body,
      headers: response.headers,
    };
    if (reply.body?.csrfToken && typeof reply.body.csrfToken === "string") {
      this.csrf = reply.body.csrfToken;
    }
    return reply;
  }

  get session(): string | undefined {
    return this.cookies.get("__Host-hd_session");
  }
}

export async function createUser(
  h: Harness,
  username: string,
  options: { admin?: boolean } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await h.db.query(
    "INSERT INTO users (id, username, display_name, password_hash, is_admin) VALUES ($1, $2, $3, $4, $5)",
    [
      id,
      username,
      username.toUpperCase(),
      await hashPassword(PASSWORD),
      options.admin ?? false,
    ],
  );
  return id;
}

/** The TOTP code at the harness clock's time. */
export function totp(h: Harness, secret: string): Promise<string> {
  return generate({ secret, epoch: Math.floor(h.clock.t / 1000) });
}

export interface ActiveUser {
  id: string;
  client: Client;
  totpSecret: string;
  recoveryCodes: string[];
}

/** Makes a user, logs them in, and enrolls TOTP, leaving an active session. */
export async function activeUser(
  h: Harness,
  username: string,
  options: { admin?: boolean } = {},
): Promise<ActiveUser> {
  const id = await createUser(h, username, options);
  const client = new Client(h);
  await client.req("GET", "/api/auth/csrf");
  const login = await client.req("POST", "/api/auth/login", {
    username,
    password: PASSWORD,
  });
  if (login.body.stage !== "enroll")
    throw new Error(JSON.stringify(login.body));
  const setup = await client.req("POST", "/api/me/totp/setup", {});
  const confirm = await client.req("POST", "/api/me/totp/confirm", {
    code: await totp(h, setup.body.secret),
  });
  if (confirm.body.stage !== "active")
    throw new Error(JSON.stringify(confirm.body));
  return {
    id,
    client,
    totpSecret: setup.body.secret,
    recoveryCodes: confirm.body.recoveryCodes,
  };
}

/** Moves the clock to the next TOTP step and reauthenticates with a code. */
export async function reauth(h: Harness, user: ActiveUser): Promise<void> {
  h.advance(30_000);
  const reply = await user.client.req("POST", "/api/auth/reauth", {
    totpCode: await totp(h, user.totpSecret),
  });
  if (reply.status !== 200) throw new Error(JSON.stringify(reply.body));
}

/** Registers a host and returns its token, as `hd host add` does. */
export async function addHost(h: Harness, hostId: string): Promise<string> {
  const token = `hdh_${randomToken(32)}`;
  await h.db.query("INSERT INTO hosts (id, token_hash) VALUES ($1, $2)", [
    hostId,
    sha256(token),
  ]);
  return token;
}

/** A real WebSocket to the husk listener, as a protocol Transport. */
export async function hostSocket(
  h: Harness,
  token: string,
): Promise<Transport> {
  const ws = new WebSocket(
    `${h.huskBase.replace("http", "ws")}/hosts/connect`,
    {
      headers: { authorization: `Bearer ${token}` },
    } as never,
  );
  ws.binaryType = "arraybuffer";
  const transport: Transport & { closed: boolean } = {
    closed: false,
    send(frame: Frame) {
      if (!this.closed) ws.send(frame);
    },
    close() {
      ws.close();
    },
  };
  ws.onmessage = (event) => {
    const data = event.data;
    transport.onFrame?.(
      typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer),
    );
  };
  ws.onclose = () => {
    if (transport.closed) return;
    transport.closed = true;
    transport.onClose?.();
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("host socket failed"));
  });
  return transport;
}

/**
 * A FakeHostAgent connected over a real WebSocket, serving each husk's
 * `agent-events` channels with one FakeAgentRunner per husk.
 */
export async function connectHost(
  h: Harness,
  hostId: string,
  options: {
    runner?: FakeAgentRunnerOptions;
    host?: Partial<FakeHostAgentOptions>;
  } = {},
) {
  const token = await addHost(h, hostId);
  const runners = new Map<string, FakeAgentRunner>();
  const runnerFor = (huskId: string) => {
    let runner = runners.get(huskId);
    if (!runner) {
      runner = new FakeAgentRunner(options.runner);
      runners.set(huskId, runner);
    }
    return runner;
  };
  const agent = new FakeHostAgent({
    hostId,
    onStream: (open, channel) => {
      if (open.kind === "agent-events") runnerFor(open.huskId).attach(channel);
      else channel.close("not supported");
    },
    ...options.host,
  });
  const connect = async () => agent.connect(await hostSocket(h, token));
  const reply = await connect();
  return { agent, token, runners, runnerFor, reply, connect };
}

/**
 * Gives a project a ready template on a host, as a finished build would, so
 * a spawn does not wait for a build.
 */
export async function readyTemplate(
  h: Harness,
  projectId: string,
  hostId: string,
  name = `tpl-${projectId}`,
): Promise<string> {
  const id = crypto.randomUUID();
  await h.db.query(
    `INSERT INTO templates (id, project_id, host_id, base_commit, name, build_job_id, state, built_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'ready', $7)`,
    [
      id,
      projectId,
      hostId,
      DEFAULT_HEAD,
      name,
      `build:${id}`,
      new Date(h.clock.t),
    ],
  );
  return id;
}

/** Waits for `check` to be true, polling the event loop. */
export async function until(
  check: () => boolean | Promise<boolean>,
  ms = 3000,
) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}
