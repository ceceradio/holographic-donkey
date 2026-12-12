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
import {
  DEFAULT_BASE,
  TEMPLATE_LIMITS,
  type TemplateDriver,
  type TemplateState,
} from "./template.ts";

/** The config key that names the husk a VM belongs to. */
export const HUSK_ID_KEY = "user.hd.husk-id";
/** The config key that names the build a build VM belongs to. */
export const BUILD_ID_KEY = "user.hd.build-id";
/** The config key on a template with the ID of its project. */
export const TEMPLATE_PROJECT_KEY = "user.hd.template-project";
/** The config key on a template with the `volatile.uuid` of the base VM it was made from. */
export const BASE_UUID_KEY = "user.hd.base-uuid";
/** The config key that keeps a stopped husk's size, which `wake` sets back. */
export const SIZE_KEY = "user.hd.size";
/** The limits of a stopped husk, so it holds little of the project's quota. */
const STOPPED_LIMITS = ["limits.memory=256MiB", "limits.cpu=1"];
const CPU_LIMIT = /^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/;
const MEMORY_LIMIT = /^[0-9]+(\.[0-9]+)?(B|[kMGTPE]i?B|%)?$/;
/** Incus's error when a change goes over a project limit. */
const QUOTA_ERROR = /Reached maximum aggregate value/;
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
  /** The stopped base VM that template builds copy. Default `husk-base`. */
  base?: string;
}

type Instance = {
  name: string;
  status: string;
  config: Record<string, string>;
};

/**
 * Counts the copies of each template that run now. A delete waits until no
 * copy runs, and a copy that starts during a delete fails with `no-template`.
 */
class TemplateCopies {
  private readonly running = new Map<
    string,
    { count: number; done: Promise<void>; resolve: () => void }
  >();
  private readonly deleting = new Set<string>();

  async copy<T>(template: string, fn: () => Promise<T>): Promise<T> {
    if (this.deleting.has(template)) {
      throw new JobFailure(
        "no-template",
        `template ${template} is being deleted`,
      );
    }
    let entry = this.running.get(template);
    if (!entry) {
      let resolve!: () => void;
      const done = new Promise<void>((r) => {
        resolve = r;
      });
      entry = { count: 0, done, resolve };
      this.running.set(template, entry);
    }
    entry.count++;
    try {
      return await fn();
    } finally {
      if (--entry.count === 0) {
        this.running.delete(template);
        entry.resolve();
      }
    }
  }

  async delete(template: string, fn: () => Promise<void>): Promise<void> {
    this.deleting.add(template);
    try {
      for (;;) {
        const entry = this.running.get(template);
        if (!entry) break;
        await entry.done;
      }
      await fn();
    } finally {
      this.deleting.delete(template);
    }
  }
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
  options: { stdin?: string | Uint8Array; timeoutMs?: number } = {},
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
      stdin.write(options.stdin as string | Uint8Array);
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

/** Drives husk VMs and templates with the `incus` CLI. */
export class IncusDriver implements HuskDriver, TemplateDriver {
  private readonly incus: string;
  private readonly base: string;
  private readonly copies = new TemplateCopies();

  constructor(private readonly options: IncusDriverOptions) {
    this.incus = options.incus ?? "incus";
    this.base = checkInstanceName(options.base ?? DEFAULT_BASE, "the base VM");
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

  /**
   * Copies `template` as the husk's VM and starts it. Fails with
   * `no-template` if the template does not exist, or if a build made it from
   * another base VM, and then deletes it.
   */
  async spawn(huskId: string, template: string, size: HuskSize): Promise<void> {
    checkInstanceName(template, "the template");
    const name = vmName(huskId);
    let stale = false;
    try {
      await this.copies.copy(template, async () => {
        const state = await this.templateState(template);
        if (state !== "current") {
          stale = state === "stale";
          throw new JobFailure(
            "no-template",
            stale
              ? `template ${template} was made from an older base VM ${this.base}, so it was deleted`
              : `no template ${template} on this host`,
          );
        }
        await this.copy(template, name, size, `${HUSK_ID_KEY}=${huskId}`);
      });
    } catch (error) {
      // The spawn fails with no-template also if this delete fails.
      if (stale) await this.deleteTemplate(template).catch(() => {});
      throw error;
    }
    await this.run(["start", "--", name]);
    await this.waitForAgent(name);
  }

  async pause(huskId: string): Promise<void> {
    await this.run(["pause", "--", vmName(huskId)]);
  }

  async wake(huskId: string): Promise<void> {
    const name = vmName(huskId);
    const { config } = await this.existing(huskId);
    const saved = config[SIZE_KEY];
    if (saved) {
      const { cpu, memory } = JSON.parse(saved) as {
        cpu?: unknown;
        memory?: unknown;
      };
      if (
        typeof cpu !== "string" ||
        typeof memory !== "string" ||
        !CPU_LIMIT.test(cpu) ||
        !MEMORY_LIMIT.test(memory)
      ) {
        throw new Error(`the saved size of VM ${name} is not valid`);
      }
      await this.run([
        "config",
        "set",
        "--",
        name,
        `limits.cpu=${cpu}`,
        `limits.memory=${memory}`,
      ]).catch((error) => {
        // Only a project quota error means "no room". Any other error fails
        // the job with its own message: the control plane waits for room
        // after `no-capacity`, so a wrong one makes a turn wait for all time.
        throw QUOTA_ERROR.test(error.message)
          ? new JobFailure(
              "no-capacity",
              `Incus refused to set husk ${huskId} back to ${cpu} CPUs and ${memory}: ${error.message}`,
            )
          : error;
      });
      await this.run(["config", "unset", "--", name, SIZE_KEY]);
    }
    // `incus start` resumes a frozen VM and boots a stopped one.
    await this.run(["start", "--", name]);
    await this.waitForAgent(name);
  }

  async stop(huskId: string): Promise<void> {
    const name = vmName(huskId);
    const { status, config } = await this.existing(huskId);
    if (status !== "Stopped") {
      // A forced stop loses what the guest has not written to its disk yet,
      // so write it first. A sync that fails or hangs does not block the stop.
      await collect(
        [this.incus, ...this.execArgs(name, ["sync"], { user: "root" })],
        { timeoutMs: 30_000 },
      );
      await this.run(["stop", "--force", "--", name]);
    }
    // Save the size once: a second stop must not save the shrunk size.
    if (!config[SIZE_KEY]) {
      const size = JSON.stringify({
        cpu: config["limits.cpu"],
        memory: config["limits.memory"],
      });
      await this.run(["config", "set", "--", name, `${SIZE_KEY}=${size}`]);
    }
    await this.run(["config", "set", "--", name, ...STOPPED_LIMITS]);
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

  async templateState(template: string): Promise<TemplateState> {
    checkInstanceName(template, "the template");
    const instance = await this.instance(template);
    if (!instance) return "missing";
    // A save that stopped part way leaves the build ID on the VM.
    if (instance.config[BUILD_ID_KEY]) return "stale";
    const made = instance.config[BASE_UUID_KEY];
    if (!made) return "current";
    // While the base VM is rebuilt it can be missing; then keep the template.
    const base = await this.instance(this.base);
    const uuid = base?.config["volatile.uuid"];
    return uuid && uuid !== made ? "stale" : "current";
  }

  async removeBuilds(): Promise<void> {
    for (const instance of await this.instances()) {
      if (!instance.config[BUILD_ID_KEY]) continue;
      await this.run(["delete", "-f", "--", instance.name]);
    }
  }

  async startBuild(buildId: string, size: HuskSize): Promise<string> {
    const base = await this.instance(this.base);
    const uuid = base?.config["volatile.uuid"];
    if (!uuid) {
      throw new Error(`no base VM ${this.base} with a volatile.uuid`);
    }
    const name = vmName(buildId);
    await this.copy(this.base, name, size, `${BUILD_ID_KEY}=${buildId}`);
    await this.run(["start", "--", name]);
    await this.waitForAgent(name);
    return uuid;
  }

  /**
   * Stops a build VM and turns it into a template: sets TEMPLATE_LIMITS, the
   * project ID, and the base VM's UUID, renames it to `template`, and drops
   * its build ID last. If a step fails, the VM keeps its build ID, so
   * `templateState` calls it stale and `removeBuilds` deletes it.
   */
  async saveTemplate(
    buildId: string,
    template: string,
    made: { projectId: string; baseUuid: string },
  ): Promise<void> {
    checkInstanceName(template, "the template");
    const name = vmName(buildId);
    await this.run(["stop", "--", name]);
    await this.run([
      "config",
      "set",
      "--",
      name,
      `limits.cpu=${TEMPLATE_LIMITS.cpus}`,
      `limits.memory=${TEMPLATE_LIMITS.memoryMiB}MiB`,
      `${TEMPLATE_PROJECT_KEY}=${made.projectId}`,
      `${BASE_UUID_KEY}=${made.baseUuid}`,
    ]);
    await this.run(["move", "--", name, template]);
    await this.run(["config", "unset", "--", template, BUILD_ID_KEY]);
  }

  async projectTemplates(projectId: string): Promise<string[]> {
    // A husk copied from a template keeps the template's keys, so skip husks.
    return (await this.instances())
      .filter(
        ({ config }) =>
          config[TEMPLATE_PROJECT_KEY] === projectId &&
          !config[HUSK_ID_KEY] &&
          !config[BUILD_ID_KEY],
      )
      .map(({ name }) => name);
  }

  async deleteTemplate(template: string): Promise<void> {
    checkInstanceName(template, "the template");
    await this.copies.delete(template, async () => {
      await this.run(["delete", "-f", "--", template]).catch((error) => {
        if (!/not found/i.test(error.message)) throw error;
      });
    });
  }

  /** Copies a stopped VM with the given size and one extra config key. */
  private async copy(
    source: string,
    name: string,
    size: HuskSize,
    key: string,
  ): Promise<void> {
    await this.run([
      "copy",
      "--instance-only",
      "-c",
      key,
      "-c",
      `limits.cpu=${size.cpus}`,
      "-c",
      `limits.memory=${size.memoryMiB}MiB`,
      "-d",
      `root,size=${size.diskGiB}GiB`,
      "--",
      source,
      name,
    ]);
  }

  private async instances(): Promise<Instance[]> {
    return (await this.query("/1.0/instances?recursion=1")) as Instance[];
  }

  /** A husk's VM. Throws JobFailure `husk-not-found` if it does not exist. */
  private async existing(huskId: string): Promise<Instance> {
    const instance = await this.instance(vmName(huskId));
    if (!instance) {
      throw new JobFailure("husk-not-found", `no VM for husk ${huskId}`);
    }
    return instance;
  }

  /** One instance, or undefined if it does not exist. */
  private async instance(name: string): Promise<Instance | undefined> {
    try {
      return (await this.query(`/1.0/instances/${name}`)) as Instance;
    } catch (error) {
      if (/not found/i.test(errorText(error))) return undefined;
      throw error;
    }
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
