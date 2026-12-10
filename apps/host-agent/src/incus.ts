import type {
  Capacity,
  HuskSize,
  HuskState,
} from "../../../packages/protocol/src/index.ts";
import {
  type ExecOptions,
  type ExecOutput,
  type HuskDriver,
  type HuskProcess,
  type HuskUser,
  JobFailure,
  spawnProcess,
} from "./driver.ts";

/** The config key that names the husk a VM belongs to. */
export const HUSK_ID_KEY = "user.hd.husk-id";
/** The husk user that build-base.sh creates. */
export const HUSK_UID = 1500;
const HUSK_ENV = ["HOME=/home/husk", "USER=husk", "LOGNAME=husk"];

export interface IncusDriverOptions {
  /** The Incus project the husks live in. Every API call names it. */
  project: string;
  /** The `incus` binary. Default `incus`. */
  incus?: string;
  /** How long a started VM may take to answer `incus exec`. Default 120 s. */
  bootTimeoutMs?: number;
}

/** Incus's status for an instance, mapped to a husk state. */
function huskState(status: string): HuskState {
  switch (status) {
    case "Running":
      return "running";
    case "Frozen":
      return "paused";
    case "Stopped":
      return "stopped";
    case "Error":
      return "failed";
    default:
      return "creating";
  }
}

/**
 * A VM name for a husk ID: readable, unique, and valid for Incus (letters,
 * digits, and hyphens, up to 63 characters, starting with a letter).
 */
export function vmName(huskId: string): string {
  const slug = huskId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = new Bun.CryptoHasher("sha256")
    .update(huskId)
    .digest("hex")
    .slice(0, 8);
  return slug ? `husk-${slug}-${hash}` : `husk-${hash}`;
}

/** Drives husk VMs with the `incus` CLI. */
export class IncusDriver implements HuskDriver {
  private readonly incus: string;

  constructor(private readonly options: IncusDriverOptions) {
    this.incus = options.incus ?? "incus";
  }

  async list(): Promise<{ huskId: string; state: HuskState }[]> {
    const instances = (await this.query("/1.0/instances?recursion=1")) as {
      status: string;
      config: Record<string, string>;
    }[];
    return instances.flatMap((instance) => {
      const huskId = instance.config[HUSK_ID_KEY];
      return huskId ? [{ huskId, state: huskState(instance.status) }] : [];
    });
  }

  /**
   * The project's limits less what its instances use. Incus counts every
   * instance's configured memory, paused and stopped ones too, so this is
   * what it lets the next spawn have. Unlimited resources fall back to the
   * host's totals.
   */
  async capacity(): Promise<Capacity> {
    type Resource = { limit: number; usage: number };
    const [state, host] = (await Promise.all([
      this.query(`/1.0/projects/${this.options.project}/state`),
      this.query("/1.0/resources"),
    ])) as [
      { resources: { cpu: Resource; memory: Resource; disk: Resource } },
      {
        cpu: { total: number };
        memory: { total: number; used: number };
        storage?: unknown;
      },
    ];
    const MiB = 1024 * 1024;
    const GiB = 1024 * MiB;
    const { cpu, memory, disk } = state.resources;
    const resource = (r: Resource, hostTotal: number, unit: number) => {
      const total = Math.floor((r.limit >= 0 ? r.limit : hostTotal) / unit);
      return { total, free: Math.max(0, total - Math.ceil(r.usage / unit)) };
    };
    return {
      cpus: resource(cpu, host.cpu.total, 1),
      memoryMiB: resource(memory, host.memory.total, MiB),
      // Without a project disk limit there is no total to report.
      diskGiB: resource(disk, Math.max(disk.usage, 0), GiB),
      gpus: [],
    };
  }

  async spawn(huskId: string, template: string, size: HuskSize): Promise<void> {
    const name = vmName(huskId);
    await this.run([
      "copy",
      template,
      name,
      "--instance-only",
      "-c",
      `${HUSK_ID_KEY}=${huskId}`,
      "-c",
      `limits.cpu=${size.cpus}`,
      "-c",
      `limits.memory=${size.memoryMiB}MiB`,
      "-d",
      `root,size=${size.diskGiB}GiB`,
    ]).catch((error) => {
      throw /not found/i.test(error.message)
        ? new JobFailure(
            "internal",
            `no template ${template}: ${error.message}`,
          )
        : error;
    });
    await this.run(["start", name]);
    await this.waitForAgent(name);
  }

  async pause(huskId: string): Promise<void> {
    await this.run(["pause", vmName(huskId)]);
  }

  async wake(huskId: string): Promise<void> {
    const name = vmName(huskId);
    // `incus start` resumes a frozen VM and boots a stopped one.
    await this.run(["start", name]);
    await this.waitForAgent(name);
  }

  async remove(huskId: string): Promise<void> {
    await this.run(["delete", "-f", vmName(huskId)]).catch((error) => {
      if (!/not found/i.test(error.message)) throw error;
    });
  }

  async exec(
    huskId: string,
    command: string[],
    options: ExecOptions,
  ): Promise<ExecOutput> {
    const child = Bun.spawn(
      [this.incus, ...this.execArgs(vmName(huskId), command, options)],
      {
        stdin: options.stdin === undefined ? "ignore" : "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin);
      await child.stdin.end();
    }
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, options.timeoutMs)
      : undefined;
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timer);
    if (timedOut) {
      throw new JobFailure(
        "timeout",
        `${command[0]} ran longer than ${options.timeoutMs} ms`,
      );
    }
    return { exitCode, stdout, stderr };
  }

  open(huskId: string, command: string[], user: HuskUser): HuskProcess {
    return spawnProcess([
      this.incus,
      ...this.execArgs(vmName(huskId), command, { user }),
    ]);
  }

  /**
   * Stops a husk's VM and turns it into a template: renames it to `template`
   * and drops its husk ID, so the host agent no longer lists it as a husk.
   */
  async saveTemplate(huskId: string, template: string): Promise<void> {
    const name = vmName(huskId);
    await this.run(["stop", name]);
    await this.run(["move", name, template]);
    await this.run(["config", "unset", template, HUSK_ID_KEY]);
  }

  private execArgs(
    name: string,
    command: string[],
    options: Pick<ExecOptions, "user" | "cwd" | "env">,
  ): string[] {
    const args = ["--project", this.options.project, "exec", name, "-T"];
    if (options.user === "husk") {
      args.push("--user", String(HUSK_UID), "--group", String(HUSK_UID));
      for (const env of HUSK_ENV) args.push("--env", env);
    }
    if (options.cwd) args.push("--cwd", options.cwd);
    for (const [key, value] of Object.entries(options.env ?? {})) {
      args.push("--env", `${key}=${value}`);
    }
    return [...args, "--", ...command];
  }

  /** `incus start` returns before the guest runs commands; wait for its agent. */
  private async waitForAgent(name: string): Promise<void> {
    const deadline = Date.now() + (this.options.bootTimeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      const child = Bun.spawn(
        [
          this.incus,
          "--project",
          this.options.project,
          "exec",
          name,
          "-T",
          "--",
          "true",
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      if ((await child.exited) === 0) return;
      await Bun.sleep(200);
    }
    throw new JobFailure(
      "timeout",
      `VM ${name} did not answer incus exec within ${this.options.bootTimeoutMs ?? 120_000} ms`,
    );
  }

  private async query(path: string): Promise<unknown> {
    const separator = path.includes("?") ? "&" : "?";
    const output = await this.run([
      "query",
      `${path}${separator}project=${encodeURIComponent(this.options.project)}`,
    ]);
    return JSON.parse(output);
  }

  private async run(args: string[]): Promise<string> {
    // `incus query` refuses --project; its paths carry `?project=` instead.
    const project =
      args[0] === "query" ? [] : ["--project", this.options.project];
    const child = Bun.spawn([this.incus, ...project, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) {
      throw new Error(
        `incus ${args[0]} failed: ${stderr.trim() || `exit code ${code}`}`,
      );
    }
    return stdout;
  }
}
