// A test-only entry point: runs the agent runner on a socket at a path, which
// `main.ts` never does. Takes its options as JSON in argv[2], prints one line
// with its PID and its /proc status fields, then serves until SIGTERM. With
// `ownCgroup: true`, turns run in child cgroups of this process's cgroup.
import { readFileSync } from "node:fs";
import {
  AgentRunner,
  type AgentRunnerOptions,
  ownCgroupDir,
} from "../runner.ts";
import { listenAgentRunner } from "../server.ts";

const { socketPath, ownCgroup, ...options } = JSON.parse(
  process.argv[2] as string,
) as {
  socketPath: string;
  ownCgroup?: boolean;
} & AgentRunnerOptions;
const runner = new AgentRunner({
  ...options,
  ...(ownCgroup ? { cgroupDir: ownCgroupDir() } : {}),
  log: (message) => console.error(message),
});
const server = await listenAgentRunner(runner, socketPath);
const status = readFileSync("/proc/self/status", "utf8")
  .split("\n")
  .filter((line) => /^(Uid|CapAmb|CapEff):/.test(line));
console.log(JSON.stringify({ ready: true, pid: process.pid, status }));

process.once("SIGTERM", async () => {
  server.close();
  await runner.shutdown();
  process.exit(0);
});
