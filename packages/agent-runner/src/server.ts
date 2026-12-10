import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname } from "node:path";
import type { AgentRunner } from "./runner.ts";

/** The socket the host agent connects to (issue #25's in-husk interface). */
export const AGENT_RUNNER_SOCKET = "/run/holographic-donkey/agent-runner.sock";

/**
 * Listens on a Unix socket with mode 0600. Each connection is one
 * `agent-events` channel, with newline-delimited JSON both ways. When the
 * connection closes, the runner applies the turn rules for a closed channel.
 */
export async function listenAgentRunner(
  runner: AgentRunner,
  socketPath: string = AGENT_RUNNER_SOCKET,
): Promise<Server> {
  mkdirSync(dirname(socketPath), { recursive: true });
  rmSync(socketPath, { force: true });
  const server = createServer((socket) => {
    const connection = runner.attach((data) => {
      if (!socket.destroyed) socket.write(data);
    });
    socket.on("data", (data: Buffer) => connection.receive(data));
    socket.on("error", () => {});
    socket.on("close", () => connection.closed());
  });
  // Nobody may connect between listen and chmod.
  const oldMask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
  } finally {
    process.umask(oldMask);
  }
  chmodSync(socketPath, 0o600);
  return server;
}
