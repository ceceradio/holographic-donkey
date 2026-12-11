# shellcheck shell=bash
# Functions that hd-setup (on the machine) and install.sh (in the containers)
# both use. Source it; it does not run on its own.

# The Zabbly signing key for the Incus packages. add_zabbly_repo stops if the
# downloaded key has another fingerprint.
ZABBLY_FINGERPRINT=4EFC590696CB15B87C73A3AD82CC8797C838DCFD

# A file from deploy/ with each @NAME@ replaced by the value of $NAME.
render() {
  local text name
  text=$(<"$1")
  for name in "${@:2}"; do text=${text//@$name@/${!name}}; done
  printf '%s\n' "$text"
}

# Adds the Zabbly Incus repository, after a check of its key.
add_zabbly_repo() {
  if [[ -f /etc/apt/sources.list.d/zabbly-incus-stable.sources ]]; then return; fi
  apt-get update -q
  apt-get install -yq curl ca-certificates gnupg
  local key fpr
  key=$(mktemp)
  curl -fsSL https://pkgs.zabbly.com/key.asc -o "$key"
  fpr=$(gpg --show-keys --with-colons "$key" 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }') || fpr=
  if [[ -z $fpr ]]; then
    rm -f "$key"
    echo "The Zabbly key from https://pkgs.zabbly.com/key.asc is not a valid key. Stopped." >&2
    exit 1
  fi
  if [[ $fpr != "$ZABBLY_FINGERPRINT" ]]; then
    rm -f "$key"
    echo "The Zabbly key has the fingerprint $fpr, not $ZABBLY_FINGERPRINT. Stopped." >&2
    exit 1
  fi
  install -d -m 0755 /etc/apt/keyrings
  install -m 0644 "$key" /etc/apt/keyrings/zabbly.asc
  rm -f "$key"
  cat >/etc/apt/sources.list.d/zabbly-incus-stable.sources <<EOF
Enabled: yes
Types: deb
URIs: https://pkgs.zabbly.com/incus/stable
Suites: $(. /etc/os-release && echo "$VERSION_CODENAME")
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/zabbly.asc
EOF
  apt-get update -q
}

# Installs Bun $1 in /opt/bun from its release zip, after a check of the zip
# against the SHA-256 in bun.sha256 next to this file.
install_bun() {
  local version=$1 dir asset sum zip tmp
  dir=$(dirname "${BASH_SOURCE[0]}")
  if [[ $(/opt/bun/bin/bun --version 2>/dev/null || true) == "$version" ]]; then return; fi
  case "$(uname -m)" in
  x86_64) asset=bun-linux-x64 && grep -qw avx2 /proc/cpuinfo || asset=bun-linux-x64-baseline ;;
  aarch64) asset=bun-linux-aarch64 ;;
  *) echo "No Bun build for $(uname -m)." >&2 && exit 1 ;;
  esac
  sum=$(awk -v v="$version" -v a="$asset.zip" '$1 == v && $2 == a { print $3 }' "$dir/bun.sha256")
  if [[ -z $sum ]]; then
    echo "deploy/bun.sha256 has no checksum for Bun $version ($asset). Add it from the release's SHASUMS256.txt." >&2
    exit 1
  fi
  tmp=$(mktemp -d)
  zip=$tmp/$asset.zip
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v$version/$asset.zip" -o "$zip"
  if [[ $(sha256sum "$zip" | cut -d' ' -f1) != "$sum" ]]; then
    rm -rf "$tmp"
    echo "The Bun $version download does not match its checksum in deploy/bun.sha256. Stopped." >&2
    exit 1
  fi
  unzip -q "$zip" -d "$tmp"
  install -D -m 0755 "$tmp/$asset/bun" /opt/bun/bin/bun
  rm -rf "$tmp"
}
