// A test-only entry point: runs the agent runner on a socket at a path, which
// `main.ts` never does. Takes its options as JSON in argv[2], prints one line
// with this process's /proc status fields, then serves until SIGTERM.
import { readFileSync } from "node:fs";
import { AgentRunner, type AgentRunnerOptions } from "../runner.ts";
import { listenAgentRunner } from "../server.ts";

const { socketPath, ...options } = JSON.parse(process.argv[2] as string) as {
  socketPath: string;
} & AgentRunnerOptions;
const runner = new AgentRunner({
  ...options,
  log: (message) => console.error(message),
});
const server = await listenAgentRunner(runner, socketPath);
const status = readFileSync("/proc/self/status", "utf8")
  .split("\n")
  .filter((line) => /^(Uid|CapAmb|CapEff):/.test(line));
console.log(JSON.stringify({ ready: true, status }));

process.once("SIGTERM", async () => {
  server.close();
  await runner.shutdown();
  process.exit(0);
});
