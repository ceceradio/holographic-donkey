#!/usr/bin/env node
// Connects stdin and stdout to a Unix socket in the husk. The host agent runs
// this with `incus exec` for each `agent-events` channel, to reach the agent
// runner's socket. It exits when either side closes.
//
// Usage: connect.mjs [socket]   (default: /run/holographic-donkey/agent-runner.sock)

import { connect } from "node:net";

const path = process.argv[2] ?? "/run/holographic-donkey/agent-runner.sock";
const socket = connect(path);

socket.on("error", (error) => {
  process.stderr.write(`connect.mjs: ${path}: ${error.message}\n`);
  process.exit(1);
});
// Exit once everything read from the socket has reached stdout.
socket.on("close", () => process.stdout.end());
process.stdout.on("finish", () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
