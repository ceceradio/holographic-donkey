import githubAppJwt from "universal-github-app-jwt";
import type { GithubAppConfig } from "./config.ts";
import type { SecretBox } from "./crypto.ts";
import { type Db, one } from "./db.ts";

// The GitHub App: user connections through the app's OAuth flow, the repos
// a user can reach through the app's installations, and short-lived tokens
// for husks. Every GitHub call goes through the `GithubApp` interface, so
// tests use a fake and an opt-in test uses a real app on a scratch repo.

export interface UserTokens {
  accessToken: string;
  /** Null when the app does not expire user tokens. */
  accessExpiresAt: Date | null;
  refreshToken: string | null;
  refreshExpiresAt: Date | null;
}

export interface ReachableRepo {
  repo: string;
  private: boolean;
  defaultBranch: string;
  installationId: number;
}

export interface GithubApp {
  /** The app's bot login, such as `hd-app[bot]`. */
  readonly botLogin: string;
  readonly installUrl: string;
  authorizeUrl(state: string): string;
  exchangeCode(code: string): Promise<UserTokens>;
  refresh(refreshToken: string): Promise<UserTokens>;
  user(accessToken: string): Promise<{ id: number; login: string }>;
  /** Repos the user can reach through an installation of the app. */
  repos(accessToken: string): Promise<ReachableRepo[]>;
  /**
   * Narrows a user access token to one repo and one permission, with
   * GitHub's scoped-token endpoint.
   */
  scopeUserToken(
    accessToken: string,
    repo: string,
    permission: "read" | "write",
  ): Promise<{ token: string; expiresAt: Date | null }>;
  /** An installation token limited to one repo and one permission. */
  installationToken(
    installationId: number,
    repo: string,
    permission: "read" | "write",
  ): Promise<{ token: string; expiresAt: Date }>;
  /**
   * The head commit of a branch, read with a read installation token. With
   * the `etag` of an earlier answer, an unchanged branch answers
   * `not-modified`.
   */
  branchHead(
    installationId: number,
    repo: string,
    branch: string,
    etag?: string,
  ): Promise<{ commit: string; etag: string | null } | "not-modified">;
}

/** The app permissions a husk's git and gh get for each request kind. */
export function repoPermissions(permission: "read" | "write") {
  return permission === "write"
    ? { contents: "write", pull_requests: "write" }
    : { contents: "read" };
}

export class GithubError extends Error {
  override name = "GithubError";
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export class RealGithubApp implements GithubApp {
  private readonly api: string;
  private readonly web: string;
  readonly botLogin: string;
  readonly installUrl: string;

  constructor(private readonly config: GithubAppConfig) {
    this.api = config.apiUrl ?? "https://api.github.com";
    this.web = config.webUrl ?? "https://github.com";
    this.botLogin = `${config.slug}[bot]`;
    this.installUrl = `${this.web}/apps/${config.slug}/installations/new`;
  }

  authorizeUrl(state: string): string {
    const url = new URL(`${this.web}/login/oauth/authorize`);
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("state", state);
    return url.toString();
  }

  exchangeCode(code: string): Promise<UserTokens> {
    return this.oauth({ code });
  }

  refresh(refreshToken: string): Promise<UserTokens> {
    return this.oauth({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
  }

  async user(accessToken: string): Promise<{ id: number; login: string }> {
    const user = (await this.call("GET", "/user", accessToken)) as {
      id: number;
      login: string;
    };
    return { id: user.id, login: user.login };
  }

  async repos(accessToken: string): Promise<ReachableRepo[]> {
    const repos: ReachableRepo[] = [];
    const installations = (await this.call(
      "GET",
      "/user/installations?per_page=100",
      accessToken,
    )) as { installations: { id: number }[] };
    for (const installation of installations.installations) {
      for (let page = 1; page <= 50; page++) {
        const result = (await this.call(
          "GET",
          `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`,
          accessToken,
        )) as {
          repositories: {
            full_name: string;
            private: boolean;
            default_branch: string;
          }[];
        };
        for (const repo of result.repositories) {
          repos.push({
            repo: repo.full_name,
            private: repo.private,
            defaultBranch: repo.default_branch,
            installationId: installation.id,
          });
        }
        if (result.repositories.length < 100) break;
      }
    }
    return repos;
  }

  async installationToken(
    installationId: number,
    repo: string,
    permission: "read" | "write",
  ): Promise<{ token: string; expiresAt: Date }> {
    const { token: jwt } = await githubAppJwt({
      id: this.config.appId,
      privateKey: this.config.privateKey,
    });
    const name = repo.split("/")[1];
    const result = (await this.call(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      jwt,
      { repositories: [name], permissions: repoPermissions(permission) },
    )) as { token: string; expires_at: string };
    return { token: result.token, expiresAt: new Date(result.expires_at) };
  }

  async branchHead(
    installationId: number,
    repo: string,
    branch: string,
    etag?: string,
  ): Promise<{ commit: string; etag: string | null } | "not-modified"> {
    const { token } = await this.installationToken(
      installationId,
      repo,
      "read",
    );
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    // The sha media type answers with the bare SHA, and 304 for If-None-Match.
    const response = await fetch(`${this.api}/repos/${repo}/commits/${ref}`, {
      headers: {
        Accept: "application/vnd.github.sha",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(etag ? { "If-None-Match": etag } : {}),
      },
    });
    if (response.status === 304) return "not-modified";
    if (!response.ok) {
      throw new GithubError(
        `GitHub GET /repos/${repo}/commits/:branch returned ${response.status}`,
        response.status,
      );
    }
    const commit = (await response.text()).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new GithubError("GitHub did not answer with a commit SHA.");
    }
    return { commit, etag: response.headers.get("etag") };
  }

  async scopeUserToken(
    accessToken: string,
    repo: string,
    permission: "read" | "write",
  ): Promise<{ token: string; expiresAt: Date | null }> {
    const [owner, name] = repo.split("/");
    const basic = btoa(`${this.config.clientId}:${this.config.clientSecret}`);
    const result = (await this.call(
      "POST",
      `/applications/${this.config.clientId}/token/scoped`,
      `Basic ${basic}`,
      {
        access_token: accessToken,
        target: owner,
        repositories: [name],
        permissions: repoPermissions(permission),
      },
    )) as { token: string; expires_at: string | null };
    return {
      token: result.token,
      expiresAt: result.expires_at ? new Date(result.expires_at) : null,
    };
  }

  private async oauth(params: Record<string, string>): Promise<UserTokens> {
    const response = await fetch(`${this.web}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        ...params,
      }),
    });
    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok || typeof data.access_token !== "string") {
      // GitHub's error codes, such as bad_verification_code, hold no secret.
      throw new GithubError(
        `GitHub refused the token request: ${String(data.error ?? response.status)}`,
        response.status,
      );
    }
    const at = (seconds: unknown) =>
      typeof seconds === "number"
        ? new Date(Date.now() + seconds * 1000)
        : null;
    return {
      accessToken: data.access_token,
      accessExpiresAt: at(data.expires_in),
      refreshToken:
        typeof data.refresh_token === "string" ? data.refresh_token : null,
      refreshExpiresAt: at(data.refresh_token_expires_in),
    };
  }

  /** `auth` is a token, sent as Bearer, or a full `Basic ...` value. */
  private async call(
    method: string,
    path: string,
    auth: string,
    payload?: unknown,
  ): Promise<unknown> {
    const response = await fetch(`${this.api}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: auth.startsWith("Basic ") ? auth : `Bearer ${auth}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!response.ok) {
      throw new GithubError(
        `GitHub ${method} ${path.split("?")[0]} returned ${response.status}`,
        response.status,
      );
    }
    return response.json();
  }
}

/** A user's stored GitHub connection, with the access token refreshed when needed. */
export class GithubConnections {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly app: GithubApp | undefined,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async save(userId: string, tokens: UserTokens): Promise<{ login: string }> {
    const app = this.requireApp();
    const user = await app.user(tokens.accessToken);
    await this.db.query(
      `INSERT INTO github_connections (user_id, github_user_id, login, access_token_sealed,
         access_expires_at, refresh_token_sealed, refresh_expires_at, connected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id) DO UPDATE SET github_user_id = $2, login = $3,
         access_token_sealed = $4, access_expires_at = $5, refresh_token_sealed = $6,
         refresh_expires_at = $7, connected_at = $8`,
      [
        userId,
        user.id,
        user.login,
        await this.box.seal(tokens.accessToken, `github-access:${userId}`),
        tokens.accessExpiresAt,
        tokens.refreshToken
          ? await this.box.seal(tokens.refreshToken, `github-refresh:${userId}`)
          : null,
        tokens.refreshExpiresAt,
        this.now(),
      ],
    );
    return { login: user.login };
  }

  async info(
    userId: string,
  ): Promise<{ login: string; connectedAt: string } | null> {
    const row = await one<{ login: string; connected_at: Date }>(
      this.db,
      "SELECT login, connected_at FROM github_connections WHERE user_id = $1",
      [userId],
    );
    return row
      ? {
          login: row.login,
          connectedAt: new Date(row.connected_at).toISOString(),
        }
      : null;
  }

  async remove(userId: string): Promise<void> {
    await this.db.query("DELETE FROM github_connections WHERE user_id = $1", [
      userId,
    ]);
  }

  /** The user's access token and expiry, refreshed if it expires within 5 minutes. */
  async token(
    userId: string,
  ): Promise<
    { token: string; expiresAt: Date | null; login: string } | undefined
  > {
    const row = await one<Record<string, unknown>>(
      this.db,
      "SELECT * FROM github_connections WHERE user_id = $1",
      [userId],
    );
    if (!row) return undefined;
    const expires = row.access_expires_at
      ? new Date(row.access_expires_at as string)
      : null;
    if (!expires || expires.getTime() - this.now().getTime() > 5 * 60 * 1000) {
      return {
        token: await this.box.open(
          row.access_token_sealed as string,
          `github-access:${userId}`,
        ),
        expiresAt: expires,
        login: row.login as string,
      };
    }
    if (!row.refresh_token_sealed) return undefined;
    const refreshed = await this.requireApp().refresh(
      await this.box.open(
        row.refresh_token_sealed as string,
        `github-refresh:${userId}`,
      ),
    );
    const { login } = await this.save(userId, refreshed);
    return {
      token: refreshed.accessToken,
      expiresAt: refreshed.accessExpiresAt,
      login,
    };
  }

  requireApp(): GithubApp {
    if (!this.app) throw new GithubError("No GitHub App is configured.");
    return this.app;
  }
}
