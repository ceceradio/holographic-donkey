# Web

The React web UI: thread list, live agent output, reply box, sharing, login, connecting GitHub, and creating projects. Later it gains the terminal and portal tabs.

Owned by the **web UI** track (`track:web`). See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## Run it

`bun run dev` in this directory builds the UI and serves it on port 5173 with an in-memory fake of the [browser API spec](https://github.com/ceceradio/holographic-donkey/issues/24#issuecomment-7574320717). The server sends the spec's strict Content-Security-Policy, so an inline script or inline style fails here too. Like the real server, the fake accepts requests that change data only from `WEB_ORIGIN`, which defaults to `http://localhost:5173`. Set it to the URL in the browser when a proxy is in front of the server.

The fake has three accounts, each with the password `periwinkle-notes-2026`:

| Username | Has |
| --- | --- |
| `alice` | Admin, an authenticator app and a passkey, GitHub, an Anthropic credential, a project with the secret `NPM_TOKEN`, the secret `PS1` with a name that became reserved after it was stored, and a ready setup template, a project whose template build failed, the recorded thread shared with Bob, and one thread for each husk lifecycle state |
| `bob` | An authenticator app and an Anthropic credential, no GitHub, and a cap of 1 running turn. His turn on "Bob's long refactor" runs until someone cancels it, so his turn on "Bob's docs pass" waits for the cap. |
| `carol` | No second factor, so login goes to setup |

The fake accepts any 6-digit authenticator code except `000000`, one time in each 30 seconds. "Connect GitHub" goes to a github.com URL, as with the real server. Set `GITHUB_APP=off` to act as a server with no GitHub App, so the fake sends `installUrl: null` and answers "Connect GitHub" with the server's 409 `github-not-connected`. To finish the connection, open `/dev/github-approve` in the same browser; it plays the part of GitHub's approve page. `POST /dev/expire-reauth` ends the recent authentication of every session, to try the reauthentication prompt. `/dev/events` replays the recorded agent events without logging in.

Alice's threads show the husk lifecycle (#81): "Tidy the README" is paused, "Try a Bun upgrade" is stopped and is deleted in less than 3 days, "Speed up the tests" has a new husk that could not restore the earlier one, and the turn on "Find the flaky test" waits for room. The fake has no hosts, so that turn waits until someone cancels it. A new project, or a rebuild of `alice-kim/notes`, builds a template for 20 seconds. In that time, a message on a thread of the project waits for the template.

`bun run build` writes the production files to `dist/`.

## Layout

| Path | Holds |
| --- | --- |
| `src/api.ts` | The API client: the CSRF token in memory, the reauthentication prompt and retry, and error texts |
| `src/thread/timeline.ts` | Turns agent events, each checked with `AgentEventSchema`, into the turns the thread view shows |
| `src/thread/useThreadStream.tsx` | The thread stream WebSocket, with reconnects from the last `seq` |
| `src/pages/` | The screens, and `secrets.tsx`, the secrets editor that Account settings and each project card share |
| `dev/fake-api.ts` | The fake API, for the dev server and the tests |
