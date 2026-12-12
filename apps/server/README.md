# Server

The control plane: thread server, job queue, scheduler, host hub, and the GitHub App connections that mint tokens for husks.

Owned by the **control plane** track (`track:control-plane`). See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks). The browser API is in [API.md](API.md).

## Two listeners

| Listener | Setting | Serves | Who reaches it |
| --- | --- | --- | --- |
| Web | `WEB_LISTEN` (default `127.0.0.1:3000`) | The web UI and `/api/*` | Browsers, through Caddy |
| Husk | `HUSK_LISTEN` (default `0.0.0.0:3001`) | `/hosts/connect` and `/model-proxy/*` | Host agents and husks |

Husks run code that agents write. Let husks reach only the husk port with a firewall, never the web port.

The model proxy from `packages/model-proxy` is mounted at `/model-proxy` on the husk listener. Set `ANTHROPIC_BASE_URL` in husks to `https://<control plane>:<husk port>/model-proxy`.

## Settings

| Variable | Meaning |
| --- | --- |
| `WEB_ORIGIN` | The web UI's origin, such as `https://hd.example.lan`. Must use https. |
| `PORTAL_DOMAIN` | The portal domain for phase 3, such as `husks.example-portals.lan`. The server refuses to start if it shares a registrable domain with `WEB_ORIGIN`. |
| `DATABASE_URL` | Postgres. |
| `REDIS_URL` | Redis, for the job queue and login rate limits. |
| `CREDENTIAL_KEY_FILE` | The key that encrypts credentials, GitHub tokens, and secrets for husks at rest. Make it with `hd key create`. Keep it out of Postgres and its backups. |
| `TRUST_PROXY` | `1` to take the client IP from the last `X-Forwarded-For` entry. Set it only behind Caddy. |
| `HUSK_TEMPLATE` | The base VM a host copies for a new husk when the project has no setup template, because its newest template build failed. |
| `BUILD_TIMEOUT_MINUTES` | How long a setup template build may run. A build that has not answered by then fails, gets no more tokens, and new husks of the project start without setup. Default 60, for a slow `.agents/setup`. |
| `BASE_BRANCH_POLL_MINUTES` | How often the server reads the base branch of each project with a thread used in the last 7 days, and builds a new setup template when it moved. Default 5. |
| `WEB_DIST_DIR` | The built web UI to serve, if any. |
| `HUSK_PAUSE_AFTER_WORK_SECONDS` | A running husk pauses after this long without agent work (a queued or running turn) and `HUSK_PAUSE_AFTER_INTERACTION_SECONDS` without interaction. Default 300. |
| `HUSK_PAUSE_AFTER_INTERACTION_SECONDS` | See above. An interaction is a message, an open thread stream, the terminal, or a portal. Default 1200. |
| `HUSK_STOP_AFTER_SECONDS` | A paused husk stops after this long without use. A stop writes a backup on the host. Default 3600. |
| `HUSK_DELETE_AFTER_SECONDS` | A stopped husk is deleted after this long without use. The host keeps its backup for the thread's next husk. Default 604800 (7 days). |
| `HUSK_EVICTION_WINDOW_SECONDS` | When a husk needs room, the server stops or deletes an idle husk, but not one with an interaction in this window. Default 1200. |
| `HUSK_SWEEP_INTERVAL_SECONDS` | How often the server looks for idle husks. Default 60. |
| `MAX_CONCURRENT_TURNS` | How many turns a user can have running at one time, as the sender. An admin can set another cap for each user. Default 2. |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY_FILE` | The GitHub App. Set its callback URL to `<WEB_ORIGIN>/api/github/callback`. |

## Setup templates

`templates.ts` keeps one setup template for each project on each host (#81 part E). It sends `build-template` jobs, and polls GitHub for base branch moves with `If-None-Match`, because GitHub cannot reach the control plane on the LAN. One build runs for each project on each host at a time. A build gets a read token for its repo with `token.request`, with the build job's ID in `huskId`, only while it runs, and only on the host that runs it. It gets the project's secrets (never personal secrets) with `env.request` by the same rules, and the server saves the project's secrets version on the template at that time (#97). Each project secret change increments `projects.secrets_version`. A template with a lower version is out of date: a spawn never copies it, and the server builds it again.

## Commands

```sh
bun apps/server/src/main.ts key create /etc/holographic-donkey/credential.key
bun apps/server/src/main.ts migrate
printf '%s' "$ADMIN_PASSWORD" | bun apps/server/src/main.ts admin create admin
bun apps/server/src/main.ts host add chocolate   # prints the host token one time
bun apps/server/src/main.ts serve
```

`admin create` makes the first account, and works only while no admin exists. Everyone else joins with an invite link from the admin.

## HTTPS on the LAN

The web UI needs HTTPS, also on the LAN, because the session cookie is `__Host-` and `Secure`, and passkeys need a secure origin. Caddy serves it with its own local certificate authority.

1. Install Caddy on the control plane.
2. Write this Caddyfile, with your names:

   ```caddyfile
   hd.example.lan {
     tls internal
     reverse_proxy 127.0.0.1:3000
   }
   ```

3. Run `caddy run`, then `caddy trust` on the control plane.
4. Copy Caddy's root certificate to each device that uses the web UI. It is at `~/.local/share/caddy/pki/authorities/local/root.crt` for the user that runs Caddy, or `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt` for the system service.
5. Trust it one time on each device:
   - macOS: open it in Keychain Access, add it to System, and set it to Always Trust.
   - Windows: open it, choose Install Certificate, Local Machine, Trusted Root Certification Authorities.
   - Linux: copy it to `/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates`. Firefox has its own store: Settings, Certificates, Import.
   - iOS: install the profile, then turn it on in Settings, General, About, Certificate Trust Settings.
   - Android: Settings, Security, Encryption and credentials, Install a certificate, CA certificate.
6. Set `TRUST_PROXY=1` so rate limits see each browser's address.

Host agents connect to the husk port. Put it behind Caddy with `tls internal` as well, or give host agents the CA certificate.

## Tests

`bun test apps/server` runs every test with PGlite (Postgres in WebAssembly) and an in-memory Redis, so no services are needed. Set `HD_TEST_DATABASE_URL` to a Postgres server URL, such as `postgres://postgres:pw@127.0.0.1:5432/postgres`, to run them against real Postgres instead; each test makes and drops its own database. The opt-in test in `github.live.test.ts` runs against a real test GitHub App on a scratch repo when its `HD_TEST_GITHUB_*` variables are set.
