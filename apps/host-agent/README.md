# Host agent

Runs on each husk host, connects out to the control plane, and drives Incus there: creating, pausing, waking, and deleting husk VMs, building each project's template, cloning the project's repo, and carrying terminal, portal, and agent event streams back. Compiled to one binary with Bun.

Owned by the **host** track (`track:host`). See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## Commands

```sh
bun run build                     # dist/host-agent, one binary with the husk scripts inside
host-agent run --url wss://<control plane>:<HUSK_LISTEN port>/hosts/connect \
  --host-id chocolate --host-token-file /etc/holographic-donkey/host-token --project ci-vms \
  --base husk-base
```

`run` connects to the control plane's `HUSK_LISTEN` port at `/hosts/connect`, with `Authorization: Bearer <host token>` and no `Origin` header. The host token is the one `hd host add` printed; keep it in a file with mode 600, which `run` checks. `run` refuses a URL that is not `wss://`, and never logs the token. `run` keeps job IDs and unacked results in `--state-dir` (default `/var/lib/holographic-donkey`), so a restart never runs a job twice. Until #113, `run` also refuses every `stop` job with a reason, keeps no backups, answers a `spawn` with `restored: false`, and has no backup to keep for `delete` with `keepBackup`. #113 also makes a `delete` without `keepBackup` succeed for a husk that no longer exists, as the protocol says.

Build the base VM with [`husk/build-base.sh`](../../husk/build-base.sh).

## Templates

`run` builds each project's template when the control plane sends a `build-template` job. There is no separate command.

- One build runs at a time on each host. The others wait.
- The build copies the base VM (`--base` or `HD_BASE_VM`, default `husk-base`) at 2 CPUs, 4 GiB, and 10 GiB, and installs the husk scripts.
- It asks for the clone token with `token.request`, with the build job's ID in `huskId`. The token goes to the clone on stdin only, never in the job, a log, or a command's arguments. The clone is put at `baseCommit` on the base branch.
- It runs `.agents/setup` as root with `HOME=/home/husk` (the `husk` user has no sudo), and gives `husk` back its home and the repo.
- Before and after setup, it compares `agent-runner.service`, `agent-runner.socket`, `hd-api-key-helper`, and the scripts in `/opt/holographic-donkey` with the host agent's copies of the files in `husk/`. If one differs, the build fails, and the reason names the file.
- It stops the VM and keeps it as the template, named `tpl-<8 hex of a hash of the project ID>-<12 hex of the commit>-s<secretsVersion>`, with `limits.cpu=1` and `limits.memory=256MiB`. The template keeps the project ID in `user.hd.template-project` and the base VM's `volatile.uuid` in `user.hd.base-uuid`.
- Only after the save, it deletes the project's older templates. A delete waits until no spawn copies the template, and a spawn that starts during the delete fails with `no-template`.
- A failed build deletes its VM and saves no template. A build VM that a host agent restart left is deleted at the next build.

A `spawn` fails with `no-template` if its template does not exist. If a build made the template from another base VM than the current one, such as before `husk-base` was rebuilt, the spawn also fails with `no-template` and deletes the template.

## Modules

| File | Does |
| --- | --- |
| `agent.ts` | The protocol side: register, capacity, heartbeats, jobs run once per job ID, husk state reports, the token relay, and `agent-events` channels |
| `connection.ts` | The WebSocket transport, and reconnecting with backoff |
| `job-store.ts` | Job IDs and results on disk, kept 24 hours after `job.ack` |
| `incus.ts` | The Incus driver: `incus copy` of a stopped template, waiting for `incus exec`, pause, resume, `delete -f`, the template methods, and API calls with `?project=`. Every name it passes to `incus` is a checked instance name after `--`. Capacity is the project's limits less its usage; with no project disk limit, disk is the real size and free space of the default profile's root pool. |
| `template.ts` | Builds a project's template from a `build-template` job, and names templates |
| `husk-files.ts` | Installs the scripts from `husk/` in each new husk, clones the repo with a throwaway token, and writes the husk's env file |
| `fake-driver.ts` | A driver whose husks live in memory, for tests |

## In-husk interface

Agreed on #25:

- The token relay is HTTP on `/run/holographic-donkey/relay.sock`, owned by `husk`, mode 0600. `POST /token` takes the `request` field of `TokenRequestSchema` without a `huskId`, and answers with the `response` field of `TokenResponseSchema`: 200 when `ok`, 403 for `no-active-turn` and `repo-not-allowed`, 503 for `unavailable`, 400 for a bad request. The host agent runs `husk/relay-bridge.mjs` in each running husk as root, so it adds the husk's ID itself.
- The agent runner listens on `/run/holographic-donkey/agent-runner.sock`, which systemd creates for it (`agent-runner.socket`), owned by `hd-runner`, mode 0600. `/run/holographic-donkey` is root:root 0755 through tmpfiles.d. The host agent connects to it as root, one connection per `agent-events` channel, and passes bytes through unchanged. It takes the runner's output only as fast as the control plane grants credit.
- The repo is cloned to `/workspace/repo`, owned by `husk`. `exec` jobs run there as `husk`.
- The husk's secrets (#80) are in `/home/husk/.env` (`HUSK_ENV_PATH`), owned by `husk`, mode 0600, in the `formatEnvFile()` format. The host agent gets them with `env.request` and writes the file as `husk`, with the text on stdin and a rename from a temporary file in the same directory. In a `spawn`, it writes the file after the clone and before the token relay starts. In a `wake`, it sends `env.request` before the VM starts, so a failed request fails the job and the husk stays paused or stopped; it writes the file once the VM runs. A `wake` of a husk that runs already, such as after a host agent restart during a wake, does not start the VM again but writes the file again. If a wake fails after the VM runs, the host agent removes the old file as root; if that fails, it pauses the VM, and then stops it with `incus stop --force`, and the state reason says which. The write and the remove time out after 30 s. With no entries, the file has only its header, so a removed secret leaves the husk. The host agent skips reserved names. Values never go into a job result, a log, a command's arguments, or an error message.

## Secrets

Values never travel in a job: Redis keeps jobs, and the control plane resends them. The host agent asks for them with `env.request` over its own connection, and the relay never forwards that message, so code in a husk cannot ask for values.

## Tests

`bun test` runs the host agent against `FakeControlPlane` with the fake driver. The real Incus test is opt-in:

```sh
HD_MODEL_PROXY_URL=http://<control plane>:<HUSK_LISTEN port> husk/build-base.sh husk-base
cd apps/host-agent
HD_INCUS_PROJECT=ci-vms HD_INCUS_TEMPLATE=husk-base HD_TEST_GITHUB_TOKEN=<token> bun run test:incus
```

It spawns a husk from the template, runs `exec`, checks the git credential helper (read for a fetch, write only for a push, refused for another repo), that `husk` has no sudo, and the socket owners, opens an `agent-events` channel to the runner, checks that Claude Code runs as `husk` with no capabilities and that `husk` cannot open the runner socket, pauses and wakes the husk with a tmux process running, and deletes it. A second test runs `build-template` jobs for this repo: it checks the template's limits, that a husk from it has the Bun that `.agents/setup` installs, that a second build at another commit replaces the first, and that a spawn from a template of another base VM fails with `no-template`. It keeps at most three VMs. It also spawns the husk with test secrets and checks that `/home/husk/.env` is `husk:husk` 0600, that `hd-runner` cannot read it, that login and interactive bash shells of `husk` and a systemd unit with `EnvironmentFile=` read each value back exactly, and that a secret removed while the husk is paused is gone after the wake.
