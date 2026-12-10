# Shared settings and helpers for the Incus spike scripts.
# The provider installs the restricted client config here; the CLI does not find it by default.
export INCUS_CONF=${INCUS_CONF:-/opt/incus-client/config}

CPUS=${CPUS:-2}
MEMORY=${MEMORY:-2GiB}
ROOT_SIZE=${ROOT_SIZE:-10GiB}

now() { date +%s.%N; }
elapsed() { echo "$(now) - $1" | bc | xargs printf '%.2f'; }

# The VM agent answers `incus exec` once the guest has booted far enough to start it.
wait_for_agent() {
  for _ in $(seq 600); do
    incus exec "$1" -- true 2>/dev/null && return 0
    sleep 0.1
  done
  echo "agent in $1 never answered" >&2; return 1
}

wait_for_network() {
  for _ in $(seq 120); do
    incus exec "$1" -- getent hosts deb.nodesource.com >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "$1 has no DNS or network" >&2; return 1
}
