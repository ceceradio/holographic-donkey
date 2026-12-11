# Agent runner

Runs Claude Code headless inside a husk: starts it with stream-json in and out, passes it each message, streams its events back, and resumes the session after a wake.

Owned by the **agent** track (`track:agent`). See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).

## In the husk

`husk/agent-runner.service` starts `src/main.ts` (installed as `/usr/local/bin/hd-agent-runner`) as the `hd-runner` user, with only `CAP_SETUID`, `CAP_SETGID`, and `CAP_SETPCAP`, and with `NoNewPrivileges`. The unit's file system is read-only (`ProtectSystem=strict`, `ProtectHome=read-only`) except `/workspace/repo`, `/home/husk`, `/tmp`, the runner's state directory, and the unit's own cgroup, because the runner could become uid 0 with `CAP_SETUID`. The unit also has only pseudo devices in `/dev` (`PrivateDevices`). `/proc/sys` is read-only (`ProtectKernelTunables`), and so are other cgroups (`ProtectControlGroups`). In a husk, `ProtectKernelTunables` does not make sysfs read-only, so `ReadOnlyPaths=` names each top-level sysfs directory, such as `/sys/block`, `/sys/devices`, and `/sys/fs`. Claude Code runs in the same unit, so the same rules apply to it. The unit has `Delegate=yes`, so `hd-runner` owns its cgroup and can put each turn in a child cgroup. `husk/agent-runner.socket` makes `/run/holographic-donkey/agent-runner.sock`, owned by `hd-runner` with mode 0600, and passes it to the runner as fd 3, because `/run/holographic-donkey` is root:root 0755. Without that socket, `main.ts` exits with an error; it never makes a socket itself. Tests start the runner on a path socket through `src/test/run-runner.ts`. The turn log is in `/var/lib/hd-runner`, mode 0700. The runner starts Claude Code as `husk` through `setpriv`, which clears every capability set, including the bounding set, and sets `no_new_privs`, so code that agents write cannot reach the socket or the log. The host agent connects to it, and each connection is one `agent-events` channel of newline-delimited JSON (issue #25's in-husk interface). A new connection replaces the old one.

| Variable | Default |
| --- | --- |
| `HD_MODEL_PROXY_URL` | Required. Claude Code's `ANTHROPIC_BASE_URL`: the model proxy on the control plane's `HUSK_LISTEN` port, such as `http://<control plane>:<HUSK_LISTEN port>/model`, not the web origin. |
| `HD_AGENT_RUNNER_STATE_DIR` | `/var/lib/hd-runner` |
| `HD_CLAUDE_PATH` | `claude` (pin Claude Code 2.1.337) |
| `HD_WORKSPACE` | `/workspace/repo` |
| `HD_CLAUDE_USER` | `husk`. It must not be the runner's own user. |
| `HD_API_KEY_HELPER` | `/usr/local/bin/hd-api-key-helper` (`husk/api-key-helper.sh`) |
| `HD_CLAUDE_EXTRA_ARGS` | `--permission-mode bypassPermissions` |

## Turns

For each new `turn.start`, the runner saves the turn ID to disk, starts `claude -p --input-format stream-json --output-format stream-json --verbose --settings {"apiKeyHelper": ...}`, with `--resume <resumeSessionId>` when set, and writes the message to its stdin. It sends `turn.started`, then each stream-json line that matches `ClaudeCodeEventSchema` as `turn.event`, unchanged. The `system/init` event carries the session ID for the next turn's `--resume`. After `result` it closes stdin. When the process exits, it saves the outcome to disk and sends `turn.ended`: `completed`, or `failed` if `result.is_error` is true or the process exited without a result.

It follows the turn rules in `packages/protocol/src/agent-events.ts`: a new channel gets every unacked `turn.ended` first, and a seen turn ID starts nothing.

`turn.stop` and a closed channel send SIGTERM to Claude Code's process group, so Claude Code can stop its tools. After 5 s, the runner writes `cgroup.kill` in the turn's cgroup, which kills every process left in it, even after Claude Code itself exited. In the husk, each turn runs in its own child cgroup of the runner's cgroup, so this also kills a tool that started a new session or process group, such as a Bash tool, and a turn whose Claude Code hangs. A tool that outlives a turn that ended by itself keeps running in its cgroup until the unit stops. Without a cgroup, as in the tests that do not run under systemd, the runner sends SIGKILL to Claude Code's process group instead, which does not reach a tool in a new session.

Claude Code never gets `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN`; it gets only the turn token from `apiKeyHelper`.

## Secrets

At each turn start, before Claude Code starts, the runner reads `/home/husk/.env` (`HUSK_ENV_PATH`, written by the host agent at each spawn and wake, #80) and adds its entries to Claude Code's environment. Thus a change to the file reaches the next turn without a runner restart, and the tools, hooks, and MCP servers that Claude Code starts get the values too, also `${NAME}` in `.mcp.json`.

- The runner reads the file as `husk`, through `setpriv` and `head`, because the file is `husk:husk` 0600. As `hd-runner` it cannot open the file, and a symbolic link in the file's place must not read the runner's own files.
- The read is asynchronous, with a 5 s deadline in the runner (`envFileTimeoutMs`). A `husk` process can block the read, for example with a FIFO, or stop the helper with `SIGSTOP`. At the deadline, the turn starts without the file, and the runner kills the helper's process group through `kill` as `husk`, because the runner cannot signal another user's processes. During the read the turn is "starting": a `turn.stop` or a closed channel ends it, kills the helper, and Claude Code does not start.
- `src/env-file.ts` parses the text in TypeScript; bash does not source it. It accepts only the format that `formatEnvFile()` writes (#80 D3), and for such a file it gives the same values as bash. If one line does not parse, the turn gets no entries from the file, not the lines before the error.
- The runner skips reserved names (`isReservedEnvName()`), such as `ANTHROPIC_*`, `CLAUDE_*`, `HD_*`, and `HOME`. Its own values (`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `HOME`) are reserved names, so the file cannot change them, and the credential variables are removed.
- Only a process that already runs as `husk`, with no capabilities, gets the entries. `setpriv` and the cgroup wrapper run with the runner's capabilities, so they get only the runner's own environment: an entry such as `LD_PRELOAD` must not reach them. After `setpriv`, a `perl` step (`perl-base` is an essential Ubuntu package) reads the entries as `NAME`, NUL, value, NUL pairs on fd 3 (a pipe, never arguments), puts each in `%ENV`, closes fd 3, and runs `exec` on Claude Code. It does not use shell assignments: in bash, a value such as `a[$(cmd)]` for `RANDOM` or `OPTIND` runs `cmd`, and `SHELLOPTS` can end the shell. Each value reaches Claude Code exactly, also for these names.
- If the file is missing, cannot be read in time, is more than 32 MiB, is not UTF-8, or does not parse, the turn starts without it, and the runner writes one diagnostic line with the path and the reason, such as a line number. Diagnostics never contain a value. They can contain the names of skipped reserved entries.

## Real Claude Code test

```sh
HD_CLAUDE_PATH=/path/to/claude bun run test:claude   # in this directory
```

It runs three turns from two senders, a turn that checks that the Bash tool, an MCP server, and `${NAME}` in `.mcp.json` get a value from the env file, a `turn.stop`, and a turn whose sender's credential Anthropic rejects, through the model proxy and `husk/api-key-helper.sh`, with Claude Code 2.1.337 and the subscription token in `HD_TEST_CLAUDE_OAUTH_TOKEN`. Without that variable it prints `skipped`. CI does not run it.
