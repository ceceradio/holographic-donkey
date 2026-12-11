#!/usr/bin/env bash
# Builds or rebuilds the husk template in hd-host, with husk/build-base.sh.
#
# Usage, as root in hd-host:
#   runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh
#
# It builds the new template as <template>-next, so running husks and spawns
# keep the old one until the new one is ready. It then adds the control
# plane's CA certificate: Claude Code in a husk connects to the model proxy
# with TLS, and Caddy's certificate comes from its own CA. Last, it replaces
# the old template. While it runs, the new VM uses one husk slot: 2 CPU,
# 2 GiB, and 10 GiB of disk in the project husks.
set -euo pipefail

set -a
# shellcheck source=/dev/null
. /etc/holographic-donkey/host-agent.env
set +a
export INCUS_CONF=/etc/holographic-donkey/incus
export INCUS_PROJECT=$HD_INCUS_PROJECT
ca=/etc/holographic-donkey/control-plane-ca.crt
template=$HD_HUSK_TEMPLATE
next=$template-next
project=(--project "$HD_INCUS_PROJECT")

if incus "${project[@]}" info -- "$next" >/dev/null 2>&1; then
  echo "Deleting $next from a build that did not finish"
  incus "${project[@]}" delete --force -- "$next"
fi
/opt/holographic-donkey/app/husk/build-base.sh "$next"

incus "${project[@]}" start -- "$next"
for _ in $(seq 1200); do
  incus "${project[@]}" exec "$next" -- true 2>/dev/null && break
  sleep 0.1
done
# The runner passes its environment to Claude Code, so Claude Code trusts
# this CA too.
incus "${project[@]}" file push --uid 0 --gid 0 --mode 0644 \
  "$ca" "$next/etc/holographic-donkey/control-plane-ca.crt"
incus "${project[@]}" exec "$next" -- sh -euc '
  mkdir -p /etc/systemd/system/agent-runner.service.d
  printf "[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/holographic-donkey/control-plane-ca.crt\n" \
    > /etc/systemd/system/agent-runner.service.d/control-plane-ca.conf
'
incus "${project[@]}" stop -- "$next"

if incus "${project[@]}" info -- "$template" >/dev/null 2>&1; then
  incus "${project[@]}" delete -- "$template"
fi
incus "${project[@]}" move -- "$next" "$template"
echo "Built $template in $HD_INCUS_PROJECT"
