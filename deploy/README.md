# Deploy

Runs Holographic Donkey on your own machine with Incus: the control plane, a host agent, and the husk VMs ([#51](https://github.com/ceceradio/holographic-donkey/issues/51)). One script, `hd-setup`, does the setup. Owned by the **tooling** track (`track:tooling`).

## What you need

- A machine with Ubuntu 24.04 or Debian 12, root access, and a LAN address. Husks are VMs, so the CPU must support virtualization (KVM).
- About 10 GiB of memory and 80 GiB of disk for the default sizes: 6 GiB for the control plane, and the rest for two husks.
- A GitHub account, to make a GitHub App.
- A Claude credential for each person who uses it.

## Install

```sh
git clone https://github.com/ceceradio/holographic-donkey.git
cd holographic-donkey
sudo deploy/hd-setup install
```

`install` asks for the web UI's host name and the husk limits, and shows a default for each. Give `--yes` to take the defaults. It needs 10 to 20 minutes, most of it for the husk template.

It does these steps. Each step first checks the current state, and makes no change if the state is already correct, so you can run `install` again at any time:

1. Installs Incus from the Zabbly packages, if it is missing. If Incus has no storage pool, it makes the pool `hd` (driver `dir`).
2. Makes two network ACLs and two bridges: `hdctl0` (`10.77.0.0/24`) for the containers, and `hdhusk0` (`10.77.1.0/24`) for the husks. Give `--net 10.78` if these networks are in use. It also adds a small nftables rule, so husks send DNS only to their own bridge.
3. Lets the Incus API listen on `10.77.0.1:8443`, if it does not listen yet.
4. Makes two restricted Incus projects: `hd` for the containers, and `husks` for the husk VMs, with the limits you chose.
5. Makes two unprivileged Ubuntu 24.04 containers in `hd`: `hd-control` (`10.77.0.10`, 2 CPU, 6 GiB) and `hd-host` (`10.77.0.11`, 1 CPU, 1 GiB). A proxy device sends port 443 of the LAN address to Caddy in `hd-control`.
6. In `hd-control`: Postgres and Redis on localhost only, the server from a checkout of `main`, the web UI, and Caddy with its own certificate authority (`tls internal`). It makes the credential key and runs `migrate`.
7. In `hd-host`: the host agent, with a restricted Incus certificate that works only in the project `husks`, and a host token from the control plane.
8. On the machine: a nightly database backup, and an mDNS name for the web UI if the name ends in `.local`.
9. Builds the husk template `husk-base` in `husks` with [`husk/build-base.sh`](../husk/build-base.sh).

`hd-setup` records each object and file that it makes in `/var/lib/holographic-donkey/setup-state`. It never changes an Incus project, network, profile, or ACL that is not in that file, so it works next to other users of Incus on the same machine. If one of its names is in use, it stops and tells you.

At the end, it prints the next steps:

1. **Trust the certificate.** Copy `/var/lib/holographic-donkey/caddy-root.crt` to each device that uses the web UI, and trust it with the steps in [apps/server/README.md](../apps/server/README.md#https-on-the-lan).
2. **Make the first admin.** This reads the password without an echo:

   ```sh
   sudo incus exec --project hd hd-control -- sh -c 'read -rs p; printf %s "$p" | hd admin create <name>'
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
| `update [--commit <c>]` | Moves both containers to a newer commit on `main` (default: the newest), runs `migrate`, and restarts. It dumps the database first. If `husk/` or `packages/agent-runner/` changed, it rebuilds the template. It refuses an older commit. |
| `status` | Shows the objects that `hd-setup` made, the containers, the services, and for each host agent its last connect or disconnect and its last capacity report |
| `uninstall` | Removes every container, project, network, ACL, trusted certificate, and service that `hd-setup` made, and nothing else. It keeps a final database dump in `/var/backups/holographic-donkey` and the credential key in `/var/backups/holographic-donkey-key`. Give `--purge` to delete those too. Incus stays installed. |

Run `hd-setup` with no command to see every option.

To update, pull the clone first, so the new `deploy/` files are used:

```sh
git pull && sudo deploy/hd-setup update
```

To go back after a bad update, restore the dump that the update made in `hd-control` (`/var/backups/holographic-donkey/pre-update-<old>-<new>.dump`) with `pg_restore --clean`.

## A second machine

On the control plane's machine, install with `--remote-hosts`, so host agents on other machines can reach the husk listener on port 8443 of its LAN address. Then make a host token:

```sh
sudo incus exec --project hd hd-control -- hd host add <second machine>
```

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
| Husks | VMs in project `husks`, on `hdhusk0` | The template `husk-base` and the husks the host agent copies from it |
| Backups | `/var/backups/holographic-donkey` on the machine | A nightly `pg_dump`, the 14 newest |

Caddy in `hd-control` serves two sites with `tls internal`:

- `https://<web host>`, for browsers. Caddy passes it to `WEB_LISTEN` (`127.0.0.1:3000`).
- `https://hd-control.internal:8443`, for host agents and husks. Caddy passes it to `HUSK_LISTEN` (`127.0.0.1:3001`). The dnsmasq of each bridge maps `hd-control.internal` to the control plane, so the clients send the name in TLS and Caddy gives them the right certificate. The host agent and husks trust Caddy's root certificate through `NODE_EXTRA_CA_CERTS`.

The two network ACLs hold the network rules:

- [`husks-acl.yaml`](husks-acl.yaml) on `hdhusk0`: husks reach the husk listener, the bridge's DNS, and public IPv4 addresses. All other traffic is rejected, so husks do not reach the web listener, the machine, the LAN, or other bridges.
- [`control-acl.yaml`](control-acl.yaml) on `hdctl0`: from outside the bridge, only ports 443 and 8443 of `hd-control` take connections. Bridge ACLs do not filter traffic between `hd-control` and `hd-host`, because they are on the same bridge.

Incus lets DNS from a bridge reach every address of the machine, before the ACLs run. Without a fix, a husk could ask the DNS server of another bridge for the names of other projects' instances. [`husk-dns.nft`](husk-dns.nft), loaded by `hd-husk-dns.service`, drops DNS from `hdhusk0` to every address except its own gateway.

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
| `husk-dns.nft`, `hd-husk-dns.service` | The nftables rule that limits DNS from husks to their own bridge, on the machine |
| `backup.sh`, `hd-backup.service`, `hd-backup.timer` | The nightly database backup, on the machine |
| `hd-mdns.service` | The mDNS name of the web UI, on the machine |
| `hd-docker-forward.service` | Only on a machine with Docker; see below |

## Names on the LAN

If the web host name ends in `.local`, Avahi on the machine announces it. macOS, iOS, and Windows find it with no change. The default name, `hd-<machine>.local`, has two labels, which every system finds.

A name with three labels, such as `hd.chocolate.local`, **does not resolve on Linux by default**: the usual `mdns4_minimal` entry in `/etc/nsswitch.conf` resolves only two labels. On a Linux device, add the name with the machine's LAN address to `/etc/hosts`, or put `mdns4` after `mdns4_minimal [NOTFOUND=return]` in `/etc/nsswitch.conf` and write `.local` in `/etc/mdns.allow`. Some Android versions also resolve only two labels.

For a name that does not end in `.local`, add it to your DNS server.

## Docker

Docker sets the iptables `FORWARD` policy to `DROP`, which stops the traffic of the Incus bridges. If Docker runs on the machine, `hd-setup` installs `hd-docker-forward.service`, which lets `hdctl0` and `hdhusk0` through Docker's `DOCKER-USER` chain. The network ACLs still filter that traffic.

## On chocolate

`chocolate` already runs Incus for `orb-vms`, `ci-vms`, and other projects. Run `install` there with the names and limits from #51:

```sh
sudo deploy/hd-setup install --web-host hd.chocolate.local \
  --husk-cpu 8 --husk-memory 12GiB --husk-instances 4 --husk-disk 70GiB
```

The limits fit the stopped 2 GiB template, two 4 GiB husks, and one 2 GiB template rebuild at the same time.

Make one change by hand, because `ci-vms` is not part of Holographic Donkey. Lower its memory, so a CI job and the husks fit at the same time, and record it with its undo step in `/home/cece/incus-setup/UNDO.md`:

```sh
incus project get ci-vms limits.memory   # write down the old value for the undo step
incus project set ci-vms limits.memory=8GiB
```
