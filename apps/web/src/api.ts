import {
  type Capacity,
  type Effort,
  ENV_VALUE_MAX_BYTES,
  type HuskSize,
  type ModelChoice,
  RESERVED_ENV_NAME_PREFIXES,
  RESERVED_ENV_NAMES,
  type ServicesReport,
} from "@holographic-donkey/protocol";
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

// Types and a client for the browser ↔ thread server API spec on #24
// (https://github.com/albany-raccoon-collective/holographic-donkey/issues/24#issuecomment-7574320717).
//
// The client keeps the CSRF token in memory only. It never reads cookies and
// never puts a token in browser storage: the session lives in the server's
// HttpOnly `__Host-hd_session` cookie.

export type Stage = "second-factor" | "enroll" | "active";
export type User = {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
};
export type Session = { user: User; stage: Stage };
export type AuthResult = Session & { csrfToken: string };

export type { Effort, HuskSize, ModelChoice };
export type Project = {
  id: string;
  repo: string;
  baseBranch: string;
  huskSize: HuskSize;
  githubIdentity: "creator" | "bot";
  /** The template installs Incus, so husks can launch VMs (#422). */
  nestedIncus: boolean;
  ownerUserId: string;
  createdAt: string;
  /** The project's newest setup template build. Null until the first build starts. */
  template: Template | null;
};
/**
 * Whether GitHub blocks force-push and deletion on a project's base branch
 * for everyone (#43, #295). `unknown`: the server could not read the
 * branch's rules.
 */
export type BranchRules =
  | {
      status: "read";
      forcePushBlocked: boolean;
      deletionBlocked: boolean;
      /** The rules that block force-push but that some actors can bypass. */
      forcePushBypass: BranchBypass[];
      deletionBypass: BranchBypass[];
      /**
       * False if the server could not read classic protection or a
       * ruleset's bypass list, so the result is from the rulesets only.
       */
      fullCheck: boolean;
    }
  | { status: "unknown" };
/** `ruleset`: a ruleset with a bypass list. `classic`: classic protection that does not apply to admins. */
export type BranchBypass = "ruleset" | "classic";
export type Template = {
  state: "building" | "ready" | "failed";
  commit: string | null;
  builtAt: string | null;
  reason: string | null;
};
export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
};
export type ApiTurn = {
  id: string;
  threadId: string;
  senderUserId: string;
  text: string;
  /** The model the turn runs with. Null is Claude Code's own default. */
  model: ModelChoice | null;
  /** The effort the turn runs with. Null is Claude Code's own default. */
  effort: Effort | null;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  reason: string | null;
  /** Why a queued turn waits. Null when the turn is not queued. */
  waiting: TurnWaiting | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  usage: Usage;
};
export type TurnWaiting = "cap" | "room" | "template";
export type HuskState =
  | "pending"
  | "creating"
  | "running"
  | "paused"
  | "stopped"
  | "deleted"
  | "failed";
export type Thread = {
  id: string;
  projectId: string;
  repo: string;
  title: string;
  creatorUserId: string;
  members: User[];
  husk: Husk | null;
  activeTurnId: string | null;
  /**
   * Set while a failed restore blocks the thread (#132). `message` is the
   * host's error, at most 500 characters. Start fresh clears it.
   */
  restoreFailed: { message: string; at: string } | null;
  /** The last 50 lines the server posted in the thread, oldest first. */
  notices: ThreadNotice[];
  createdAt: string;
  updatedAt: string;
};
export type ThreadNotice = {
  message: string;
  /** `secrets-too-large` (#111), or null for a plain notice. */
  kind?: string | null;
  at: string;
};
export type Husk = {
  state: HuskState;
  /** The later of the last agent work and the last interaction. */
  lastUsedAt: string;
  /** When a paused husk stops, if nobody uses it first. */
  stopsAt: string | null;
  /** When a paused or stopped husk is deleted, if nobody uses it first. */
  deletesAt: string | null;
  /** False: the husk could not restore the thread's earlier husk. */
  restored: boolean | null;
};
/** The most portals in one thread (#78 D7). */
export const MAX_PORTALS = 16;
/** The lowest and highest port that a portal can use. */
export const MIN_PORT = 1;
export const MAX_PORT = 65535;
/** A port of the thread's husk that members open at `url` (#78 D7). */
export type Portal = {
  port: number;
  url: string;
  /** The title of the service on the port, from the untrusted husk (#161). */
  title: string | null;
  /** The ID of the user who added the portal, or null if a service did. */
  createdBy: string | null;
  createdAt: string;
};
export type Passkey = {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string;
};
export type SecondFactors = {
  totp: boolean;
  passkeys: Passkey[];
  recoveryCodesLeft: number;
};
/** The response to adding a TOTP app or a passkey. */
export type FactorAdded = {
  recoveryCodes?: string[];
  stage: Stage;
  csrfToken: string;
};
export type SessionInfo = {
  id: string;
  current: boolean;
  stage: Stage;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  userAgent: string;
  ip: string;
};
export type AnthropicCredential = {
  kind: "api-key" | "subscription";
  last4: string;
  updatedAt: string;
};
/**
 * A personal or project secret. The API never sends its value. `reserved` is
 * true for a name that became reserved after the server stored the secret;
 * the server never sends such a secret to a husk.
 */
export type SecretInfo = { name: string; updatedAt: string; reserved: boolean };
export type AdminUser = User & {
  hasSecondFactor: boolean;
  /** How many turns the user can run at one time. Null: the server default. */
  maxConcurrentTurns: number | null;
  createdAt: string;
};
/** A host agent, as `GET /api/admin/hosts` returns it. */
export type HostInfo = {
  id: string;
  /** Whether the host agent is connected now, from the live connection. */
  connected: boolean;
  connectedSince: string | null;
  /** The host's last capacity report. Null: it never sent one. */
  capacity: Capacity | null;
  /** How many husks are placed on the host and not deleted or failed. */
  husks: number;
};
/**
 * The auto-update state that `hd-setup` pushes into hd-control, as
 * `GET /api/admin/auto-update` returns it. Null: the server cannot read it.
 */
export type AutoUpdateInfo = {
  on: boolean;
  lastCheck: string | null;
  lastResult: string | null;
  /** The last failed auto-update, until a successful update or `on`. */
  failed: { at: string | null; reason: string } | null;
} | null;
export type InviteInfo = {
  id: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedByUserId: string | null;
};
export type Repo = { repo: string; private: boolean; defaultBranch: string };
export type PasskeyRequestOptions = PublicKeyCredentialRequestOptionsJSON;
export type PasskeyCreationOptions = PublicKeyCredentialCreationOptionsJSON;

/**
 * The latest services report of a thread's husk (#79 D8). Every string in it
 * comes from the husk, which is untrusted.
 */
export type ServicesView = ServicesReport & { updatedAt: string };

/** One text frame on the thread stream WebSocket. */
export type StreamFrame =
  | { type: "agent-event"; seq: number; event: unknown }
  | { type: "turn"; turn: ApiTurn }
  | { type: "thread"; thread: Thread }
  /** `null` means the husk sent no report yet. */
  | { type: "services"; services: ServicesView | null };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** The spec's error code, or null when the response had no error body. */
    readonly code: string | null,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
}

const CHANGES_DATA = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export class Api {
  private csrfToken: string | null = null;
  /** When the session's recent authentication ends, from the server. */
  private reauthUntil: number | null = null;
  private reauthPending: Promise<boolean> | null = null;
  /**
   * Asks the user to authenticate again after a 403 `reauth-required`.
   * Resolves true when they did, so the request is sent once more.
   */
  onReauthRequired: (() => Promise<boolean>) | null = null;
  /** Called on 401 `unauthenticated`, such as when the session expired. */
  onUnauthenticated: (() => void) | null = null;

  constructor(
    private readonly base = "",
    private readonly fetchFn: (
      url: string,
      init: RequestInit,
    ) => Promise<Response> = (url, init) => fetch(url, init),
  ) {}

  /** Forgets the CSRF token and recent authentication, such as after logout. */
  forgetSession() {
    this.csrfToken = null;
    this.reauthUntil = null;
  }

  get<T>(path: string) {
    return this.request<T>("GET", path);
  }
  post<T>(path: string, body: unknown = {}) {
    return this.request<T>("POST", path, body);
  }
  put<T>(path: string, body: unknown) {
    return this.request<T>("PUT", path, body);
  }
  patch<T>(path: string, body: unknown) {
    return this.request<T>("PATCH", path, body);
  }
  delete<T = void>(path: string) {
    return this.request<T>("DELETE", path);
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (CHANGES_DATA.has(method)) {
      // With no session, the server checks the token against the
      // `__Host-hd_csrf` cookie that `GET /api/auth/csrf` sets.
      if (this.csrfToken === null) await this.get("/api/auth/csrf");
      headers["X-CSRF-Token"] = this.csrfToken ?? "";
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await this.fetchFn(this.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const data: unknown =
      response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      const error = toApiError(response, data);
      if (error.code === "reauth-required" && !retried) {
        if (await this.reauthenticate()) {
          return this.request<T>(method, path, body, true);
        }
      }
      if (error.code === "unauthenticated") this.onUnauthenticated?.();
      throw error;
    }
    if (isRecord(data) && typeof data.csrfToken === "string") {
      this.csrfToken = data.csrfToken;
    }
    if (isRecord(data) && "reauthUntil" in data) {
      this.reauthUntil =
        typeof data.reauthUntil === "string"
          ? Date.parse(data.reauthUntil)
          : null;
    }
    return data as T;
  }

  /**
   * Runs a sensitive action, the ones marked (reauth) in the spec. If the
   * session has no recent authentication, it asks for it first. The server
   * still decides: a 403 `reauth-required` asks again and retries once.
   */
  async sensitive<T>(action: () => Promise<T>): Promise<T> {
    const fresh = this.reauthUntil !== null && this.reauthUntil > Date.now();
    if (!fresh && !(await this.reauthenticate())) {
      throw new ApiError(403, "reauth-required", "Reauthentication cancelled.");
    }
    return action();
  }

  /** Shares one prompt between requests that need it at the same time. */
  private reauthenticate(): Promise<boolean> {
    if (!this.onReauthRequired) return Promise.resolve(false);
    this.reauthPending ??= this.onReauthRequired().finally(() => {
      this.reauthPending = null;
    });
    return this.reauthPending;
  }
}

function toApiError(response: Response, data: unknown): ApiError {
  const error = isRecord(data) && isRecord(data.error) ? data.error : {};
  const header = Number(response.headers.get("Retry-After"));
  const retryAfter =
    typeof error.retryAfterSeconds === "number"
      ? error.retryAfterSeconds
      : Number.isFinite(header) && header > 0
        ? header
        : null;
  return new ApiError(
    response.status,
    typeof error.code === "string" ? error.code : null,
    typeof error.message === "string"
      ? error.message
      : `The server answered ${response.status} ${response.statusText}.`,
    retryAfter,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The client the web UI uses: same origin, the browser's own fetch. */
export const api = new Api();

/** "a, b, or c" */
const orList = (items: readonly string[]) =>
  new Intl.ListFormat("en-US", { type: "disjunction" }).format(items);

const errorTexts: Record<string, string> = {
  "invalid-credentials": "The username, password, or code is not correct.",
  "weak-password":
    "That password is on the list of common passwords. Choose another one.",
  "username-taken": "That username is taken.",
  "invite-invalid":
    "This invite link does not work. It was used, it expired, or an admin deleted it.",
  "github-not-connected": "Connect GitHub first.",
  "repo-not-reachable": "The GitHub App cannot reach this repository.",
  "anthropic-credential-missing":
    "Add your Anthropic credential in Account settings before you send a message.",
  "last-second-factor":
    "You cannot remove your last second factor. Add another one first.",
  "invalid-name":
    "A name starts with a letter or _, and has only letters, digits, and _ (128 characters or fewer).",
  "reserved-name": `That name is reserved. Do not use ${orList(RESERVED_ENV_NAMES)}, or a name that starts with ${orList(RESERVED_ENV_NAME_PREFIXES)}.`,
  "invalid-value": `A value must have 1 to ${ENV_VALUE_MAX_BYTES.toLocaleString("en-US")} bytes and no NUL character.`,
  "too-many-secrets": "This scope has 100 secrets. Delete one first.",
  "turn-ended": "This turn already ended.",
  "not-blocked":
    "This thread has no failed restore now, so there is nothing to start fresh from.",
  "backup-delete-failed":
    "The host did not delete the saved work, so nothing changed. The host can be offline. Try again later.",
  "invalid-port": `A port is a whole number from ${MIN_PORT} to ${MAX_PORT}.`,
  "portal-limit": `This thread has ${MAX_PORTALS} portals, the maximum. Delete one first.`,
  "project-has-threads": "Delete the threads of this project first.",
  "reauth-required": "You must confirm your identity to do this.",
  "user-not-found": "No user has that username.",
  "not-found": "It does not exist, or you do not have access to it.",
  forbidden: "You do not have access to this.",
  "second-factor-required": "Verify your second factor first.",
  unauthenticated: "Your session ended. Log in again.",
};

/**
 * A message for a failed authenticator code. The server rejects a code the
 * account already used in its time window with the same error as a wrong one.
 */
export function totpErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "invalid-credentials") {
    return "That code is not correct, or it was used already. Each code works one time: wait for the next code in your authenticator app, then try again.";
  }
  return errorText(error);
}

/** A message for the user about a failed request. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "rate-limited") {
      return error.retryAfterSeconds === null
        ? "Too many attempts. Wait, then try again."
        : `Too many attempts. Try again in ${error.retryAfterSeconds} seconds.`;
    }
    return (error.code && errorTexts[error.code]) ?? error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
