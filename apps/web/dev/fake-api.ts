import {
  type AgentEvent,
  type Effort,
  EffortSchema,
  EnvNameSchema,
  EnvValueSchema,
  HUSK_DELETED_REASON,
  isReservedEnvName,
  type ModelChoice,
  ModelChoiceSchema,
  recordedAgentEvents,
  type ServicesReport,
  servicesReportExamples,
  streamJsonExamples,
} from "@holographic-donkey/protocol";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import {
  MAX_PORT,
  MAX_PORTALS,
  MIN_PORT,
  type ServicesView,
} from "../src/api.ts";
import {
  createFakeTerminals,
  parseTerminalSize,
  type TerminalSize,
} from "./fake-terminal.ts";

// An in-memory fake of the browser API spec on #24
// (https://github.com/albany-raccoon-collective/holographic-donkey/issues/24#issuecomment-7574320717),
// for the dev server and the web UI tests. It checks what the real server
// checks at the edge: Origin, the CSRF header, JSON bodies, session stages,
// membership, and recent authentication. It is not secure and not for
// production: passwords are plain text and passkey responses are not
// verified.
//
// Seed accounts, all with the password FAKE_PASSWORD:
// - alice: admin, TOTP and a passkey, GitHub and an Anthropic credential,
//   and a project with the secret NPM_TOKEN and the reserved secret PS1, stored
//   before PS1 became reserved.
// - bob: TOTP and an Anthropic credential, no GitHub.
// - carol: no second factor, so login goes to stage `enroll`.
// Every 6-digit TOTP code except 000000 is valid, one time per 30 seconds.

export const FAKE_PASSWORD = "periwinkle-notes-2026";

/** The headers the spec puts on every response. */
export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

type Stage = "second-factor" | "enroll" | "active";
type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
};
type FakePasskey = {
  id: string;
  credentialId: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
};
type FakeUser = {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  password: string;
  totp: boolean;
  pendingTotpSecret: string | null;
  lastTotp: { code: string; window: number } | null;
  passkeys: FakePasskey[];
  recoveryCodes: string[];
  maxConcurrentTurns: number | null;
  createdAt: string;
};
type FakeSession = {
  sid: string;
  id: string;
  userId: string;
  stage: Stage;
  csrfToken: string;
  createdAt: number;
  lastUsedAt: number;
  userAgent: string;
  ip: string;
  reauthUntil: number;
  githubState: string | null;
};
type FakeTurn = {
  id: string;
  threadId: string;
  senderUserId: string;
  text: string;
  model: ModelChoice | null;
  effort: Effort | null;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  reason: string | null;
  waiting: "cap" | "room" | "template" | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  usage: Usage;
};
type FakeHusk = {
  state: string;
  /** Milliseconds, as `Date.now()`. */
  lastUsedAt: number;
  restored: boolean | null;
};
type FakeThread = {
  id: string;
  projectId: string;
  title: string;
  creatorUserId: string;
  memberIds: string[];
  husk: FakeHusk | null;
  activeTurnId: string | null;
  createdAt: string;
  updatedAt: string;
  events: { seq: number; event: AgentEvent }[];
  /** The husk's latest services report (#79 D8). Absent means none yet. */
  services?: ServicesView | null;
  /** Set while a failed restore blocks the thread (#132). */
  restoreFailed?: { message: string; at: string } | null;
  /** Lines the server posted in the thread, oldest first. */
  notices?: { message: string; kind?: string | null; at: string }[];
  /** True: the next Start fresh fails as if the backup's host is offline. */
  backupHostOffline?: boolean;
};
type FakeProject = {
  id: string;
  repo: string;
  baseBranch: string;
  huskSize: { cpus: number; memoryMiB: number; diskGiB: number };
  githubIdentity: "creator" | "bot";
  nestedIncus: boolean;
  ownerUserId: string;
  createdAt: string;
  template: {
    state: "building" | "ready" | "failed";
    commit: string | null;
    builtAt: string | null;
    reason: string | null;
  } | null;
};
/**
 * A port that a member registered as a portal (#78 D7), or that a service
 * registered with its title (#161). `createdBy` is null for a service.
 */
type FakePortal = {
  port: number;
  title: string | null;
  createdBy: string | null;
  createdAt: string;
};
/** The fake keeps the value, as the server keeps it sealed, but never sends it. */
type FakeSecret = { value: string; updatedAt: string };
type FakeInvite = {
  id: string;
  token: string;
  createdAt: string;
  expiresAt: number;
  usedAt: string | null;
  usedByUserId: string | null;
};
export type StreamData = {
  threadId: string;
  userId: string;
  sid: string;
  afterSeq: number;
  /** Set for a terminal socket, which is not a thread stream. */
  terminal: TerminalSize | null;
};
type Body = Record<string, unknown>;
type Ctx = {
  request: Request;
  url: URL;
  params: string[];
  body: Body;
  session: FakeSession | null;
  me: () => { session: FakeSession; user: FakeUser };
};
type Access = "none" | "optional" | "any" | Stage[];
type Route = {
  method: string;
  pattern: RegExp;
  access: Access;
  admin: boolean;
  reauth: boolean | ((c: Ctx) => boolean);
  run: (c: Ctx) => Response;
};

const DAY = 24 * 60 * 60 * 1000;
/** The server's `failed` reason for a turn on a blocked thread (#132). */
const restoreFailedReason = (message: string) =>
  `The husk could not restore the thread's saved work (${message}). A thread member can choose Start fresh to continue without it.`;
/** The most secrets in one scope (#80 D7). */
const MAX_SECRETS = 100;
/** The key of a secrets scope in the fake's store. */
const secretScope = (scope: "user" | "project", ownerId: string) =>
  `${scope}:${ownerId}`;
const REAUTH_MS = 10 * 60 * 1000;
// The server's default lifecycle settings (apps/server/README.md).
const STOP_AFTER_MS = 60 * 60 * 1000;
const DELETE_AFTER_MS = 7 * DAY;
const DEFAULT_MAX_CONCURRENT_TURNS = 2;
/** The server's `PORTAL_DOMAIN`: `local` for mDNS names. */
const PORTAL_DOMAIN = "local";
/** How long a fake template build takes. */
const BUILD_MS = 20_000;
const COMMON_PASSWORDS = new Set([
  "password1234",
  "123456789012",
  "qwertyuiopas",
  "iloveyou1234",
  "correct horse battery staple",
]);
/**
 * `id` is GitHub's numeric repo ID, which the server keeps and never sends.
 * `alice-kim/notebook` is `alice-kim/notes` under a new name, to try a
 * re-point (#208).
 */
const REPOS = [
  {
    id: 1,
    repo: "ceceradio/holographic-donkey",
    private: false,
    defaultBranch: "main",
  },
  { id: 2, repo: "alice-kim/notes", private: true, defaultBranch: "trunk" },
  { id: 2, repo: "alice-kim/notebook", private: true, defaultBranch: "trunk" },
];
const NOT_REACHABLE =
  "Your GitHub connection cannot reach this repo through the app.";
/** The reachable repo with this name, which GitHub compares without case. */
const findRepo = (name: string | null | undefined) =>
  REPOS.find((r) => r.repo.toLowerCase() === name?.toLowerCase());

/** A service portal title near the protocol's 200-character limit. */
const LONG_PORTAL_TITLE =
  "Storybook <design-system> for every component in each theme, size, and state, with the accessibility checks and the visual diffs from the last run on main_branch_of_the_repository_before_release";
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const servicesView = (report: ServicesReport): ServicesView => ({
  ...report,
  updatedAt: iso(Date.now() - 60 * 1000),
});
const randomHex = (length: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length / 2)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const randomToken = (bytes = 32) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString(
    "base64url",
  );
const noUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
});

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const all = new Headers(headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    all.set(name, value);
  }
  all.set("Cache-Control", "no-store");
  if (status === 204) return new Response(null, { status, headers: all });
  all.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status, headers: all });
}

function fail(
  status: number,
  code: string,
  message: string,
  extra: Body = {},
  headers: Record<string, string> = {},
) {
  return json(status, { error: { code, message, ...extra } }, headers);
}

function cookie(name: string, value: string, maxAge?: number) {
  const age = maxAge === undefined ? "" : `; Max-Age=${maxAge}`;
  return `${name}=${value}; Secure; HttpOnly; SameSite=Lax; Path=/${age}`;
}

function readCookies(request: Request): Map<string, string> {
  const jar = new Map<string, string>();
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) jar.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return jar;
}

function str(body: Body, key: string): string | null {
  const value = body[key];
  return typeof value === "string" ? value : null;
}

/**
 * `webOrigin` is the spec's `WEB_ORIGIN`: the only `Origin` that requests
 * which change data, and the stream WebSocket, may have. With
 * `githubApp: false`, the fake acts as a server with no GitHub App.
 * `autoUpdate` is the state that `GET /api/admin/auto-update` gives (#67).
 */
export function createFakeApi({
  webOrigin,
  githubApp = true,
  autoUpdate = "failed",
}: {
  webOrigin: string;
  githubApp?: boolean;
  autoUpdate?: "failed" | "on" | "unknown";
}) {
  const users = new Map<string, FakeUser>();
  const sessions = new Map<string, FakeSession>();
  const preLoginCsrf = new Set<string>();
  const invites = new Map<string, FakeInvite>();
  const github = new Map<string, { login: string; connectedAt: string }>();
  const credentials = new Map<
    string,
    { kind: "api-key" | "subscription"; last4: string; updatedAt: string }
  >();
  /** Each user's default model. A user who is not here has null. */
  const defaultModels = new Map<string, ModelChoice | null>([
    ["user-alice", "sonnet"],
  ]);
  /**
   * The system/init model of each user's latest turn with Claude Code's
   * default (#386). A user who is not here has null.
   */
  const observedDefaultModels = new Map<string, string>([
    ["user-bob", streamJsonExamples.systemInit.model],
  ]);
  /** Each user's default effort. A user who is not here has null. */
  const defaultEfforts = new Map<string, Effort | null>([
    ["user-alice", "high"],
  ]);
  const projects = new Map<string, FakeProject>();
  const secrets = new Map<string, Map<string, FakeSecret>>();
  const threads = new Map<string, FakeThread>();
  /** The portals of each thread, by thread ID. */
  const portals = new Map<string, FakePortal[]>();
  const turns = new Map<string, FakeTurn>();
  const failures = new Map<string, { count: number; until: number }>();
  const sockets = new Set<ServerWebSocket<StreamData>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Projects with a ready template, which a new husk can copy. */
  const readyTemplates = new Set<string>(["proj-1"]);
  // Above the seed IDs, such as thread-8, so a new ID never matches one.
  let nextId = 100;
  const newId = (prefix: string) => `${prefix}-${nextId++}`;

  // Seed data.
  const created = iso(Date.now() - 20 * DAY);
  const addUser = (
    id: string,
    username: string,
    displayName: string,
    rest: Partial<FakeUser> = {},
  ) =>
    users.set(id, {
      id,
      username,
      displayName,
      isAdmin: false,
      password: FAKE_PASSWORD,
      totp: false,
      pendingTotpSecret: null,
      lastTotp: null,
      passkeys: [],
      recoveryCodes: [],
      maxConcurrentTurns: null,
      createdAt: created,
      ...rest,
    });
  addUser("user-alice", "alice", "Alice Kim", {
    isAdmin: true,
    totp: true,
    passkeys: [
      {
        id: "pk-1",
        credentialId: "seed-credential",
        name: "MacBook Touch ID",
        createdAt: created,
        lastUsedAt: iso(Date.now() - DAY),
      },
    ],
    recoveryCodes: Array.from({ length: 8 }, () => recoveryCode()),
  });
  addUser("user-bob", "bob", "Bob Ortiz", {
    totp: true,
    maxConcurrentTurns: 1,
    recoveryCodes: Array.from({ length: 10 }, () => recoveryCode()),
  });
  addUser("user-carol", "carol", "Carol Diaz");
  github.set("user-alice", { login: "alice-kim", connectedAt: created });
  credentials.set("user-alice", {
    kind: "api-key",
    last4: "x9Qa",
    updatedAt: created,
  });
  credentials.set("user-bob", {
    kind: "subscription",
    last4: "7Kf2",
    updatedAt: created,
  });
  projects.set("proj-1", {
    id: "proj-1",
    repo: "ceceradio/holographic-donkey",
    baseBranch: "main",
    huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
    githubIdentity: "creator",
    nestedIncus: false,
    ownerUserId: "user-alice",
    createdAt: created,
    template: {
      state: "ready",
      commit: "65845ee0c1b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6",
      builtAt: iso(Date.now() - 2 * 60 * 60 * 1000),
      reason: null,
    },
  });
  projects.set("proj-2", {
    id: "proj-2",
    repo: "alice-kim/notes",
    baseBranch: "trunk",
    huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
    githubIdentity: "creator",
    nestedIncus: false,
    ownerUserId: "user-alice",
    createdAt: created,
    template: {
      state: "failed",
      commit: "9f3c2a1b7e6d5c4b3a291807f6e5d4c3b2a19087",
      builtAt: iso(Date.now() - 3 * 60 * 60 * 1000),
      reason:
        ".agents/setup exited with code 1: npm error 404 Not Found - GET https://registry.npmjs.org/@alice-kim%2fprivate-theme",
    },
  });
  secrets.set(
    secretScope("project", "proj-1"),
    new Map([
      ["NPM_TOKEN", { value: "npm-token-not-real", updatedAt: created }],
      ["PS1", { value: "ps1-not-real", updatedAt: created }],
    ]),
  );
  const recordedUsage = (usage: Record<string, unknown>): Usage => {
    const count = (key: string) =>
      typeof usage[key] === "number" ? usage[key] : 0;
    return {
      inputTokens: count("input_tokens"),
      outputTokens: count("output_tokens"),
      cacheCreationInputTokens: count("cache_creation_input_tokens"),
      cacheReadInputTokens: count("cache_read_input_tokens"),
    };
  };
  const success = recordedUsage(streamJsonExamples.resultSuccess.usage);
  const seedTurn = (
    id: string,
    senderUserId: string,
    text: string,
    status: FakeTurn["status"],
    usage: Usage,
    {
      reason = null,
      threadId = "thread-1",
      at = Date.now() - DAY,
      waiting = null,
      model = null,
    }: Partial<Pick<FakeTurn, "reason" | "threadId" | "waiting" | "model">> & {
      at?: number;
    } = {},
  ) =>
    turns.set(id, {
      id,
      threadId,
      senderUserId,
      text,
      model,
      effort: null,
      status,
      reason,
      waiting,
      createdAt: iso(at),
      startedAt: status === "queued" ? null : iso(at),
      endedAt: status === "queued" || status === "running" ? null : iso(at),
      usage,
    });
  seedTurn(
    "turn-1",
    "user-alice",
    "My codeword is periwinkle. Create a file notes.txt containing the single word apple.",
    "completed",
    success,
    { model: "opus" },
  );
  seedTurn("turn-2", "user-bob", "What is my codeword?", "completed", success);
  seedTurn(
    "turn-3",
    "user-alice",
    "Append the word cherry to notes.txt.",
    "failed",
    noUsage(),
    {
      reason:
        "Your Anthropic credential was rejected. Reconnect it in settings.",
    },
  );
  threads.set("thread-1", {
    id: "thread-1",
    projectId: "proj-1",
    title: "Codeword notes",
    creatorUserId: "user-alice",
    memberIds: ["user-alice", "user-bob"],
    husk: { state: "running", lastUsedAt: Date.now() - DAY, restored: null },
    activeTurnId: null,
    // As the server posts it when the husk's secrets are over 1 MiB (#111).
    notices: [
      {
        message:
          "The husk's secrets are over the 1 MiB limit, so the husk started without them. Project secrets count toward this limit.",
        kind: "secrets-too-large",
        at: iso(Date.now() - DAY),
      },
    ],
    createdAt: iso(Date.now() - 2 * DAY),
    updatedAt: iso(Date.now() - DAY),
    events: recordedAgentEvents.map((event, i) => ({ seq: i + 1, event })),
    services: servicesView({
      ...servicesReportExamples.everyState,
      services: [
        ...servicesReportExamples.everyState.services,
        // A long title from the husk, with HTML characters, as text.
        {
          name: "storybook",
          state: "ready",
          port: 6006,
          restarts: 0,
          message: null,
          since: iso(Date.now() - DAY),
          portal: { title: LONG_PORTAL_TITLE },
        },
      ],
    }),
  });
  // As the server does (#161): `web` on 5173 keeps Alice as `createdBy` and
  // takes the service's title, and the other service portals have no member.
  portals.set("thread-1", [
    {
      port: 5173,
      title: "App",
      createdBy: "user-alice",
      createdAt: iso(Date.now() - DAY),
    },
    {
      port: 6006,
      title: LONG_PORTAL_TITLE,
      createdBy: null,
      createdAt: iso(Date.now() - DAY),
    },
    {
      port: 8080,
      title: null,
      createdBy: "user-bob",
      createdAt: iso(Date.now() - DAY / 2),
    },
    {
      port: 20417,
      title: "Docs",
      createdBy: null,
      createdAt: iso(Date.now() - DAY),
    },
    // A service portal whose service has left `services.yaml` (#237): the
    // report has no service on 4321, so its row keeps Delete.
    {
      port: 4321,
      title: "Retired preview",
      createdBy: null,
      createdAt: iso(Date.now() - 2 * DAY),
    },
  ]);
  threads.set("thread-2", {
    id: "thread-2",
    projectId: "proj-1",
    title: "Fix the CI cache",
    creatorUserId: "user-alice",
    memberIds: ["user-alice"],
    husk: null,
    activeTurnId: null,
    createdAt: iso(Date.now() - 3 * DAY),
    updatedAt: iso(Date.now() - 3 * DAY),
    events: [],
  });
  // One thread for each husk lifecycle state and each reason a turn waits.
  const MIN = 60 * 1000;
  const seedThread = (
    id: string,
    title: string,
    ago: number,
    husk: FakeHusk | null,
    rest: Partial<FakeThread> = {},
  ) =>
    threads.set(id, {
      id,
      projectId: "proj-1",
      title,
      creatorUserId: "user-alice",
      memberIds: ["user-alice"],
      husk,
      activeTurnId: null,
      createdAt: iso(Date.now() - ago - MIN),
      updatedAt: iso(Date.now() - ago),
      events: [],
      ...rest,
    });
  // A paused husk keeps its last services report, which the panel marks.
  seedThread(
    "thread-3",
    "Tidy the README",
    40 * MIN,
    { state: "paused", lastUsedAt: Date.now() - 40 * MIN, restored: null },
    { services: servicesView(servicesReportExamples.everyState) },
  );
  seedThread("thread-4", "Try a Bun upgrade", 5 * DAY, {
    state: "stopped",
    lastUsedAt: Date.now() - 5 * DAY - 2 * 60 * MIN,
    restored: null,
  });
  // A new husk that could not restore the old one, after two turns ran.
  seedThread(
    "thread-5",
    "Speed up the tests",
    10 * MIN,
    { state: "running", lastUsedAt: Date.now() - 10 * MIN, restored: false },
    { services: servicesView(servicesReportExamples.configError) },
  );
  seedTurn(
    "turn-5a",
    "user-alice",
    "Profile the test suite.",
    "completed",
    success,
    {
      threadId: "thread-5",
      at: Date.now() - 9 * DAY,
    },
  );
  seedTurn(
    "turn-5b",
    "user-alice",
    "Run the slow tests in parallel.",
    "completed",
    success,
    {
      threadId: "thread-5",
      at: Date.now() - 12 * MIN,
    },
  );
  // The turns have events, so the page shows them above the lost-memory note.
  const thread5 = threads.get("thread-5");
  const turn5a = turns.get("turn-5a");
  const turn5b = turns.get("turn-5b");
  if (thread5 && turn5a && turn5b)
    thread5.events = [turn5a, turn5b]
      .flatMap((turn) => [
        ...script(turn),
        {
          type: "turn.ended" as const,
          turnId: turn.id,
          outcome: { status: "completed" as const },
        },
      ])
      .map((event, i) => ({ seq: i + 1, event }));
  // Bob's cap is 1. His turn on thread-6 runs until someone cancels it, so
  // his turn on thread-7 waits for the cap.
  seedThread(
    "thread-6",
    "Bob's long refactor",
    2 * MIN,
    { state: "running", lastUsedAt: Date.now() - 2 * MIN, restored: null },
    {
      memberIds: ["user-alice", "user-bob"],
      activeTurnId: "turn-6",
      services: servicesView(servicesReportExamples.none),
    },
  );
  seedTurn(
    "turn-6",
    "user-bob",
    "Rename every handler to match the API.",
    "running",
    noUsage(),
    {
      threadId: "thread-6",
      at: Date.now() - 2 * MIN,
    },
  );
  seedThread(
    "thread-7",
    "Bob's docs pass",
    MIN,
    { state: "paused", lastUsedAt: Date.now() - 30 * MIN, restored: null },
    { memberIds: ["user-alice", "user-bob"] },
  );
  seedTurn(
    "turn-7",
    "user-bob",
    "Check every link in the docs.",
    "queued",
    noUsage(),
    {
      threadId: "thread-7",
      at: Date.now() - MIN,
      waiting: "cap",
    },
  );
  // The fake has no host with room, so this turn waits until it is cancelled.
  seedThread("thread-8", "Find the flaky test", 3 * MIN, null);
  seedTurn(
    "turn-8",
    "user-alice",
    "Find out why the stream test fails 1 time in 20.",
    "queued",
    noUsage(),
    {
      threadId: "thread-8",
      at: Date.now() - 3 * MIN,
      waiting: "room",
    },
  );
  // A failed restore blocks this thread (#132). The first Start fresh fails
  // as if the backup's host is offline; the next one works.
  const restoreError =
    "git bundle unbundle: fatal: bad object 3f2a9c1e8d7b6a5f4e3d2c1b0a9f8e7d6c5b4a39";
  seedThread(
    "thread-9",
    "Port the parser to Rust",
    6 * MIN,
    { state: "deleted", lastUsedAt: Date.now() - 6 * MIN, restored: null },
    {
      restoreFailed: { message: restoreError, at: iso(Date.now() - 6 * MIN) },
      backupHostOffline: true,
      // The turn failed before a husk started, so it has no turn.started.
      events: [
        {
          seq: 1,
          event: {
            type: "turn.ended",
            turnId: "turn-9b",
            outcome: {
              status: "failed",
              reason: restoreFailedReason(restoreError),
            },
          },
        },
      ],
    },
  );
  seedTurn(
    "turn-9a",
    "user-alice",
    "Write the tokenizer first.",
    "completed",
    success,
    { threadId: "thread-9", at: Date.now() - 2 * DAY },
  );
  seedTurn(
    "turn-9b",
    "user-alice",
    "Now port the expression parser.",
    "failed",
    noUsage(),
    {
      threadId: "thread-9",
      at: Date.now() - 6 * MIN,
      reason: restoreFailedReason(restoreError),
    },
  );

  function recoveryCode() {
    return randomToken(6).toLowerCase().replace(/[-_]/g, "x").slice(0, 8);
  }

  const publicUser = (u: FakeUser) => ({
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    isAdmin: u.isAdmin,
  });
  const userOf = (id: string) => {
    const user = users.get(id);
    if (!user) throw new Error(`no user ${id}`);
    return user;
  };
  const threadView = (t: FakeThread) => ({
    id: t.id,
    projectId: t.projectId,
    repo: projects.get(t.projectId)?.repo ?? "",
    title: t.title,
    creatorUserId: t.creatorUserId,
    members: t.memberIds.map((id) => publicUser(userOf(id))),
    husk: t.husk && {
      state: t.husk.state,
      lastUsedAt: iso(t.husk.lastUsedAt),
      stopsAt:
        t.husk.state === "paused"
          ? iso(t.husk.lastUsedAt + STOP_AFTER_MS)
          : null,
      deletesAt:
        t.husk.state === "paused" || t.husk.state === "stopped"
          ? iso(t.husk.lastUsedAt + DELETE_AFTER_MS)
          : null,
      restored: t.husk.restored,
    },
    activeTurnId: t.activeTurnId,
    restoreFailed: t.restoreFailed ?? null,
    notices: (t.notices ?? [])
      .slice(-50)
      .map((notice) => ({ kind: null, ...notice })),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  });
  const factorCount = (u: FakeUser) => (u.totp ? 1 : 0) + u.passkeys.length;

  function startSession(user: FakeUser, stage: Stage, request: Request) {
    const session: FakeSession = {
      sid: randomToken(),
      id: newId("sess"),
      userId: user.id,
      stage,
      csrfToken: randomToken(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      userAgent: request.headers.get("User-Agent") ?? "",
      ip: "192.168.1.23",
      // Login, a second-factor check, and invite accept count as recent
      // authentication.
      reauthUntil: Date.now() + REAUTH_MS,
      githubState: null,
    };
    sessions.set(session.sid, session);
    return session;
  }

  /** A stage change makes a new session ID and CSRF token. */
  function rotate(session: FakeSession, stage: Stage) {
    sessions.delete(session.sid);
    session.sid = randomToken();
    session.csrfToken = randomToken();
    session.stage = stage;
    session.reauthUntil = Date.now() + REAUTH_MS;
    sessions.set(session.sid, session);
    return session;
  }

  function authResponse(session: FakeSession, status = 200, extra: Body = {}) {
    return json(
      status,
      {
        user: publicUser(userOf(session.userId)),
        stage: session.stage,
        csrfToken: session.csrfToken,
        ...extra,
      },
      { "Set-Cookie": cookie("__Host-hd_session", session.sid) },
    );
  }

  function sessionFrom(request: Request): FakeSession | null {
    const sid = readCookies(request).get("__Host-hd_session");
    const session = sid ? sessions.get(sid) : undefined;
    if (!session) return null;
    const now = Date.now();
    if (
      now - session.lastUsedAt > 7 * DAY ||
      now - session.createdAt > 30 * DAY
    ) {
      sessions.delete(session.sid);
      return null;
    }
    session.lastUsedAt = now;
    return session;
  }

  function endSession(session: FakeSession) {
    sessions.delete(session.sid);
    for (const ws of sockets) if (ws.data.sid === session.sid) ws.close(4401);
  }

  function originOk(request: Request) {
    return request.headers.get("Origin") === webOrigin;
  }

  function limited(key: string) {
    const entry = failures.get(key);
    if (!entry || entry.until <= Date.now()) return null;
    const seconds = Math.ceil((entry.until - Date.now()) / 1000);
    return fail(
      429,
      "rate-limited",
      "Too many attempts.",
      { retryAfterSeconds: seconds },
      { "Retry-After": String(seconds) },
    );
  }
  function failed(key: string) {
    const entry = failures.get(key) ?? { count: 0, until: 0 };
    entry.count++;
    if (entry.count >= 5) {
      entry.until = Date.now() + Math.min(900, 2 ** (entry.count - 5)) * 1000;
    }
    failures.set(key, entry);
    return fail(401, "invalid-credentials", "Invalid credentials.");
  }

  /** Any 6-digit code except 000000, and not the code used this window. */
  function totpOk(user: FakeUser, code: string | null) {
    if (!user.totp || code === null || !/^\d{6}$/.test(code)) return false;
    if (code === "000000") return false;
    const window = Math.floor(Date.now() / 30_000);
    if (user.lastTotp?.code === code && user.lastTotp.window === window) {
      return false;
    }
    user.lastTotp = { code, window };
    return true;
  }

  function passwordProblem(password: string | null): Response | null {
    const length = password === null ? 0 : [...password].length;
    if (password === null || length < 12 || length > 128) {
      return fail(400, "invalid-request", "password: 12 to 128 characters", {
        issues: [{ path: ["password"], message: "12 to 128 characters" }],
      });
    }
    if (COMMON_PASSWORDS.has(password.toLowerCase())) {
      return fail(400, "weak-password", "This password is too common.");
    }
    return null;
  }

  function newRecoveryCodes(user: FakeUser) {
    user.recoveryCodes = Array.from({ length: 10 }, () => recoveryCode());
    return [...user.recoveryCodes];
  }

  // Thread stream.

  function send(ws: ServerWebSocket<StreamData>, frame: unknown) {
    ws.send(JSON.stringify(frame));
  }
  function broadcast(thread: FakeThread, frame: unknown) {
    for (const ws of sockets)
      if (ws.data.threadId === thread.id && !ws.data.terminal) send(ws, frame);
  }
  function emit(thread: FakeThread, event: AgentEvent) {
    const seq = (thread.events.at(-1)?.seq ?? 0) + 1;
    thread.events.push({ seq, event });
    broadcast(thread, { type: "agent-event", seq, event });
  }
  function touch(thread: FakeThread) {
    thread.updatedAt = iso();
    broadcast(thread, { type: "thread", thread: threadView(thread) });
  }
  function closeSockets(match: (data: StreamData) => boolean, code: number) {
    for (const ws of sockets) if (match(ws.data)) ws.close(code);
  }

  function script(turn: FakeTurn): AgentEvent[] {
    const messageId = `msg_fake_${turn.id}`;
    const answer = `This is the fake API, so no model ran. You wrote: “${turn.text}”`;
    const words = answer.split(/(?<= )/);
    const ev = (event: object) =>
      ({ type: "turn.event", turnId: turn.id, event }) as AgentEvent;
    return [
      {
        type: "turn.started",
        turnId: turn.id,
        threadId: turn.threadId,
        senderUserId: turn.senderUserId,
      },
      ev(streamJsonExamples.systemInit),
      ev({
        ...streamJsonExamples.userReplay,
        message: { role: "user", content: turn.text },
      }),
      ev({
        type: "stream_event",
        event: { type: "message_start", message: { id: messageId } },
      }),
      ...words.map((text) =>
        ev({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text },
          },
        }),
      ),
      ev({
        type: "assistant",
        message: {
          id: messageId,
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: answer }],
        },
        parent_tool_use_id: null,
      }),
      ev({
        ...streamJsonExamples.resultSuccess,
        result: answer,
        usage: {
          input_tokens: 12,
          output_tokens: words.length * 3,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 18039,
        },
      }),
    ];
  }

  /** Records why a queued turn waits, and tells browsers if it changed. */
  function setWaiting(
    thread: FakeThread,
    turn: FakeTurn,
    waiting: FakeTurn["waiting"],
  ) {
    if (turn.waiting === waiting) return;
    turn.waiting = waiting;
    broadcast(thread, { type: "turn", turn });
  }

  /**
   * Builds the project's template at a made-up commit. It is ready after
   * BUILD_MS, and then the project's turns that wait for it start.
   */
  function buildTemplate(project: FakeProject) {
    project.template = {
      state: "building",
      commit: randomHex(40),
      builtAt: null,
      reason: null,
    };
    clearTimeout(timers.get(`build-${project.id}`));
    timers.set(
      `build-${project.id}`,
      setTimeout(() => {
        if (project.template?.state !== "building") return;
        project.template = {
          ...project.template,
          state: "ready",
          builtAt: iso(),
        };
        readyTemplates.add(project.id);
        kickWaiting(
          (t) =>
            t.waiting === "template" &&
            threads.get(t.threadId)?.projectId === project.id,
        );
      }, BUILD_MS).unref(),
    );
  }

  function pump(thread: FakeThread) {
    if (thread.activeTurnId !== null) return;
    const next = [...turns.values()].find(
      (t) => t.threadId === thread.id && t.status === "queued",
    );
    if (!next) return;
    // The fake has no host with room, so a turn that waits for room keeps waiting.
    if (next.waiting === "room") return;
    const sender = userOf(next.senderUserId);
    const cap = sender.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_TURNS;
    const running = [...turns.values()].filter(
      (t) => t.senderUserId === sender.id && t.status === "running",
    ).length;
    if (running >= cap) return setWaiting(thread, next, "cap");
    const project = projects.get(thread.projectId);
    if (
      project?.template?.state === "building" &&
      !readyTemplates.has(project.id)
    ) {
      return setWaiting(thread, next, "template");
    }
    next.status = "running";
    next.waiting = null;
    next.startedAt = iso();
    thread.activeTurnId = next.id;
    thread.husk = {
      state: "running",
      lastUsedAt: Date.now(),
      restored: thread.husk?.restored ?? null,
    };
    broadcast(thread, { type: "turn", turn: next });
    touch(thread);
    const steps = script(next);
    // Like the server, keep the system/init model of a default turn (#386).
    if (next.model === null) {
      observedDefaultModels.set(
        next.senderUserId,
        streamJsonExamples.systemInit.model,
      );
    }
    let i = 0;
    const tick = () => {
      if (next.status !== "running") return;
      const event = steps[i++];
      if (!event) {
        finish(thread, next, { status: "completed" });
        return;
      }
      emit(thread, event);
      const raw = event.type === "turn.event" ? (event.event as Body) : null;
      if (raw?.type === "result") {
        next.usage = recordedUsage(raw.usage as Record<string, unknown>);
        broadcast(thread, { type: "turn", turn: next });
      }
      timers.set(next.id, setTimeout(tick, i < 4 ? 300 : 90));
    };
    tick();
  }

  function finish(
    thread: FakeThread,
    turn: FakeTurn,
    outcome:
      | { status: "completed" | "cancelled" }
      | { status: "failed"; reason: string },
  ) {
    clearTimeout(timers.get(turn.id));
    timers.delete(turn.id);
    turn.status = outcome.status;
    turn.reason = outcome.status === "failed" ? outcome.reason : null;
    turn.endedAt = iso();
    emit(thread, { type: "turn.ended", turnId: turn.id, outcome });
    broadcast(thread, { type: "turn", turn });
    thread.activeTurnId = null;
    if (thread.husk) thread.husk.lastUsedAt = Date.now();
    touch(thread);
    pump(thread);
    // A turn of the sender ended: start their oldest turn that waits for the cap.
    kickWaiting(
      (t) => t.senderUserId === turn.senderUserId && t.waiting === "cap",
    );
  }

  /** Starts the threads whose first queued turn matches `match`, oldest first. */
  function kickWaiting(match: (turn: FakeTurn) => boolean) {
    const waiting = [...turns.values()]
      .filter((t) => t.status === "queued" && match(t))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const turn of waiting) {
      const thread = threads.get(turn.threadId);
      if (thread) pump(thread);
    }
  }

  // Routes.

  const routes: Route[] = [];
  function route(
    method: string,
    path: string,
    access: Access,
    run: Route["run"],
    options: { admin?: boolean; reauth?: Route["reauth"] } = {},
  ) {
    const pattern = new RegExp(`^${path.replace(/:[a-zA-Z]+/g, "([^/]+)")}$`);
    routes.push({
      method,
      pattern,
      access,
      run,
      admin: options.admin ?? false,
      reauth: options.reauth ?? false,
    });
  }
  const active: Stage[] = ["active"];
  const enrollOrActive: Stage[] = ["enroll", "active"];
  /** The first second factor, in stage `enroll`, needs no reauth. */
  const unlessEnrolling = (c: Ctx) => c.session?.stage !== "enroll";
  const memberThread = (c: Ctx, id: string | undefined) => {
    const thread = id ? threads.get(id) : undefined;
    return thread?.memberIds.includes(c.me().user.id) ? thread : null;
  };
  const notFound = () => fail(404, "not-found", "Not found.");

  /** The secrets of one scope, by its key from `secretScope()`. */
  const scopeSecrets = (scope: string) => {
    const found = secrets.get(scope) ?? new Map<string, FakeSecret>();
    secrets.set(scope, found);
    return found;
  };
  const secretView = (name: string, secret: FakeSecret) => ({
    name,
    updatedAt: secret.updatedAt,
    reserved: isReservedEnvName(name),
  });
  const listSecrets = (scope: string) =>
    json(200, {
      secrets: [...scopeSecrets(scope)]
        // Code point order, as `ORDER BY name` on the server.
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, secret]) => secretView(name, secret)),
    });
  /** Adds or replaces a secret. Like the server, it never returns the value. */
  const putSecret = (c: Ctx, scope: string, name = "") => {
    if (!EnvNameSchema.safeParse(name).success) {
      return fail(400, "invalid-name", "The name is not valid.");
    }
    if (isReservedEnvName(name)) {
      return fail(400, "reserved-name", "The name is reserved.");
    }
    if (!EnvValueSchema.safeParse(c.body.value).success) {
      return fail(400, "invalid-value", "The value is not valid.");
    }
    const all = scopeSecrets(scope);
    if (!all.has(name) && all.size >= MAX_SECRETS) {
      return fail(409, "too-many-secrets", "Too many secrets.");
    }
    const secret = { value: String(c.body.value), updatedAt: iso() };
    all.set(name, secret);
    return json(200, { secret: secretView(name, secret) });
  };
  const deleteSecret = (scope: string, name = "") =>
    scopeSecrets(scope).delete(name) ? json(204, null) : notFound();

  route("GET", "/api/auth/csrf", "none", () => {
    const csrfToken = randomToken();
    preLoginCsrf.add(csrfToken);
    return json(
      200,
      { csrfToken },
      { "Set-Cookie": cookie("__Host-hd_csrf", csrfToken) },
    );
  });

  route("GET", "/api/session", "any", (c) => {
    const { session, user } = c.me();
    return json(200, {
      user: publicUser(user),
      stage: session.stage,
      csrfToken: session.csrfToken,
      expiresAt: iso(
        Math.min(session.lastUsedAt + 7 * DAY, session.createdAt + 30 * DAY),
      ),
      reauthUntil:
        session.reauthUntil > Date.now() ? iso(session.reauthUntil) : null,
    });
  });

  route("POST", "/api/auth/login", "none", (c) => {
    const username = (str(c.body, "username") ?? "").toLowerCase();
    const key = `user:${username}`;
    const wait = limited(key);
    if (wait) return wait;
    const user = [...users.values()].find((u) => u.username === username);
    if (!user || user.password !== str(c.body, "password")) return failed(key);
    failures.delete(key);
    const stage = factorCount(user) === 0 ? "enroll" : "second-factor";
    return authResponse(startSession(user, stage, c.request));
  });

  route("POST", "/api/auth/second-factor/totp", ["second-factor"], (c) => {
    const { session, user } = c.me();
    const key = `user:${user.username}`;
    const wait = limited(key);
    if (wait) return wait;
    if (!totpOk(user, str(c.body, "code"))) return failed(key);
    failures.delete(key);
    return authResponse(rotate(session, "active"));
  });

  route("POST", "/api/auth/second-factor/recovery", ["second-factor"], (c) => {
    const { session, user } = c.me();
    const key = `user:${user.username}`;
    const wait = limited(key);
    if (wait) return wait;
    const code = (str(c.body, "code") ?? "").trim().toLowerCase();
    const at = user.recoveryCodes.indexOf(code);
    if (at === -1) return failed(key);
    user.recoveryCodes.splice(at, 1);
    failures.delete(key);
    return authResponse(rotate(session, "active"), 200, {
      recoveryCodesLeft: user.recoveryCodes.length,
    });
  });

  route("POST", "/api/auth/passkey/options", "optional", (c) => {
    const user =
      c.session && c.session.stage !== "enroll"
        ? users.get(c.session.userId)
        : undefined;
    return json(200, {
      options: {
        challenge: randomToken(),
        rpId: new URL(c.request.url).hostname,
        timeout: 60_000,
        userVerification: "required",
        allowCredentials: (user?.passkeys ?? []).map((p) => ({
          id: p.credentialId,
          type: "public-key",
        })),
      },
    });
  });

  route("POST", "/api/auth/passkey", "optional", (c) => {
    const response = c.body.response as Body | undefined;
    const credentialId = response ? str(response, "id") : null;
    const owner = [...users.values()].find((u) =>
      u.passkeys.some((p) => p.credentialId === credentialId),
    );
    const key = `passkey:${credentialId}`;
    const wait = limited(key);
    if (wait) return wait;
    if (!owner) return failed(key);
    const passkey = owner.passkeys.find((p) => p.credentialId === credentialId);
    if (passkey) passkey.lastUsedAt = iso();
    if (c.session?.stage === "second-factor") {
      if (c.session.userId !== owner.id) return failed(key);
      return authResponse(rotate(c.session, "active"));
    }
    return authResponse(startSession(owner, "active", c.request));
  });

  route("POST", "/api/auth/reauth", active, (c) => {
    const { session, user } = c.me();
    const key = `reauth:${user.id}`;
    const wait = limited(key);
    if (wait) return wait;
    const password = str(c.body, "password");
    const totpCode = str(c.body, "totpCode");
    const passkey = c.body.passkey as Body | undefined;
    const ok =
      (password !== null && password === user.password) ||
      (totpCode !== null && totpOk(user, totpCode)) ||
      (passkey !== undefined &&
        user.passkeys.some((p) => p.credentialId === str(passkey, "id")));
    if (!ok) return failed(key);
    failures.delete(key);
    session.reauthUntil = Date.now() + REAUTH_MS;
    return json(200, { reauthUntil: iso(session.reauthUntil) });
  });

  route("POST", "/api/auth/logout", "any", (c) => {
    endSession(c.me().session);
    return json(204, null, {
      "Set-Cookie": cookie("__Host-hd_session", "", 0),
    });
  });

  // Invites.

  const openInvite = (token: string | undefined) => {
    const invite = [...invites.values()].find((i) => i.token === token);
    return invite && invite.usedAt === null && invite.expiresAt > Date.now()
      ? invite
      : null;
  };
  route("GET", "/api/invites/:token", "none", (c) => {
    const invite = openInvite(c.params[0]);
    if (!invite) return fail(404, "invite-invalid", "Invalid invite.");
    return json(200, { expiresAt: iso(invite.expiresAt) });
  });
  route("POST", "/api/invites/:token/accept", "none", (c) => {
    const invite = openInvite(c.params[0]);
    if (!invite) return fail(404, "invite-invalid", "Invalid invite.");
    const username = (str(c.body, "username") ?? "").toLowerCase();
    const displayName = (str(c.body, "displayName") ?? "").trim();
    if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(username) || displayName === "") {
      return fail(400, "invalid-request", "username or displayName", {
        issues: [{ path: ["username"], message: "Invalid username" }],
      });
    }
    const problem = passwordProblem(str(c.body, "password"));
    if (problem) return problem;
    if ([...users.values()].some((u) => u.username === username)) {
      return fail(409, "username-taken", "Username taken.");
    }
    const id = newId("user");
    addUser(id, username, displayName, {
      password: str(c.body, "password") ?? "",
      createdAt: iso(),
    });
    invite.usedAt = iso();
    invite.usedByUserId = id;
    return authResponse(startSession(userOf(id), "enroll", c.request), 201);
  });

  // Second factors.

  route("GET", "/api/me/second-factors", enrollOrActive, (c) => {
    const { user } = c.me();
    return json(200, {
      totp: user.totp,
      passkeys: user.passkeys.map(({ credentialId: _, ...p }) => p),
      recoveryCodesLeft: user.recoveryCodes.length,
    });
  });
  /** Saves the first or another factor, by the spec's first-factor rule. */
  const factorAdded = (
    c: Ctx,
    wasFirst: boolean,
    status: number,
    extra: Body,
  ) => {
    const { session, user } = c.me();
    if (!wasFirst) {
      return json(status, {
        ...extra,
        stage: session.stage,
        csrfToken: session.csrfToken,
      });
    }
    rotate(session, "active");
    return json(
      status,
      {
        ...extra,
        recoveryCodes: newRecoveryCodes(user),
        stage: session.stage,
        csrfToken: session.csrfToken,
      },
      { "Set-Cookie": cookie("__Host-hd_session", session.sid) },
    );
  };
  route(
    "POST",
    "/api/me/totp/setup",
    enrollOrActive,
    (c) => {
      const { user } = c.me();
      const secret = "JBSWY3DPEHPK3PXP";
      user.pendingTotpSecret = secret;
      const label = encodeURIComponent(`Holographic Donkey:${user.username}`);
      return json(200, {
        secret,
        otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=Holographic%20Donkey`,
      });
    },
    { reauth: unlessEnrolling },
  );
  route(
    "POST",
    "/api/me/totp/confirm",
    enrollOrActive,
    (c) => {
      const { user } = c.me();
      if (user.pendingTotpSecret === null) {
        return fail(409, "conflict", "Start TOTP setup first.");
      }
      const wasFirst = factorCount(user) === 0;
      const code = str(c.body, "code");
      const was = user.totp;
      user.totp = true;
      if (!totpOk(user, code)) {
        user.totp = was;
        return fail(401, "invalid-credentials", "Invalid code.");
      }
      user.pendingTotpSecret = null;
      return factorAdded(c, wasFirst, 200, {});
    },
    { reauth: unlessEnrolling },
  );
  route(
    "DELETE",
    "/api/me/totp",
    enrollOrActive,
    (c) => {
      const { user } = c.me();
      if (!user.totp) return notFound();
      if (factorCount(user) <= 1) {
        return fail(409, "last-second-factor", "Last second factor.");
      }
      user.totp = false;
      return json(204, null);
    },
    { reauth: true },
  );
  route(
    "POST",
    "/api/me/passkeys/options",
    enrollOrActive,
    (c) => {
      const { user } = c.me();
      return json(200, {
        options: {
          challenge: randomToken(),
          rp: {
            name: "Holographic Donkey",
            id: new URL(c.request.url).hostname,
          },
          user: {
            id: Buffer.from(user.id).toString("base64url"),
            name: user.username,
            displayName: user.displayName,
          },
          pubKeyCredParams: [
            { type: "public-key", alg: -7 },
            { type: "public-key", alg: -257 },
          ],
          timeout: 60_000,
          attestation: "none",
          excludeCredentials: user.passkeys.map((p) => ({
            id: p.credentialId,
            type: "public-key",
          })),
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required",
          },
        },
      });
    },
    { reauth: unlessEnrolling },
  );
  route(
    "POST",
    "/api/me/passkeys",
    enrollOrActive,
    (c) => {
      const { user } = c.me();
      const response = c.body.response as Body | undefined;
      const credentialId = response ? str(response, "id") : null;
      const name = (str(c.body, "name") ?? "").trim() || "Passkey";
      if (credentialId === null) {
        return fail(400, "invalid-request", "response: Required");
      }
      const wasFirst = factorCount(user) === 0;
      const passkey = {
        id: newId("pk"),
        credentialId,
        name,
        createdAt: iso(),
        lastUsedAt: null,
      };
      user.passkeys.push(passkey);
      const { credentialId: _, ...shown } = passkey;
      return factorAdded(c, wasFirst, 201, { passkey: shown });
    },
    { reauth: unlessEnrolling },
  );
  route(
    "DELETE",
    "/api/me/passkeys/:id",
    enrollOrActive,
    (c) => {
      const { user } = c.me();
      const at = user.passkeys.findIndex((p) => p.id === c.params[0]);
      if (at === -1) return notFound();
      if (factorCount(user) <= 1) {
        return fail(409, "last-second-factor", "Last second factor.");
      }
      user.passkeys.splice(at, 1);
      return json(204, null);
    },
    { reauth: true },
  );
  route(
    "POST",
    "/api/me/recovery-codes",
    active,
    (c) => json(200, { recoveryCodes: newRecoveryCodes(c.me().user) }),
    { reauth: true },
  );

  // Account.

  route("PUT", "/api/me/password", active, (c) => {
    const { session, user } = c.me();
    if (str(c.body, "currentPassword") !== user.password) {
      return fail(401, "invalid-credentials", "Invalid credentials.");
    }
    const newPassword = str(c.body, "newPassword");
    const problem = passwordProblem(newPassword);
    if (problem) return problem;
    user.password = newPassword ?? "";
    for (const other of [...sessions.values()]) {
      if (other.userId === user.id && other !== session) endSession(other);
    }
    return json(204, null);
  });
  route("GET", "/api/me/sessions", active, (c) => {
    const { session } = c.me();
    return json(200, {
      sessions: [...sessions.values()]
        .filter((s) => s.userId === session.userId)
        .map((s) => ({
          id: s.id,
          current: s === session,
          stage: s.stage,
          createdAt: iso(s.createdAt),
          lastUsedAt: iso(s.lastUsedAt),
          expiresAt: iso(
            Math.min(s.lastUsedAt + 7 * DAY, s.createdAt + 30 * DAY),
          ),
          userAgent: s.userAgent,
          ip: s.ip,
        })),
    });
  });
  route("DELETE", "/api/me/sessions/:id", active, (c) => {
    const { session } = c.me();
    const target = [...sessions.values()].find(
      (s) => s.id === c.params[0] && s.userId === session.userId,
    );
    if (!target) return notFound();
    endSession(target);
    return json(204, null);
  });
  route("GET", "/api/me/anthropic-credential", active, (c) =>
    json(200, { credential: credentials.get(c.me().user.id) ?? null }),
  );
  route(
    "PUT",
    "/api/me/anthropic-credential",
    active,
    (c) => {
      const kind = str(c.body, "kind");
      const value = str(c.body, "value") ?? "";
      if ((kind !== "api-key" && kind !== "subscription") || value.length < 8) {
        return fail(400, "invalid-request", "kind and value are required", {
          issues: [{ path: ["value"], message: "Required" }],
        });
      }
      const credential = {
        kind: kind as "api-key" | "subscription",
        last4: value.slice(-4),
        updatedAt: iso(),
      };
      credentials.set(c.me().user.id, credential);
      return json(200, { credential });
    },
    { reauth: true },
  );
  route(
    "DELETE",
    "/api/me/anthropic-credential",
    active,
    (c) => {
      credentials.delete(c.me().user.id);
      return json(204, null);
    },
    { reauth: true },
  );
  route("GET", "/api/me/secrets", active, (c) =>
    listSecrets(secretScope("user", c.me().user.id)),
  );
  route(
    "PUT",
    "/api/me/secrets/:name",
    active,
    (c) => putSecret(c, secretScope("user", c.me().user.id), c.params[0]),
    { reauth: true },
  );
  route(
    "DELETE",
    "/api/me/secrets/:name",
    active,
    (c) => deleteSecret(secretScope("user", c.me().user.id), c.params[0]),
    { reauth: true },
  );
  route("GET", "/api/me/default-model", active, (c) =>
    json(200, {
      defaultModel: defaultModels.get(c.me().user.id) ?? null,
      observedDefaultModel: observedDefaultModels.get(c.me().user.id) ?? null,
    }),
  );
  route("PUT", "/api/me/default-model", active, (c) => {
    const parsed = ModelChoiceSchema.nullable().safeParse(c.body.defaultModel);
    if (!parsed.success) {
      return fail(400, "invalid-request", "defaultModel is not a model.", {
        issues: [{ path: ["defaultModel"], message: "Invalid" }],
      });
    }
    defaultModels.set(c.me().user.id, parsed.data);
    return json(200, { defaultModel: parsed.data });
  });
  route("GET", "/api/me/default-effort", active, (c) =>
    json(200, { defaultEffort: defaultEfforts.get(c.me().user.id) ?? null }),
  );
  route("PUT", "/api/me/default-effort", active, (c) => {
    const parsed = EffortSchema.nullable().safeParse(c.body.defaultEffort);
    if (!parsed.success) {
      return fail(400, "invalid-request", "defaultEffort is not an effort.", {
        issues: [{ path: ["defaultEffort"], message: "Invalid" }],
      });
    }
    defaultEfforts.set(c.me().user.id, parsed.data);
    return json(200, { defaultEffort: parsed.data });
  });
  route("GET", "/api/me/usage", active, (c) => {
    const me = c.me().user.id;
    const total = noUsage();
    const byThread = new Map<string, Usage>();
    for (const turn of turns.values()) {
      if (turn.senderUserId !== me) continue;
      const sum = byThread.get(turn.threadId) ?? noUsage();
      for (const key of Object.keys(total) as (keyof Usage)[]) {
        sum[key] += turn.usage[key];
        total[key] += turn.usage[key];
      }
      byThread.set(turn.threadId, sum);
    }
    return json(200, {
      total,
      byThread: [...byThread].map(([threadId, usage]) => ({ threadId, usage })),
    });
  });

  // Admin.

  const admin = { admin: true, reauth: true };
  route(
    "GET",
    "/api/admin/users",
    active,
    () =>
      json(200, {
        users: [...users.values()].map((u) => ({
          ...publicUser(u),
          hasSecondFactor: factorCount(u) > 0,
          maxConcurrentTurns: u.maxConcurrentTurns,
          createdAt: u.createdAt,
        })),
      }),
    admin,
  );
  route(
    "PUT",
    "/api/admin/users/:id/max-concurrent-turns",
    active,
    (c) => {
      const cap = c.body.maxConcurrentTurns;
      if (
        cap !== null &&
        !(
          typeof cap === "number" &&
          Number.isInteger(cap) &&
          cap >= 1 &&
          cap <= 100
        )
      ) {
        return fail(
          400,
          "invalid-request",
          "maxConcurrentTurns: 1 to 100 or null",
          {
            issues: [
              { path: ["maxConcurrentTurns"], message: "1 to 100 or null" },
            ],
          },
        );
      }
      const user = c.params[0] ? users.get(c.params[0]) : undefined;
      if (!user) return notFound();
      user.maxConcurrentTurns = cap;
      // A higher cap can start the user's turns that wait for it.
      kickWaiting((t) => t.senderUserId === user.id && t.waiting === "cap");
      return json(200, {
        maxConcurrentTurns: cap,
        defaultMaxConcurrentTurns: DEFAULT_MAX_CONCURRENT_TURNS,
      });
    },
    admin,
  );
  route(
    "POST",
    "/api/admin/users/:id/reset-second-factor",
    active,
    (c) => {
      const user = c.params[0] ? users.get(c.params[0]) : undefined;
      if (!user) return fail(404, "user-not-found", "No such user.");
      user.totp = false;
      user.passkeys = [];
      user.recoveryCodes = [];
      for (const s of [...sessions.values()]) {
        if (s.userId === user.id) endSession(s);
      }
      return json(204, null);
    },
    admin,
  );
  // An auto-update that failed and rolled back, so auto-update is off.
  const fakeAutoUpdate = {
    failed: {
      on: false,
      lastCheck: iso(Date.now() - 3 * MIN),
      lastResult:
        "failed: The update from 3118a3d0494e to d9350acf1b2e failed: the services do not answer after the restart. It restored the pre-update dump /var/backups/holographic-donkey/pre-update-3118a3d0494e-d9350acf1b2e.dump and runs 3118a3d0494e again. Auto-update is off.",
      failed: {
        at: iso(Date.now() - 3 * MIN),
        reason:
          "The update from 3118a3d0494e to d9350acf1b2e failed: the services do not answer after the restart. It restored the pre-update dump /var/backups/holographic-donkey/pre-update-3118a3d0494e-d9350acf1b2e.dump and runs 3118a3d0494e again.",
      },
    },
    on: {
      on: true,
      lastCheck: iso(Date.now() - 2 * MIN),
      lastResult: "no update: up to date at 3118a3d0494e",
      failed: null,
    },
    unknown: null,
  }[autoUpdate];
  route(
    "GET",
    "/api/admin/auto-update",
    active,
    () => json(200, { autoUpdate: fakeAutoUpdate }),
    admin,
  );
  // The hosts: one connected but full, so a turn that waits for room keeps
  // waiting, and one that is disconnected and never sent a report.
  const fakeHosts = [
    {
      id: "chocolate",
      connected: true,
      connectedSince: iso(Date.now() - 2 * DAY),
      capacity: {
        cpus: { total: 16, free: 0 },
        memoryMiB: { total: 63488, free: 2048 },
        diskGiB: { total: 500, free: 312 },
        gpus: [{ id: "0000:06:00.0", model: "RTX 4090", free: false }],
      },
      husks: 7,
    },
    {
      id: "vanilla",
      connected: false,
      connectedSince: null,
      capacity: null,
      husks: 0,
    },
  ];
  route(
    "GET",
    "/api/admin/hosts",
    active,
    () => json(200, { hosts: fakeHosts }),
    admin,
  );
  route(
    "GET",
    "/api/admin/invites",
    active,
    () =>
      json(200, {
        invites: [...invites.values()].map((i) => ({
          id: i.id,
          createdAt: i.createdAt,
          expiresAt: iso(i.expiresAt),
          usedAt: i.usedAt,
          usedByUserId: i.usedByUserId,
        })),
      }),
    admin,
  );
  route(
    "POST",
    "/api/admin/invites",
    active,
    () => {
      const invite: FakeInvite = {
        id: newId("inv"),
        token: randomToken(),
        createdAt: iso(),
        expiresAt: Date.now() + DAY,
        usedAt: null,
        usedByUserId: null,
      };
      invites.set(invite.id, invite);
      return json(201, {
        invite: {
          id: invite.id,
          url: `${webOrigin}/invite/${invite.token}`,
          expiresAt: iso(invite.expiresAt),
        },
      });
    },
    admin,
  );
  route(
    "DELETE",
    "/api/admin/invites/:id",
    active,
    (c) => {
      if (!c.params[0] || !invites.delete(c.params[0])) return notFound();
      return json(204, null);
    },
    admin,
  );

  // GitHub.

  route("GET", "/api/github/connection", active, (c) =>
    json(200, {
      connection: github.get(c.me().user.id) ?? null,
      installUrl: githubApp
        ? "https://github.com/apps/holographic-donkey/installations/new"
        : null,
    }),
  );
  route("POST", "/api/github/connect", active, (c) => {
    if (!githubApp) {
      return fail(409, "github-not-connected", "No GitHub App is configured.");
    }
    const { session } = c.me();
    session.githubState = randomToken(16);
    // A URL shaped like GitHub's authorize page. The dev server answers
    // `/dev/github-approve` in its place, as if the user approved.
    return json(200, {
      url: `https://github.com/login/oauth/authorize?client_id=fake&state=${session.githubState}`,
    });
  });
  route("GET", "/api/github/callback", active, (c) => {
    const { session, user } = c.me();
    const state = c.url.searchParams.get("state");
    const ok = state !== null && state === session.githubState;
    session.githubState = null;
    if (ok) {
      github.set(user.id, { login: `${user.username}-gh`, connectedAt: iso() });
    }
    return new Response(null, {
      status: 303,
      headers: {
        ...SECURITY_HEADERS,
        Location: ok
          ? "/settings/github?connected=1"
          : "/settings/github?error=csrf-invalid",
      },
    });
  });
  route(
    "DELETE",
    "/api/github/connection",
    active,
    (c) => {
      github.delete(c.me().user.id);
      return json(204, null);
    },
    { reauth: true },
  );
  route("GET", "/api/github/repos", active, (c) => {
    if (!github.has(c.me().user.id)) {
      return fail(409, "github-not-connected", "Connect GitHub first.");
    }
    return json(200, {
      repos: REPOS.map(({ id: _, ...repo }) => repo),
    });
  });

  // Projects.

  const ownProject = (c: Ctx) => {
    const project = c.params[0] ? projects.get(c.params[0]) : undefined;
    return project?.ownerUserId === c.me().user.id ? project : null;
  };
  route("GET", "/api/projects", active, (c) =>
    json(200, {
      projects: [...projects.values()].filter(
        (p) => p.ownerUserId === c.me().user.id,
      ),
    }),
  );
  route("POST", "/api/projects", active, (c) => {
    const { user } = c.me();
    if (!github.has(user.id)) {
      return fail(409, "github-not-connected", "Connect GitHub first.");
    }
    const repo = findRepo(str(c.body, "repo"));
    if (!repo) return fail(403, "repo-not-reachable", NOT_REACHABLE);
    const project: FakeProject = {
      id: newId("proj"),
      repo: repo.repo,
      baseBranch: str(c.body, "baseBranch") || repo.defaultBranch,
      huskSize:
        (c.body.huskSize as FakeProject["huskSize"]) ??
        (c.body.nestedIncus === true
          ? { cpus: 4, memoryMiB: 8192, diskGiB: 30 }
          : { cpus: 2, memoryMiB: 4096, diskGiB: 20 }),
      githubIdentity: c.body.githubIdentity === "bot" ? "bot" : "creator",
      nestedIncus: c.body.nestedIncus === true,
      ownerUserId: user.id,
      createdAt: iso(),
      template: null,
    };
    projects.set(project.id, project);
    buildTemplate(project);
    return json(201, { project, branchRules: { status: "unknown" } });
  });
  // Base branch rules (#43, #295): proj-1 is protected, proj-2 blocks
  // deletion for everyone and force-push with a ruleset that has a bypass
  // list, and a new project's rules cannot be read.
  route("GET", "/api/projects/:id/branch-rules", active, (c) => {
    const project = ownProject(c);
    if (!project) return notFound();
    const read = { status: "read", forcePushBypass: [], deletionBypass: [] };
    const branchRules =
      project.id === "proj-1"
        ? {
            ...read,
            forcePushBlocked: true,
            deletionBlocked: true,
            fullCheck: true,
          }
        : project.id === "proj-2"
          ? {
              ...read,
              forcePushBlocked: false,
              deletionBlocked: true,
              forcePushBypass: ["ruleset"],
              fullCheck: true,
            }
          : { status: "unknown" };
    return json(200, { branchRules });
  });
  route("GET", "/api/projects/:id", active, (c) => {
    const project = ownProject(c);
    return project ? json(200, { project }) : notFound();
  });
  route("PATCH", "/api/projects/:id", active, (c) => {
    const project = ownProject(c);
    if (!project) return notFound();
    // A re-point (#208): the same GitHub repo, by its ID, under a new name.
    const name = str(c.body, "repo");
    const moved = name ? findRepo(name) : undefined;
    if (name) {
      if (!github.has(c.me().user.id)) {
        return fail(409, "github-not-connected", "Connect GitHub first.");
      }
      if (!moved) return fail(403, "repo-not-reachable", NOT_REACHABLE);
      if (moved.id !== findRepo(project.repo)?.id) {
        return fail(
          409,
          "repo-mismatch",
          `${moved.repo} is another GitHub repo than ${project.repo}. A project can only follow its own repo to a new name.`,
        );
      }
    }
    const baseBranch = str(c.body, "baseBranch");
    if (baseBranch) project.baseBranch = baseBranch;
    if (c.body.huskSize) {
      project.huskSize = c.body.huskSize as FakeProject["huskSize"];
    }
    if (
      c.body.githubIdentity === "bot" ||
      c.body.githubIdentity === "creator"
    ) {
      project.githubIdentity = c.body.githubIdentity;
    }
    // A change of nested Incus rebuilds the template (#422). Turning it on
    // without a size raises the size to at least 4 CPU, 8 GiB, and 30 GiB.
    const nestedChanged =
      typeof c.body.nestedIncus === "boolean" &&
      c.body.nestedIncus !== project.nestedIncus;
    if (nestedChanged) {
      project.nestedIncus = c.body.nestedIncus === true;
      if (project.nestedIncus && !c.body.huskSize) {
        const old = project.huskSize;
        project.huskSize = {
          cpus: Math.max(old.cpus, 4),
          memoryMiB: Math.max(old.memoryMiB, 8192),
          diskGiB: Math.max(old.diskGiB, 30),
        };
      }
    }
    const renamed = moved !== undefined && moved.repo !== project.repo;
    if (moved) project.repo = moved.repo;
    if (renamed || nestedChanged) buildTemplate(project);
    return json(200, { project });
  });
  route("POST", "/api/projects/:id/rebuild", active, (c) => {
    const project = ownProject(c);
    if (!project) return notFound();
    // A build that already runs is not started again.
    if (project.template?.state !== "building") buildTemplate(project);
    return json(202, { project });
  });
  route("DELETE", "/api/projects/:id", active, (c) => {
    const project = ownProject(c);
    if (!project) return notFound();
    if ([...threads.values()].some((t) => t.projectId === project.id)) {
      return fail(409, "project-has-threads", "Project has threads.");
    }
    projects.delete(project.id);
    secrets.delete(secretScope("project", project.id));
    return json(204, null);
  });
  route("GET", "/api/projects/:id/secrets", active, (c) => {
    const project = ownProject(c);
    return project
      ? listSecrets(secretScope("project", project.id))
      : notFound();
  });
  route(
    "PUT",
    "/api/projects/:id/secrets/:name",
    active,
    (c) => {
      const project = ownProject(c);
      if (!project) return notFound();
      return putSecret(c, secretScope("project", project.id), c.params[1]);
    },
    { reauth: true },
  );
  route(
    "DELETE",
    "/api/projects/:id/secrets/:name",
    active,
    (c) => {
      const project = ownProject(c);
      if (!project) return notFound();
      return deleteSecret(secretScope("project", project.id), c.params[1]);
    },
    { reauth: true },
  );

  // Threads.

  route("GET", "/api/threads", active, (c) =>
    json(200, {
      threads: [...threads.values()]
        .filter((t) => t.memberIds.includes(c.me().user.id))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(threadView),
    }),
  );
  route("POST", "/api/threads", active, (c) => {
    const { user } = c.me();
    const project = projects.get(str(c.body, "projectId") ?? "");
    if (project?.ownerUserId !== user.id) return notFound();
    const thread: FakeThread = {
      id: newId("thread"),
      projectId: project.id,
      title: str(c.body, "title")?.trim() || `New thread on ${project.repo}`,
      creatorUserId: user.id,
      memberIds: [user.id],
      husk: null,
      activeTurnId: null,
      createdAt: iso(),
      updatedAt: iso(),
      events: [],
    };
    threads.set(thread.id, thread);
    return json(201, { thread: threadView(thread) });
  });
  route("GET", "/api/threads/:id", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    return thread ? json(200, { thread: threadView(thread) }) : notFound();
  });
  route("PATCH", "/api/threads/:id", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    if (thread.creatorUserId !== c.me().user.id) {
      return fail(403, "forbidden", "Creator only.");
    }
    thread.title = str(c.body, "title") ?? thread.title;
    touch(thread);
    return json(200, { thread: threadView(thread) });
  });
  route("DELETE", "/api/threads/:id", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    if (thread.creatorUserId !== c.me().user.id) {
      return fail(403, "forbidden", "Creator only.");
    }
    const running = thread.activeTurnId ? turns.get(thread.activeTurnId) : null;
    if (running) {
      finish(thread, running, {
        status: "failed",
        reason: HUSK_DELETED_REASON,
      });
    }
    threads.delete(thread.id);
    portals.delete(thread.id);
    closeSockets((d) => d.threadId === thread.id, 4404);
    return json(204, null);
  });
  route("POST", "/api/threads/:id/members", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    if (thread.creatorUserId !== c.me().user.id) {
      return fail(403, "forbidden", "Creator only.");
    }
    const username = (str(c.body, "username") ?? "").trim().toLowerCase();
    const user = [...users.values()].find((u) => u.username === username);
    if (!user) return fail(404, "user-not-found", "No such user.");
    if (!thread.memberIds.includes(user.id)) thread.memberIds.push(user.id);
    touch(thread);
    return json(201, { thread: threadView(thread) });
  });
  route("DELETE", "/api/threads/:id/members/:userId", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    const target = c.params[1];
    const me = c.me().user.id;
    if (!thread || !target || !thread.memberIds.includes(target)) {
      return notFound();
    }
    if (target === thread.creatorUserId) {
      return fail(403, "forbidden", "The creator cannot be removed.");
    }
    if (me !== thread.creatorUserId && me !== target) {
      return fail(403, "forbidden", "Creator only.");
    }
    thread.memberIds = thread.memberIds.filter((id) => id !== target);
    closeSockets((d) => d.threadId === thread.id && d.userId === target, 4403);
    touch(thread);
    return json(204, null);
  });
  const portalView = (threadId: string, p: FakePortal) => ({
    port: p.port,
    url: `https://${threadId}-p${p.port}.${PORTAL_DOMAIN}/`,
    title: p.title,
    createdBy: p.createdBy,
    createdAt: p.createdAt,
  });
  /** The thread's portals, as a list that the caller can change. */
  const portalsToChange = (threadId: string) => {
    const found = portals.get(threadId) ?? [];
    portals.set(threadId, found);
    return found;
  };
  route("GET", "/api/threads/:id/portals", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    return json(200, {
      portals: (portals.get(thread.id) ?? [])
        .toSorted((a, b) => a.port - b.port)
        .map((p) => portalView(thread.id, p)),
    });
  });
  route("POST", "/api/threads/:id/portals", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    const port = c.body.port;
    if (
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < MIN_PORT ||
      port > MAX_PORT
    ) {
      return fail(400, "invalid-port", "The port is not valid.");
    }
    const all = portalsToChange(thread.id);
    const found = all.find((p) => p.port === port);
    if (found) return json(200, { portal: portalView(thread.id, found) });
    if (all.length >= MAX_PORTALS) {
      return fail(409, "portal-limit", "Too many portals.");
    }
    const portal: FakePortal = {
      port,
      title: null,
      createdBy: c.me().user.id,
      createdAt: iso(),
    };
    all.push(portal);
    return json(201, { portal: portalView(thread.id, portal) });
  });
  route("DELETE", "/api/threads/:id/portals/:port", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    // A port that is not registered answers 204 too (#78 Scope B).
    const all = portals.get(thread.id) ?? [];
    const at = all.findIndex((p) => String(p.port) === c.params[1]);
    if (at >= 0) all.splice(at, 1);
    return json(204, null);
  });
  route("GET", "/api/threads/:id/services", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    return json(200, { services: thread.services ?? null });
  });
  route("GET", "/api/threads/:id/turns", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    return json(200, {
      turns: [...turns.values()].filter((t) => t.threadId === thread.id),
    });
  });
  route("POST", "/api/threads/:id/messages", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    const { user } = c.me();
    const turnId = str(c.body, "turnId");
    const text = str(c.body, "text")?.trim() ?? "";
    if (turnId === null || text === "") {
      return fail(400, "invalid-request", "turnId and text are required", {
        issues: [{ path: ["text"], message: "Required" }],
      });
    }
    // No `model` means the sender's default; null means Claude Code's own.
    const model =
      "model" in c.body
        ? ModelChoiceSchema.nullable().safeParse(c.body.model)
        : { success: true as const, data: defaultModels.get(user.id) ?? null };
    if (!model.success) {
      return fail(400, "invalid-request", "model is not a model.", {
        issues: [{ path: ["model"], message: "Invalid" }],
      });
    }
    // `effort` works in the same way as `model`.
    const effort =
      "effort" in c.body
        ? EffortSchema.nullable().safeParse(c.body.effort)
        : { success: true as const, data: defaultEfforts.get(user.id) ?? null };
    if (!effort.success) {
      return fail(400, "invalid-request", "effort is not an effort.", {
        issues: [{ path: ["effort"], message: "Invalid" }],
      });
    }
    const existing = turns.get(turnId);
    if (existing) {
      return existing.threadId === thread.id &&
        existing.senderUserId === user.id
        ? json(202, { turn: existing })
        : fail(409, "conflict", "turnId already used.");
    }
    if (!credentials.has(user.id)) {
      return fail(409, "anthropic-credential-missing", "No credential.");
    }
    const turn: FakeTurn = {
      id: turnId,
      threadId: thread.id,
      senderUserId: user.id,
      text,
      model: model.data,
      effort: effort.data,
      status: "queued",
      reason: null,
      waiting: null,
      createdAt: iso(),
      startedAt: null,
      endedAt: null,
      usage: noUsage(),
    };
    turns.set(turnId, turn);
    // A blocked thread fails each new turn at once and starts no husk.
    if (thread.restoreFailed) {
      broadcast(thread, { type: "turn", turn });
      finish(thread, turn, {
        status: "failed",
        reason: restoreFailedReason(thread.restoreFailed.message),
      });
      return json(202, { turn });
    }
    // A message is an interaction, and wakes a paused or stopped husk.
    if (thread.husk === null) {
      thread.husk = {
        state: "creating",
        lastUsedAt: Date.now(),
        restored: null,
      };
    } else {
      thread.husk.lastUsedAt = Date.now();
    }
    broadcast(thread, { type: "turn", turn });
    setTimeout(() => pump(thread), 400);
    return json(202, { turn });
  });
  route("POST", "/api/threads/:id/turns/:turnId/cancel", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    const turn = c.params[1] ? turns.get(c.params[1]) : undefined;
    if (!thread || turn?.threadId !== thread.id) return notFound();
    if (turn.status === "queued") {
      turn.status = "cancelled";
      turn.waiting = null;
      turn.endedAt = iso();
      broadcast(thread, { type: "turn", turn });
      pump(thread);
    } else if (turn.status === "running") {
      // A running turn ends when the runner confirms.
      setTimeout(() => finish(thread, turn, { status: "cancelled" }), 300);
    } else {
      return fail(409, "turn-ended", "Turn ended.");
    }
    return json(202, { turn });
  });
  route("POST", "/api/threads/:id/start-fresh", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    if (!thread.restoreFailed) {
      return fail(
        409,
        "not-blocked",
        "This thread has no failed restore to start fresh from.",
      );
    }
    if (thread.backupHostOffline) {
      // The host comes back before the next try.
      thread.backupHostOffline = false;
      return fail(
        502,
        "backup-delete-failed",
        "The host did not delete the saved work. Nothing changed. Try again later.",
      );
    }
    thread.restoreFailed = null;
    thread.notices = [
      ...(thread.notices ?? []),
      {
        message: `${c.me().user.username} chose Start fresh. The saved work of the last husk is deleted. The next turn starts a new husk and a new Claude Code session.`,
        at: iso(),
      },
    ];
    touch(thread);
    return json(204, null);
  });
  route("GET", "/api/threads/:id/events", active, (c) => {
    const thread = memberThread(c, c.params[0]);
    if (!thread) return notFound();
    const afterSeq = Number(c.url.searchParams.get("afterSeq") ?? 0) || 0;
    const limit = Math.min(
      1000,
      Number(c.url.searchParams.get("limit") ?? 500) || 500,
    );
    const events = thread.events
      .filter((e) => e.seq > afterSeq)
      .slice(0, limit);
    return json(200, {
      events,
      nextAfterSeq: events.at(-1)?.seq ?? afterSeq,
    });
  });

  /** Answers one request, or upgrades it to the thread stream WebSocket. */
  async function handle(
    request: Request,
    server: Server<StreamData>,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const method = request.method;
    const session = sessionFrom(request);

    const stream = url.pathname.match(/^\/api\/threads\/([^/]+)\/stream$/);
    if (stream && method === "GET") {
      if (!originOk(request))
        return fail(403, "origin-mismatch", "Bad origin.");
      if (session?.stage !== "active") {
        return fail(401, "unauthenticated", "Log in.");
      }
      const thread = threads.get(stream[1] ?? "");
      if (!thread?.memberIds.includes(session.userId)) return notFound();
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0) || 0;
      const data = {
        threadId: thread.id,
        userId: session.userId,
        sid: session.sid,
        afterSeq,
        terminal: null,
      };
      if (server.upgrade(request, { data })) return undefined;
      return fail(400, "invalid-request", "Expected a WebSocket upgrade.");
    }

    const terminal = url.pathname.match(/^\/api\/threads\/([^/]+)\/terminal$/);
    if (terminal && method === "GET") {
      if (!originOk(request))
        return fail(403, "origin-mismatch", "Bad origin.");
      if (session?.stage !== "active") {
        return fail(401, "unauthenticated", "Log in.");
      }
      const thread = threads.get(terminal[1] ?? "");
      if (!thread?.memberIds.includes(session.userId)) return notFound();
      const size = parseTerminalSize(url);
      if (!size) return fail(400, "invalid-request", "Bad cols or rows.");
      const data = {
        threadId: thread.id,
        userId: session.userId,
        sid: session.sid,
        afterSeq: 0,
        terminal: size,
      };
      if (server.upgrade(request, { data })) return undefined;
      return fail(400, "invalid-request", "Expected a WebSocket upgrade.");
    }

    if (method !== "GET") {
      if (!originOk(request))
        return fail(403, "origin-mismatch", "Bad origin.");
      const sent = request.headers.get("X-CSRF-Token");
      const expected = session
        ? session.csrfToken
        : readCookies(request).get("__Host-hd_csrf");
      const known = session !== null || preLoginCsrf.has(expected ?? "");
      if (!sent || sent !== expected || !known) {
        return fail(403, "csrf-invalid", "Missing or wrong CSRF token.");
      }
    }
    let body: Body = {};
    const text = await request.text();
    if (text !== "") {
      const type = request.headers.get("Content-Type") ?? "";
      if (!type.startsWith("application/json")) {
        return fail(415, "unsupported-media-type", "Send JSON.");
      }
      try {
        const value: unknown = JSON.parse(text);
        if (
          typeof value !== "object" ||
          value === null ||
          Array.isArray(value)
        ) {
          throw new Error("not an object");
        }
        body = value as Body;
      } catch {
        return fail(400, "invalid-request", "The body is not a JSON object.");
      }
    }

    for (const r of routes) {
      if (r.method !== method) continue;
      const match = url.pathname.match(r.pattern);
      if (!match) continue;
      const ctx: Ctx = {
        request,
        url,
        params: match.slice(1).map(decodeURIComponent),
        body,
        session,
        me: () => {
          if (!session) throw new Error("route needs a session");
          return { session, user: userOf(session.userId) };
        },
      };
      if (r.access !== "none" && r.access !== "optional") {
        if (!session) return fail(401, "unauthenticated", "Log in.");
        if (r.access !== "any" && !r.access.includes(session.stage)) {
          return fail(403, "second-factor-required", "Second factor required.");
        }
      }
      if (r.admin && !ctx.me().user.isAdmin) {
        return fail(403, "forbidden", "Admins only.");
      }
      const needsReauth =
        typeof r.reauth === "function" ? r.reauth(ctx) : r.reauth;
      if (needsReauth && (session?.reauthUntil ?? 0) <= Date.now()) {
        return fail(403, "reauth-required", "Authenticate again.");
      }
      return r.run(ctx);
    }
    return notFound();
  }

  // Terminal sockets are in `sockets` too, so a member removal or a thread
  // delete closes them with 4403 or 4404.
  const terminals = createFakeTerminals({
    wait(threadId, userId) {
      const thread = threads.get(threadId);
      const state = thread?.husk?.state;
      if (!thread || state === "running") return null;
      if (state === "paused" || state === "stopped") return "wake";
      if (state === "creating" || state === "failed" || state === "deleted") {
        return { refuse: "Send a message to start the husk." };
      }
      // No husk: a terminal open starts one on the opener's cap, as a turn.
      const user = userOf(userId);
      const cap = user.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_TURNS;
      const running = [...turns.values()].filter(
        (t) => t.senderUserId === userId && t.status === "running",
      ).length;
      if (running >= cap) return "cap";
      const project = projects.get(thread.projectId);
      if (
        project?.template?.state === "building" &&
        !readyTemplates.has(project.id)
      ) {
        return "template";
      }
      return "start";
    },
    started(threadId) {
      const thread = threads.get(threadId);
      if (!thread) return;
      thread.husk = {
        state: "running",
        lastUsedAt: Date.now(),
        restored: thread.husk?.restored ?? null,
      };
      touch(thread);
    },
    paused(threadId) {
      const thread = threads.get(threadId);
      if (!thread?.husk) return;
      thread.husk = { ...thread.husk, state: "paused" };
      touch(thread);
    },
  });

  const websocket: WebSocketHandler<StreamData> = {
    open(ws) {
      sockets.add(ws);
      if (ws.data.terminal) return terminals.open(ws);
      const thread = threads.get(ws.data.threadId);
      for (const { seq, event } of thread?.events ?? []) {
        if (seq > ws.data.afterSeq)
          send(ws, { type: "agent-event", seq, event });
      }
      // As the real server does, after the stored events (#79 D8).
      send(ws, { type: "services", services: thread?.services ?? null });
    },
    close(ws) {
      sockets.delete(ws);
      terminals.close(ws);
    },
    message(ws, data) {
      // The browser sends nothing on the thread stream.
      if (ws.data.terminal) terminals.message(ws, data);
    },
  };

  return {
    handle,
    websocket,
    /** Ends the recent authentication of every session, to test reauth. */
    expireRecentAuth() {
      for (const session of sessions.values()) session.reauthUntil = 0;
    },
    /**
     * Stands in for GitHub's authorize page: sends the browser to the
     * callback with its session's `state`, as if the user approved.
     */
    approveGithub(request: Request) {
      const state = sessionFrom(request)?.githubState ?? "none";
      return new Response(null, {
        status: 303,
        headers: {
          Location: `/api/github/callback?code=fake-code&state=${state}`,
        },
      });
    },
  };
}
