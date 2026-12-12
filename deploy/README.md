# Deploy

Runs Holographic Donkey on your own machine with Incus: the control plane, a host agent, and the husk VMs ([#51](https://github.com/ceceradio/holographic-donkey/issues/51)). One script, `hd-setup`, does the setup. Owned by the **tooling** track (`track:tooling`).

## What you need

- A machine with Ubuntu 24.04 or Debian 12, root access, and a LAN address. Husks are VMs, so the CPU must support virtualization (KVM).
- At least 16 GiB of free memory: 6 GiB for the control plane, 2 GiB for the host agent and the system, 4 GiB for one husk, and 4 GiB for a template build. Each 4 GiB more gives room for one more running husk. `install` stops before it changes anything if the machine is too small when it chooses the limits.
- Free disk for the husk limit: 10 GiB for `husk-base`, 10 GiB for each project template, 20 GiB for each husk, running or stopped, and 10 GiB for a template build. With the defaults (2 projects, one running and one stopped husk), that is 80 GiB.
- A GitHub account, to make a GitHub App.
- A Claude credential for each person who uses it.

## Install

```sh
git clone https://github.com/ceceradio/holographic-donkey.git
cd holographic-donkey
sudo deploy/hd-setup install
```

`install` asks for the web UI's host name, the number of projects to plan for (default 2, or `--projects <n>`), and the husk limits, and shows a default for each. Give `--yes` to take the defaults. Incus counts stopped VMs in the limits of a project, so the limits plan for these VMs in the project `husks`:

| VM | CPU | Memory | Instances | Disk |
| --- | --- | --- | --- | --- |
| `husk-base`, stopped | 2 | 2 GiB | 1 | 10 GiB |
| Each project template, stopped and shrunk | 1 | 256 MiB | 1 | 10 GiB |
| Each running husk | 2 | 4 GiB | 1 | 20 GiB |
| Each stopped husk, shrunk | 1 | 256 MiB | 1 | 20 GiB |
| One template build | 2 | 4 GiB | 1 | 10 GiB |

The default limits fit as many running husks as the free memory of the machine holds, with one template build, and as many stopped husks as running husks. `install` stops if the limits do not fit `husk-base`, the project templates, one running husk, and one template build. On a new run, `install` keeps the limits and the project count of the earlier run. A flag changes them, and `install` says what changed. It needs 10 to 20 minutes, most of it for the husk template.

It does these steps. Each step first checks the current state, and makes no change if the state is already correct, so you can run `install` again at any time:

1. Installs Incus from the Zabbly packages, if it is missing. It stops if the Zabbly signing key does not have the fingerprint in [`lib.sh`](lib.sh). If Incus has no storage pool, it makes the pool `hd` (driver `dir`).
2. Makes two network ACLs and two bridges: `hdctl0` (`10.77.0.0/24`) for the containers, and `hdhusk0` (`10.77.1.0/24`) for the husks. Give `--net 10.78` if these networks are in use. It also adds a small nftables rule, so husks reach nothing on the machine itself except DHCP and DNS on their own bridge.
3. Lets the Incus API listen on `10.77.0.1:8443`, if it does not listen yet. If UFW is active, it adds the UFW rules that the bridges need; see [UFW](#ufw).
4. Makes two restricted Incus projects: `hd` for the containers, and `husks` for the husk VMs, with the limits you chose. The husks' network device has port isolation, so husks do not reach each other.
5. Makes two unprivileged Ubuntu 24.04 containers in `hd`: `hd-control` (`10.77.0.10`, 2 CPU, 6 GiB) and `hd-host` (`10.77.0.11`, 1 CPU, 1 GiB). A proxy device sends port 443 of the LAN address to Caddy in `hd-control`.
6. In `hd-control`: Postgres and Redis on localhost only, Bun at the version in `package.json` (checked against [`bun.sha256`](bun.sha256)), the server from a checkout of the branch (default: `main`), the web UI, and Caddy with its own certificate authority (`tls internal`). It makes the credential key and runs `migrate`.
7. In `hd-host`: the host agent, with a restricted Incus certificate that works only in the project `husks`, and a host token from the control plane.
8. On the machine: a nightly database backup, and an mDNS name for the web UI if the name ends in `.local`.
9. Builds the husk template `husk-base` in `husks` with [`husk/build-base.sh`](../husk/build-base.sh).

`hd-setup` records each object and file that it makes in `/var/lib/holographic-donkey/setup-state`. It never changes an Incus project, network, profile, or ACL that is not in that file, so it works next to other users of Incus on the same machine. If one of its names is in use, it stops and tells you.

At the end, it prints the next steps:

1. **Trust the certificate.** Copy `/var/lib/holographic-donkey/caddy-root.crt` to each device that uses the web UI, and trust it with the steps in [apps/server/README.md](../apps/server/README.md#https-on-the-lan).
2. **Make the first admin.** This reads the password without an echo:

   ```sh
   sudo incus exec --project hd hd-control -- bash -c 'read -rsp "Password: " p; echo; printf %s "$p" | hd admin create <name>'
   ```

3. **Make a GitHub App** on GitHub, under Settings, Developer settings, GitHub Apps. Set the callback URL to `https://<web host>/api/github/callback`, turn off the webhook, and give it these repository permissions: Contents read and write, Pull requests read and write, Metadata read. Put its private key in `/etc/holographic-donkey/github-app.pem` in `hd-control` (owner `hd`, mode 600), set the `GITHUB_APP_*` lines in `/etc/holographic-donkey/server.env` there, and restart the server:

   ```sh
   sudo incus exec --project hd hd-control -- systemctl restart hd-server
   ```

4. **Back up the credential key** one time, to a place away from the database dumps, such as a password manager. Without it, the dumps cannot decrypt the stored credentials.

   ```sh
   sudo incus exec --project hd hd-control -- cat /etc/holographic-donkey/credential.key
   ```

5. Open `https://<web host>`, log in, and set up a second factor. Invite the other people from Settings.

## Commands

| Command | Does |
| --- | --- |
| `install` | Sets up everything above, or repairs what is not correct |
| `add-host` | On a second machine: only `hd-host` and the project `husks`, for an existing control plane |
| `update [--commit <c>]` | Moves both containers to a newer commit on the branch (default: the newest), runs `migrate`, and restarts. It dumps the database first, and keeps the 5 newest pre-update dumps. If `husk/` or `packages/agent-runner/` changed, it rebuilds the template. It refuses an older commit. |
| `auto-update on --approvers <ids>` \| `off` | Turns on or off the timer that updates by itself to the newest commit on the branch that a person approved on GitHub and that passes CI. Off by default; see [Auto-update](#auto-update). |
| `status` | Shows the objects that `hd-setup` made, the containers, the services, for each host agent its last connect or disconnect and its last capacity report, and the state of auto-update |
| `uninstall` | Removes every container, project, network, ACL, trusted certificate, UFW rule, and service that `hd-setup` made, and nothing else. It keeps a final database dump in `/var/backups/holographic-donkey` and the credential key in `/var/backups/holographic-donkey-key`. Give `--purge` to delete those too. Incus stays installed. |

Run `hd-setup` with no command to see every option.

To update, pull the clone first, so the new `deploy/` files are used:

```sh
git pull && sudo deploy/hd-setup update
```

To go back after a bad update, restore the dump that the update made in `hd-control` (`/var/backups/holographic-donkey/pre-update-<old>-<new>.dump`) with `pg_restore --clean`.

`install` and `add-host` record the repo and the branch in the install state: the repo from `HD_REPO_URL` (default: this repo), and the branch from `--branch` (default: `main`). `update` and auto-update use the same repo and branch, so a fork works too.

## Auto-update

Auto-update updates the control plane's machine by itself when a person approves a new commit on the branch on GitHub and the commit passes CI. It is **off by default**: `install` does not turn it on. First make the [approval gate](#the-approval-gate) on GitHub. Then turn auto-update on or off on the control plane's machine:

```sh
sudo deploy/hd-setup auto-update on --approvers 509475
sudo deploy/hd-setup auto-update off
```

Both commands are idempotent. `on` stops with a message in each of these cases, before it changes anything:

- No approver IDs are set, or an approver ID is not a number. Give at most 20 IDs, separated by commas.
- The environment name has characters other than letters, digits, `.`, `_`, and `-`, or starts with `.`.
- The workflow path is not a `.yml` or `.yaml` file directly in `.github/workflows/`.
- The environment does not exist, or GitHub does not answer.
- The environment has no required reviewers.
- The environment allows deployments from all branches. The API without a token does not show which branches a rule allows, so `on` cannot check that the rule allows only `main`.
- GitHub cannot find the workflow, or the workflow is not active, or GitHub gives a workflow with another path.

`on` installs `hd-auto-update.timer` and `hd-auto-update.service`, and records them in the install state, so `uninstall` removes them. It also makes a checkout of the repo in `/var/lib/holographic-donkey/src` and copies `deploy/` to `/var/lib/holographic-donkey/deploy`, which the timer runs.

Every 5 minutes, the timer does these steps:

1. It reads the newest commit on the branch from the GitHub API, without a token. The repo must be on GitHub. If that commit is deployed, the check stops here.
2. It finds the newest commit after the deployed commit that a person approved. See [The approval gate](#the-approval-gate).
3. It takes that commit only if the commit is newer than the deployed commit, its check run `check` has the conclusion `success`, and its check run `test-incus` has the conclusion `success` or has no run. `test-incus` runs only for a commit that changes the paths in `.github/workflows/incus.yml`. Any other state, such as pending, failure, or cancelled, means no update, and the timer checks again later.
4. It waits until no turn is `running`. If turns still run 1 hour after the first wait started, it updates anyway. The wait start is in a file, so a reboot does not reset it.
5. It updates the same way as `update`. Then it checks that `hd-server` answers with HTTP 200 or 401, that `hd-host-agent` runs, and that both still do 10 seconds later.

A lock stops two updates at the same time. `install`, `add-host`, `update`, `uninstall`, and `auto-update on` take the same lock, so they do not run during an auto-update. `auto-update off` stops the timer at once, and then waits until a check that runs now ends, for 10 minutes at most. If the check still runs after 10 minutes, `off` keeps `hd-auto-update.service`, stops with an error, and asks you to run `auto-update off` again when the check ends.

If the install of the new commit fails, or the services do not answer after the restart, auto-update **rolls back**: it installs the old commit again and starts the old server. If the update made a pre-update dump, it first restores that dump into a new database. If the update stopped before the dump, the new code did not touch the database, so it does not restore anything. Then it turns itself off, so a broken commit does not try again in a loop. If a reboot stops an update in the middle, the next check does not try again: it turns auto-update off, names the pre-update dump of that update, and tells you to check the install by hand. `hd-setup status` shows the reason. If you turn auto-update on and the same update runs again, it renames that dump to `pre-update-<old>-<new>-<epoch>.dump` and keeps it. To turn auto-update on again after a rollback:

1. Read the reason in `sudo deploy/hd-setup status` and the steps in `journalctl -u hd-auto-update`.
2. Fix the cause, usually with a new commit on the branch.
3. Run `sudo deploy/hd-setup auto-update on`. This clears the reason, and the next check updates to the newest approved commit that passes CI.

`hd-setup status` shows whether auto-update is on, the gate settings, the deployed commit, the newest approved commit, the newest commit that waits for approval with the link to approve it, the last check time, the last result, and any wait for idle. `journalctl -u hd-auto-update` shows each step of each check.

**With auto-update on, an approved commit runs as root on this machine** within 5 minutes after its CI passes: the timer runs the new commit's `deploy/` files as root. The approval is the limit on who gets root here, so only a person may approve.

### The approval gate

A merge does not deploy. Each push to the branch starts the workflow [`deploy-approval.yml`](../.github/workflows/deploy-approval.yml). Its one job uses the GitHub environment `chocolate`, so it waits until a required reviewer of that environment approves it. Approve it on GitHub, in the run of the commit: **Review deployments**, then **Approve and deploy**. This works on a phone. `hd-setup status` gives the link to the run.

The timer trusts only the review record of the run, from `GET /repos/{repo}/actions/runs/{run_id}/approvals`. It does not trust deployment objects, deployment statuses, commit statuses, or the result of the job. A workflow can make those with its own token, but it cannot approve an environment review. The timer accepts an approval of a commit only if all of these are true:

- The run comes from the approval workflow: its `path` is the workflow file, and its `workflow_id` is the ID that `auto-update on` stored.
- The run has the event `push`, the followed branch, and the commit as its `head_sha`.
- The review record has an entry with the state `approved`, the environment of the gate, and a numeric user ID from `--approvers`. A login can change, so the gate uses the ID. Find your ID at `https://api.github.com/users/<login>`.

Data from the API that is not in the expected form, such as a record that is not a list or a user ID that is not a number, counts as no approval. A `rejected` or `pending` review does not count.

**The gate trusts that no token of an approver can approve or change the gate.** Never put a token with Deployments write, Administration write, or classic `repo` scope in a repo or org secret, in a workflow, in a place where CI jobs run, or in a place where agents run (husks, orbs). With such a token, a workflow or an agent can approve a review as the approver (`POST .../pending_deployments`), or change the reviewers and the deployment branches of the environment. A token from `gh auth login` has classic `repo` scope by default, so an approver must not log in with `gh` in a husk or an orb.

The token of the CI runner on `chocolate` (`/etc/gh-ci-runner/token`) must be a **fine-grained token with Administration write and without Deployments write**. A classic token with `repo` scope can also register runners, but it can approve a deploy as its owner, so do not use one there. The runner token is safe only because it stays root-only (mode 0600) on the host, and never goes into a container or a workflow. A fine-grained token without Deployments write cannot approve a review. It can change the environment, but the timer still checks the numeric approver ID, the event, and the branch itself. So such a change removes a layer, but it cannot make a deploy.

**An approval of a commit approves every commit before it that is not deployed yet**, including changes to `.github/workflows/` and `deploy/`. The timer deploys the newest approved commit that passes CI, and never goes back to an older commit. So before you approve, look at all changes since the deployed commit (`hd-setup status` shows it), and look most carefully at changes to `.github/workflows/` and `deploy/`: they change the gate and run as root. If you approve a commit before its CI ends, the deploy waits for CI. If CI then fails, the approval deploys nothing; approve a later commit.

`auto-update on` stores the ID of the workflow once. If the workflow file is deleted, renamed, or made again, its ID changes, and the timer deploys nothing until you run `auto-update on` again.

Make these settings on GitHub by hand, in **Settings → Environments**. Agents cannot make them, because they have no Administration permission on the repo:

1. Make the environment `chocolate`.
2. Turn on **Required reviewers**, and add the person who approves deploys as its only reviewer. Leave **Prevent self-review** off: the person is the only reviewer, and agents cannot approve.
3. Set **Deployment branches and tags** to **Selected branches and tags**, and add only `main`. Then a workflow on another branch cannot use the environment.
4. Turn off **Allow administrators to bypass configured protection rules**. Then a repo admin cannot run the job of the environment without a review. The timer deploys only a commit with an `approved` entry from a listed approver ID. Nobody tested what the review record shows after a bypass, so do not trust the timer to stop one.

The gate settings are per install, so a fork can use the gate with its own reviewers: `--approvers <ids>` (numeric user IDs, separated by commas), `--approval-env <name>` (default: `chocolate`), and `--approval-workflow <path>` (default: `.github/workflows/deploy-approval.yml`). The environment name in the workflow file must be the same as `--approval-env`.

The approval endpoints answer without a token for a public repo, so the timer uses no token. Without a token, GitHub allows 60 calls each hour for each IP, and CI on the same machine uses the same IP. So the timer makes at most 30 calls each hour. It reads a review record only for a run that is not waiting and that it did not read before, and it keeps the approvals that it found. If it used its 30 calls, a check does nothing, and a later check goes on.

Auto-update runs only on the control plane's machine, because it reads the running turns from the database. **A second machine (`add-host`) does not update by itself.** After each auto-update, run `sudo deploy/hd-setup update` on each second machine, so its host agent runs the same commit as the control plane.

## A second machine

On the control plane's machine, install with `--remote-hosts`, so host agents on other machines can reach the husk listener on port 8443 of its LAN address. Then make a host token:

```sh
sudo incus exec --project hd hd-control -- hd host add <second machine>
```

The second machine needs at least 10 GiB of free memory: 2 GiB for `hd-host` and the system, 4 GiB for one husk, and 4 GiB for a template build. `add-host` plans the husk limits the same way as `install`.

On the second machine, copy `/var/lib/holographic-donkey/caddy-root.crt` from the control plane's machine, and run:

```sh
sudo deploy/hd-setup add-host --control-address <control plane LAN address> --ca-file caddy-root.crt
```

It asks for the token without an echo.

## How it fits together

| Part | Where | What |
| --- | --- | --- |
| `hd-control` | Container in project `hd`, on `hdctl0` | `hd-server` (user `hd`), Postgres, Redis, and Caddy |
| `hd-host` | Container in project `hd`, on `hdctl0` | `hd-host-agent` (user `hdhost`) |
| Husks | VMs in project `husks`, on `hdhusk0` | The base template `husk-base`, a template for each project, and the husks the host agent copies from them |
| Backups | `/var/backups/holographic-donkey` on the machine | A nightly `pg_dump`, the 14 newest |

Caddy in `hd-control` serves two sites with `tls internal`:

- `https://<web host>`, for browsers. Caddy passes it to `WEB_LISTEN` (`127.0.0.1:3000`).
- `https://hd-control.internal:8443`, for host agents and husks. Caddy passes it to `HUSK_LISTEN` (`127.0.0.1:3001`). The dnsmasq of each bridge maps `hd-control.internal` to the control plane, so the clients send the name in TLS and Caddy gives them the right certificate. The host agent and husks trust Caddy's root certificate through `NODE_EXTRA_CA_CERTS`.

The two network ACLs hold the network rules:

- [`husks-acl.yaml`](husks-acl.yaml) on `hdhusk0`: husks reach the husk listener, the bridge's DNS, and public IPv4 addresses. All other traffic is rejected, so husks do not reach the web listener, the machine, the LAN, or other bridges.
- [`control-acl.yaml`](control-acl.yaml) on `hdctl0`: from outside the bridge, only two connections reach `hd-control`. Port 443 takes connections only from the LAN subnet, through the proxy device, which keeps the client's address. Port 8443 takes them only from `hdhusk0`, and also from the LAN subnet with `--remote-hosts`. Other bridges on the machine reach neither port. Bridge ACLs do not filter traffic between `hd-control` and `hd-host`, because they are on the same bridge. The LAN subnet is the subnet of the LAN address; give `--lan-subnet` for another one.

The ACL cannot keep husks away from the machine itself: it allows public IPv4, which includes a public address of the machine, and Incus lets DNS reach every address of the machine before the ACLs run. [`husk-input.nft`](husk-input.nft), loaded by `hd-husk-input.service`, lets traffic from `hdhusk0` to the machine through only for DHCP and for DNS to the bridge's own gateway, and drops the rest.

Bridge ACLs also do not filter traffic between two instances on one bridge. `security.port_isolation=true` on the husks' network device stops husks from reaching each other.

Secrets stay outside the checkout `/opt/holographic-donkey/app`, in `/etc/holographic-donkey`, with mode 600:

- `hd-control`: `server.env` (root, because systemd reads it), `credential.key` and `github-app.pem` (owner `hd`).
- `hd-host`: `host-token` and the Incus client key in `incus/` (owner `hdhost`).

The credential key is a file, so it is never in the database dumps.

## Files

| File | Does |
| --- | --- |
| `hd-setup` | The setup script, on the machine |
| `install.sh` | Installs or updates one container: `install.sh control <commit>` or `install.sh host <commit>`. `hd-setup` pushes `deploy/` to `/opt/holographic-donkey/deploy` in each container and runs it there. |
| `server.env.example`, `host-agent.env.example` | The settings of the server and the host agent |
| `hd` | The server's CLI in `hd-control`: `hd migrate`, `hd host add <id>`, `hd admin create <name>`. It runs the command as the user `hd`. |
| `Caddyfile` | The two Caddy sites |
| `hd-server.service`, `hd-host-agent.service` | The two services in the containers |
| `build-husk-base.sh` | Builds or rebuilds `husk-base` with `husk/build-base.sh`, and adds Caddy's root certificate. Running husks keep the old template until the new one is ready. |
| `husks-acl.yaml`, `control-acl.yaml` | The two network ACLs |
| `husk-input.nft`, `hd-husk-input.service` | The nftables rule that keeps husks away from the machine, except DHCP and DNS |
| `lib.sh`, `bun.sha256` | Functions that both scripts use, with the Zabbly key fingerprint, and the checksums of the Bun releases. When `packageManager` in `package.json` moves to a new Bun version, add its lines to `bun.sha256`. |
| `backup.sh`, `hd-backup.service`, `hd-backup.timer` | The nightly database backup, on the machine |
| `auto-update.sh`, `hd-auto-update.service`, `hd-auto-update.timer` | Auto-update and its approval gate, on the control plane's machine. `auto-update.test.ts` tests its decisions without Incus or GitHub. The gate's workflow is `.github/workflows/deploy-approval.yml`. |
| `hd-mdns.service` | The mDNS name of the web UI, on the machine |
| `hd-docker-forward.service` | Only on a machine with Docker; see below |

## Names on the LAN

If the web host name ends in `.local`, Avahi on the machine announces it. macOS, iOS, and Windows find it with no change. The default name, `hd-<machine>.local`, has two labels, which every system finds.

A name with three labels, such as `hd.machine.local`, **does not resolve on Linux by default**: the usual `mdns4_minimal` entry in `/etc/nsswitch.conf` resolves only two labels. On a Linux device, add the name with the machine's LAN address to `/etc/hosts`, or put `mdns4` after `mdns4_minimal [NOTFOUND=return]` in `/etc/nsswitch.conf` and write `.local` in `/etc/mdns.allow`. Some Android versions also resolve only two labels.

For a name that does not end in `.local`, add it to your DNS server.

## Docker

Docker sets the iptables `FORWARD` policy to `DROP`, which stops the traffic of the Incus bridges. If Docker runs on the machine, `hd-setup` installs `hd-docker-forward.service`, which lets `hdctl0` and `hdhusk0` through Docker's `DOCKER-USER` chain. The network ACLs still filter that traffic.

## UFW

If UFW is active when `install` or `add-host` runs, `hd-setup` adds the rules that the two bridges need, and records each one, so `uninstall` removes only those:

- On `hdctl0` and `hdhusk0`: DHCP in, DNS in to the bridge's own gateway, and routed traffic in from the bridge. On `hdhusk0`, the `hd-husks` ACL still filters that traffic, so husks reach only the husk listener and the internet. On `hdctl0`, the ACL lets all outgoing traffic through, so `hd-control` and `hd-host` reach the internet, the LAN, and other bridges, the same as without UFW.
- On `hdctl0` only: the Incus API port, so `hd-host` reaches Incus.
- On the control plane's machine: routed traffic in on the LAN interface and out on `hdctl0` to port 443 of `hd-control` (and 8443 with `--remote-hosts`), for the proxy devices. Traffic from other interfaces, such as the bridges of other Incus projects, does not get this path.

Husks get nothing else on the machine: `husk-input.nft` drops all other traffic from `hdhusk0` to the machine before UFW sees it, also for a port that UFW opens to everyone. A rule that UFW already had stays yours, and `uninstall` keeps it. If you turn UFW on later, run `install` again. `install` also removes a rule that an earlier version of `hd-setup` added and this version does not need.

## On chocolate

`chocolate` already runs Incus for `orb-vms`, `ci-vms`, and other projects. Run `install` there with the names and limits from #51. Make the [approval gate](#the-approval-gate) on GitHub, and then turn on auto-update with `ceceradio` (user ID `509475`) as the only approver:

```sh
sudo deploy/hd-setup install --web-host hd-chocolate.local \
  --projects 2 --husk-cpu 12 --husk-memory 15GiB --husk-instances 8 --husk-disk 120GiB
sudo deploy/hd-setup auto-update on --approvers 509475
```

The limits fit these VMs at the same time: the stopped `husk-base`, two project templates, two running 4 GiB husks, two stopped husks, and one template build. The running husks and the build use at most 12 GiB of real memory. The stopped VMs count 3 GiB in the limit, but use no real memory. An install from before these limits (8 CPU, 12 GiB, 4 instances, 70 GiB) does not fit two templates, so run this `install` command again to raise them.

Make one change by hand, because `ci-vms` is not part of Holographic Donkey. Lower its memory, so a CI job and the husks fit at the same time, and record it with its undo step in `/home/cece/incus-setup/UNDO.md`:

```sh
incus project get ci-vms limits.memory   # write down the old value for the undo step
incus project set ci-vms limits.memory=8GiB
```
