#!/bin/sh
# Claude Code's apiKeyHelper in a husk. Prints the current turn's token, which
# it gets from the host agent's token relay (issue #25's in-husk interface).
# It prints nothing else on stdout, and never prints the token on stderr.
set -eu
socket="${HD_RELAY_SOCKET:-/run/holographic-donkey/relay.sock}"

body=$(curl -sS --max-time 10 --unix-socket "$socket" \
  -H 'content-type: application/json' -d '{"kind":"turn"}' \
  -w '\n%{http_code}' http://relay/token) || {
  echo "apiKeyHelper: the token relay did not answer" >&2
  exit 1
}
status=$(printf '%s\n' "$body" | tail -n 1)
json=$(printf '%s\n' "$body" | sed '$d')

if [ "$status" != "200" ]; then
  code=$(printf '%s' "$json" | sed -n 's/.*"code" *: *"\([a-z-]*\)".*/\1/p')
  echo "apiKeyHelper: the token relay refused (HTTP $status${code:+, $code})" >&2
  exit 1
fi

token=$(printf '%s' "$json" | sed -n 's/.*"token" *: *"\(hdt_[A-Za-z0-9_-]\{43\}\)".*/\1/p')
if [ -z "$token" ]; then
  echo "apiKeyHelper: the token relay sent no turn token" >&2
  exit 1
fi
printf '%s\n' "$token"
