import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname } from "node:path";
import type { AgentRunner } from "./runner.ts";

/** The socket the host agent connects to (issue #25's in-husk interface). */
export const AGENT_RUNNER_SOCKET = "/run/holographic-donkey/agent-runner.sock";

/**
 * Listens on a Unix socket with mode 0600, or on a socket systemd already
 * made (`{ fd: 3 }` with socket activation). Each connection is one
 * `agent-events` channel, with newline-delimited JSON both ways. When the
 * connection closes, the runner applies the turn rules for a closed channel.
 */
export async function listenAgentRunner(
  runner: AgentRunner,
  socket: string | { fd: number } = AGENT_RUNNER_SOCKET,
): Promise<Server> {
  const server = createServer((client) => {
    const connection = runner.attach((data) => {
      if (!client.destroyed) client.write(data);
    });
    client.on("data", (data: Buffer) => connection.receive(data));
    client.on("error", () => {});
    client.on("close", () => connection.closed());
  });
  if (typeof socket !== "string") {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => resolve());
    });
    return server;
  }
  const socketPath = socket;
  mkdirSync(dirname(socketPath), { recursive: true });
  rmSync(socketPath, { force: true });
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
