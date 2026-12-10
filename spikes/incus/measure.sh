#!/usr/bin/env bash
# Measures copy, boot, pause, and resume for one husk VM made from husk-base.
# Usage: measure.sh <copy|image> <vm name> [seconds paused]
#   copy:  incus copy husk-base <vm>      (stopped VM as template; snapshots are blocked in orb-vms)
#   image: incus init husk-base <vm> --vm (from the image build-base.sh published)
# Prints key=value lines and deletes the VM at the end.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

method=$1 vm=$2 paused_for=${3:-10}
trap 'incus delete -f "$vm" >/dev/null 2>&1 || true' EXIT

pool_used() { incus query /1.0/storage-pools/incus-pool/resources | jq .space.used; }
host_mem_used() { incus query /1.0/resources | jq .memory.used; }
vm_mem() { incus query "/1.0/instances/$vm/state?project=orb-vms" | jq -c '{status, usage: .memory.usage, total: .memory.total}'; }
mib() { echo $(( $1 / 1048576 )); }

pool_before=$(pool_used)
start=$(now)
if [ "$method" = copy ]; then
  incus copy husk-base "$vm"
else
  incus init husk-base "$vm" --vm -c limits.cpu="$CPUS" -c limits.memory="$MEMORY"
fi
echo "copy_s=$(elapsed "$start")"
echo "volume_usage_api=$(incus query "/1.0/storage-pools/incus-pool/volumes/virtual-machine/$vm/state?project=orb-vms" | jq -c .usage)"
echo "pool_delta_after_copy_mib=$(mib $(( $(pool_used) - pool_before )))"

host_before_start=$(host_mem_used)
start=$(now)
incus start "$vm"
echo "start_cmd_s=$(elapsed "$start")"
wait_for_agent "$vm"
echo "boot_to_exec_s=$(elapsed "$start")"
echo "virt=$(incus exec "$vm" -- systemd-detect-virt)"

# A dev server and a ticker in tmux. The ticker shows the processes were frozen
# during the pause, not restarted: its PID stays the same and its log has one gap.
incus exec "$vm" -- tmux new-session -d -s dev \
  "node -e \"require('http').createServer((q,r)=>r.end(String(process.pid))).listen(8000)\""
incus exec "$vm" -- tmux new-window -t dev 'while true; do date +%s.%N >> /root/ticks; sleep 0.2; done'
sleep 3
server_pid=$(incus exec "$vm" -- curl -s localhost:8000)
tmux_pid=$(incus exec "$vm" -- tmux display -p -t dev '#{pid}')
echo "before: server_pid=$server_pid tmux_pid=$tmux_pid"
echo "guest_mem_used_mib=$(incus exec "$vm" -- free -m | awk '/Mem:/ {print $3}')"
echo "state_running=$(vm_mem)"
sleep 2
host_running=$(host_mem_used)
echo "host_mem_delta_running_mib=$(mib $(( host_running - host_before_start )))"

start=$(now)
incus pause "$vm"
echo "pause_s=$(elapsed "$start")"
sleep "$paused_for"
echo "state_paused=$(vm_mem)"
echo "host_mem_delta_paused_mib=$(mib $(( $(host_mem_used) - host_before_start )))"

start=$(now)
incus start "$vm"
echo "resume_cmd_s=$(elapsed "$start")"
incus exec "$vm" -- true
echo "resume_to_exec_s=$(elapsed "$start")"

server_pid_after=$(incus exec "$vm" -- curl -s localhost:8000)
tmux_pid_after=$(incus exec "$vm" -- tmux display -p -t dev '#{pid}')
echo "after: server_pid=$server_pid_after tmux_pid=$tmux_pid_after"
echo "guest_uptime=$(incus exec "$vm" -- cut -d' ' -f1 /proc/uptime)"
# Largest gap between ticks: about the pause length if the ticker was frozen and resumed.
echo "max_tick_gap_s=$(incus exec "$vm" -- awk 'NR>1 && $1-p>m {m=$1-p} {p=$1} END {printf "%.1f", m}' /root/ticks)"
if [ "$server_pid" = "$server_pid_after" ] && [ "$tmux_pid" = "$tmux_pid_after" ]; then
  echo "survived=yes"
else
  echo "survived=no"
fi

# btrfs reports per-volume usage as null without quotas, and the pool's used space
# only moves after a transaction commit (30 s by default), so wait before reading it.
incus exec "$vm" -- sync
sleep 35
echo "pool_delta_after_run_mib=$(mib $(( $(pool_used) - pool_before )))"

start=$(now)
incus delete -f "$vm"
echo "delete_s=$(elapsed "$start")"
echo "pool_delta_after_delete_mib=$(mib $(( $(pool_used) - pool_before )))"
