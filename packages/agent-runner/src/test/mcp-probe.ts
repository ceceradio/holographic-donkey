// A stdio MCP server for `real-claude.ts`. When Claude Code starts it, it
// writes PROBE_SECRET and PROBE_FROM_CONFIG from its environment as JSON to
// the file in argv[2], then answers `initialize` and `tools/list` with no tools.
import { writeFileSync } from "node:fs";
import { LineDecoder } from "@holographic-donkey/protocol";

writeFileSync(
  process.argv[2] as string,
  JSON.stringify({
    PROBE_SECRET: process.env.PROBE_SECRET ?? null,
    PROBE_FROM_CONFIG: process.env.PROBE_FROM_CONFIG ?? null,
  }),
);

const lines = new LineDecoder();
for await (const chunk of process.stdin) {
  for (const line of lines.push(chunk as Uint8Array)) {
    const request = JSON.parse(line) as {
      id?: number | string;
      method: string;
      params?: { protocolVersion?: string };
    };
    if (request.id === undefined) continue;
    const result =
      request.method === "initialize"
        ? {
            protocolVersion: request.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "probe", version: "1" },
          }
        : request.method === "tools/list"
          ? { tools: [] }
          : undefined;
    process.stdout.write(
      `${JSON.stringify(
        result
          ? { jsonrpc: "2.0", id: request.id, result }
          : {
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32601, message: "not found" },
            },
      )}\n`,
    );
  }
}
