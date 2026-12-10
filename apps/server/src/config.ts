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
  /** The stopped template VM a host copies for a new husk. */
  huskTemplate: string;
  /** The built web UI to serve, if any. */
  webDistDir?: string;
  github?: GithubAppConfig;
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
  return {
    webOrigin,
    portalDomain,
    webListen,
    huskListen,
    trustProxy: env.TRUST_PROXY === "1",
    huskTemplate: env.HUSK_TEMPLATE ?? "husk-template",
    webDistDir: env.WEB_DIST_DIR,
    github,
  };
}
