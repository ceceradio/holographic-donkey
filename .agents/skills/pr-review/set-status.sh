#!/usr/bin/env bash
{ set +x; } 2>/dev/null # xtrace would print HD_REVIEW_STATUS_TOKEN
# Sets the review/agent commit status on one commit.
# Usage: set-status.sh <sha> <success|failure> <description> [target_url]
#
# Uses HD_REVIEW_STATUS_TOKEN for this call alone, because Amp's own GitHub
# token gets a 403 on the statuses API. HD_REVIEW_STATUS_TOKEN is a fine-grained
# token limited to this repo with only Commit statuses: write, stored as an Amp
# secret. The token is never printed.
# Exit codes: 0 status set, 2 bad arguments, 3 token missing, 4 API call failed.
set -uo pipefail

sha="${1:-}"
state="${2:-}"
description="${3:-}"
target_url="${4:-}"
repo="ceceradio/holographic-donkey"

if [[ ! "$sha" =~ ^[0-9a-f]{40}$ || ! "$state" =~ ^(success|failure)$ || -z "$description" ]]; then
  echo "usage: set-status.sh <40-char sha> <success|failure> <description> [target_url]" >&2
  exit 2
fi

if [[ -z "${HD_REVIEW_STATUS_TOKEN:-}" ]]; then
  echo "HD_REVIEW_STATUS_TOKEN is not set, so review/agent was not set on $sha." >&2
  exit 3
fi

# GitHub cuts status descriptions at 140 characters.
args=(-f "state=$state" -f "context=review/agent" -f "description=${description:0:140}")
[[ -n "$target_url" ]] && args+=(-f "target_url=$target_url")

if ! output="$(GH_TOKEN="$HD_REVIEW_STATUS_TOKEN" gh api "repos/$repo/statuses/$sha" "${args[@]}" --jq '.state + " " + .context' 2>&1)"; then
  echo "Setting review/agent on $sha failed: $output" >&2
  exit 4
fi
echo "Set $output on $sha"
