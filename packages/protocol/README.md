# Protocol

The shared contracts every track builds against: TypeScript types and a [Zod](https://zod.dev) validator for every message that crosses a track boundary, plus a fake of each side for tests.

Owned by the **contracts** track (`track:contracts`). **Only `track:contracts` issues change this package**, and such a change updates every affected track in the same pull request. Other tracks never edit it on their own; a track that needs a contract change asks the orchestrator.

## Modules

| Module | Covers |
| --- | --- |
| [`host-protocol.ts`](src/host-protocol.ts) | Control plane ↔ host agent over the host agent's outbound WebSocket: `register`, `capacity`, heartbeats, reconnecting without losing jobs; `spawn`, `pause`, `wake`, `stop`, `delete`, `exec`, and `build-template` jobs with idempotent job IDs and results; backups at `stop` and restores at `spawn`; husk state reports; `terminal`, `portal`, and `agent-events` stream channels with credit-based backpressure; the token relay for `apiKeyHelper` and the git credential helper; and `env.request` and `env.response`, which give the host agent a husk's secrets. |
| [`env.ts`](src/env.ts) | Secrets in a husk's environment (#80): `HUSK_ENV_PATH` (`/home/husk/.env`), the name and value rules (`EnvNameSchema`, `isReservedEnvName()`, `EnvValueSchema`), and `formatEnvFile()`, which writes `NAME="value"` lines that bash (`set -a; . file; set +a`) and systemd (`EnvironmentFile=`) both read. |
| [`husk.ts`](src/husk.ts) | The interfaces inside a husk between the host and agent tracks: the relay socket, the agent runner socket, the repo path, and the relay's `POST /token` endpoint with its body schemas and status codes. |
| [`agent-events.ts`](src/agent-events.ts) | Agent runner → control plane → browser: `turn.start` and `turn.stop` to the runner; `turn.started`, `turn.event`, and `turn.ended` back. Claude Code stream-json events are typed only as far as the web UI needs; unknown event and content block types pass through unchanged. |
| [`projects.ts`](src/projects.ts) | The project record, turn tokens and their claims, and GitHub token requests and responses. |
| [`versioning.ts`](src/versioning.ts) | `PROTOCOL_VERSION`, sent in `register`, and the check the control plane uses to reject an incompatible host agent with a message that says which version it needs. |
| [`wire.ts`](src/wire.ts) | Framing: JSON text frames for control messages; binary frames for stream data, starting with the channel ID as a 4-byte big-endian integer. Also `StreamChannel` and an in-memory transport pair for tests. |

## Fakes and fixtures

| Export | For | What it does |
| --- | --- | --- |
| `FakeHostAgent` | Control plane track | Registers, reports capacity, runs each job ID once, keeps husk state in memory, answers `build-template` jobs (with a failure and its reason, if a test asks), keeps a backup at each `stop` (`backup` sets its size, or `null`), restores it once for a `spawn` with `restoreFrom`, removes it at `delete` unless `keepBackup` (also for a husk it no longer has), and, with `templates`, fails a `spawn` from a template it does not have with `no-template`. `fail` fails any job before it runs, such as a `wake` with `no-capacity`, and `capacity` can be a function, which the fake reads again after each `stop` and `delete`, serves stream channels (echo by default), and sends token requests. `requestEnv(huskId)` sends `env.request` as the real host agent does in a `spawn`, `wake`, or `build-template` job; the fake never sends it on its own. |
| `FakeControlPlane` | Host track | Accepts host agents, rejects incompatible versions, sends heartbeats (`heartbeats: false` turns them off), sends jobs, including `build-template`, and resends unfinished ones after a reconnect, records results and state reports, opens stream channels, answers token requests (for a build job's ID, only with the build token rule below), and answers `env.request` with the entries a test gives in `env` (default: no entries). |
| `FakeAgentRunner` | Control plane and agent tracks | Follows the turn rules on an `agent-events` channel without Claude Code: starts each turn ID once, fails running turns when the channel closes, and resends `turn.ended` until `turn.ack`. |
| `recordedAgentEvents` | Web UI track | One thread, two users, three turns: a tool call, a resumed turn, and a turn that fails on a rejected credential. Every Claude Code event comes from the [spike #3 results](https://github.com/ceceradio/holographic-donkey/issues/3#issuecomment-7572670134). |
| `streamJsonExamples` | Agent and web UI tracks | Each stream-json example from the #3 results, as printed there. |

The two fakes talk only through encoded frames, so connect them with `createTransportPair()` or put a real WebSocket behind the `Transport` interface.

## Rules both sides follow

- A host agent's first message on every connection, including reconnects, is `register`, listing every husk it has.
- A host agent runs each job ID at most once. A repeated job ID gets the stored result, or the result once the running job finishes. It resends results until the control plane sends `job.ack`, and keeps each job ID for `JOB_ID_RETENTION_MS` (24 hours) after the ack, across host agent restarts, so it persists them.
- After `register.accepted`, the control plane resends every job it has no result for.
- Only the control plane sends `build-template`, as it sends every job. A failed build's error message says why it failed. The job carries the project's `secretsVersion`, a counter and not a value, and the template's name includes it.
- In a `build-template` job, the host agent sends `token.request` with the build job's ID in `huskId`. The control plane answers only `github` with `read` for the project's repo, only while the job runs, and only to the host it sent the job to. Other requests get `repo-not-allowed` or `no-active-turn`.
- A `spawn` fails with `no-template` if its template does not exist on the host, or the host agent made it from another base VM. The control plane then builds a new template.
- `stop` runs in this order: back up the husk to the host's state directory, stop the VM, then shrink its quota to 256 MiB and 1 CPU. The output gives the backup's size and the parts dropped to stay under the size limit, or `null` for no backup. `wake` sets the size back before the VM starts, and fails with `no-capacity` if the project has no room.
- `delete` removes the husk's backup unless `keepBackup` is true. Without `keepBackup`, it also removes the backup of a husk that no longer exists, and succeeds, so a thread delete after a lifecycle delete leaves no backup. A `spawn` with `restoreFrom` restores that husk's backup after the clone, deletes it, and reports `restored`. With no backup, the spawn succeeds with `restored: false`.
- `restoreFrom` is a `HuskIdSchema` ID (letters, digits, `-`, and `_`), and the control plane sends only the ID of an earlier husk of the same thread. The host agent names each backup file from a hash of the husk ID, in one backups directory, and never uses the ID as a path.
- **Secret values never travel in a job.** Redis keeps jobs and results for a day, and the control plane resends jobs after each reconnect. The host agent asks for a husk's entries with `env.request` in a `spawn` job (after the clone) and in a `wake` job (before the VM starts), and writes `HUSK_ENV_PATH` with `formatEnvFile()`. In a `build-template` job, `huskId` holds the build job's ID, and the answer has only the project's secrets. A value never goes in a job result, a log, an audit row, an error message, or a process's arguments.
- `env.request` is not a kind of `token.request`, so the relay never forwards it, and code in a husk cannot ask for secrets. The control plane answers only for a husk on the calling host.
- The control plane refuses and never sends reserved names (`isReservedEnvName()`). The host agent and the agent runner skip them too, as a second check.
- Stream channels do not survive a dropped connection. Only the control plane opens them, and it never reuses a channel ID on a connection; a host agent closes an open for a used ID. Each direction starts with a 256 KiB window and a receiver grants more with `stream.credit`.
- `StreamChannel.close()` discards data still waiting for credit. Close from `onDrain` to deliver everything first.
- Turn outcomes work like job results: the runner resends `turn.ended` on every new `agent-events` channel until `turn.ack`. When the channel closes, the runner stops any running turn's Claude Code process and ends the turn as failed. A resent `turn.start` for an ended turn gets its `turn.ended` again; for a running turn it starts nothing. The runner keeps turn IDs and unacked outcomes on the husk's disk, so they survive a husk stop. It saves a turn's ID before starting Claude Code, and its outcome before sending `turn.ended`. A turn running when its process ended fails with `RUNNER_RESTARTED_REASON` on restart; a pause is not a stop. The control plane fails turns on a deleted husk with `HUSK_DELETED_REASON`. The control plane forwards only the first `turn.ended` per turn ID to browsers.
- The host agent fills in `huskId` on token requests itself, so a husk cannot ask for another husk's tokens.
- Turn tokens are opaque random strings (`hdt_` and 43 base64url characters) that the control plane looks up. They are not JWTs.

## Importing this package

Import it by name, not by relative path:

```ts
import { AgentEventSchema } from "@holographic-donkey/protocol";
```

Add `"@holographic-donkey/protocol": "workspace:*"` to the `dependencies` in your package's `package.json`, and run `bun install`. Bun links the package only into packages that list it.
