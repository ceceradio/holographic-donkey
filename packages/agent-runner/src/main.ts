import { spawnSync } from "node:child_process";
import { AgentRunner } from "./runner.ts";
import { AGENT_RUNNER_SOCKET, listenAgentRunner } from "./server.ts";

// The husk's systemd unit starts this. Each setting has a default for the
// husk image and an environment variable to change it.
const env = process.env;
const anthropicBaseUrl = env.HD_MODEL_PROXY_URL;
if (!anthropicBaseUrl) {
  console.error("HD_MODEL_PROXY_URL is not set");
  process.exit(1);
}

// Claude Code runs as its own user (`husk`), not as the runner's
// (`hd-runner`), so code that agents write cannot reach the runner's socket
// or its turn log.
function claudeUser() {
  const name = env.HD_CLAUDE_USER ?? "husk";
  const entry = spawnSync("getent", ["passwd", name], { encoding: "utf8" });
  const [, , uid, gid, , home] = entry.stdout.trim().split(":");
  if (entry.status !== 0 || !uid || !gid || !home) {
    console.error(`HD_CLAUDE_USER ${name} is not a user`);
    process.exit(1);
  }
  if (Number(uid) === process.getuid?.()) {
    console.error(
      `refusing to run Claude Code as the runner's own user ${name}`,
    );
    process.exit(1);
  }
  return { uid: Number(uid), gid: Number(gid), home };
}

const runner = new AgentRunner({
  claudeUser: claudeUser(),
  stateDir: env.HD_AGENT_RUNNER_STATE_DIR ?? "/var/lib/hd-runner",
  claudePath: env.HD_CLAUDE_PATH ?? "claude",
  cwd: env.HD_WORKSPACE ?? "/workspace/repo",
  anthropicBaseUrl,
  apiKeyHelper: env.HD_API_KEY_HELPER ?? "/usr/local/bin/hd-api-key-helper",
  extraArgs: (env.HD_CLAUDE_EXTRA_ARGS ?? "--permission-mode bypassPermissions")
    .split(" ")
    .filter(Boolean),
  log: (message) => console.error(message),
});
// In a husk, systemd makes the socket (husk/agent-runner.socket) and passes
// it as fd 3, because the runner cannot write to /run/holographic-donkey.
const activated =
  env.LISTEN_FDS === "1" && env.LISTEN_PID === String(process.pid);
const server = await listenAgentRunner(
  runner,
  activated ? { fd: 3 } : (env.HD_AGENT_RUNNER_SOCKET ?? AGENT_RUNNER_SOCKET),
);
console.error("agent runner listening");

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    server.close();
    await runner.shutdown();
    process.exit(0);
  });
}
