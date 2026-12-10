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

const runner = new AgentRunner({
  stateDir:
    env.HD_AGENT_RUNNER_STATE_DIR ?? "/var/lib/holographic-donkey/agent-runner",
  claudePath: env.HD_CLAUDE_PATH ?? "claude",
  cwd: env.HD_WORKSPACE ?? "/workspace/repo",
  anthropicBaseUrl,
  apiKeyHelper: env.HD_API_KEY_HELPER ?? "/usr/local/bin/hd-api-key-helper",
  extraArgs: (env.HD_CLAUDE_EXTRA_ARGS ?? "--permission-mode bypassPermissions")
    .split(" ")
    .filter(Boolean),
  log: (message) => console.error(message),
});
const server = await listenAgentRunner(
  runner,
  env.HD_AGENT_RUNNER_SOCKET ?? AGENT_RUNNER_SOCKET,
);
console.error("agent runner listening");

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    server.close();
    await runner.shutdown();
    process.exit(0);
  });
}
