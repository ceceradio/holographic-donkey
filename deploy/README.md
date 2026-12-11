# Deploy

Runs the control plane and the host agent on `chocolate` ([#51](https://github.com/ceceradio/holographic-donkey/issues/51)). Owned by the **tooling** track (`track:tooling`).

An agent thread cannot get root on `chocolate`, so the host part runs from the [Claude Code prompt](#host-prompt) below. Like the earlier host setups, it uses restricted Incus projects with their own certificates and network ACLs, and it writes each change and its undo steps in `/home/cece/incus-setup/UNDO.md`.

## Layout on chocolate

| Part | Where | What |
| --- | --- | --- |
| `hd-control` | Container in project `hd`, `10.77.0.10` on bridge `hdctl0`, 2 CPU, 6 GiB | `hd-server`, Postgres, Redis, and Caddy. Postgres and Redis listen only on localhost. |
| `hd-host` | Container in project `hd`, `10.77.0.11` on `hdctl0`, 1 CPU, 1 GiB | `hd-host-agent`, with a restricted Incus certificate for the project `husks` only |
| Husks | VMs in project `husks`, on bridge `hdhusk0` (`10.77.1.0/24`) | The template `husk-base` and the husks the host agent copies from it |
| Backups | `/var/backups/holographic-donkey` on the host | A nightly `pg_dump` from `hd-backup.timer` |
| Name | Avahi on the host | `hd.chocolate.local`, an mDNS alias for the host's LAN address |

Caddy in `hd-control` serves two sites with `tls internal`:

- `https://hd.chocolate.local` on port 443, for browsers. A `nat` proxy device sends the host's LAN port 443 to it. Caddy passes it to `WEB_LISTEN` (`127.0.0.1:3000`).
- `https://10.77.0.10:8443`, for the host agent and husks. Caddy passes it to `HUSK_LISTEN` (`127.0.0.1:3001`). The host agent connects to `wss://10.77.0.10:8443/hosts/connect`, and husks use `https://10.77.0.10:8443/model-proxy`.

Two network ACLs hold the network rules:

- [`husks-acl.yaml`](husks-acl.yaml) on `hdhusk0`: husks reach `10.77.0.10:8443`, the bridge's DNS, and public IPv4 addresses. All other traffic is rejected, so husks do not reach the web listener, the host, the LAN, or other bridges.
- [`control-acl.yaml`](control-acl.yaml) on `hdctl0`: from outside the bridge, only port 443 and, from husks, port 8443 reach `hd-control`. Bridge ACLs do not filter traffic between `hd-control` and `hd-host`, because they are on the same bridge.

## Files

| File | Does |
| --- | --- |
| `install.sh` | Installs or updates one container: `install.sh control <commit>` or `install.sh host <commit>`. The commit must be on `main` and not older than the installed one. On an update of `control`, it dumps the database before the checkout moves. Then it runs `bun install --frozen-lockfile`, builds, runs `migrate`, and restarts the service. |
| `server.env.example` | The server settings. `install.sh` writes `/etc/holographic-donkey/server.env` from it one time, with a new database password. |
| `hd` | The server's CLI in `hd-control`: `hd migrate`, `hd host add <id>`, `hd admin create <name>`. It runs the command as the service user `hd`. |
| `Caddyfile` | The two Caddy sites |
| `hd-server.service` | The control plane, as the user `hd` |
| `host-agent.env.example` | The host agent settings. No secrets. |
| `hd-host-agent.service` | The host agent, as the user `hdhost` |
| `build-husk-base.sh` | Builds or rebuilds the template `husk-base` in `husks` with `husk/build-base.sh`, and adds Caddy's root certificate for the model proxy |
| `husks-acl.yaml`, `control-acl.yaml` | The two network ACLs |
| `backup.sh`, `hd-backup.service`, `hd-backup.timer` | The nightly database backup, on the host |
| `hd-mdns.service` | The mDNS alias `hd.chocolate.local`, on the host |

Secrets stay outside the checkout `/opt/holographic-donkey/app`, in `/etc/holographic-donkey`, with mode 600:

- `hd-control`: `server.env` (root, because systemd reads it), `credential.key` and `github-app.pem` (owned by `hd`).
- `hd-host`: `host-token` and the Incus client key in `incus/` (owned by `hdhost`).

The credential key is a file, so it is never in the database dumps. Back it up one time, by hand, to a place away from the dumps, such as a password manager:

```sh
sudo incus file pull --project hd hd-control/etc/holographic-donkey/credential.key -
```

## Update

Run this on `chocolate` to move to a newer `main` commit. `install.sh` refuses an older commit.

```sh
commit=<a commit on main>
sudo incus exec --project hd hd-control -- /opt/holographic-donkey/deploy/install.sh control "$commit"
sudo incus exec --project hd hd-host -- /opt/holographic-donkey/deploy/install.sh host "$commit"
```

Each run copies the `deploy/` files of the new commit to `/opt/holographic-donkey/deploy`, so the next update uses them. If a husk file in `husk/` changed, rebuild the template:

```sh
sudo incus exec --project hd hd-host -- runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh
```

To go back after a bad update, restore the dump that the update made in `hd-control` (`/var/backups/holographic-donkey/pre-update-<old>-<new>.dump`) with `pg_restore --clean`, then install the old commit by hand.

## Trust the certificate on a device

Copy Caddy's root certificate from `/home/cece/hd-caddy-root.crt` on `chocolate` to the device, and trust it with the steps in [apps/server/README.md](../apps/server/README.md#https-on-the-lan).

macOS, iOS, and Windows resolve `hd.chocolate.local` with no change. **Linux does not by default**: the usual `mdns4_minimal` entry in `/etc/nsswitch.conf` resolves only names with two labels, such as `chocolate.local`. On a Linux device, do one of these:

- Add `hd.chocolate.local` with the host's LAN address to `/etc/hosts`.
- Put `mdns4` after `mdns4_minimal [NOTFOUND=return]` in `/etc/nsswitch.conf`, and write `.local` in `/etc/mdns.allow`.

Android resolves `.local` names from version 12, but some versions also use only two labels. If the name does not resolve there, use the host's LAN address in a DNS app or the router's DNS.

## Host prompt

Give this prompt to Claude Code on `chocolate`, in a shell where `sudo` works. It needs about an hour, most of it for the template build and the tests. It stops and asks you for the steps that only a person can do: the GitHub App, the admin password, and the browser checks.

````text
Set up Holographic Donkey on this host (chocolate), from
https://github.com/ceceradio/holographic-donkey/tree/main/deploy, for issue #51.
Read deploy/README.md and the "Decided" section of issue #51 first.

Rules:
- Follow the pattern in /home/cece/incus-setup/UNDO.md: restricted Incus
  projects, a restricted certificate for each client, and network ACLs. Read
  that file before you change anything.
- After each change, add it to /home/cece/incus-setup/UNDO.md under a new
  heading "Holographic Donkey (#51)", with the old value and the exact undo
  commands. Do this before the next change.
- Never print a secret: the host token, the database password, the credential
  key, the GitHub App secret and key, or a client key. Pipe secrets from one
  command to the next. Do not show them in your output.
- Do not change the projects orb-vms and ci-vms, except limits.memory of
  ci-vms in step 3. Do not change Docker, vLLM, or the CI runner.
- If a check fails or the host does not match what this prompt expects, stop
  and tell me what you found. Do not find a workaround that weakens a rule.

Values. Find these, show them to me, and use them in each step:
- REPO=/home/cece/hd-deploy, a clone of
  https://github.com/ceceradio/holographic-donkey.
- NEW=$(git -C $REPO rev-parse origin/main) and
  OLD=$(git -C $REPO rev-parse origin/main~1). You install OLD first, so
  test 5 can update to NEW.
- LAN_IP: the address of chocolate on the LAN (the interface of the default
  route).
- POOL: the storage pool of the root disk in the default profile of orb-vms.
- API: the Incus API address from `incus config get core.https_address`.

Step 1. Read the current state. Do not change anything.
- incus project list; incus network list; incus network acl list;
  incus storage list; incus config trust list.
- incus project show orb-vms; incus project show ci-vms.
- free -g; nproc; df -h for the storage of POOL.
- sudo ss -ltnp | grep ':443 ' . If a program listens on port 443 of LAN_IP
  or of all addresses, stop and tell me.
- Make sure the networks 10.77.0.0/24 and 10.77.1.0/24 are not in use on this
  host or on the LAN. If they are, stop and tell me.
- Make sure avahi-daemon runs (systemctl is-active avahi-daemon).
- Read how UNDO.md lets incusbr0 forward traffic next to Docker (Docker sets
  the iptables FORWARD policy to DROP). The new bridges need the same.

Step 2. Clone the repo to REPO, and check out NEW.

Step 3. Host memory: set ci-vms to limits.memory=8GiB. If the current usage of
ci-vms (incus query /1.0/projects/ci-vms/state) is more than 8 GiB, wait
until the CI job ends.

Step 4. Networks and ACLs (in the default project):
- incus network acl create hd-husks < $REPO/deploy/husks-acl.yaml
- incus network acl create hd-control < $REPO/deploy/control-acl.yaml
- incus network create hdctl0 ipv4.address=10.77.0.1/24 ipv4.nat=true
  ipv6.address=none security.acls=hd-control
  security.acls.default.ingress.action=reject
  security.acls.default.egress.action=allow
- incus network create hdhusk0 ipv4.address=10.77.1.1/24 ipv4.nat=true
  ipv6.address=none security.acls=hd-husks
  security.acls.default.ingress.action=reject
  security.acls.default.egress.action=reject
- Let both bridges forward next to Docker, the same way as incusbr0.

Step 5. Projects:
- Project hd, for hd-control and hd-host: features.images=true,
  features.profiles=true, features.storage.volumes=true,
  features.networks=false, restricted=true,
  restricted.networks.access=hdctl0, restricted.devices.disk=managed,
  restricted.devices.gpu=block, restricted.devices.proxy=allow,
  limits.cpu=3, limits.memory=7GiB, limits.instances=2. Its default profile
  has eth0 (nic, network hdctl0) and root (disk, pool POOL, path /, size
  20GiB).
- Project husks, for the husk VMs: the same features, restricted=true,
  restricted.networks.access=hdhusk0, restricted.devices.disk=managed,
  restricted.devices.gpu=block, limits.cpu=8, limits.memory=12GiB,
  limits.instances=4, limits.disk=70GiB. Its default profile has eth0 (nic,
  network hdhusk0) and root (disk, pool POOL, path /, size 10GiB).
  Keep these limits as they are: #51 decided them.

Step 6. Containers, both unprivileged, in project hd, with boot.autostart=true:
- incus launch images:ubuntu/24.04 hd-control --project hd -c limits.cpu=2
  -c limits.memory=6GiB, with eth0 overridden to ipv4.address=10.77.0.10.
- incus launch images:ubuntu/24.04 hd-host --project hd -c limits.cpu=1
  -c limits.memory=1GiB, with eth0 overridden to ipv4.address=10.77.0.11.
- On hd-control, add a proxy device "web": listen=tcp:LAN_IP:443,
  connect=tcp:10.77.0.10:443, nat=true.
- Make sure both containers get their address and reach the internet.

Step 7. Install the control plane at OLD:
- incus file push -r $REPO/deploy hd-control/opt/holographic-donkey/ --project hd
  (make /opt/holographic-donkey first).
- incus exec --project hd hd-control -- /opt/holographic-donkey/deploy/install.sh control OLD
- Copy Caddy's root certificate from hd-control
  (/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt) to
  /home/cece/hd-caddy-root.crt, mode 644. It is public.

Step 8. Install the host agent at OLD:
- Push deploy/ to hd-host the same way, then run install.sh host OLD there.
- In hd-host, make an EC client certificate for the user hdhost:
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes
  -days 3650 -subj /CN=hd-host -keyout client.key -out client.crt, in
  /etc/holographic-donkey/incus, owned by hdhost, mode 600.
- Pull client.crt (not the key) to the host, and trust it only for husks:
  incus config trust add-certificate client.crt --name hd-host --restricted
  --projects husks
- Write /etc/holographic-donkey/incus/config.yml in hd-host, owned by
  hdhost, mode 600, with default-remote "host" and two remotes: "host"
  (addr https://<API host>:<API port>, auth_type tls, protocol incus, project
  husks) and "images" (https://images.linuxcontainers.org, protocol
  simplestreams, public true). If API listens on all addresses, use
  10.77.0.1 as its host. Put the server certificate
  (/var/lib/incus/server.crt) in servercerts/host.crt there.
- Test: in hd-host, runuser -u hdhost -- env
  INCUS_CONF=/etc/holographic-donkey/incus incus list must work, and
  incus list --project orb-vms must fail.
- Copy /home/cece/hd-caddy-root.crt to
  /etc/holographic-donkey/control-plane-ca.crt in hd-host, mode 644.
- Register the host and give hd-host its token, with no copy on the screen:
  incus exec --project hd hd-control -- hd host add chocolate | grep '^hdh_' |
  incus exec --project hd hd-host -- sh -c 'umask 077; cat >
  /etc/holographic-donkey/host-token; chown hdhost:hdhost
  /etc/holographic-donkey/host-token'
- systemctl restart hd-host-agent in hd-host, and read its journal.

Step 9. Build the template (about 10 minutes):
incus exec --project hd hd-host -- runuser -u hdhost --
/opt/holographic-donkey/deploy/build-husk-base.sh
Then incus list --project husks must show husk-base, STOPPED.

Step 10. Stop and ask me to do these. Wait until I say they are done:
- Create a GitHub App: callback URL https://hd.chocolate.local/api/github/callback,
  webhook off, permissions Contents read and write, Pull requests read and
  write, Metadata read. Put its values in
  /etc/holographic-donkey/server.env in hd-control, and its private key in
  /etc/holographic-donkey/github-app.pem (owned by hd, mode 600). Then
  restart hd-server.
- Make the admin, with the password typed only in my terminal:
  sudo incus exec --project hd hd-control -- sh -c 'read -rs p; printf %s "$p" | hd admin create cece'

Step 11. Backups and the name, on the host:
- Install $REPO/deploy/backup.sh as /usr/local/sbin/hd-backup (mode 755),
  hd-backup.service and hd-backup.timer in /etc/systemd/system, and enable
  the timer. Run the service one time and check that a dump is in
  /var/backups/holographic-donkey with mode 600.
- Install avahi-utils if it is missing. Write HD_MDNS_ADDRESS=LAN_IP in
  /etc/default/hd-mdns, install hd-mdns.service, and enable it.
- Tell me to back up the credential key one time, by hand, to a separate
  place (the command is in deploy/README.md). Do not do it yourself.

Step 12. Test each acceptance item of #51. Run every check, also after a
failure, and keep the output.
1. Web UI: avahi-resolve -n hd.chocolate.local gives LAN_IP. From this host,
   curl --cacert /home/cece/hd-caddy-root.crt https://hd.chocolate.local/
   gives 200, and /api/session gives 401. Then ask me to do these on a LAN
   device that trusts the certificate, and to tell you the result: the page
   loads with no certificate warning, I log in with the password, set up
   TOTP, log out, log in with password and TOTP, and make an invite that a
   second account uses.
2. Host agent: in hd-control, runuser -u postgres -- psql -d hd -c
   "select id, last_seen_at, capacity from hosts" shows chocolate with a
   last_seen_at in the last minute, and capacity for husks (8 CPUs,
   12288 MiB). The journal of hd-server shows "host registered".
3. A real turn: ask me to connect GitHub, add my Claude credential, make a
   project on a public test repo, start a thread, and send a message. Then
   check: incus list --project husks shows a new running husk; the turn
   ended without an error; in the database, every row of usage for that turn
   has user_id equal to sender_user_id of the turn
   (select t.id, t.sender_user_id, u.user_id, u.input_tokens from turns t
   join usage u on u.turn_id = t.id). If I sent a message as the second
   account, check that turn too.
4. Isolation, from that husk, as root (incus exec --project husks <husk> --):
   test TCP with timeout 5 bash -c '</dev/tcp/<address>/<port>'.
   These must connect: 10.77.0.10:8443, and api.anthropic.com:443.
   getent hosts github.com must work.
   These must fail: 10.77.0.10:443 and :3000 (web), 10.77.0.11:22 (hd-host),
   10.77.1.1:22 and LAN_IP:22 and LAN_IP:443 (the host), the API address
   (Incus), the LAN router and one other LAN device, the gateway of incusbr0
   and one running instance in orb-vms (if any), and the gateway of the ci-vms
   bridge. Also check that a second husk, if one runs, cannot reach the first
   on port 22. Bridge ACLs do not filter traffic between instances on the
   same bridge, so report this one; do not count it as a failure.
5. Update: write the row counts of users, hosts, projects, threads, turns,
   usage, and audit_log. Run install.sh control NEW in hd-control, then
   install.sh host NEW in hd-host. Check: the counts are the same or larger,
   /opt/holographic-donkey/installed-commit is NEW in both, the pre-update
   dump is in /var/backups/holographic-donkey in hd-control, the web UI still
   loads, I am still logged in, and the host reconnects. Also check that
   install.sh control OLD now refuses to run.
6. UNDO.md: read it again, and check that each change in this run has an
   entry with undo commands, in reverse order of the changes.

Last, give me a table with each acceptance item, PASS or FAIL, and the
evidence, and a list of what you could not test.
````
