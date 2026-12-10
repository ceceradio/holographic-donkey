#!/bin/sh
# apiKeyHelper for spike #3: prints the current turn token and logs each call.
state="${STATE_DIR:-$(dirname "$0")/state}"
echo "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ) helper called" >> "$state/helper.log"
cat "$state/current-token"
