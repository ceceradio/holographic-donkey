#!/usr/bin/env bash
# Builds the base husk VM for holographic-donkey#2 and snapshots it as husk-base/clean.
# Runs against the restricted `host` remote in the orb-vms project.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

IMAGE=${IMAGE:-images:ubuntu/24.04}

incus launch "$IMAGE" husk-base --vm \
  -c limits.cpu="$CPUS" -c limits.memory="$MEMORY" -d root,size="$ROOT_SIZE"
wait_for_agent husk-base
wait_for_network husk-base

incus exec husk-base -- bash -euo pipefail -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -yq git tmux curl ca-certificates
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -yq nodejs
  npm install -g @anthropic-ai/claude-code
  apt-get clean
  git --version; node --version; claude --version
'

incus stop husk-base

# orb-vms is a restricted project, and restricted.snapshots defaults to block, so
# `incus snapshot create husk-base clean` fails there. The stopped VM itself is the
# template instead, and we also publish it as an image to compare both copy paths.
start=$(now)
incus publish husk-base --alias husk-base
echo "publish_s=$(elapsed "$start")"
incus image info husk-base | grep -E 'Fingerprint|Size'
