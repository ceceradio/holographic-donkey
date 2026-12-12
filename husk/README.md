# Husk image files

Files baked into the husk image, such as the git credential helper that asks the control plane for short-lived GitHub tokens, and the `apiKeyHelper` script that fetches the current turn's model token.

Owned by the **host** track (`track:host`), except the `apiKeyHelper` script, which the **agent** track (`track:agent`) owns.

| File | Does |
| --- | --- |
| `build-base.sh` | Builds the stopped base VM: Ubuntu 24.04, git, Node 22, tmux, Claude Code 2.1.337, the `husk` and `hd-runner` users, util-linux for setpriv, and the agent runner with its socket and service units |
| `relay-bridge.mjs` | The token relay endpoint on `/run/holographic-donkey/relay.sock`. The host agent runs it and answers its requests. |
| `git-credential-holographic-donkey.mjs` | The git credential helper for github.com. It asks the relay for a token for the repo in each command. |
| `connect.mjs` | Joins stdin and stdout to the agent runner's socket, for one `agent-events` channel |
| `backup.mjs` | Collects a husk's backup and restores it, as `husk`. The host agent runs it with `node -e` at each `stop` and each `spawn` with `restoreFrom`, so a husk always runs the copy that matches its host agent. See the host agent's README. |
| `husk-env.sh` | Loads `/home/husk/.env`, the husk's secrets, into login and interactive shells of `husk`. `build-base.sh` installs it as `/etc/profile.d/holographic-donkey-env.sh` and sources it at the top of `/etc/bash.bashrc`, above the line that returns in a non-interactive shell. Systemd units read the same file with `EnvironmentFile=-/home/husk/.env`. |

The host agent's binary carries `relay-bridge.mjs`, `connect.mjs`, and the credential helper, and installs them in `/opt/holographic-donkey` in each new husk, so a husk always runs the scripts that match its host agent.
