# Browser ↔ thread server API

The HTTP and WebSocket API between the web UI (#27) and the thread server (#24). It follows the [auth spec](https://github.com/ceceradio/holographic-donkey/issues/24#issuecomment-7574233830). The agent event stream uses `AgentEventSchema` from `packages/protocol` unchanged. A change to this API is posted on #24 and #27.

## Rules for every request

**Origin.** The web UI and the API share one origin, the `WEB_ORIGIN` setting, such as `https://hd.example.lan`. Every path in this document starts with `/api`. The server sends no CORS headers.

**Cookies.** The server sets two cookies, both with `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, and no `Domain`:

| Cookie | Holds | Set by |
| --- | --- | --- |
| `__Host-hd_session` | The session ID: 32 random bytes, base64url. Postgres stores only its SHA-256 hash. | Login, invite accept, and each stage change. A stage change makes a new session ID. |
| `__Host-hd_csrf` | A CSRF token for requests made before login | `GET /api/auth/csrf` |

The browser never reads these cookies. Do not keep any token in `localStorage`.

**Requests that change data** are `POST`, `PUT`, `PATCH`, and `DELETE`. Each one must have:

1. An `Origin` header equal to `WEB_ORIGIN`. If not, the server returns 403 `origin-mismatch`.
2. An `X-CSRF-Token` header. If the request has a session cookie, the header must equal the session's `csrfToken`, from `GET /api/session` or from the login response. If the request has no session cookie, the header must equal the `__Host-hd_csrf` cookie, from `GET /api/auth/csrf`. If not, the server returns 403 `csrf-invalid`.
3. `Content-Type: application/json` when it has a body. If not, the server returns 415 `unsupported-media-type`.

`GET` requests change no data and need no CSRF token. The one exception is `GET /api/github/callback`; see [GitHub](#github).

**Sessions** have a stage:

| Stage | Means | Allowed routes |
| --- | --- | --- |
| `second-factor` | The password was correct. The user must verify a second factor. | `GET /api/session`, `/api/auth/second-factor/*`, `/api/auth/passkey/*`, `POST /api/auth/logout` |
| `enroll` | The user has no second factor yet and must add one. | `GET /api/session`, `GET /api/me/second-factors`, `/api/me/totp/*`, `/api/me/passkeys*`, `POST /api/auth/logout` |
| `active` | The user can use the app. | All routes except the pre-login ones |

A request with no valid session gets 401 `unauthenticated`. A request in the wrong stage gets 403 `second-factor-required`. A session expires after 7 days with no request, or 30 days after login.

**Recent authentication.** Sensitive actions need a session that authenticated again in the last 10 minutes, with `POST /api/auth/reauth`. Without it, the server returns 403 `reauth-required`. A stolen session then cannot add its own passkey or make new recovery codes. The sensitive actions are marked **(reauth)** in the tables below: add or delete a passkey, TOTP setup and delete, new recovery codes, set or delete the Anthropic credential, set or delete a secret, disconnect GitHub, and every admin route. Two exceptions: the first second factor in stage `enroll` needs no reauth, and `PUT /api/me/password` checks `currentPassword` instead. Login, a second-factor check, and invite accept also count as recent authentication.

**Logs** never contain passwords, session IDs, CSRF tokens, invite tokens, the GitHub `state` or `code`, turn tokens, GitHub tokens, Anthropic credentials, or secret values. The server logs a route's pattern, such as `/api/invites/:token`, not its path or query string.

**Access.** Every thread, project, and husk route checks that the user is a member or the owner. If the user has no access, or the item does not exist, the server returns 404 `not-found`, so a response never shows that another user's item exists. Admin routes return 403 `forbidden` for a user who is not an admin.

**Response headers** on every response: `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and on `/api`, `Cache-Control: no-store`. The web UI must not use inline scripts or inline styles.

**Errors** use one shape. `issues` is present only for 400 `invalid-request`:

```json
{ "error": { "code": "invalid-request", "message": "text: Required", "issues": [{ "path": ["text"], "message": "Required" }] } }
```

| Status | Codes |
| --- | --- |
| 400 | `invalid-request`, `weak-password`, `invalid-name`, `reserved-name`, `invalid-value` |
| 401 | `unauthenticated`, `invalid-credentials` |
| 403 | `origin-mismatch`, `csrf-invalid`, `second-factor-required`, `reauth-required`, `forbidden`, `repo-not-reachable` |
| 404 | `not-found`, `invite-invalid`, `user-not-found` |
| 409 | `conflict`, `username-taken`, `last-second-factor`, `github-not-connected`, `anthropic-credential-missing`, `turn-ended`, `project-has-threads`, `too-many-secrets` |
| 415 | `unsupported-media-type` |
| 429 | `rate-limited`, with a `Retry-After` header and `retryAfterSeconds` in the body |
| 500 | `internal` |

## Shared shapes

Timestamps are ISO 8601 strings in UTC. IDs are strings.

```ts
type User = { id: string; username: string; displayName: string; isAdmin: boolean };
type HuskSize = { cpus: number; memoryMiB: number; diskGiB: number };
type Project = {
  id: string; repo: string; baseBranch: string; huskSize: HuskSize;
  githubIdentity: "creator" | "bot"; ownerUserId: string; createdAt: string;
  template: Template | null; // null until the first build starts
}; // ProjectSchema from packages/protocol, plus ownerUserId, createdAt, and template
type Template = {
  state: "building" | "ready" | "failed"; // the project's newest build, on any host
  commit: string | null; // the base branch commit it builds from
  builtAt: string | null; // when the build ended
  reason: string | null; // why it failed, such as the setup script's error; "secrets-changed" while it builds because a project secret changed
};
type Usage = { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number };
type Turn = {
  id: string; threadId: string; senderUserId: string; text: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  reason: string | null; // set when status is "failed"
  waiting: "cap" | "room" | "template" | null; // why a queued turn waits; null when it is not queued
  createdAt: string; startedAt: string | null; endedAt: string | null;
  usage: Usage; // billed to senderUserId
};
type Thread = {
  id: string; projectId: string; repo: string; title: string;
  creatorUserId: string; members: User[];
  husk: {
    state: "pending" | "creating" | "running" | "paused" | "stopped" | "deleted" | "failed";
    lastUsedAt: string; // the later of the last agent work and the last interaction
    stopsAt: string | null; // when a paused husk stops, if nobody uses it first
    deletesAt: string | null; // when a paused or stopped husk is deleted, if nobody uses it first
    restored: boolean | null; // false: the husk could not restore its thread's earlier husk, so the agent does not remember earlier turns
  } | null;
  activeTurnId: string | null; createdAt: string; updatedAt: string;
};
```

**Husk lifecycle.** A running husk pauses when its thread had no agent work for 5 minutes and no interaction for 20 minutes. A message, an open thread stream, the terminal, and a portal are interactions. An open stream keeps a running husk running, but does not wake a paused one; a message wakes it. A husk stops after 1 hour without use, and is deleted after 7 days without use. The server keeps a backup on the host and gives it to the thread's next husk. A husk with a queued or running turn is never paused, stopped, or deleted. To make room for a new husk, the server can stop or delete another user's idle husk, but not one with an interaction in the last 20 minutes. The server settings change these times.

**Waiting turns.** A queued turn has `waiting`:
- `cap`: the sender already has their cap of running turns, on any thread. The turn holds no host room. It starts when one of the sender's turns ends.
- `room`: no host has room. It starts when room comes back.
- `template`: the project's setup template builds.

Usernames match `^[a-z0-9][a-z0-9_-]{1,31}$`, compared in lowercase.

## Login and session

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/auth/csrf` | | `{ csrfToken }` | Sets `__Host-hd_csrf`. Call it before any request made with no session. |
| `GET /api/session` | | `{ user, stage, csrfToken, expiresAt, reauthUntil }` | Any stage. 401 with no session. `reauthUntil` is when the recent authentication ends, or null. |
| `POST /api/auth/login` | `{ username, password }` | `{ user, stage, csrfToken }` | Sets a new session cookie. `stage` is `second-factor`, or `enroll` if the account has no second factor. 401 `invalid-credentials` for a wrong password and for an unknown user alike. 429 after repeated failures. |
| `POST /api/auth/second-factor/totp` | `{ code }` | `{ user, stage: "active", csrfToken }` | Stage `second-factor`. Makes a new session ID. |
| `POST /api/auth/second-factor/recovery` | `{ code }` | `{ user, stage: "active", csrfToken, recoveryCodesLeft }` | Stage `second-factor`. Each code works one time. |
| `POST /api/auth/passkey/options` | `{}` | `{ options }` | `options` is `PublicKeyCredentialRequestOptionsJSON` for `startAuthentication()` from `@simplewebauthn/browser`, with `userVerification: "required"`. With no session, it asks for any passkey, and the passkey replaces the password. In stage `second-factor` or `active`, it lists the user's passkeys. |
| `POST /api/auth/passkey` | `{ response }` | `{ user, stage: "active", csrfToken }` | `response` is the result of `startAuthentication()`. The authenticator must have verified the user with a PIN or biometric. Makes a new session ID. 401 `invalid-credentials` on failure. |
| `POST /api/auth/reauth` | `{ password }`, `{ totpCode }`, or `{ passkey: response }` | `{ reauthUntil }` | Stage `active`. Marks the session as recently authenticated for 10 minutes. For a passkey, get options from `POST /api/auth/passkey/options` first. 401 `invalid-credentials`. |
| `POST /api/auth/logout` | `{}` | 204 | Revokes the session and clears the cookie. |

The login, second-factor, passkey, and reauth routes count failures for each account and for each IP address. Each failure after the fifth doubles the wait, up to 15 minutes. The wait is a 429 response; the account is never locked for good. A success clears the account's count.

The server rejects a TOTP code that the account already used in its time window, on every route that takes one.

## Invites

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/invites/:token` | | `{ expiresAt }` | No session needed. 404 `invite-invalid` for an unknown, used, or expired token. |
| `POST /api/invites/:token/accept` | `{ username, displayName, password }` | 201 `{ user, stage: "enroll", csrfToken }` | No session; uses the `__Host-hd_csrf` token. Makes the account and a session. 409 `username-taken`. 400 `weak-password`. |

The invite link in the web UI is `<WEB_ORIGIN>/invite/<token>`.

**Passwords** must have 12 to 128 characters, any Unicode. A password from the common-passwords list gets 400 `weak-password`. There are no character class rules.

## Second factors

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/me/second-factors` | | `{ totp: boolean, passkeys: Passkey[], recoveryCodesLeft }` | `Passkey` is `{ id, name, createdAt, lastUsedAt }`. Stage `enroll` or `active`. |
| `POST /api/me/totp/setup` | `{}` | `{ secret, otpauthUrl }` | **(reauth)** Starts TOTP setup. Show `otpauthUrl` as a QR code. The secret is not saved until confirm. |
| `POST /api/me/totp/confirm` | `{ code }` | `{ recoveryCodes?: string[], stage, csrfToken }` | **(reauth)** Saves TOTP. If it is the account's first second factor, the response has 10 recovery codes, the stage becomes `active`, and the session ID changes. Show the codes one time; the server keeps only hashes. |
| `DELETE /api/me/totp` | | 204 | **(reauth)** 409 `last-second-factor` if nothing else remains. |
| `POST /api/me/passkeys/options` | `{}` | `{ options }` | **(reauth)** `PublicKeyCredentialCreationOptionsJSON` for `startRegistration()`, with `userVerification: "required"`. |
| `POST /api/me/passkeys` | `{ response, name }` | 201 `{ passkey, recoveryCodes?, stage, csrfToken }` | **(reauth)** Same first-factor rule as TOTP confirm. |
| `DELETE /api/me/passkeys/:id` | | 204 | **(reauth)** 409 `last-second-factor` if nothing else remains. |
| `POST /api/me/recovery-codes` | `{}` | `{ recoveryCodes }` | **(reauth)** Stage `active`. Makes 10 new codes and voids the old ones. |

## Account

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `PUT /api/me/password` | `{ currentPassword, newPassword }` | 204 | Revokes every other session. 401 `invalid-credentials`, 400 `weak-password`. |
| `GET /api/me/sessions` | | `{ sessions: SessionInfo[] }` | `SessionInfo` is `{ id, current, stage, createdAt, lastUsedAt, expiresAt, userAgent, ip }`. `id` is a public handle, not the session ID. |
| `DELETE /api/me/sessions/:id` | | 204 | Revokes one session. Open WebSockets on it close with code 4401. |
| `GET /api/me/anthropic-credential` | | `{ credential: { kind: "api-key" \| "subscription", last4, updatedAt } \| null }` | The value never comes back. |
| `PUT /api/me/anthropic-credential` | `{ kind, value }` | `{ credential }` | **(reauth)** Stores it encrypted. Shows only the last 4 characters after this. |
| `DELETE /api/me/anthropic-credential` | | 204 | **(reauth)** |
| `GET /api/me/usage` | | `{ total: Usage, byThread: { threadId, usage: Usage }[] }` | Usage of turns this user sent. |

## Admin

All admin routes need an `active` admin session with recent authentication **(reauth)**.

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/admin/users` | | `{ users: (User & { hasSecondFactor: boolean, maxConcurrentTurns: number \| null, createdAt })[] }` | `maxConcurrentTurns` null means the server default. |
| `PUT /api/admin/users/:id/max-concurrent-turns` | `{ maxConcurrentTurns: number \| null }` | `{ maxConcurrentTurns, defaultMaxConcurrentTurns }` | Sets how many turns the user can have running at one time, as the sender, across all threads. 1 to 100, or null for the server default. The audit log records `user.cap-changed`. |
| `POST /api/admin/users/:id/reset-second-factor` | `{}` | 204 | Removes the user's passkeys, TOTP, and recovery codes, and revokes their sessions. The next login goes to stage `enroll`. |
| `GET /api/admin/invites` | | `{ invites: { id, createdAt, expiresAt, usedAt, usedByUserId }[] }` | |
| `POST /api/admin/invites` | `{}` | 201 `{ invite: { id, url, expiresAt } }` | `url` holds the token. It is shown only in this response. |
| `DELETE /api/admin/invites/:id` | | 204 | |

## GitHub

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/github/connection` | | `{ connection: { login, connectedAt } \| null, installUrl: string \| null }` | `installUrl` installs the GitHub App on an account or organization. It is null when the server has no GitHub App. |
| `POST /api/github/connect` | `{}` | `{ url }` | Send the browser to `url`, GitHub's authorize page. |
| `GET /api/github/callback?code&state` | | 303 to `/settings/github?connected=1`, or `?error=<code>` | GitHub sends the browser here. `state` is single use, bound to the session, and expires after 10 minutes. It replaces the CSRF token for this one route. |
| `DELETE /api/github/connection` | | 204 | **(reauth)** |
| `GET /api/github/repos` | | `{ repos: { repo, private, defaultBranch }[] }` | Repos that the user's connection and the app installation both reach. 409 `github-not-connected`. |

## Projects

A project belongs to the user who made it. Only the owner can see or change it.

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/projects` | | `{ projects: Project[] }` | |
| `POST /api/projects` | `{ repo, baseBranch?, huskSize?, githubIdentity? }` | 201 `{ project }` | Defaults: the repo's default branch, `{ cpus: 2, memoryMiB: 4096, diskGiB: 20 }`, `creator`. 403 `repo-not-reachable`, 409 `github-not-connected`. |
| `GET /api/projects/:id` | | `{ project }` | |
| `PATCH /api/projects/:id` | `{ baseBranch?, huskSize?, githubIdentity? }` | `{ project }` | |
| `DELETE /api/projects/:id` | | 204 | 409 `project-has-threads`. |
| `POST /api/projects/:id/rebuild` | `{}` | 202 `{ project }` | Builds the project's setup template again at the base branch's head, on each connected host that has a template of the project. A build that already runs on a host is not started again. |

**Setup templates.** Each host keeps a template of each project: a stopped VM after the repo's `.agents/setup` ran. A new husk copies the newest ready template on its host, also while a newer build runs. The server builds a template when the project is made, when a husk needs one on a host that has none, when the base branch moves, and on `rebuild`. It reads the base branch every 5 minutes for projects with a thread used in the last 7 days. While a project has no ready template on the husk's host, its turn stays `queued` with `waiting: "template"`. If the newest build failed and no template is ready, the husk starts without setup, and `template.reason` says why the build failed.

**Secrets in setup.** `.agents/setup` gets the project's secrets as environment variables, never personal secrets. Each add, replace, or delete of a project secret makes the project's templates out of date, and the server builds them again on each connected host that has one. A new husk never copies an out-of-date template: its turn stays `queued` with `waiting: "template"` until the new build is ready. While that build runs, `template.reason` is `secrets-changed`. If the build fails, the husk starts without setup. A personal secret change rebuilds nothing.

## Secrets

Secrets go to `~/.env` in husks (#80). **Personal** secrets go to the husks of threads that the user created. **Project** secrets go to each husk of the project; only the project's owner can see their names and change them. If a personal and a project secret have the same name, the husk gets the personal value.

The server stores each value encrypted and never sends it back. The routes give names and update times only. The audit log records `secret.changed` and `secret.removed` with `{ scope, name }`, never the value.

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/me/secrets` | | `{ secrets: { name, updatedAt, reserved }[] }` | Sorted by name. `reserved` is explained below the table. |
| `PUT /api/me/secrets/:name` | `{ value }` | `{ secret: { name, updatedAt } }` | **(reauth)** Adds or replaces. |
| `DELETE /api/me/secrets/:name` | | 204 | **(reauth)** 404 `not-found` if there is no such secret. |
| `GET /api/projects/:id/secrets` | | `{ secrets: { name, updatedAt, reserved }[] }` | Project owner only; 404 `not-found` for other users. |
| `PUT /api/projects/:id/secrets/:name` | `{ value }` | `{ secret: { name, updatedAt } }` | **(reauth)** Project owner only. Rebuilds the project's setup templates. |
| `DELETE /api/projects/:id/secrets/:name` | | 204 | **(reauth)** Project owner only. 404 `not-found` if there is no such secret. Rebuilds the project's setup templates. |

**Reserved names.** `reserved` is `true` for a secret whose name became reserved after the server stored it. The server never sends such a secret to a husk. The user can delete it, but a `PUT` for its name gets 400 `reserved-name`. For all other secrets, `reserved` is `false`.

Rules for `PUT`:

- 400 `invalid-name`: the name does not match `^[A-Za-z_][A-Za-z0-9_]{0,127}$`.
- 400 `reserved-name`: the name is `HOME`, `PATH`, `USER`, `LOGNAME`, `SHELL`, `RANDOM`, `SRANDOM`, `OPTIND`, `HISTCMD`, `SHELLOPTS`, `BASHOPTS`, `POSIXLY_CORRECT`, `UID`, `EUID`, `PPID`, `BASH_VERSINFO`, `PROMPT_COMMAND`, `PS1`, `BASH_ENV`, `PS0`, `PS2`, `PS4`, `ENV`, `MAILPATH`, `BASH_COMPAT`, or `BASH_XTRACEFD`, or starts with `HD_`, `ANTHROPIC_`, or `CLAUDE_`. This is the list in `RESERVED_ENV_NAMES` and `RESERVED_ENV_NAME_PREFIXES` in `packages/protocol/src/env.ts`. The message names each of them.
- 400 `invalid-value`: the value is not a string of 1 to 65,536 bytes of UTF-8 with no NUL byte. Newlines are allowed. The error never contains the value.
- 409 `too-many-secrets`: the scope already has 100 secrets. A replace of an existing name is still allowed.

Deleting a project deletes its secrets. Deleting a user deletes their personal secrets.

## Threads

Members of a thread can read it, send messages, and cancel turns. Only the thread's creator can add or remove other members, rename it, or delete it. A member can remove themselves.

| Method and path | Body | Response | Notes |
| --- | --- | --- | --- |
| `GET /api/threads` | | `{ threads: Thread[] }` | Threads the user is a member of, newest first. |
| `POST /api/threads` | `{ projectId, title? }` | 201 `{ thread }` | The user must own the project. The husk starts with the first message. |
| `GET /api/threads/:id` | | `{ thread }` | |
| `PATCH /api/threads/:id` | `{ title }` | `{ thread }` | Creator only. |
| `DELETE /api/threads/:id` | | 204 | Creator only. Deletes the husk and fails any running turn. |
| `POST /api/threads/:id/members` | `{ username }` | 201 `{ thread }` | Creator only. 404 `user-not-found`. |
| `DELETE /api/threads/:id/members/:userId` | | 204 | Creator, or the member themselves. The creator cannot be removed. |
| `GET /api/threads/:id/turns` | | `{ turns: Turn[] }` | Oldest first. |
| `POST /api/threads/:id/messages` | `{ turnId, text }` | 202 `{ turn }` | Starts a turn billed to the sender. `turnId` is a UUID the browser makes, one per message; send the same one on a retry. The same `turnId` again returns the same turn and starts nothing. A `turnId` already used elsewhere gets 409 `conflict`. 409 `anthropic-credential-missing`. Turns on one thread run one at a time, in order. |
| `POST /api/threads/:id/turns/:turnId/cancel` | `{}` | 202 `{ turn }` | 409 `turn-ended`. A queued turn is cancelled at once; a running turn ends when the runner confirms. |
| `GET /api/threads/:id/events?afterSeq=0&limit=500` | | `{ events: { seq, event: AgentEvent }[], nextAfterSeq }` | Stored agent events, oldest first. `limit` is at most 1000. |

## Thread stream (WebSocket)

`GET /api/threads/:id/stream?afterSeq=<n>` with a WebSocket upgrade. Before it opens, the server checks that `Origin` equals `WEB_ORIGIN` (403 if not), that the session cookie is valid and `active` (401), and that the user is a member (404). The browser cannot send a CSRF header on a WebSocket, so `Origin` and `SameSite=Lax` protect it.

After it opens, the server first sends every stored event with `seq > afterSeq`, then live messages. Each text frame is one JSON object:

| `type` | Fields | When |
| --- | --- | --- |
| `agent-event` | `seq`, `event` | `event` is an `AgentEvent` (`turn.started`, `turn.event`, or `turn.ended`) from `packages/protocol`, unchanged. Each turn has at most one `turn.ended`. |
| `turn` | `turn` | A turn is queued, starts, ends, or gets usage. |
| `thread` | `thread` | The husk state, members, title, or active turn changed. |

The browser sends nothing on the socket. To reconnect, open a new socket with the last `seq` it saw. Close codes: 4401 the session ended, 4403 the user is no longer a member, 4404 the thread was deleted.

## The husk listener is separate

Husks run code that agents write, so they must reach only the model proxy, never the web API. The server serves these two routes on a second listener, the `HUSK_LISTEN` setting, on its own port. The `WEB_ORIGIN` listener returns 404 for them, and the husk listener returns 404 for everything else. A firewall can then let husks reach only the husk listener's port.

- `/hosts/connect`: host agents connect here over WebSocket with `Authorization: Bearer <host token>`. A request with an `Origin` header is refused.
- `/model-proxy/*`: the model proxy from `packages/model-proxy`. It authenticates with turn tokens, not sessions.
