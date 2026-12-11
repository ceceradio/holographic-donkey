#!/usr/bin/env bash
# Installs or updates Holographic Donkey in an Ubuntu 24.04 container.
#
# Usage: install.sh control <commit>   in hd-control: the server, Postgres, Redis, Caddy
#        install.sh host <commit>      in hd-host: the host agent and the Incus client
#
# Run it as root, from a copy of this deploy/ directory, which hd-setup pushes
# to /opt/holographic-donkey/deploy. <commit> is a commit on origin/main, or
# origin/main itself. The app checkout is /opt/holographic-donkey/app, owned
# by root.
#
# The first control install needs HD_WEB_HOST, such as hd-chocolate.local.
# Later runs take it from server.env. The first host install needs HD_HOST_ID.
# HD_BRANCH is the branch to follow (default: main).
#
# The same command updates: it refuses to move to an older commit, dumps the
# database before the checkout moves (control only), runs `bun install
# --frozen-lockfile`, builds, runs `migrate`, and restarts the service.
#
# The auto-update rolls back with HD_ROLLBACK=1: then it accepts an older
# commit and makes no dump. With HD_RESTORE_DUMP=<dump> (control only), it
# stops hd-server and restores the dump into a new database before `migrate`.
# It stops if the dump does not exist.
set -euo pipefail

role=${1:-}
commit=${2:-}
if [[ $role != control && $role != host ]] || [[ -z $commit ]]; then
  echo "Usage: $0 control|host <commit on main>" >&2
  exit 2
fi
if [[ $(id -u) != 0 ]]; then
  echo "Run $0 as root." >&2
  exit 2
fi

deploy=$(cd "$(dirname "$0")" && pwd)
repo_url=${HD_REPO_URL:-https://github.com/ceceradio/holographic-donkey.git}
branch=${HD_BRANCH:-main}
rollback=${HD_ROLLBACK:-}
base=/opt/holographic-donkey
app=$base/app
etc=/etc/holographic-donkey
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n== %s\n' "$*"; }

# shellcheck source=lib.sh
. "$deploy/lib.sh"

step "Packages"
packages=(git ca-certificates curl unzip jq)
if [[ $role == control ]]; then
  packages+=(postgresql redis-server caddy)
else
  # The Incus client comes from Zabbly, the same source as hd-setup uses.
  add_zabbly_repo
  packages+=(incus-client)
fi
apt-get update -q
apt-get install -yq "${packages[@]}"

step "Checkout of $commit"
install -d -m 0755 "$base"
if [[ ! -d $app/.git ]]; then
  git clone --quiet "$repo_url" "$app"
fi
git -C "$app" fetch --quiet origin "$branch"
target=$(git -C "$app" rev-parse --verify --quiet "$commit^{commit}") || {
  echo "$commit is not a commit in $repo_url." >&2
  exit 1
}
if ! git -C "$app" merge-base --is-ancestor "$target" "origin/$branch"; then
  echo "$commit is not on origin/$branch." >&2
  exit 1
fi
current=$(cat "$base/installed-commit" 2>/dev/null || true)
if [[ -z $rollback && -n $current ]] && ! git -C "$app" merge-base --is-ancestor "$current" "$target"; then
  echo "$target is older than the installed commit $current. Install a newer commit." >&2
  exit 1
fi
if [[ -z $rollback && $role == control && -n $current && $current != "$target" ]]; then
  # A dump before the new code touches the database, so a bad migration
  # never loses data.
  install -d -m 0700 -o postgres -g postgres /var/backups/holographic-donkey
  dump=/var/backups/holographic-donkey/pre-update-${current:0:12}-${target:0:12}.dump
  # A dump that stops in the middle keeps the .part name, so a rollback
  # never restores it.
  runuser -u postgres -- sh -c 'umask 077 && pg_dump --format=custom --file="$1.part" hd && mv "$1.part" "$1"' sh "$dump"
  echo "Dumped the database to $dump"
  # Keep the 5 newest pre-update dumps. The pattern also finds the dumps that
  # auto-update renamed. A .part file is a dump that stopped in the middle.
  ls -1t /var/backups/holographic-donkey/pre-update-*.dump | tail -n +6 | xargs -r rm --
  rm -f /var/backups/holographic-donkey/pre-update-*.dump.part
fi
git -C "$app" checkout --quiet --detach "$target"

step "Bun"
bun_version=$(jq -r '.packageManager | sub("^bun@"; "")' "$app/package.json")
install_bun "$bun_version"
ln -sf /opt/bun/bin/bun /usr/local/bin/bun
bun --version
(cd "$app" && bun install --frozen-lockfile)

if [[ $role == control ]]; then
  step "Service user, Postgres, and Redis"
  id hd >/dev/null 2>&1 ||
    useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin hd
  install -d -m 0750 -o root -g hd "$etc"
  # Ubuntu's defaults already listen only on localhost. Check it, so a
  # changed default does not open them to the bridge.
  grep -Eq "^#?listen_addresses = 'localhost'" /etc/postgresql/*/main/postgresql.conf
  grep -Eq '^bind 127\.0\.0\.1 -::1$' /etc/redis/redis.conf
  systemctl enable --now postgresql redis-server

  if [[ -f $etc/server.env ]]; then
    HD_WEB_HOST=$(sed -n 's|^WEB_ORIGIN=https://||p' "$etc/server.env")
  else
    : "${HD_WEB_HOST:?Set HD_WEB_HOST for the first install}"
    DB_PASSWORD=$(openssl rand -hex 24)
    umask 077
    render "$deploy/server.env.example" DB_PASSWORD HD_WEB_HOST >"$etc/server.env"
    umask 022
    # The password goes on stdin, so it is not in the process list.
    runuser -u postgres -- psql -q -v ON_ERROR_STOP=1 \
      <<<"CREATE ROLE hd LOGIN PASSWORD '$DB_PASSWORD'; CREATE DATABASE hd OWNER hd;"
    unset DB_PASSWORD
    echo "Wrote $etc/server.env. Add the GitHub App settings to it."
  fi
  chown root:root "$etc/server.env"
  chmod 0600 "$etc/server.env"

  # The `hd` command: the server's CLI as the service user, with the settings.
  install -m 0755 "$deploy/hd" /usr/local/bin/hd

  if [[ ! -f $etc/credential.key ]]; then
    (cd "$app" && bun apps/server/src/main.ts key create "$etc/credential.key")
    echo "Made $etc/credential.key. Back it up one time, by hand, away from the database backups."
  fi
  chown hd:hd "$etc/credential.key"
  chmod 0600 "$etc/credential.key"

  step "Web UI build"
  (cd "$app/apps/web" && bun run build >/dev/null)

  if [[ -n ${HD_RESTORE_DUMP:-} ]]; then
    if [[ ! -f $HD_RESTORE_DUMP ]]; then
      echo "The dump $HD_RESTORE_DUMP does not exist. The database was not changed." >&2
      exit 1
    fi
    step "Restore $HD_RESTORE_DUMP"
    # A new database, so no table of the failed update stays.
    systemctl stop hd-server
    runuser -u postgres -- dropdb --if-exists --force hd
    runuser -u postgres -- createdb --owner hd hd
    runuser -u postgres -- pg_restore --exit-on-error --dbname hd "$HD_RESTORE_DUMP"
  fi

  step "Migrate"
  hd migrate

  step "Caddy"
  render "$deploy/Caddyfile" HD_WEB_HOST >/etc/caddy/Caddyfile
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  systemctl enable caddy
  systemctl reload-or-restart caddy

  step "hd-server"
  install -m 0644 "$deploy/hd-server.service" /etc/systemd/system/hd-server.service
  systemctl daemon-reload
  systemctl enable hd-server
  systemctl restart hd-server
else
  step "Service user"
  id hdhost >/dev/null 2>&1 ||
    useradd --system --user-group --home-dir /var/lib/holographic-donkey --shell /usr/sbin/nologin hdhost
  install -d -m 0755 -o root -g root "$etc"
  # The Incus client config with the restricted certificate for `husks`.
  install -d -m 0700 -o hdhost -g hdhost "$etc/incus"
  if [[ ! -f $etc/host-agent.env ]]; then
    : "${HD_HOST_ID:?Set HD_HOST_ID for the first install}"
    render "$deploy/host-agent.env.example" HD_HOST_ID >"$etc/host-agent.env"
  fi

  step "Host agent build"
  (cd "$app/apps/host-agent" && bun run build >/dev/null)
  install -m 0755 "$app/apps/host-agent/dist/host-agent" /usr/local/bin/hd-host-agent

  step "hd-host-agent"
  install -m 0644 "$deploy/hd-host-agent.service" /etc/systemd/system/hd-host-agent.service
  systemctl daemon-reload
  systemctl enable hd-host-agent
  if [[ -f $etc/host-token && -f $etc/control-plane-ca.crt ]]; then
    systemctl restart hd-host-agent
  else
    echo "Not started: $etc/host-token or $etc/control-plane-ca.crt is missing."
  fi
fi

if [[ -d $app/deploy ]]; then
  # The next update runs the deploy/ files of this commit. `cp
  # --remove-destination` gives each file a new inode, so this running
  # script is not changed under bash.
  cp --remove-destination --preserve=mode "$app"/deploy/* "$base/deploy/"
fi
echo "$target" >"$base/installed-commit"
step "Installed $target ($role)"
