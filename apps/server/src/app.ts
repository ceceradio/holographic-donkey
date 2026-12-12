import { join, normalize, sep } from "node:path";
import { createModelProxy } from "@holographic-donkey/model-proxy";
import type { Frame, Transport } from "@holographic-donkey/protocol";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { AuditLog } from "./audit.ts";
import { RateLimitedError, RateLimiter } from "./auth/rate-limit.ts";
import { Challenges, SecondFactors } from "./auth/second-factor.ts";
import { Sessions } from "./auth/sessions.ts";
import type { Config } from "./config.ts";
import { type SecretBox, safeEqual, sha256 } from "./crypto.ts";
import { type Db, one } from "./db.ts";
import { ThreadEvents } from "./events.ts";
import type { GithubApp } from "./github.ts";
import {
  type Auth,
  CSRF_COOKIE,
  type Ctx,
  HttpError,
  parseCookies,
  Router,
  SECURITY_HEADERS,
  SESSION_COOKIE,
} from "./http.ts";
import { HostHub } from "./hub.ts";
import type { Kv } from "./kv.ts";
import type { Logger } from "./log.ts";
import { PgModelProxyStore } from "./model-proxy-store.ts";
import { adminRoutes } from "./routes/admin.ts";
import { authRoutes } from "./routes/auth.ts";
import { githubConnections, githubRoutes } from "./routes/github.ts";
import { meRoutes } from "./routes/me.ts";
import { projectRoutes } from "./routes/projects.ts";
import { secretRoutes } from "./routes/secrets.ts";
import {
  memberThread,
  storedEvents,
  threadRoutes,
  threadView,
} from "./routes/threads.ts";
import { Secrets } from "./secrets.ts";
import type { Services } from "./services.ts";
import { Templates } from "./templates.ts";
import { Turns } from "./turns.ts";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const STREAM_PATH = /^\/api\/threads\/([^/]+)\/stream$/;

export interface AppDeps {
  config: Config;
  db: Db;
  kv: Kv;
  log: Logger;
  box: SecretBox;
  github?: GithubApp;
  /** Where the model proxy sends calls, and how. Tests stub Anthropic here. */
  anthropic?: { upstream?: string; fetch?: typeof fetch };
  now?: () => Date;
  heartbeatIntervalMs?: number;
  /** How long a turn waits for a host's job result. */
  jobTimeoutMs?: number;
}

type StreamData = {
  kind: "thread";
  threadId: string;
  userId: string;
  sessionId: string;
  afterSeq: number;
  unsubscribe?: () => void;
};
type HostData = { kind: "host"; hostId: string; transport?: WsTransport };

/** A host agent's WebSocket as a protocol Transport. */
class WsTransport implements Transport {
  closed = false;
  onFrame?: (frame: Frame) => void;
  onClose?: () => void;

  constructor(private readonly ws: ServerWebSocket<HostData>) {}

  send(frame: Frame): void {
    if (!this.closed) this.ws.send(frame);
  }

  close(): void {
    if (this.closed) return;
    this.ws.close();
    this.ended();
  }

  ended(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onClose?.());
  }
}

export interface App {
  services: Services;
  modelProxyStore: PgModelProxyStore;
  /** The web UI and browser API. */
  web: {
    fetch(
      req: Request,
      server: Server<StreamData>,
    ): Promise<Response | undefined>;
    websocket: WebSocketHandler<StreamData>;
  };
  /** Host agents and the model proxy. Husks reach only this listener. */
  husk: {
    fetch(
      req: Request,
      server: Server<HostData>,
    ): Promise<Response | undefined>;
    websocket: WebSocketHandler<HostData>;
  };
  close(): void;
}

export function createApp(deps: AppDeps): App {
  const now = deps.now ?? (() => new Date());
  const { db, log, config } = deps;
  const sessions = new Sessions(db, now);
  const challenges = new Challenges(db, now);
  const events = new ThreadEvents();
  const hub = new HostHub(db, deps.kv, log, {
    heartbeatIntervalMs: deps.heartbeatIntervalMs,
    now: () => now().getTime(),
  });
  const partial = {
    config,
    db,
    kv: deps.kv,
    log,
    box: deps.box,
    audit: new AuditLog(db),
    sessions,
    challenges,
    secondFactors: new SecondFactors(
      db,
      deps.box,
      challenges,
      config.webOrigin,
      now,
    ),
    limiter: new RateLimiter(deps.kv, () => now().getTime()),
    github: deps.github,
    hub,
    events,
    now,
  };
  const templates = new Templates({
    db,
    hub,
    log,
    github: deps.github,
    huskTemplate: config.huskTemplate,
    buildTimeoutMs: config.buildTimeoutMs,
    now,
  });
  const turns = new Turns({
    db,
    box: deps.box,
    hub,
    events,
    log,
    github: deps.github,
    githubConnections: githubConnections(partial),
    settings: config.lifecycle,
    templates,
    jobTimeoutMs: deps.jobTimeoutMs,
    now,
  });
  templates.kick = (threadId) => turns.kick(threadId);
  const secrets = new Secrets({
    db,
    box: deps.box,
    audit: partial.audit,
    now,
  });
  const services: Services = { ...partial, turns, secrets, templates };
  sessions.onRevoke = (ids) => events.closeSessions(ids, 4401);
  hub.handlers = {
    token: async (hostId, request) =>
      (await templates.token(hostId, request)) ?? turns.token(hostId, request),
    env: (hostId, huskId) => secrets.envFor(hostId, huskId),
    huskState: (hostId, report) => turns.huskState(hostId, report),
    registered: async (hostId) => {
      await templates.hostRegistered(hostId);
      await turns.hostRegistered(hostId);
    },
    capacity: (hostId) => turns.capacityReported(hostId),
    disconnected: () => {},
  };
  turns.onThreadChanged = (threadId) => {
    void threadView(db, threadId, config.lifecycle).then((thread) => {
      if (thread) events.publish(threadId, { type: "thread", thread });
    });
  };

  // The model proxy, on the husk listener only. A rejected credential fails
  // the turn, so Claude Code does not retry it forever.
  const modelProxyStore = new PgModelProxyStore(db, deps.box, now, (turnId) =>
    turns.usageRecorded(turnId),
  );
  const modelProxy = createModelProxy({
    store: modelProxyStore,
    basePath: "/model-proxy",
    onCredentialRejected: (rejection) =>
      turns.failForCredential(rejection.turnId, rejection.reason),
    log: (entry) => log.info("model proxy", { ...entry }),
    upstream: deps.anthropic?.upstream,
    fetch: deps.anthropic?.fetch,
    now,
  });

  const router = new Router();
  router.add(
    ...authRoutes(services),
    ...meRoutes(services),
    ...adminRoutes(services),
    ...githubRoutes(services),
    ...projectRoutes(services),
    ...secretRoutes(services),
    ...threadRoutes(services),
  );

  const clientIp = (req: Request, server: Server<unknown>) => {
    if (config.trustProxy) {
      const forwarded = req.headers.get("x-forwarded-for");
      const last = forwarded?.split(",").at(-1)?.trim();
      if (last) return last;
    }
    return server.requestIP(req)?.address ?? "";
  };

  const withHeaders = (
    response: Response,
    api: boolean,
    cookies: string[] = [],
  ) => {
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      headers.set(name, value);
    }
    if (api) headers.set("Cache-Control", "no-store");
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  const resolveSession = async (req: Request): Promise<Auth | undefined> =>
    sessions.resolve(parseCookies(req.headers.get("cookie"))[SESSION_COOKIE]);

  const checkCsrf = (req: Request, auth: Auth | undefined) => {
    const header = req.headers.get("x-csrf-token") ?? "";
    const expected = auth
      ? auth.session.csrfToken
      : (parseCookies(req.headers.get("cookie"))[CSRF_COOKIE] ?? "");
    if (!header || !expected || !safeEqual(header, expected)) {
      throw new HttpError(
        "csrf-invalid",
        "The CSRF token is missing or wrong.",
      );
    }
  };

  const handleApi = async (
    req: Request,
    url: URL,
    server: Server<StreamData>,
  ): Promise<{ response?: Response; route: string }> => {
    const matched = router.match(req.method, url.pathname);
    // A wrong method gets the same 404 as an unknown path.
    if (matched === undefined || matched === "method-not-allowed") {
      return {
        response: new HttpError("not-found", "Not found.").toResponse(),
        route: "unmatched",
      };
    }
    const { route, params } = matched;
    const ctx: Ctx = {
      req,
      url,
      params,
      ip: clientIp(req, server),
      userAgent: req.headers.get("user-agent") ?? "",
      cookies: [],
    };
    try {
      if (MUTATING.has(req.method)) {
        if (req.headers.get("origin") !== config.webOrigin) {
          throw new HttpError(
            "origin-mismatch",
            "The request's Origin is not the web UI.",
          );
        }
        const length = req.headers.get("content-length");
        const hasBody =
          (length !== null && length !== "0") ||
          req.headers.has("transfer-encoding");
        const type = req.headers.get("content-type") ?? "";
        if (hasBody && !/^application\/json(;|$)/i.test(type)) {
          throw new HttpError("unsupported-media-type", "Send JSON.");
        }
      }
      ctx.auth = await resolveSession(req);
      if (MUTATING.has(req.method)) checkCsrf(req, ctx.auth);
      if (route.access !== "public") {
        if (!ctx.auth) throw new HttpError("unauthenticated", "Log in first.");
        if (!route.access.includes(ctx.auth.session.stage)) {
          throw new HttpError(
            "second-factor-required",
            ctx.auth.session.stage === "enroll"
              ? "Add a second factor first."
              : "Verify your second factor first.",
          );
        }
        if (route.admin && !ctx.auth.user.isAdmin) {
          throw new HttpError("forbidden", "Only an admin can do this.");
        }
        const reauth =
          typeof route.reauth === "function"
            ? route.reauth(ctx as Ctx & { auth: Auth })
            : route.reauth === true;
        if (reauth && !sessions.hasRecentAuth(ctx.auth.session)) {
          throw new HttpError(
            "reauth-required",
            "Confirm it is you, then try again.",
          );
        }
      }
      const response = await route.handler(ctx);
      return {
        response: withHeaders(response, true, ctx.cookies),
        route: route.pattern,
      };
    } catch (error) {
      let failure: HttpError;
      if (error instanceof HttpError) failure = error;
      else if (error instanceof RateLimitedError) {
        failure = new HttpError(
          "rate-limited",
          error.message,
          { retryAfterSeconds: error.retryAfterSeconds },
          { "Retry-After": String(error.retryAfterSeconds) },
        );
      } else {
        log.error("request failed", { route: route.pattern, error });
        failure = new HttpError("internal", "Something went wrong.");
      }
      // Cookies set before the failure still apply, such as a rotated session.
      return {
        response: withHeaders(failure.toResponse(), true, ctx.cookies),
        route: route.pattern,
      };
    }
  };

  /** Opens the thread WebSocket after checking Origin, the session, and membership. */
  const upgradeStream = async (
    req: Request,
    url: URL,
    server: Server<StreamData>,
    threadId: string,
  ): Promise<Response | undefined> => {
    if (req.headers.get("origin") !== config.webOrigin) {
      return new HttpError(
        "origin-mismatch",
        "The request's Origin is not the web UI.",
      ).toResponse();
    }
    const auth = await resolveSession(req);
    if (auth?.session.stage !== "active") {
      return new HttpError("unauthenticated", "Log in first.").toResponse();
    }
    try {
      await memberThread(db, auth.user.id, threadId);
    } catch (error) {
      if (error instanceof HttpError) return error.toResponse();
      throw error;
    }
    const afterSeq = Math.max(
      0,
      Number(url.searchParams.get("afterSeq") ?? 0) || 0,
    );
    const ok = server.upgrade(req, {
      data: {
        kind: "thread",
        threadId,
        userId: auth.user.id,
        sessionId: auth.session.id,
        afterSeq,
      },
    });
    return ok
      ? undefined
      : new HttpError(
          "invalid-request",
          "Expected a WebSocket upgrade.",
        ).toResponse();
  };

  const serveStatic = async (url: URL): Promise<Response> => {
    if (!config.webDistDir) return new Response("Not found", { status: 404 });
    const root = normalize(config.webDistDir);
    const path = normalize(join(root, decodeURIComponent(url.pathname)));
    if (path.startsWith(root + sep)) {
      const file = Bun.file(path);
      if ((await file.exists()) && !path.endsWith("/"))
        return new Response(file);
    }
    return new Response(Bun.file(join(root, "index.html")));
  };

  const web: App["web"] = {
    async fetch(req, server) {
      const started = performance.now();
      const url = new URL(req.url);
      let route = "static";
      let response: Response | undefined;
      if (
        url.pathname.startsWith("/hosts/") ||
        url.pathname.startsWith("/model-proxy")
      ) {
        // These live only on the husk listener.
        route = "unmatched";
        response = withHeaders(
          new HttpError("not-found", "Not found.").toResponse(),
          true,
        );
      } else if (url.pathname.startsWith("/api/")) {
        const stream =
          req.method === "GET" ? STREAM_PATH.exec(url.pathname) : null;
        if (stream) {
          route = "/api/threads/:id/stream";
          const refused = await upgradeStream(
            req,
            url,
            server,
            decodeURIComponent(stream[1] as string),
          );
          response = refused && withHeaders(refused, true);
        } else {
          ({ response, route } = await handleApi(req, url, server));
        }
      } else {
        response = withHeaders(await serveStatic(url), false);
      }
      // Log the route pattern only: paths and queries can hold secrets.
      log.info("request", {
        method: req.method,
        route,
        status: response?.status ?? 101,
        ms: Math.round(performance.now() - started),
      });
      return response;
    },
    websocket: {
      async open(ws) {
        const { threadId, afterSeq } = ws.data;
        // An open thread page is an interaction; the sweeper renews it.
        await turns.husks.touch(threadId);
        const buffered: Parameters<
          Parameters<ThreadEvents["subscribe"]>[1]["send"]
        >[0][] = [];
        let replaying = true;
        ws.data.unsubscribe = events.subscribe(threadId, {
          userId: ws.data.userId,
          sessionId: ws.data.sessionId,
          send: (message) => {
            if (replaying) buffered.push(message);
            else ws.send(JSON.stringify(message));
          },
          close: (code, reason) => ws.close(code, reason),
        });
        let seq = afterSeq;
        for (;;) {
          const page = await storedEvents(db, threadId, seq, 1000);
          for (const item of page) {
            ws.send(JSON.stringify({ type: "agent-event", ...item }));
            seq = item.seq;
          }
          if (page.length < 1000) break;
        }
        replaying = false;
        for (const message of buffered) {
          // Live agent events already sent in the replay are skipped.
          if (message.type === "agent-event" && message.seq <= seq) continue;
          ws.send(JSON.stringify(message));
        }
      },
      message() {
        // The browser sends nothing on this socket.
      },
      close(ws) {
        ws.data.unsubscribe?.();
        void turns.husks
          .touch(ws.data.threadId)
          .catch((error) => log.error("husk touch failed", { error }));
      },
    },
  };

  const husk: App["husk"] = {
    async fetch(req, server) {
      const url = new URL(req.url);
      let route = "unmatched";
      let response: Response | undefined;
      if (url.pathname === "/hosts/connect") {
        route = "/hosts/connect";
        response = await upgradeHost(req, server);
      } else if (
        url.pathname === "/model-proxy" ||
        url.pathname.startsWith("/model-proxy/")
      ) {
        route = "/model-proxy/*";
        response = await modelProxy(req);
      } else {
        response = new Response("Not found", { status: 404 });
      }
      log.info("request", {
        method: req.method,
        route,
        status: response?.status ?? 101,
      });
      return response;
    },
    websocket: {
      open(ws) {
        const transport = new WsTransport(ws);
        ws.data.transport = transport;
        hub.accept(transport, ws.data.hostId);
      },
      message(ws, message) {
        const frame: Frame =
          typeof message === "string" ? message : new Uint8Array(message);
        ws.data.transport?.onFrame?.(frame);
      },
      close(ws) {
        ws.data.transport?.ended();
      },
    },
  };

  const upgradeHost = async (
    req: Request,
    server: Server<HostData>,
  ): Promise<Response | undefined> => {
    if (req.headers.has("origin")) {
      return new Response("Browsers may not connect here.", { status: 403 });
    }
    const token = /^Bearer (\S+)$/.exec(
      req.headers.get("authorization") ?? "",
    )?.[1];
    const host = token
      ? await one<{ id: string }>(
          db,
          "SELECT id FROM hosts WHERE token_hash = $1",
          [sha256(token)],
        )
      : undefined;
    if (!host) return new Response("Unknown host token.", { status: 401 });
    const ok = server.upgrade(req, { data: { kind: "host", hostId: host.id } });
    return ok
      ? undefined
      : new Response("Expected a WebSocket upgrade.", { status: 400 });
  };

  return {
    services,
    modelProxyStore,
    web,
    husk,
    close() {
      turns.close();
      templates.close();
      hub.closeAll();
    },
  };
}
