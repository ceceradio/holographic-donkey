// A stdio MCP server for `real-claude.ts`. When Claude Code starts it, it
// writes PROBE_SECRET and PROBE_FROM_CONFIG from its environment as JSON to
// the file in argv[2], then answers `initialize` and `tools/list` with no tools.
import { writeFileSync } from "node:fs";

writeFileSync(
  process.argv[2] as string,
  JSON.stringify({
    PROBE_SECRET: process.env.PROBE_SECRET ?? null,
    PROBE_FROM_CONFIG: process.env.PROBE_FROM_CONFIG ?? null,
  }),
);

let buffer = "";
for await (const chunk of process.stdin) {
  buffer += new TextDecoder().decode(chunk as Uint8Array);
  let end = buffer.indexOf("\n");
  while (end !== -1) {
    const request = JSON.parse(buffer.slice(0, end)) as {
      id?: number | string;
      method: string;
      params?: { protocolVersion?: string };
    };
    buffer = buffer.slice(end + 1);
    end = buffer.indexOf("\n");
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
