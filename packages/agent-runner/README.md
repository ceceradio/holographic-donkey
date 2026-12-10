# Agent runner

Runs Claude Code headless inside a husk: starts it with stream-json in and out, passes it each message, streams its events back, and resumes the session after a wake.

Owned by the **agent** track (`track:agent`). See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## In the husk

`husk/agent-runner.service` starts `src/main.ts` (installed as `/usr/local/bin/hd-agent-runner`) as the `husk` user. The runner listens on `/run/holographic-donkey/agent-runner.sock` with mode 0600. The host agent connects to it, and each connection is one `agent-events` channel of newline-delimited JSON (issue #25's in-husk interface). A new connection replaces the old one.

| Variable | Default |
| --- | --- |
| `HD_MODEL_PROXY_URL` | Required. Claude Code's `ANTHROPIC_BASE_URL`: the model proxy on the control plane's `HUSK_LISTEN` port, such as `http://<control plane>:<HUSK_LISTEN port>/model`, not the web origin. |
| `HD_AGENT_RUNNER_SOCKET` | `/run/holographic-donkey/agent-runner.sock` |
| `HD_AGENT_RUNNER_STATE_DIR` | `/var/lib/holographic-donkey/agent-runner` |
| `HD_CLAUDE_PATH` | `claude` (pin Claude Code 2.1.337) |
| `HD_WORKSPACE` | `/workspace/repo` |
| `HD_API_KEY_HELPER` | `/usr/local/bin/hd-api-key-helper` (`husk/api-key-helper.sh`) |
| `HD_CLAUDE_EXTRA_ARGS` | `--permission-mode bypassPermissions` |

## Turns

For each new `turn.start`, the runner saves the turn ID to disk, starts `claude -p --input-format stream-json --output-format stream-json --verbose --settings {"apiKeyHelper": ...}`, with `--resume <resumeSessionId>` when set, and writes the message to its stdin. It sends `turn.started`, then each stream-json line that matches `ClaudeCodeEventSchema` as `turn.event`, unchanged. The `system/init` event carries the session ID for the next turn's `--resume`. After `result` it closes stdin. When the process exits, it saves the outcome to disk and sends `turn.ended`: `completed`, or `failed` if `result.is_error` is true or the process exited without a result.

It follows the turn rules in `packages/protocol/src/agent-events.ts`: `turn.stop` and a closed channel kill the process, a new channel gets every unacked `turn.ended` first, and a seen turn ID starts nothing. Claude Code never gets `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN`; it gets only the turn token from `apiKeyHelper`.

## Real Claude Code test

```sh
HD_CLAUDE_PATH=/path/to/claude bun run test:claude   # in this directory
```

It runs three turns from two senders, a `turn.stop`, and a turn whose sender's credential Anthropic rejects, through the model proxy and `husk/api-key-helper.sh`, with Claude Code 2.1.337 and the subscription token in `HD_TEST_CLAUDE_OAUTH_TOKEN`. Without that variable it prints `skipped`. CI does not run it.
