import type { z } from "zod";
import type { Session, Stage, User } from "./auth/sessions.ts";

// Routing, errors, cookies, and the security headers for the browser API.
// The request rules themselves (Origin, CSRF, session stage, reauth) are
// applied in one place, in app.ts, from each route's declaration here.

export const SESSION_COOKIE = "__Host-hd_session";
export const CSRF_COOKIE = "__Host-hd_csrf";

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export type ErrorCode =
  | "invalid-request"
  | "weak-password"
  | "invalid-name"
  | "reserved-name"
  | "invalid-value"
  | "unauthenticated"
  | "invalid-credentials"
  | "origin-mismatch"
  | "csrf-invalid"
  | "second-factor-required"
  | "reauth-required"
  | "forbidden"
  | "repo-not-reachable"
  | "not-found"
  | "invite-invalid"
  | "user-not-found"
  | "conflict"
  | "username-taken"
  | "last-second-factor"
  | "github-not-connected"
  | "anthropic-credential-missing"
  | "turn-ended"
  | "project-has-threads"
  | "too-many-secrets"
  | "unsupported-media-type"
  | "rate-limited"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  "invalid-request": 400,
  "weak-password": 400,
  "invalid-name": 400,
  "reserved-name": 400,
  "invalid-value": 400,
  unauthenticated: 401,
  "invalid-credentials": 401,
  "origin-mismatch": 403,
  "csrf-invalid": 403,
  "second-factor-required": 403,
  "reauth-required": 403,
  forbidden: 403,
  "repo-not-reachable": 403,
  "not-found": 404,
  "invite-invalid": 404,
  "user-not-found": 404,
  conflict: 409,
  "username-taken": 409,
  "last-second-factor": 409,
  "github-not-connected": 409,
  "anthropic-credential-missing": 409,
  "turn-ended": 409,
  "project-has-threads": 409,
  "too-many-secrets": 409,
  "unsupported-media-type": 415,
  "rate-limited": 429,
  internal: 500,
};

export class HttpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }

  get status(): number {
    return STATUS[this.code];
  }

  toResponse(): Response {
    return Response.json(
      { error: { code: this.code, message: this.message, ...this.extra } },
      { status: this.status, headers: this.headers },
    );
  }
}

export const notFound = () => new HttpError("not-found", "Not found.");

export interface Auth {
  session: Session;
  user: User;
}

export interface Ctx {
  req: Request;
  url: URL;
  params: Record<string, string>;
  ip: string;
  userAgent: string;
  /** The session, if the request has a live one. */
  auth?: Auth;
  /** Cookies to set on the response. */
  cookies: string[];
}

/** A context whose route requires a session. */
export type AuthedCtx = Ctx & { auth: Auth };

/**
 * Who may call a route:
 * - `public`: anyone, with or without a session.
 * - a list of stages: a session in one of these stages.
 */
export type Access = "public" | Stage[];

export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  pattern: string;
  access: Access;
  /** Needs a recent authentication (POST /api/auth/reauth). */
  reauth?: boolean | ((ctx: AuthedCtx) => boolean);
  admin?: boolean;
  handler: (ctx: Ctx) => Promise<Response> | Response;
}

export interface Matched {
  route: Route;
  params: Record<string, string>;
}

/** Matches `/api/threads/:id` style patterns. */
export class Router {
  private readonly routes: { route: Route; regex: RegExp; keys: string[] }[] =
    [];

  add(...routes: Route[]): void {
    for (const route of routes) {
      const keys: string[] = [];
      const source = route.pattern
        .split("/")
        .map((part) => {
          if (!part.startsWith(":")) {
            return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          }
          keys.push(part.slice(1));
          return "([^/]+)";
        })
        .join("/");
      this.routes.push({ route, regex: new RegExp(`^${source}$`), keys });
    }
  }

  /** Returns the match, `method-not-allowed` if only the method differs, or undefined. */
  match(
    method: string,
    path: string,
  ): Matched | "method-not-allowed" | undefined {
    let pathMatched = false;
    for (const { route, regex, keys } of this.routes) {
      const found = regex.exec(path);
      if (!found) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params: Record<string, string> = {};
      keys.forEach((key, index) => {
        params[key] = decodeURIComponent(found[index + 1] as string);
      });
      return { route, params };
    }
    return pathMatched ? "method-not-allowed" : undefined;
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    if (name && !(name in cookies)) cookies[name] = part.slice(at + 1).trim();
  }
  return cookies;
}

/** A `__Host-` cookie: Secure, HttpOnly, SameSite=Lax, Path=/, no Domain. */
export function hostCookie(
  name: string,
  value: string,
  maxAgeSeconds?: number,
): string {
  const age = maxAgeSeconds === undefined ? "" : `; Max-Age=${maxAgeSeconds}`;
  return `${name}=${value}; Secure; HttpOnly; SameSite=Lax; Path=/${age}`;
}

export function clearCookie(name: string): string {
  return hostCookie(name, "", 0);
}

/** Parses a JSON body against a schema, or throws 400 invalid-request. */
export async function body<T extends z.ZodType>(
  ctx: Ctx,
  schema: T,
): Promise<z.infer<T>> {
  let value: unknown;
  try {
    const text = await ctx.req.text();
    value = text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError("invalid-request", "The body is not JSON.");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.map(String),
      message: issue.message,
    }));
    const first = issues[0];
    throw new HttpError(
      "invalid-request",
      first
        ? `${first.path.join(".") || "body"}: ${first.message}`
        : "Invalid.",
      { issues },
    );
  }
  return result.data;
}

export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}
