#!/bin/sh
# A stand-in for Claude Code that needs only sh, for tests where Claude Code
# runs as another user that cannot read the repo or Bun. It writes its /proc
# status fields to $FAKE_CLAUDE_DIR/status-<pid>, and $PROBE_SECRET to
# $FAKE_CLAUDE_DIR/secret-<pid>. With "hang" in the message
# it starts a child that ignores SIGTERM, writes that child's PID to
# $FAKE_CLAUDE_DIR/child-<pid>, and never ends the turn. With "escape" it
# ignores SIGTERM itself, starts a child in a new session that also ignores
# SIGTERM, writes that child's PID to $FAKE_CLAUDE_DIR/escaped-<pid>, and never
# ends the turn, like a Claude Code that hangs with a Bash tool running.
grep -E '^(Uid|Gid|Groups|CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):' \
  "/proc/$$/status" >"$FAKE_CLAUDE_DIR/status-$$"
printf %s "${PROBE_SECRET-}" >"$FAKE_CLAUDE_DIR/secret-$$"
IFS= read -r line
echo '{"type":"system","subtype":"init","session_id":"session-sh","model":"fake"}'
case "$line" in
*hang*)
  (trap '' TERM; exec sleep 300) &
  echo "$!" >"$FAKE_CLAUDE_DIR/child-$$"
  while :; do sleep 1; done
  ;;
*escape*)
  trap '' TERM
  setsid sh -c 'trap "" TERM; echo $$ >"$1"; exec sleep 300' sh \
    "$FAKE_CLAUDE_DIR/escaped-$$" &
  while :; do sleep 1; done
  ;;
esac
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"session-sh","result":"done","usage":{"input_tokens":1,"output_tokens":1}}'
