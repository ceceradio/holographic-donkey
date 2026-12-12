import { join } from "node:path";
import { parseArgs } from "node:util";
import { HostAgent } from "./agent.ts";
import {
  HOSTS_CONNECT_PATH,
  keepConnected,
  openWebSocket,
  readHostToken,
} from "./connection.ts";
import { IncusDriver } from "./incus.ts";
import { JobStore } from "./job-store.ts";

export const HOST_AGENT_VERSION = "0.1.0";

const USAGE = `Usage:
  host-agent run --url wss://<control plane>:<HUSK_LISTEN port>${HOSTS_CONNECT_PATH} --host-id <id>
                 --host-token-file <file> [--project <incus project>] [--state-dir <dir>]
                 [--base <base VM>]

The host token file holds the token that hd host add printed, with mode 600.
--base is the stopped base VM that build-template jobs copy (default husk-base).
Environment: HD_CONTROL_PLANE_URL, HD_HOST_ID, HD_HOST_TOKEN_FILE, HD_INCUS_PROJECT, HD_STATE_DIR, HD_BASE_VM.`;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      "host-id": { type: "string" },
      "host-token-file": { type: "string" },
      project: { type: "string" },
      "state-dir": { type: "string" },
      base: { type: "string" },
    },
  });
  const env = process.env;
  const project = values.project ?? env.HD_INCUS_PROJECT ?? "default";
  const driver = new IncusDriver({
    project,
    base: values.base ?? env.HD_BASE_VM,
  });

  switch (positionals[0]) {
    case "run": {
      const url = values.url ?? env.HD_CONTROL_PLANE_URL;
      const hostId = values["host-id"] ?? env.HD_HOST_ID;
      const tokenFile = values["host-token-file"] ?? env.HD_HOST_TOKEN_FILE;
      if (!url || !hostId || !tokenFile) {
        fail("run needs --url, --host-id, and --host-token-file.");
      }
      const token = readHostToken(tokenFile);
      const stateDir =
        values["state-dir"] ??
        env.HD_STATE_DIR ??
        "/var/lib/holographic-donkey";
      const agent = new HostAgent({
        hostId,
        hostAgentVersion: HOST_AGENT_VERSION,
        driver,
        store: new JobStore(join(stateDir, "jobs.json")),
        backupDir: join(stateDir, "backups"),
      });
      await agent.init();
      const connection = keepConnected(agent, {
        open: () => openWebSocket(url, { token }),
      });
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.on(signal, () => {
          connection.stop();
          agent.stop();
        });
      }
      await connection.done;
      agent.stop();
      return;
    }
    default:
      fail(
        positionals[0]
          ? `Unknown command ${positionals[0]}.`
          : "Name a command.",
      );
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
