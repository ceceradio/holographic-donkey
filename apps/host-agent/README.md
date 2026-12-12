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

`run` connects to the control plane's `HUSK_LISTEN` port at `/hosts/connect`, with `Authorization: Bearer <host token>` and no `Origin` header. The host token is the one `hd host add` printed; keep it in a file with mode 600, which `run` checks. `run` refuses a URL that is not `wss://`, and never logs the token. `run` keeps job IDs and unacked results in `--state-dir` (default `/var/lib/holographic-donkey`), so a restart never runs a job twice.

## Stop, backup, restore, and resume

- `stop`: if the husk is paused, the host agent resumes it. It writes the backup, stops the relay, runs `sync` in the guest, and stops the VM with `incus stop --force`. Then it saves the husk's `limits.cpu` and `limits.memory` in the instance config key `user.hd.size`, and sets `limits.memory=256MiB` and `limits.cpu=1`. A stop of a stopped husk writes no backup (`backup: null`) and only makes sure of the shrink. It never saves the shrunk size over the saved size.
- `wake` of a stopped husk: after `env.request`, the host agent sets the saved size back, and then runs `incus start`. If Incus refuses the size for the project quota (`Reached maximum aggregate value`), the job fails with `no-capacity`, and the husk stays stopped and shrunk. Any other error fails the job with its own message, because the control plane waits for room after `no-capacity`.
- The backup is one file per husk in `<state dir>/backups/`, mode 0600, named from a SHA-256 of the husk ID. Each stop replaces it. `husk/backup.mjs` collects the parts in the husk as `husk`: a `git bundle` of the commits that no remote branch has (`HEAD --branches --not --remotes`), the checked-out branch and commit, a binary diff of the uncommitted changes (staged and not staged), a binary diff of the untracked files that git does not ignore, the regular files in `/home/husk/.claude/projects/-workspace-repo/`, and the regular files in `.amp/in/orb-backup/`. The host agent reads each part as `husk`, and stops at one byte over the size that the husk gave.
- The limit is 100 MiB (`backupLimitBytes`). Over the limit, the host agent drops `untracked`, then `orb-backup`, and lists them in `dropped`. It never drops the git parts or the session; if they alone are over the limit, the stop fails and the VM keeps running.
- `spawn` with `restoreFrom`: after the clone, the host agent restores the backup as `husk` with `husk/backup.mjs`, and then deletes the file. If the bundle or the commit needs commits that the clone does not have, such as a branch pushed after the template build, it fetches every branch of `origin`. The token relay does not run yet, so the fetch uses the clone's token, which goes on stdin and to git in `GIT_CONFIG_*` variables, as in the clone. With no backup file, it reports `restored: false`.
- `delete` removes the husk's backup unless `keepBackup` is true. Without `keepBackup`, it succeeds also for a husk that does not exist, and removes the backup. With `keepBackup`, such a husk fails with `husk-not-found`.
- `.agents/resume` runs as `husk` from `/workspace/repo` at the end of each spawn (after the clone, the restore, and `~/.env`) and each wake of a husk that did not run. It runs in its own session. The host agent waits up to 10 s, then lets it run on. Its output goes to `/home/husk/.cache/holographic-donkey/resume.log`. A resume script that does not start is logged, and does not fail the job.

A backup comes from a husk, so the host agent and `backup.mjs` treat it as untrusted. The script does not back up symlinks in the session and `orb-backup` directories, and skips a directory there that is a symlink. A symlink in the repo goes into the diff only as a link, and git does not read through it. At restore, git refuses to apply a diff through a symlink or out of the repo. The session and `orb-backup` files go into a new directory, which then replaces the target. The script refuses a bad path, such as one with `..`, and a directory on the way that is a symlink.

Build the base VM with [`husk/build-base.sh`](../../husk/build-base.sh).

## Templates

`run` builds each project's template when the control plane sends a `build-template` job. There is no separate command.

- One build runs at a time on each host. The others wait.
- The build copies the base VM (`--base` or `HD_BASE_VM`, default `husk-base`) at 2 CPUs, 4 GiB, and 10 GiB, and installs the husk scripts.
- It asks for the clone token with `token.request`, with the build job's ID in `huskId`. The token goes to the clone on stdin only, never in the job, a log, or a command's arguments. The clone is put at `baseCommit` on the base branch.
- It asks for the project's secrets with `env.request`, with the build job's ID in `huskId`. If that fails, the build fails, and the error names the step. It writes the entries with `formatEnvFile()` to `/run/holographic-donkey/setup.env` (root, 0600, text on stdin).
- It runs `.agents/setup` as root with `HOME=/home/husk` (the `husk` user has no sudo), and gives `husk` back its home and the repo. A wrapper exports the entries of `setup.env`, deletes the file, then starts setup, so the values are never in a command's arguments or in `incus exec --env`.
- Setup can print a value. The host agent replaces each value, and each line of a value with more than one line, with `[secret NAME]` in setup's output before the output goes to the log or to an error. A value that setup changed, such as in base64, is not found (#91).
- Before and after setup, it compares `agent-runner.service`, `agent-runner.socket`, `hd-api-key-helper`, and the scripts in `/opt/holographic-donkey` with the host agent's copies of the files in `husk/`. If one differs, the build fails, and the reason names the file.
- Before the save, it deletes `/run/holographic-donkey/setup.env` and `/home/husk/.env`, so the template has no env file. A husk gets its own `~/.env` at spawn.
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
| `lifecycle.ts` | The backup file of a stop, the restore of a spawn with `restoreFrom`, and `.agents/resume` |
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

It spawns a husk from the template, runs `exec`, checks the git credential helper (read for a fetch, write only for a push, refused for another repo), that `husk` has no sudo, and the socket owners, opens an `agent-events` channel to the runner, checks that Claude Code runs as `husk` with no capabilities and that `husk` cannot open the runner socket, pauses and wakes the husk with a tmux process running, and deletes it. A second test runs `build-template` jobs for this repo: it checks the template's limits, that a husk from it has the Bun that `.agents/setup` installs, that a second build at another commit replaces the first, and that a spawn from a template of another base VM fails with `no-template`. It keeps at most three VMs. Another test builds a template whose `.agents/setup` writes a test secret to a file, prints it, and copies the env to `/home/husk/.env`: it checks that no process on the host has the value in its arguments while setup runs, that the log has the value only masked, that a copy of the template has the value in the file and has no `/home/husk/.env` or `setup.env`, and that a rebuild with a higher `secretsVersion` gets a new name and deletes the older template. It also keeps at most three VMs. The first test also spawns the husk with test secrets and checks that `/home/husk/.env` is `husk:husk` 0600, that `hd-runner` cannot read it, that login and interactive bash shells of `husk` and a systemd unit with `EnvironmentFile=` read each value back exactly, and that a secret removed while the husk is paused is gone after the wake. A third test stops a husk with an unpushed commit, an uncommitted change, an untracked file, a session file, a file in `.amp/in/orb-backup/`, and symlinks out of the repo. It checks that the project's memory usage counts 256 MiB for the stopped husk and the full size again after the wake, and that `.agents/resume` ran as `husk` and did not hold the wake past about 10 s. A second `stop` of the stopped husk must keep the saved `user.hd.size`. Then it deletes the husk with `keepBackup`, spawns the next husk with `restoreFrom`, and checks that all five come back on the same branch, with `restored: true`. Last, it checks that a wake that Incus refuses for lack of quota fails with `no-capacity` and leaves the husk stopped and shrunk.
