import { getDomain } from "tldts";

export interface GithubAppConfig {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  /** Defaults to https://api.github.com and https://github.com. */
  apiUrl?: string;
  webUrl?: string;
}

export interface Config {
  /** The web UI and browser API origin, such as `https://hd.example.lan`. */
  webOrigin: string;
  /** Portals live under this domain in phase 3, such as `husks.example-portals.lan`. */
  portalDomain: string;
  /** Where the web UI and browser API listen. */
  webListen: { hostname: string; port: number };
  /** Where host agents and the model proxy listen. Husks reach only this one. */
  huskListen: { hostname: string; port: number };
  /** Take the client IP from the last `X-Forwarded-For` entry (behind Caddy). */
  trustProxy: boolean;
  /**
   * The base VM a host copies for a new husk when a project has no setup
   * template, because its newest template build failed.
   */
  huskTemplate: string;
  /** How often the control plane reads each project's base branch. */
  basePollIntervalMs: number;
  /** How long a template build may run before it fails. */
  buildTimeoutMs: number;
  /** The built web UI to serve, if any. */
  webDistDir?: string;
  github?: GithubAppConfig;
  lifecycle: LifecycleSettings;
}

/** When idle husks pause, stop, and are deleted, and the per-sender cap. */
export interface LifecycleSettings {
  /** A running husk pauses after this long without agent work... */
  pauseAfterWorkMs: number;
  /** ...and this long without an interaction. */
  pauseAfterInteractionMs: number;
  /** A paused husk stops after this long without use. */
  stopAfterMs: number;
  /** A stopped husk is deleted, with its backup kept, after this long without use. */
  deleteAfterMs: number;
  /** Eviction skips a husk with an interaction in this window. */
  evictionWindowMs: number;
  /** How often the sweeper looks for idle husks. */
  sweepIntervalMs: number;
  /** The running turns a sender may have at one time, unless an admin sets another cap. */
  maxConcurrentTurns: number;
}

export const DEFAULT_LIFECYCLE: LifecycleSettings = {
  pauseAfterWorkMs: 5 * 60_000,
  pauseAfterInteractionMs: 20 * 60_000,
  stopAfterMs: 60 * 60_000,
  deleteAfterMs: 7 * 24 * 60 * 60_000,
  evictionWindowMs: 20 * 60_000,
  sweepIntervalMs: 60_000,
  maxConcurrentTurns: 2,
};

function positiveInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`${name} must be a whole number above 0.`);
  }
  return value;
}

function lifecycle(env: Record<string, string | undefined>): LifecycleSettings {
  const seconds = (name: string, fallbackMs: number) =>
    positiveInt(env, name, fallbackMs / 1000) * 1000;
  const d = DEFAULT_LIFECYCLE;
  return {
    pauseAfterWorkMs: seconds(
      "HUSK_PAUSE_AFTER_WORK_SECONDS",
      d.pauseAfterWorkMs,
    ),
    pauseAfterInteractionMs: seconds(
      "HUSK_PAUSE_AFTER_INTERACTION_SECONDS",
      d.pauseAfterInteractionMs,
    ),
    stopAfterMs: seconds("HUSK_STOP_AFTER_SECONDS", d.stopAfterMs),
    deleteAfterMs: seconds("HUSK_DELETE_AFTER_SECONDS", d.deleteAfterMs),
    evictionWindowMs: seconds(
      "HUSK_EVICTION_WINDOW_SECONDS",
      d.evictionWindowMs,
    ),
    sweepIntervalMs: seconds("HUSK_SWEEP_INTERVAL_SECONDS", d.sweepIntervalMs),
    maxConcurrentTurns: positiveInt(
      env,
      "MAX_CONCURRENT_TURNS",
      d.maxConcurrentTurns,
    ),
  };
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Refuses a portal domain that shares a registrable domain with the web UI,
 * so a portal page can never set or read the web UI's cookies.
 */
export function checkDomains(webOrigin: string, portalDomain: string): void {
  const url = new URL(webOrigin);
  if (url.protocol !== "https:") {
    throw new ConfigError("WEB_ORIGIN must use https.");
  }
  if (url.origin !== webOrigin) {
    throw new ConfigError(
      `WEB_ORIGIN must be an origin with no path, such as ${url.origin}.`,
    );
  }
  const web = getDomain(url.hostname, { allowPrivateDomains: true });
  const portal = getDomain(portalDomain.replace(/^\*\./, ""), {
    allowPrivateDomains: true,
  });
  if (!web || !portal) {
    throw new ConfigError(
      "WEB_ORIGIN and PORTAL_DOMAIN must both be domain names.",
    );
  }
  if (web === portal) {
    throw new ConfigError(
      `WEB_ORIGIN and PORTAL_DOMAIN share the registrable domain ${web}. Put portals on a different registrable domain.`,
    );
  }
}

function listen(value: string | undefined, fallback: string) {
  const text = value ?? fallback;
  const at = text.lastIndexOf(":");
  const port = Number(text.slice(at + 1));
  if (at < 0 || !Number.isInteger(port)) {
    throw new ConfigError(`expected host:port, got ${text}`);
  }
  return { hostname: text.slice(0, at), port };
}

function required(env: Record<string, string | undefined>, name: string) {
  const value = env[name];
  if (!value) throw new ConfigError(`${name} is not set.`);
  return value;
}

export async function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Promise<Config> {
  const webOrigin = required(env, "WEB_ORIGIN");
  const portalDomain = required(env, "PORTAL_DOMAIN");
  checkDomains(webOrigin, portalDomain);
  const webListen = listen(env.WEB_LISTEN, "127.0.0.1:3000");
  const huskListen = listen(env.HUSK_LISTEN, "0.0.0.0:3001");
  if (webListen.port === huskListen.port) {
    throw new ConfigError("WEB_LISTEN and HUSK_LISTEN need different ports.");
  }
  let github: GithubAppConfig | undefined;
  if (env.GITHUB_APP_ID) {
    github = {
      appId: env.GITHUB_APP_ID,
      slug: required(env, "GITHUB_APP_SLUG"),
      clientId: required(env, "GITHUB_APP_CLIENT_ID"),
      clientSecret: required(env, "GITHUB_APP_CLIENT_SECRET"),
      privateKey: await Bun.file(
        required(env, "GITHUB_APP_PRIVATE_KEY_FILE"),
      ).text(),
    };
  }
  const pollMinutes = Number(env.BASE_BRANCH_POLL_MINUTES ?? 5);
  if (!Number.isFinite(pollMinutes) || pollMinutes <= 0) {
    throw new ConfigError(
      "BASE_BRANCH_POLL_MINUTES must be a positive number.",
    );
  }
  const buildMinutes = Number(env.BUILD_TIMEOUT_MINUTES ?? 60);
  if (!Number.isFinite(buildMinutes) || buildMinutes <= 0) {
    throw new ConfigError("BUILD_TIMEOUT_MINUTES must be a positive number.");
  }
  return {
    webOrigin,
    portalDomain,
    webListen,
    huskListen,
    trustProxy: env.TRUST_PROXY === "1",
    huskTemplate: env.HUSK_TEMPLATE ?? "husk-template",
    basePollIntervalMs: pollMinutes * 60 * 1000,
    buildTimeoutMs: buildMinutes * 60 * 1000,
    webDistDir: env.WEB_DIST_DIR,
    github,
    lifecycle: lifecycle(env),
  };
}
