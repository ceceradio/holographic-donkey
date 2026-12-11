import type {
  Capacity,
  HuskSize,
  HuskState,
} from "@holographic-donkey/protocol";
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
/** The husk user's UID. husk/build-base.sh creates the user with this UID. */
export const HUSK_UID = 1500;
const HUSK_ENV = ["HOME=/home/husk", "USER=husk", "LOGNAME=husk"];
const BOOT_TIMEOUT_MS = 120_000;

/**
 * Incus's rule for an instance name: letters, digits, and hyphens, starting
 * with a letter, up to 63 characters. A name that passes cannot be read as a
 * flag (`-x`) or as another remote (`remote:name`).
 */
const INSTANCE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,62}$/;

/** Throws a JobFailure unless `name` is a valid Incus instance name. */
export function checkInstanceName(name: string, what: string): string {
  if (!INSTANCE_NAME.test(name) || name.endsWith("-")) {
    throw new JobFailure(
      "internal",
      `${what} ${JSON.stringify(name)} is not a valid Incus instance name`,
    );
  }
  return name;
}

export interface IncusDriverOptions {
  /** The Incus project the husks live in. Every API call names it. */
  project: string;
  /** The `incus` binary. Default `incus`. Tests point it at a stub. */
  incus?: string;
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
    .slice(0, 40)
    .replace(/-+$/, "");
  const hash = new Bun.CryptoHasher("sha256")
    .update(huskId)
    .digest("hex")
    .slice(0, 8);
  return slug ? `husk-${slug}-${hash}` : `husk-${hash}`;
}

type Resource = { limit: number; usage: number };

/** Runs a command to its end and collects its output. */
async function collect(
  argv: string[],
  options: { stdin?: string; timeoutMs?: number } = {},
): Promise<ExecOutput & { timedOut: boolean }> {
  const child = Bun.spawn(argv, {
    stdin: options.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // Start the timer before the stdin write: a process that never reads its
  // stdin blocks the write, and only the kill ends it.
  let timedOut = false;
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        child.kill();
      }, options.timeoutMs)
    : undefined;
  if (options.stdin !== undefined && child.stdin) {
    const stdin = child.stdin;
    // Not awaited: the result comes when the process exits, also if the
    // write never ends. A write to a killed process fails; ignore that.
    void (async () => {
      stdin.write(options.stdin as string);
      await stdin.end();
    })().catch(() => {});
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr, timedOut };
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
   * what it lets the next spawn have. Without a project limit, CPUs and
   * memory fall back to the host's totals, and disk to the storage pool of
   * the default profile's root disk: its real size and free space.
   */
  async capacity(): Promise<Capacity> {
    const [state, host] = (await Promise.all([
      this.query(`/1.0/projects/${this.options.project}/state`),
      this.query("/1.0/resources"),
    ])) as [
      { resources: { cpu: Resource; memory: Resource; disk: Resource } },
      { cpu: { total: number }; memory: { total: number } },
    ];
    const MiB = 1024 * 1024;
    const GiB = 1024 * MiB;
    const { cpu, memory, disk } = state.resources;
    const resource = (r: Resource, hostTotal: number, unit: number) => {
      const total = Math.floor((r.limit >= 0 ? r.limit : hostTotal) / unit);
      return { total, free: Math.max(0, total - Math.ceil(r.usage / unit)) };
    };
    let diskGiB: Capacity["diskGiB"];
    if (disk.limit >= 0) {
      diskGiB = resource(disk, 0, GiB);
    } else {
      const space = await this.poolSpace();
      diskGiB = {
        total: Math.floor(space.total / GiB),
        free: Math.max(0, Math.floor((space.total - space.used) / GiB)),
      };
    }
    return {
      cpus: resource(cpu, host.cpu.total, 1),
      memoryMiB: resource(memory, host.memory.total, MiB),
      diskGiB,
      gpus: [],
    };
  }

  async spawn(huskId: string, template: string, size: HuskSize): Promise<void> {
    checkInstanceName(template, "the template");
    const name = vmName(huskId);
    await this.run([
      "copy",
      "--instance-only",
      "-c",
      `${HUSK_ID_KEY}=${huskId}`,
      "-c",
      `limits.cpu=${size.cpus}`,
      "-c",
      `limits.memory=${size.memoryMiB}MiB`,
      "-d",
      `root,size=${size.diskGiB}GiB`,
      "--",
      template,
      name,
    ]).catch((error) => {
      throw /not found/i.test(error.message)
        ? new JobFailure(
            "internal",
            `no template ${template}: ${error.message}`,
          )
        : error;
    });
    await this.run(["start", "--", name]);
    await this.waitForAgent(name);
  }

  async pause(huskId: string): Promise<void> {
    await this.run(["pause", "--", vmName(huskId)]);
  }

  async wake(huskId: string): Promise<void> {
    const name = vmName(huskId);
    // `incus start` resumes a frozen VM and boots a stopped one.
    await this.run(["start", "--", name]);
    await this.waitForAgent(name);
  }

  async stop(huskId: string): Promise<void> {
    await this.run(["stop", "--force", "--", vmName(huskId)]);
  }

  async remove(huskId: string): Promise<void> {
    await this.run(["delete", "-f", "--", vmName(huskId)]).catch((error) => {
      if (!/not found/i.test(error.message)) throw error;
    });
  }

  async exec(
    huskId: string,
    command: string[],
    options: ExecOptions,
  ): Promise<ExecOutput> {
    const { timedOut, ...output } = await collect(
      [this.incus, ...this.execArgs(vmName(huskId), command, options)],
      options,
    );
    if (timedOut) {
      throw new JobFailure(
        "timeout",
        `${command[0]} ran longer than ${options.timeoutMs} ms`,
      );
    }
    return output;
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
    checkInstanceName(template, "the template");
    const name = vmName(huskId);
    await this.run(["stop", "--", name]);
    await this.run(["move", "--", name, template]);
    await this.run(["config", "unset", "--", template, HUSK_ID_KEY]);
  }

  private execArgs(
    name: string,
    command: string[],
    options: Pick<ExecOptions, "user" | "cwd" | "env">,
  ): string[] {
    const args = ["--project", this.options.project, "exec", "-T"];
    if (options.user === "husk") {
      args.push("--user", String(HUSK_UID), "--group", String(HUSK_UID));
      for (const env of HUSK_ENV) args.push("--env", env);
    }
    if (options.cwd) args.push("--cwd", options.cwd);
    for (const [key, value] of Object.entries(options.env ?? {})) {
      args.push("--env", `${key}=${value}`);
    }
    // The first `--` ends incus's flags, the second starts the command.
    return [...args, "--", name, "--", ...command];
  }

  /** `incus start` returns before the guest runs commands; wait for its agent. */
  private async waitForAgent(name: string): Promise<void> {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    const argv = [
      this.incus,
      ...this.execArgs(name, ["true"], { user: "root" }),
    ];
    while (Date.now() < deadline) {
      if ((await collect(argv)).exitCode === 0) return;
      await Bun.sleep(200);
    }
    throw new JobFailure(
      "timeout",
      `VM ${name} did not answer incus exec within ${BOOT_TIMEOUT_MS} ms`,
    );
  }

  /** The size and use of the pool that the default profile's root disk is on. */
  private async poolSpace(): Promise<{ total: number; used: number }> {
    const profile = (await this.query("/1.0/profiles/default")) as {
      devices: Record<string, { type?: string; path?: string; pool?: string }>;
    };
    const root = Object.values(profile.devices).find(
      (device) => device.type === "disk" && device.path === "/",
    );
    if (!root?.pool) throw new Error("the default profile has no root disk");
    const resources = (await this.query(
      `/1.0/storage-pools/${encodeURIComponent(root.pool)}/resources`,
    )) as { space: { total: number; used: number } };
    return resources.space;
  }

  private async query(path: string): Promise<unknown> {
    const separator = path.includes("?") ? "&" : "?";
    const output = await this.run([
      "query",
      "--",
      `${path}${separator}project=${encodeURIComponent(this.options.project)}`,
    ]);
    return JSON.parse(output);
  }

  private async run(args: string[]): Promise<string> {
    // `incus query` refuses --project; its paths carry `?project=` instead.
    const project =
      args[0] === "query" ? [] : ["--project", this.options.project];
    const { exitCode, stdout, stderr } = await collect([
      this.incus,
      ...project,
      ...args,
    ]);
    if (exitCode !== 0) {
      throw new Error(
        `incus ${args[0]} failed: ${stderr.trim() || `exit code ${exitCode}`}`,
      );
    }
    return stdout;
  }
}
