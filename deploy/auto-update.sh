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
#  2. If that commit is not deployed, finds the newest commit on the branch
#     after the deployed commit that a person approved (the approval gate,
#     #72). Only the review record of a run of the approval workflow counts:
#     see decide_approval.
#  3. Takes that commit only if it is on the branch, newer than the deployed
#     commit, its check run `check` has the conclusion success, and its check
#     run `test-incus` has the conclusion success or the commit has no run of
#     that workflow. Only check runs from GitHub Actions count.
#  4. Waits until no turn is running, for 1 hour at most. The wait start is in
#     a file, so a reboot does not reset it.
#  5. Updates, and checks that the services answer. If not, it restores the
#     pre-update dump that this run made, installs the old commit, and turns
#     auto-update off.
#
# Data from the GitHub API and from hd-control goes into git, paths, URLs,
# and bash arithmetic as root, so each value is checked before it is used.
#
# The GitHub API allows 60 calls each hour for each IP without a token, and
# other users of this IP need some. api_get makes at most $auto_api_budget
# calls in each hour.
#
# $state_dir/src is a checkout of the repo on this machine. It finds which
# commit is newer, and gives the new deploy/ files to the update.

auto_max_wait=${HD_AUTO_MAX_WAIT:-3600}
auto_api_budget=30
auto_units=(hd-auto-update.timer hd-auto-update.service)
# The directory of the units. The tests use another directory.
auto_unit_dir=/etc/systemd/system
# The longest time in seconds that `auto-update off` waits for a check.
auto_off_wait=600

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

# --- Approval gate settings ------------------------------------------------

# The gate settings of this install, from the install state. Flags of
# `auto-update on` set the variables first.
gate_settings() {
  approval_env=${approval_env:-$(setting APPROVAL_ENV)}
  approval_env=${approval_env:-chocolate}
  approvers=${approvers:-$(setting APPROVERS)}
  approval_workflow=${approval_workflow:-$(setting APPROVAL_WORKFLOW)}
  approval_workflow=${approval_workflow:-.github/workflows/deploy-approval.yml}
  approval_workflow_id=$(setting APPROVAL_WORKFLOW_ID)
}

# Prints why a gate setting is not valid, or nothing. The values go into
# URLs and jq, so each one has a fixed form.
gate_problem() {
  # A name that starts with . could be .. in the URL.
  if [[ ! $approval_env =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$ ]]; then
    say "the environment name must have only letters, digits, ., _, and -, and must not start with ."
  elif [[ -z $approvers ]]; then
    say "no approver IDs are set. Give --approvers with the numeric GitHub user IDs of the people who approve deploys"
  elif [[ ! $approvers =~ ^[1-9][0-9]{0,11}(,[1-9][0-9]{0,11}){0,19}$ ]]; then
    say "the approver IDs must be numeric GitHub user IDs (at most 20), separated by commas, such as 509475"
  elif [[ ! $approval_workflow =~ ^\.github/workflows/[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml$ ]]; then
    say "the approval workflow must be a file in .github/workflows/"
  fi
}

# Checks the gate on GitHub for `auto-update on`, and sets
# approval_workflow_id. Stops with a message if a part of the gate is not
# there. Only the environment and the workflow are read here; the timer
# trusts only the review record of each run.
gate_check() {
  local problem env wf id
  problem=$(gate_problem)
  [[ -z $problem ]] || die "$problem."
  env=$(github_api "environments/$approval_env") ||
    die "the environment $approval_env does not exist in $gh_repo, or GitHub does not answer. Make the environment first; see deploy/README.md."
  jq -e '[.protection_rules | if type == "array" then .[] else empty end
      | select(.type == "required_reviewers") | .reviewers
      | if type == "array" then .[] else empty end] | length > 0' <<<"$env" >/dev/null 2>&1 ||
    die "the environment $approval_env has no required reviewers. Add the person who approves deploys as its only required reviewer; see deploy/README.md."
  jq -e '.deployment_branch_policy | type == "object"' <<<"$env" >/dev/null 2>&1 ||
    die "the environment $approval_env allows deployments from all branches. Set its deployment branches to $branch only; see deploy/README.md."
  wf=$(github_api "actions/workflows/${approval_workflow##*/}") ||
    die "cannot read the workflow $approval_workflow of $gh_repo from the GitHub API. Is it on $branch?"
  id=$(jq -r --arg path "$approval_workflow" \
    'if .path == $path and .state == "active" and (.id | type) == "number" then .id else empty end' <<<"$wf" 2>/dev/null) || true
  is_number "$id" || die "the workflow $approval_workflow of $gh_repo is not active, or the GitHub API gave another file."
  approval_workflow_id=$id
}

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

# The runs of the approval workflow in the runs $1 (JSON), that the gate
# accepts: from the stored workflow ID and path, for a push to the followed
# branch, with a valid commit ID and a known status. Prints
# "<commit> <run ID> <attempt> <status>" for each one, newest run first.
# Fails if the runs are not a list. A run with other values is left out.
gate_runs() {
  jq -r --arg path "$approval_workflow" --argjson wf "$approval_workflow_id" --arg branch "$branch" '
    if (.workflow_runs | type) != "array" then error("not a list")
    else [.workflow_runs[] | select(type == "object"
        and (.id | type) == "number" and (.run_attempt | type) == "number"
        and .workflow_id == $wf and .path == $path and .event == "push"
        and .head_branch == $branch
        and (.head_sha | type) == "string" and (.head_sha | test("^[0-9a-f]{40}$"))
        and (.status | IN("requested", "queued", "pending", "waiting", "in_progress", "completed")))]
      | sort_by(-.id)[] | "\(.head_sha) \(.id) \(.run_attempt) \(.status)"
    end' <<<"$1" 2>/dev/null
}

# The result of the review record $1 (JSON) of one run: approved if an entry
# has the state approved, the environment $approval_env, and a user ID in
# $approvers; none if not; unknown if the record is not a list of entries
# in the expected form. GitHub documents the states approved, rejected, and
# pending. Only approved counts.
approval_state() {
  jq -r --arg env "$approval_env" --arg ids "$approvers" '
    ($ids | split(",") | map(tonumber)) as $ok
    | if type != "array" then "unknown"
      elif any(.[]; type != "object"
          or (.state | IN("approved", "rejected", "pending") | not)
          or (.user | type) != "object" or (.user.id | type) != "number"
          or (.environments | type) != "array"
          or any(.environments[]; type != "object" or (.name | type) != "string")) then "unknown"
      elif any(.[]; .state == "approved" and (.user.id | IN($ok[]))
          and any(.environments[]; .name == $env)) then "approved"
      else "none" end' <<<"$1" 2>/dev/null || printf 'unknown\n'
}

# Finds the newest commit after the deployed commit $1 that a person
# approved. An approval of a commit also approves the commits before it.
# Sets auto_approved to that commit or to nothing, auto_pending and
# auto_pending_run to the newest commit that waits for approval and its run,
# and auto_reason. Returns 1 on an error, with the reason in auto_reason, or
# with the failed GitHub API read in auto_api_failed.
#
# Only GET .../actions/runs/{id}/approvals counts. A deployment, a commit
# status, or the job's result does not. The status of a run only selects
# which records to read: a waiting run has no review yet, and a completed
# run without an approval is not read again.
find_approved() {
  local deployed=$1 candidates runs lines approvals cached reviewed c sha id attempt status
  auto_approved='' auto_pending='' auto_pending_run='' auto_reason='' auto_api_failed=''
  if ! candidates=$(commits_after "$deployed"); then
    auto_reason="cannot list the commits after ${deployed:0:12} in $src"
    return 1
  fi
  if ! runs=$(api_get "actions/workflows/$approval_workflow_id/runs?event=push&branch=$branch&per_page=100"); then
    auto_api_failed="the runs of $approval_workflow"
    return 1
  fi
  if ! lines=$(gate_runs "$runs"); then
    auto_reason="the runs of $approval_workflow from the GitHub API are not a list"
    return 1
  fi
  cached=$(aget APPROVED)
  reviewed=" $(aget REVIEWED) "
  for c in $candidates; do
    if ! is_sha "$c"; then
      auto_reason="git gave a value that is not a commit ID"
      return 1
    fi
    if [[ $c == "$cached" ]]; then
      auto_approved=$c
      break
    fi
    while read -r sha id attempt status; do
      if [[ $sha != "$c" ]] || ! is_number "$id" || ! is_number "$attempt"; then continue; fi
      if [[ $status == waiting ]]; then
        if [[ -z $auto_pending ]]; then auto_pending=$c auto_pending_run=$id; fi
        continue
      fi
      [[ $reviewed == *" $id.$attempt "* ]] && continue
      if ! approvals=$(api_get "actions/runs/$id/approvals"); then
        auto_api_failed="the approvals of the run $id"
        return 1
      fi
      case $(approval_state "$approvals") in
      approved)
        auto_approved=$c
        aset APPROVED "$c"
        break 2
        ;;
      none) if [[ $status == completed ]]; then reviewed+="$id.$attempt "; fi ;;
      *) say "Warning: the approvals of the run $id are not in the expected form. They do not count." ;;
      esac
    done <<<"$lines"
  done
  # Keep the newest 50, so the file does not grow.
  aset REVIEWED "$(tr ' ' '\n' <<<"$reviewed" | sed '/^$/d' | tail -n 50 | tr '\n' ' ')"
  if [[ -z $auto_approved ]]; then
    auto_reason="no commit after ${deployed:0:12} has an approval in the environment $approval_env"
    if [[ -n $auto_pending ]]; then
      auto_reason+=". ${auto_pending:0:12} waits for approval: https://github.com/$gh_repo/actions/runs/$auto_pending_run"
    fi
  fi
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

# The times of the timer's GitHub API calls in the last hour.
api_recent() {
  local now t calls
  now=$(date +%s)
  read -ra calls <<<"$(aget API_CALLS)"
  for t in "${calls[@]}"; do
    if is_number "$t" && ((now - t < 3600)); then printf '%s ' "$t"; fi
  done
}
# True when the timer made $auto_api_budget calls in the last hour.
api_spent() {
  local recent
  read -ra recent <<<"$(api_recent)"
  ((${#recent[@]} >= auto_api_budget))
}
# github_api for the timer. Fails without a call when the budget is used.
api_get() {
  local recent
  api_spent && return 1
  recent=$(api_recent)
  aset API_CALLS "$recent$(date +%s)"
  github_api "$1"
}
# Records a failed read of $1 from the GitHub API. Returns 0 if only the
# call budget stopped it, because the next check goes on, and 1 if not.
# Callers return with its result.
api_failed() {
  if api_spent; then
    auto_result "no update: the timer used its $auto_api_budget GitHub API calls of the last hour. A later check goes on."
    return 0
  fi
  auto_result "error: cannot read $1 from the GitHub API"
  return 1
}

commits_after() {
  git -C "$src" rev-list --topo-order "$1..origin/$branch"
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

# Takes the lock that install, add-host, update, uninstall, auto-update on,
# and the timer share. Fails if another one holds it.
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
  # migrate. A new try would dump that database, and a rollback would
  # restore that dump in place of the good one.
  updating=$(aget UPDATING)
  if [[ -n $updating ]]; then
    auto_fail "An update stopped before it ended, for example because of a reboot: $updating. If that dump exists, it can be the only clean copy of the database: keep it. Look at journalctl -u hd-auto-update, and check the install by hand."
    return 1
  fi

  if ! deployed=$(deployed_commit) || ! is_sha "$deployed"; then
    auto_result "error: cannot read the deployed commit in hd-control, or it is not a commit ID"
    return 1
  fi
  if [[ -n $(gate_problem) ]] || ! is_number "$approval_workflow_id"; then
    auto_result "error: the approval gate is not set. Run: sudo deploy/hd-setup auto-update on --approvers <IDs>"
    return 1
  fi
  if ! head=$(api_get "branches/$branch"); then
    api_failed "the head of $branch in $gh_repo"
    return
  fi
  if ! head=$(jq -er .commit.sha <<<"$head" 2>/dev/null) || ! is_sha "$head"; then
    auto_result "error: cannot read the head of $branch in $gh_repo from the GitHub API"
    return 1
  fi
  say "Deployed: ${deployed:0:12}. Head of $gh_repo $branch: ${head:0:12}."
  if [[ $head == "$deployed" ]]; then
    aunset WAIT_SINCE
    aunset PENDING
    aunset PENDING_RUN
    auto_result "no update: up to date at ${head:0:12}"
    return 0
  fi
  if ! git -C "$src" fetch --quiet origin "$branch"; then
    auto_result "error: cannot fetch $branch into $src"
    return 1
  fi
  if ! find_approved "$deployed"; then
    if [[ -n $auto_api_failed ]]; then
      api_failed "$auto_api_failed"
      return
    fi
    auto_result "error: $auto_reason"
    return 1
  fi
  if [[ -n $auto_pending ]]; then
    aset PENDING "$auto_pending"
    aset PENDING_RUN "$auto_pending_run"
  else
    aunset PENDING
    aunset PENDING_RUN
  fi
  if [[ -z $auto_approved ]]; then
    aunset WAIT_SINCE
    auto_result "no update: $auto_reason"
    return 0
  fi
  say "${auto_approved:0:12} is the newest commit that a person approved."
  if ! checks=$(api_get "commits/$auto_approved/check-runs?per_page=100") ||
    ! runs=$(api_get "actions/workflows/incus.yml/runs?head_sha=$auto_approved&per_page=100"); then
    api_failed "the checks of ${auto_approved:0:12}"
    return
  fi
  decide_commit "$deployed" "$auto_approved" "$checks" "$runs"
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
  local old=$1 new=$2 why='' dump kept moved made_dump=''
  aunset WAIT_SINCE
  dump=$backups/pre-update-${old:0:12}-${new:0:12}.dump
  say "Update from ${old:0:12} to ${new:0:12}."
  if ! git -C "$src" checkout --quiet --detach "$new"; then
    auto_result "error: cannot check out ${new:0:12} in $src"
    return 1
  fi
  # A dump with this name is from an earlier try, and is older than the
  # database. A rollback must not restore it, so it gets another name. It
  # stays, because it can be the only clean dump if that try stopped in the
  # middle. install.sh keeps the 5 newest dumps, with this one. The check and
  # the rename are one call: if the call fails, the update does not start,
  # so install.sh cannot write its dump over the old one.
  kept=${dump%.dump}-$(date +%s).dump
  if ! moved=$(in_ctl sh -c 'if [ -e "$1" ]; then mv -- "$1" "$2" && echo moved; fi' sh "$dump" "$kept"); then
    auto_result "error: cannot check or rename the old dump $dump in hd-control"
    return 1
  fi
  if [[ $moved == moved ]]; then say "Kept the dump of an earlier try as $kept in hd-control."; fi
  aset UPDATING "from ${old:0:12} to ${new:0:12}, with the pre-update dump $dump in hd-control"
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
  auto_update_off keep
  auto_result "failed: $* Auto-update is off."
}

# --- On and off ------------------------------------------------------------

auto_update_on() {
  [[ $(setting ROLE) == control ]] ||
    die "auto-update runs only on the control plane's machine, because it waits until no turn runs."
  [[ -n $gh_repo ]] || die "auto-update reads GitHub, but the repo is $repo_url."
  gate_check
  save_setting APPROVAL_ENV "$approval_env"
  save_setting APPROVERS "$approvers"
  save_setting APPROVAL_WORKFLOW "$approval_workflow"
  # Stored once. If the file is deleted or made again, its new ID does not
  # match, and the timer deploys nothing until `auto-update on` runs again.
  save_setting APPROVAL_WORKFLOW_ID "$approval_workflow_id"
  # Approvals found with other gate settings do not count.
  aunset APPROVED
  aunset REVIEWED
  aunset PENDING
  aunset PENDING_RUN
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
  say "Auto-update is on. It follows $branch of $gh_repo, and deploys a commit only after a person with the GitHub user ID $approvers approves it in the environment $approval_env."
}

# True while hd-auto-update.service runs a check. A oneshot service is
# "activating" until its ExecStart ends.
auto_service_active() {
  local active
  active=$(systemctl show -P ActiveState hd-auto-update.service 2>/dev/null) || true
  [[ -n $active && $active != inactive && $active != failed ]]
}

# Turns auto-update off. $1 is "keep" when auto_fail calls it from inside
# the check, which cannot wait for itself.
#
# It stops the timer first, so no new check starts, and it never stops a
# check that runs. If the service file goes away while a check runs, systemd
# forgets that the service is oneshot: the check goes on, but its last
# journal line is "Started" and not "Finished". So it waits until the check
# ends, for $auto_off_wait seconds at most. With "keep", or if the check
# still runs at the limit, the service file stays. Without the timer,
# nothing starts it, and the next off, on, or uninstall takes care of it.
# Returns 1 if the check still runs at the limit.
auto_update_off() {
  local mode=${1:-} unit stuck='' end=$((SECONDS + auto_off_wait))
  for unit in "${auto_units[@]}"; do
    if [[ -f $auto_unit_dir/$unit ]]; then
      if [[ $unit == *.timer ]]; then
        systemctl disable --now --quiet "$unit"
      elif auto_service_active; then
        if [[ $mode != keep ]]; then
          say "An auto-update check runs now. Wait until it ends, for $auto_off_wait seconds at most."
          while auto_service_active && ((SECONDS < end)); do sleep 5; done
        fi
        if auto_service_active; then
          [[ $mode == keep ]] || stuck=1
          continue
        fi
      fi
      rm -f "$auto_unit_dir/$unit"
      change "removed $unit"
    fi
    unmade "unit $unit"
  done
  systemctl daemon-reload
  if [[ -n $stuck ]]; then
    say "The timer is off, but the check still runs after $auto_off_wait seconds, so hd-auto-update.service stays. Look at journalctl -u hd-auto-update. When the check ends, run again: sudo deploy/hd-setup auto-update off"
    return 1
  fi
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
  say "approval gate: environment ${approval_env:-not set}, approver IDs ${approvers:-not set}, workflow $approval_workflow (ID ${approval_workflow_id:-not set})"
  local last since updating sha id
  sha=$(aget APPROVED)
  if is_sha "$sha"; then say "newest approved commit: $sha"; fi
  sha=$(aget PENDING)
  id=$(aget_number PENDING_RUN)
  if is_sha "$sha" && [[ -n $id ]]; then
    say "waits for approval: $sha. Approve it at https://github.com/${gh_repo}/actions/runs/$id"
  fi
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
