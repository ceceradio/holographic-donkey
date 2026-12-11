#!/usr/bin/env bash
# Builds the base husk VM: Ubuntu 24.04 with git, Node 22, tmux, and Claude Code
# 2.1.337, then stops it. A stopped VM is a template: the host agent copies it
# for each new husk, and `build-template` copies it to build a setup snapshot.
#
# It also installs the agent track's files from this checkout: the agent
# runner (compiled from packages/agent-runner/src/main.ts with Bun) as
# /usr/local/bin/hd-agent-runner, husk/api-key-helper.sh as
# /usr/local/bin/hd-api-key-helper, and husk/agent-runner.socket and
# husk/agent-runner.service, both enabled. systemd makes the runner's socket
# as hd-runner with mode 0600 and passes it to the runner.
#
# husk/husk-env.sh goes in /etc/profile.d, and the top of /etc/bash.bashrc
# sources it, so login and interactive shells of husk load /home/husk/.env.
#
# Usage: HD_MODEL_PROXY_URL=<url> husk/build-base.sh [name]   (default: husk-base)
# HD_MODEL_PROXY_URL is the model proxy on the control plane's HUSK_LISTEN
# port, not the web origin. It goes in /etc/holographic-donkey/agent-runner.env.
# Set INCUS_PROJECT to use a project other than the remote's current one.
set -euo pipefail

name=${1:-husk-base}
image=${IMAGE:-images:ubuntu/24.04}
root=$(cd "$(dirname "$0")/.." && pwd)
project=()
if [ -n "${INCUS_PROJECT:-}" ]; then project=(--project "$INCUS_PROJECT"); fi

if [ -z "${HD_MODEL_PROXY_URL:-}" ]; then
  echo "Set HD_MODEL_PROXY_URL to the control plane's model proxy URL." >&2
  exit 2
fi
for file in packages/agent-runner/src/main.ts husk/api-key-helper.sh husk/agent-runner.socket husk/agent-runner.service; do
  if [ ! -f "$root/$file" ]; then
    echo "$root/$file is missing; the agent track (#26) adds it." >&2
    exit 2
  fi
done
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
bun build --compile "$root/packages/agent-runner/src/main.ts" \
  --outfile "$build/hd-agent-runner" >/dev/null
printf 'HD_MODEL_PROXY_URL=%s\n' "$HD_MODEL_PROXY_URL" > "$build/agent-runner.env"

incus "${project[@]}" launch "$image" "$name" --vm \
  -c limits.cpu=2 -c limits.memory=2GiB -d root,size=10GiB

# `incus start` returns before the guest can run commands; wait for its agent.
for _ in $(seq 1200); do
  incus "${project[@]}" exec "$name" -- true 2>/dev/null && break
  sleep 0.1
done
for _ in $(seq 120); do
  incus "${project[@]}" exec "$name" -- getent hosts deb.nodesource.com >/dev/null 2>&1 && break
  sleep 1
done

incus "${project[@]}" exec "$name" -- bash -euo pipefail -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  # util-linux has setpriv, which the runner uses to start Claude Code as
  # husk with no capabilities.
  apt-get install -yq git tmux curl ca-certificates jq unzip util-linux
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -yq nodejs
  npm install -g @anthropic-ai/claude-code@2.1.337
  apt-get clean
  # The husk user runs Claude Code and the code it writes, so it gets no
  # sudo. Keep UID 1500 the same as HUSK_UID in apps/host-agent/src/incus.ts.
  # build-template runs .agents/setup as root instead.
  useradd --create-home --uid 1500 --user-group --shell /bin/bash husk
  # agent-runner.service has ReadWritePaths=/workspace/repo /home/husk /tmp,
  # and systemd does not start it if a path is missing, so both exist from
  # the first boot. The clone at spawn fills the empty /workspace/repo.
  install -d -o husk -g husk /workspace /workspace/repo
  install -d -o husk -g husk -m 0750 /home/husk
  # The agent runner runs as its own user, hd-runner, and owns its socket and
  # state. Claude Code, the repo, the relay socket, and the terminal belong to husk.
  # StateDirectory= in the unit creates /var/lib/hd-runner, so the image does not.
  useradd --system --user-group --no-create-home \
    --home-dir /var/lib/hd-runner --shell /usr/sbin/nologin hd-runner
  # Holds relay.sock (husk, 0600) and agent-runner.sock (hd-runner, 0600).
  # The host agent creates relay.sock as root, so the owner of this
  # directory does not matter to it.
  echo "d /run/holographic-donkey 0755 root root -" > /etc/tmpfiles.d/holographic-donkey.conf
  git --version; node --version; claude --version
'

push() { incus "${project[@]}" file push --create-dirs --uid 0 --gid 0 --mode "$3" "$1" "$name$2"; }
push "$build/hd-agent-runner" /usr/local/bin/hd-agent-runner 0755
push "$root/husk/api-key-helper.sh" /usr/local/bin/hd-api-key-helper 0755
push "$root/husk/agent-runner.socket" /etc/systemd/system/agent-runner.socket 0644
push "$root/husk/agent-runner.service" /etc/systemd/system/agent-runner.service 0644
push "$build/agent-runner.env" /etc/holographic-donkey/agent-runner.env 0644
push "$root/husk/husk-env.sh" /etc/profile.d/holographic-donkey-env.sh 0644
# At the top, because Ubuntu's bash.bashrc returns at once in a
# non-interactive shell.
incus "${project[@]}" exec "$name" -- sh -euc '
  { echo "[ -r /etc/profile.d/holographic-donkey-env.sh ] && . /etc/profile.d/holographic-donkey-env.sh"; cat /etc/bash.bashrc; } > /etc/bash.bashrc.new
  chmod 644 /etc/bash.bashrc.new
  mv /etc/bash.bashrc.new /etc/bash.bashrc
'
incus "${project[@]}" exec "$name" -- systemctl enable agent-runner.socket agent-runner.service

incus "${project[@]}" stop "$name"
