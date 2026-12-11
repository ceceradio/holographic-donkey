# shellcheck shell=bash
# shellcheck disable=SC2154 # hd-setup sets state_dir, deploy, src, and the others.
# Auto-update: the functions behind `hd-setup auto-update`. hd-setup sources
# this file. auto-update.test.ts tests the decisions with stubs, without Incus.
#
# hd-auto-update.timer runs `hd-setup auto-update run` every 5 minutes, from
# the copy of deploy/ in $state_dir/deploy. One run:
#
#  1. Reads the newest commit on the branch from the GitHub API, without a
#     token.
#  2. Takes it only if it is on the branch, newer than the deployed commit,
#     its check run `check` has the conclusion success, and its check run
#     `test-incus` has the conclusion success or the commit has no run of
#     that workflow. Only check runs from GitHub Actions count.
#  3. Waits until no turn is running, for 1 hour at most. The wait start is in
#     a file, so a reboot does not reset it.
#  4. Updates, and checks that the services answer. If not, it restores the
#     pre-update dump that this run made, installs the old commit, and turns
#     auto-update off.
#
# Data from the GitHub API and from hd-control goes into git, paths, and
# bash arithmetic as root, so each value is checked before it is used.
#
# $state_dir/src is a checkout of the repo on this machine. It finds which
# commit is newer, and gives the new deploy/ files to the update.

auto_max_wait=${HD_AUTO_MAX_WAIT:-3600}
auto_units=(hd-auto-update.timer hd-auto-update.service)

# --- Auto-update state: key=value lines in $state_dir/auto-update -----------

aget() {
  if [[ -f $state_dir/auto-update ]]; then sed -n "s/^$1=//p" "$state_dir/auto-update" | tail -n 1; fi
}
aunset() {
  local rest
  rest=$(grep -v "^$1=" "$state_dir/auto-update" 2>/dev/null || true)
  printf '%s\n' "$rest" | sed '/^$/d' >"$state_dir/auto-update.new"
  mv "$state_dir/auto-update.new" "$state_dir/auto-update"
}
# A value is one line, so it cannot add another key.
aset() {
  aunset "$1"
  printf '%s=%s\n' "$1" "${2//$'\n'/ }" >>"$state_dir/auto-update"
}
# A number from the state, or nothing if the value is not a number.
aget_number() {
  local value
  value=$(aget "$1")
  if is_number "$value"; then printf '%s\n' "$value"; fi
}

# Records the result of a run for `hd-setup status`, and writes it to the
# journal.
auto_result() {
  aset LAST_RESULT "$*"
  say "$*"
}

# --- Checks of data from outside ------------------------------------------

is_sha() { [[ $1 =~ ^[0-9a-f]{40}$ ]]; }
is_number() { [[ $1 =~ ^[0-9]+$ ]]; }

# --- Decisions -------------------------------------------------------------

# owner/name from a GitHub clone URL. Fails for another host.
github_repo() {
  [[ $1 =~ ^(https://|ssh://git@|git@)github\.com[:/]([^/]+/[^/]+)$ ]] || return 1
  printf '%s\n' "${BASH_REMATCH[2]%.git}"
}

# The state of the newest check run from GitHub Actions with the name $2 in
# the check runs $1 (JSON): success, pending, missing, one of the other
# conclusions that GitHub documents, or unknown.
check_state() {
  jq -r --arg name "$2" '
    if (.check_runs | type) != "array" then "unknown"
    else [.check_runs[] | select(.name == $name and .app.slug == "github-actions")]
      | if length == 0 then "missing"
        else max_by(.id)
          | if .status != "completed" then "pending"
            elif .conclusion | IN("success", "failure", "cancelled", "timed_out",
              "skipped", "neutral", "action_required", "stale") then .conclusion
            else "unknown" end
        end
    end' <<<"$1"
}

# The check runs that a commit needs, from the runs $1 (JSON) of the workflow
# incus.yml for the commit. check runs for each commit. test-incus runs only
# when the commit changes the paths in .github/workflows/incus.yml, so the
# commit needs it only when the workflow has a run. Fails if the runs are not
# a list.
required_checks() {
  local count
  count=$(jq -e '.workflow_runs | if type == "array" then length else error("not a list") end' <<<"$1" 2>/dev/null) ||
    return 1
  printf 'check\n'
  if ((count > 0)); then printf 'test-incus\n'; fi
}

# Decides which commit to update to. Sets auto_target to the head commit, or
# to nothing, and auto_reason to why not.
# $1: the deployed commit. $2: the head of the branch. $3: the check runs of
# the head. $4: the runs of the workflow incus.yml for the head.
decide_commit() {
  local deployed=$1 head=$2 checks=$3 runs=$4 names name state
  auto_target='' auto_reason=''
  if [[ $head == "$deployed" ]]; then
    auto_reason="up to date at ${head:0:12}"
    return 0
  fi
  if ! commit_on_branch "$head"; then
    auto_reason="${head:0:12} is not on origin/$branch"
    return 0
  fi
  if ! commit_is_newer "$deployed" "$head"; then
    auto_reason="${head:0:12} is not newer than the deployed commit ${deployed:0:12}"
    return 0
  fi
  if ! names=$(required_checks "$runs"); then
    auto_reason="${head:0:12}: the runs of incus.yml from the GitHub API are not a list"
    return 0
  fi
  for name in $names; do
    state=$(check_state "$checks" "$name") || state=unknown
    # The workflow has a run, but its job has not started yet.
    [[ $state == missing && $name == test-incus ]] && state=pending
    if [[ $state != success ]]; then
      auto_reason="${head:0:12}: the check $name is $state"
      return 0
    fi
  done
  auto_target=$head
}

# Decides on the wait for idle. Sets auto_idle to go (no turn runs), wait, or
# force (turns still run after the maximum wait).
# $1: the number of running turns. $2: the wait start in epoch seconds, or
# nothing. $3: now. The caller checks that each one is a number.
decide_idle() {
  local running=$1 since=$2 now=$3
  if ((running == 0)); then
    auto_idle='go'
  elif [[ -n $since ]] && ((now - since >= auto_max_wait)); then
    auto_idle='force'
  else
    auto_idle='wait'
  fi
}

# --- Things that touch GitHub, git, and Incus; the tests stub these --------

github_api() {
  curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$gh_repo/$1"
}

commit_on_branch() {
  git -C "$src" merge-base --is-ancestor "$1" "origin/$branch"
}

commit_is_newer() {
  git -C "$src" merge-base --is-ancestor "$1" "$2"
}

deployed_commit() {
  in_ctl cat /opt/holographic-donkey/installed-commit
}

running_turns() {
  in_ctl runuser -u postgres -- psql -d hd -Atc "SELECT count(*) FROM turns WHERE status = 'running'"
}

# True when hd-server answers /api/session with 200 or 401 (no cookie).
server_answers() {
  local code
  code=$(in_ctl curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/session) || true
  [[ $code == 200 || $code == 401 ]]
}

# True when hd-server answers and hd-host-agent runs, and both still do 10
# seconds later, so a crash loop fails.
services_healthy() {
  wait_for 60 server_answers || return
  wait_for 30 in_host systemctl is-active --quiet hd-host-agent || return
  sleep 10
  in_ctl systemctl is-active --quiet hd-server && server_answers &&
    in_host systemctl is-active --quiet hd-host-agent
}

# The functions below return at their first failed command. Callers test
# them with `if`, and bash ignores errexit inside a tested function.

# Installs the commit $1 in both containers with the deploy/ files in $2.
update_containers() {
  local target=$1 files=$2 name
  for name in hd-control hd-host; do
    step "Update $name"
    incus file push --project hd -r "$files" "$name/opt/holographic-donkey/" >/dev/null || return
    incus exec --project hd "$name" -- env HD_BRANCH="$branch" \
      /opt/holographic-donkey/deploy/install.sh "${name#hd-}" "$target" || return
  done
}

# Installs the older commit $1 again in both containers, with the deploy/
# files of this script. If $2 is a dump, hd-control first restores it.
rollback_containers() {
  local old=$1 dump=$2 name
  for name in hd-control hd-host; do
    step "Roll back $name to ${old:0:12}"
    incus file push --project hd -r "$deploy" "$name/opt/holographic-donkey/" >/dev/null || return
    incus exec --project hd "$name" -- env HD_BRANCH="$branch" HD_ROLLBACK=1 HD_RESTORE_DUMP="$dump" \
      /opt/holographic-donkey/deploy/install.sh "${name#hd-}" "$old" || return
  done
  services_healthy
}

# Rebuilds husk-base if husk/ or packages/agent-runner/ changed from $1 to $2.
rebuild_template() {
  if [[ $1 != "$2" ]] && ! in_host git -C /opt/holographic-donkey/app diff --quiet "$1" "$2" -- husk packages/agent-runner; then
    step "Rebuild husk-base: husk/ or packages/agent-runner/ changed"
    in_host runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh
  fi
}

# --- Shared with hd-setup ---------------------------------------------------

# Takes the lock that install, add-host, update, uninstall, and the timer
# share. Fails if another one holds it.
update_lock() {
  exec 9>"$state_dir/update.lock"
  flock -n 9
}

# Copies the deploy/ files in $1 to the copy that the timer runs.
copy_deploy() {
  install -d -m 0700 "$state_dir/deploy"
  if [[ $1 != "$state_dir/deploy" ]]; then
    cp --remove-destination --preserve=mode "$1"/* "$state_dir/deploy/"
  fi
}

# --- The run ---------------------------------------------------------------

# One check of the timer. Each step writes a line to the journal.
auto_run() {
  if ! update_lock; then
    say "Another update runs. This check stops."
    return 0
  fi
  local now deployed head checks runs running since updating
  now=$(date +%s)
  aset LAST_CHECK "$now"

  # An update that a reboot or a kill stopped in the middle can have run
  # migrate. A new try would dump that database over the good dump.
  updating=$(aget UPDATING)
  if [[ -n $updating ]]; then
    auto_fail "The update $updating stopped before it ended, for example because of a reboot. Look at journalctl -u hd-auto-update, and check the install by hand."
    return 1
  fi

  if ! deployed=$(deployed_commit) || ! is_sha "$deployed"; then
    auto_result "error: cannot read the deployed commit in hd-control, or it is not a commit ID"
    return 1
  fi
  if ! head=$(github_api "branches/$branch" | jq -er .commit.sha) || ! is_sha "$head"; then
    auto_result "error: cannot read the head of $branch in $gh_repo from the GitHub API"
    return 1
  fi
  say "Deployed: ${deployed:0:12}. Head of $gh_repo $branch: ${head:0:12}."
  if [[ $head != "$deployed" ]]; then
    if ! git -C "$src" fetch --quiet origin "$branch"; then
      auto_result "error: cannot fetch $branch into $src"
      return 1
    fi
    if ! checks=$(github_api "commits/$head/check-runs?per_page=100") ||
      ! runs=$(github_api "actions/workflows/incus.yml/runs?head_sha=$head&per_page=100"); then
      auto_result "error: cannot read the checks of ${head:0:12} from the GitHub API"
      return 1
    fi
  fi
  decide_commit "$deployed" "$head" "${checks:-}" "${runs:-}"
  if [[ -z $auto_target ]]; then
    # A wait start belongs to one target. A later target starts a new wait.
    aunset WAIT_SINCE
    auto_result "no update: $auto_reason"
    return 0
  fi
  say "${auto_target:0:12} passed its checks."

  if ! running=$(running_turns) || ! is_number "$running"; then
    auto_result "error: cannot count the running turns"
    return 1
  fi
  since=$(aget_number WAIT_SINCE)
  decide_idle "$running" "$since" "$now"
  case $auto_idle in
  wait)
    if [[ -z $since ]]; then
      since=$now
      aset WAIT_SINCE "$now"
    fi
    auto_result "waiting: $running turn(s) run. The update to ${auto_target:0:12} starts when no turn runs, at the latest at $(date -u -d "@$((since + auto_max_wait))" '+%F %T UTC')."
    return 0
    ;;
  force) say "$running turn(s) still run after the maximum wait. The update starts now." ;;
  go) say "No turn runs." ;;
  esac
  auto_apply "$deployed" "$auto_target"
}

# Updates from $1 to $2, and rolls back if the update or the services fail.
auto_apply() {
  local old=$1 new=$2 why='' dump made_dump=''
  aunset WAIT_SINCE
  dump=$backups/pre-update-${old:0:12}-${new:0:12}.dump
  say "Update from ${old:0:12} to ${new:0:12}."
  if ! git -C "$src" checkout --quiet --detach "$new"; then
    auto_result "error: cannot check out ${new:0:12} in $src"
    return 1
  fi
  # A dump with this name from an earlier try is older than the database. If
  # it stayed, a rollback could restore it and lose the writes since then.
  if ! in_ctl rm -f "$dump"; then
    auto_result "error: cannot remove the old dump $dump in hd-control"
    return 1
  fi
  aset UPDATING "from ${old:0:12} to ${new:0:12}"
  if ! update_containers "$new" "$src/deploy"; then
    why="the install of ${new:0:12} failed"
  elif ! services_healthy; then
    why="the services do not answer after the restart"
  fi
  if [[ -n $why ]]; then
    # install.sh dumps before the checkout moves. If this run made no dump,
    # the new code did not touch the database.
    if in_ctl test -f "$dump"; then made_dump=$dump; fi
    auto_rollback "$old" "$new" "$why" "$made_dump"
    return 1
  fi
  # The next run uses the deploy/ files of the new commit.
  copy_deploy "$src/deploy" || say "Warning: cannot copy $src/deploy to $state_dir/deploy."
  if ! rebuild_template "$old" "$new"; then
    auto_fail "The update to ${new:0:12} worked, but the rebuild of husk-base failed. Rebuild it by hand: sudo incus exec --project hd hd-host -- runuser -u hdhost -- /opt/holographic-donkey/deploy/build-husk-base.sh"
    return 1
  fi
  aunset UPDATING
  auto_result "updated from ${old:0:12} to ${new:0:12}"
}

# Installs the old commit $1 again, and restores the dump $4 if this run made
# it. Then turns auto-update off.
auto_rollback() {
  local old=$1 new=$2 why=$3 dump=$4 outcome
  say "The update failed: $why. Roll back to ${old:0:12}."
  git -C "$src" checkout --quiet --detach "$old" || say "Warning: cannot check out ${old:0:12} in $src."
  if rollback_containers "$old" "$dump"; then
    if [[ -n $dump ]]; then
      outcome="It restored the pre-update dump $dump and runs ${old:0:12} again."
    else
      outcome="This run made no pre-update dump, so it did not restore the database. It runs ${old:0:12} again."
    fi
  else
    outcome="The rollback to ${old:0:12} failed too. Look at journalctl -u hd-auto-update."
    if [[ -n $dump ]]; then outcome+=" The dump of the database before the update is $dump in hd-control."; fi
  fi
  auto_fail "The update from ${old:0:12} to ${new:0:12} failed: $why. $outcome"
}

# Writes the reason to the file that `hd-setup status` shows, and turns
# auto-update off, so a broken commit does not try again in a loop.
auto_fail() {
  printf '%s %s\n' "$(date -u '+%F %T UTC')" "$*" >"$state_dir/auto-update.failed"
  aunset UPDATING
  auto_update_off
  auto_result "failed: $* Auto-update is off."
}

# --- On and off ------------------------------------------------------------

auto_update_on() {
  [[ $(setting ROLE) == control ]] ||
    die "auto-update runs only on the control plane's machine, because it waits until no turn runs."
  [[ -n $gh_repo ]] || die "auto-update reads GitHub, but the repo is $repo_url."
  if [[ ! -d $src/.git ]]; then
    git clone --quiet "$repo_url" "$src"
    change "checkout of $repo_url in $src"
  fi
  git -C "$src" remote set-url origin "$repo_url"
  git -C "$src" fetch --quiet origin "$branch"
  # The timer runs this copy, so a change to the clone that you run
  # hd-setup from does not change it.
  copy_deploy "$deploy"
  if [[ -f $state_dir/auto-update.failed ]]; then
    rm -f "$state_dir/auto-update.failed"
    change "cleared the failed update"
  fi
  if ! cmp -s "$deploy/hd-auto-update.service" /etc/systemd/system/hd-auto-update.service; then
    install -m 0644 "$deploy/hd-auto-update.service" /etc/systemd/system/hd-auto-update.service
    systemctl daemon-reload
    change "unit hd-auto-update.service"
  fi
  made "unit hd-auto-update.service"
  put_unit hd-auto-update.timer "$deploy/hd-auto-update.timer"
  say "Auto-update is on. It follows $branch of $gh_repo."
}

auto_update_off() {
  local unit
  for unit in "${auto_units[@]}"; do
    if [[ -f /etc/systemd/system/$unit ]]; then
      # Only the timer stops: the service can be the caller, after a failed
      # update, or an update that runs now.
      if [[ $unit == *.timer ]]; then systemctl disable --now --quiet "$unit"; fi
      rm -f "/etc/systemd/system/$unit"
      change "removed $unit"
    fi
    unmade "unit $unit"
  done
  systemctl daemon-reload
  say "Auto-update is off."
}

auto_status() {
  step "Auto-update"
  if [[ -f /etc/systemd/system/hd-auto-update.timer ]]; then
    say "on: follows $branch of ${gh_repo:-$repo_url}"
  else
    say "off"
  fi
  if exists --project hd info hd-control; then say "deployed commit: $(deployed_commit)"; fi
  local last since updating
  last=$(aget_number LAST_CHECK)
  if [[ -n $last ]]; then say "last check: $(date -u -d "@$last" '+%F %T UTC')"; fi
  last=$(aget LAST_RESULT)
  say "last result: ${last:-no check yet}"
  updating=$(aget UPDATING)
  if [[ -n $updating ]]; then say "an update runs now, or stopped in the middle: $updating"; fi
  since=$(aget_number WAIT_SINCE)
  if [[ -n $since ]]; then
    say "waiting for idle since $(date -u -d "@$since" '+%F %T UTC'); updates at the latest at $(date -u -d "@$((since + auto_max_wait))" '+%F %T UTC')"
  fi
  if [[ -f $state_dir/auto-update.failed ]]; then
    say "FAILED: $(cat "$state_dir/auto-update.failed")"
    say "Fix the cause, then turn it on again: sudo deploy/hd-setup auto-update on"
  fi
}
