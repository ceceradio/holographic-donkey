#!/usr/bin/env bash
# Installs or updates Holographic Donkey in an Ubuntu 24.04 container.
#
# Usage: install.sh control <commit>   in hd-control: the server, Postgres, Redis, Caddy
#        install.sh host <commit>      in hd-host: the host agent and the Incus client
#
# Run it as root, from a copy of this deploy/ directory (the host prompt in
# README.md pushes it to /opt/holographic-donkey/deploy). <commit> must be on
# origin/main. The app checkout is /opt/holographic-donkey/app, owned by root.
#
# The same command updates: it refuses to move to an older commit, dumps the
# database before the checkout moves (control only), runs `bun install
# --frozen-lockfile`, builds, runs `migrate`, and restarts the service.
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
base=/opt/holographic-donkey
app=$base/app
etc=/etc/holographic-donkey
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n== %s\n' "$*"; }

# A file from deploy/ with each @NAME@ replaced by the value of $NAME.
render() {
  local text name
  text=$(<"$1")
  for name in "${@:2}"; do text=${text//@$name@/${!name}}; done
  printf '%s\n' "$text"
}

step "Packages"
packages=(git ca-certificates curl unzip jq)
if [[ $role == control ]]; then
  packages+=(postgresql redis-server caddy)
else
  # The Incus client comes from Zabbly, the same source as Incus on chocolate.
  if [[ ! -f /etc/apt/sources.list.d/zabbly-incus-stable.sources ]]; then
    apt-get update -q
    apt-get install -yq curl ca-certificates
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://pkgs.zabbly.com/key.asc -o /etc/apt/keyrings/zabbly.asc
    cat >/etc/apt/sources.list.d/zabbly-incus-stable.sources <<EOF
Enabled: yes
Types: deb
URIs: https://pkgs.zabbly.com/incus/stable
Suites: $(. /etc/os-release && echo "$VERSION_CODENAME")
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/zabbly.asc
EOF
  fi
  packages+=(incus-client)
fi
apt-get update -q
apt-get install -yq "${packages[@]}"

step "Checkout of $commit"
install -d -m 0755 "$base"
if [[ ! -d $app/.git ]]; then
  git clone --quiet "$repo_url" "$app"
fi
git -C "$app" fetch --quiet origin main
target=$(git -C "$app" rev-parse --verify --quiet "$commit^{commit}") || {
  echo "$commit is not a commit in $repo_url." >&2
  exit 1
}
if ! git -C "$app" merge-base --is-ancestor "$target" origin/main; then
  echo "$commit is not on origin/main." >&2
  exit 1
fi
current=$(cat "$base/installed-commit" 2>/dev/null || true)
if [[ -n $current ]] && ! git -C "$app" merge-base --is-ancestor "$current" "$target"; then
  echo "$target is older than the installed commit $current. Install a newer commit." >&2
  exit 1
fi
if [[ $role == control && -n $current && $current != "$target" ]]; then
  # A dump before the new code touches the database, so a bad migration
  # never loses data.
  install -d -m 0700 -o postgres -g postgres /var/backups/holographic-donkey
  dump=/var/backups/holographic-donkey/pre-update-${current:0:12}-${target:0:12}.dump
  runuser -u postgres -- sh -c 'umask 077 && pg_dump --format=custom --file="$1" hd' sh "$dump"
  echo "Dumped the database to $dump"
fi
git -C "$app" checkout --quiet --detach "$target"

step "Bun"
bun_version=$(jq -r '.packageManager | sub("^bun@"; "")' "$app/package.json")
if [[ $(/opt/bun/bin/bun --version 2>/dev/null || true) != "$bun_version" ]]; then
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/opt/bun bash -s "bun-v$bun_version" >/dev/null
fi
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

  if [[ ! -f $etc/server.env ]]; then
    DB_PASSWORD=$(openssl rand -hex 24)
    umask 077
    render "$deploy/server.env.example" DB_PASSWORD >"$etc/server.env"
    umask 022
    runuser -u postgres -- psql -q -v ON_ERROR_STOP=1 \
      -c "CREATE ROLE hd LOGIN PASSWORD '$DB_PASSWORD'" -c "CREATE DATABASE hd OWNER hd"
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

  step "Migrate"
  hd migrate

  step "Caddy"
  # The first install keeps the names in caddy.env, so an update uses them
  # again. Set HD_WEB_HOST or HD_HUSK_ADDRESS to change them.
  if [[ -f $etc/caddy.env ]]; then
    HD_WEB_HOST=${HD_WEB_HOST:-$(sed -n 's/^HD_WEB_HOST=//p' "$etc/caddy.env")}
    HD_HUSK_ADDRESS=${HD_HUSK_ADDRESS:-$(sed -n 's/^HD_HUSK_ADDRESS=//p' "$etc/caddy.env")}
  fi
  HD_WEB_HOST=${HD_WEB_HOST:-hd.chocolate.local}
  HD_HUSK_ADDRESS=${HD_HUSK_ADDRESS:-10.77.0.10:8443}
  printf 'HD_WEB_HOST=%s\nHD_HUSK_ADDRESS=%s\n' "$HD_WEB_HOST" "$HD_HUSK_ADDRESS" >"$etc/caddy.env"
  render "$deploy/Caddyfile" HD_WEB_HOST HD_HUSK_ADDRESS >/etc/caddy/Caddyfile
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
    install -m 0644 "$deploy/host-agent.env.example" "$etc/host-agent.env"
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
