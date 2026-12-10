#!/bin/sh
# A stand-in for Claude Code that needs only sh, for tests where Claude Code
# runs as another user that cannot read the repo or Bun. It writes its /proc
# status fields to $FAKE_CLAUDE_DIR/status-<pid>. With "hang" in the message
# it starts a child that ignores SIGTERM, writes that child's PID to
# $FAKE_CLAUDE_DIR/child-<pid>, and never ends the turn.
grep -E '^(Uid|Gid|Groups|CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):' \
  "/proc/$$/status" >"$FAKE_CLAUDE_DIR/status-$$"
IFS= read -r line
echo '{"type":"system","subtype":"init","session_id":"session-sh","model":"fake"}'
case "$line" in
*hang*)
  (trap '' TERM; exec sleep 300) &
  echo "$!" >"$FAKE_CLAUDE_DIR/child-$$"
  while :; do sleep 1; done
  ;;
esac
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"session-sh","result":"done","usage":{"input_tokens":1,"output_tokens":1}}'
