import type {
  Capacity,
  HuskSize,
  HuskState,
} from "@holographic-donkey/protocol";
import type {
  ExecOptions,
  ExecOutput,
  HuskDriver,
  HuskProcess,
  HuskUser,
} from "./driver.ts";
import type { TemplateDriver, TemplateState } from "./template.ts";

/**
 * A process in a fake husk. The test plays the process: `emit` writes to its
 * stdout, and `onWrite` sees what the host agent writes to its stdin.
 */
export class FakeProcess implements HuskProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  /** Everything written to stdin. */
  readonly written: Uint8Array[] = [];
  onWrite?: (data: Uint8Array) => void;
  killed = false;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private exit!: (code: number) => void;

  constructor(
    readonly huskId: string,
    readonly command: string[],
  ) {
    this.stdout = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.exited = new Promise((resolve) => {
      this.exit = resolve;
    });
  }

  async write(data: Uint8Array | string): Promise<void> {
    if (this.killed) throw new Error("the process has exited");
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.written.push(bytes);
    this.onWrite?.(bytes);
  }

  /** Chunks emitted on stdout that the host agent has not read yet. */
  get unread(): number {
    return 1 - (this.controller.desiredSize ?? 1);
  }

  emit(data: Uint8Array | string): void {
    this.controller.enqueue(
      typeof data === "string" ? new TextEncoder().encode(data) : data,
    );
  }

  /** Ends the process as if it exited by itself. */
  end(code = 0): void {
    if (this.killed) return;
    this.killed = true;
    this.controller.close();
    this.exit(code);
  }

  kill(): void {
    this.end(137);
  }
}

export interface FakeDriverOptions {
  /** Answers `exec`. Default: exit code 0 and no output. */
  exec?: (
    huskId: string,
    command: string[],
    options: ExecOptions,
  ) => ExecOutput | Promise<ExecOutput>;
  /** Starts a long-lived process. Default: a FakeProcess the test drives. */
  open?: (huskId: string, command: string[]) => HuskProcess;
  /**
   * Runs before each spawn, pause, wake, stop, remove, startBuild,
   * saveTemplate, or deleteTemplate; throw to fail it, or wait to slow it.
   */
  before?: (action: string, huskId: string) => void | Promise<void>;
}

/** A host whose husks and templates exist only in memory. */
export class FakeDriver implements HuskDriver, TemplateDriver {
  /** Saved templates, with the project and base VM they were made from. */
  readonly templates = new Map<
    string,
    { projectId: string; baseUuid: string }
  >();
  /** The IDs of build VMs in `husks`. */
  readonly builds = new Set<string>();
  /** The base VM's `volatile.uuid`. Change it to play a rebuilt base VM. */
  baseUuid = "base-uuid-1";
  readonly husks = new Map<
    string,
    {
      state: HuskState;
      template: string;
      size: HuskSize;
      /** True while a stopped husk holds 256 MiB and 1 CPU, as `stop` leaves it. */
      shrunk?: boolean;
    }
  >();
  /** Every command run with `exec`, in order. */
  readonly execs: {
    huskId: string;
    command: string[];
    options: ExecOptions;
  }[] = [];
  /** Every process started with `open`, in order. */
  readonly processes: HuskProcess[] = [];
  /** Who each process in `processes` runs as. */
  readonly processUsers: HuskUser[] = [];
  /** How many times each action ran, such as `spawn:husk-1`. */
  readonly calls = new Map<string, number>();

  constructor(private readonly options: FakeDriverOptions = {}) {}

  async list(): Promise<{ huskId: string; state: HuskState }[]> {
    return [...this.husks].map(([huskId, { state }]) => ({ huskId, state }));
  }

  async capacity(): Promise<Capacity> {
    let cpus = 0;
    let memoryMiB = 0;
    let diskGiB = 0;
    for (const { state, size } of this.husks.values()) {
      diskGiB += size.diskGiB;
      if (state === "running" || state === "paused") {
        cpus += size.cpus;
        memoryMiB += size.memoryMiB;
      }
    }
    return {
      cpus: { total: 16, free: Math.max(0, 16 - cpus) },
      memoryMiB: { total: 32768, free: Math.max(0, 32768 - memoryMiB) },
      diskGiB: { total: 100, free: Math.max(0, 100 - diskGiB) },
      gpus: [],
    };
  }

  async spawn(huskId: string, template: string, size: HuskSize): Promise<void> {
    await this.action("spawn", huskId);
    this.husks.set(huskId, { state: "running", template, size });
  }

  async pause(huskId: string): Promise<void> {
    await this.action("pause", huskId);
    this.husk(huskId).state = "paused";
  }

  async wake(huskId: string): Promise<void> {
    await this.action("wake", huskId);
    const husk = this.husk(huskId);
    husk.state = "running";
    husk.shrunk = false;
  }

  async stop(huskId: string): Promise<void> {
    await this.action("stop", huskId);
    const husk = this.husk(huskId);
    husk.state = "stopped";
    husk.shrunk = true;
  }

  async remove(huskId: string): Promise<void> {
    await this.action("remove", huskId);
    this.husks.delete(huskId);
    this.builds.delete(huskId);
  }

  async exec(
    huskId: string,
    command: string[],
    options: ExecOptions,
  ): Promise<ExecOutput> {
    this.execs.push({ huskId, command, options });
    return (
      (await this.options.exec?.(huskId, command, options)) ?? {
        exitCode: 0,
        stdout: "",
        stderr: "",
      }
    );
  }

  open(huskId: string, command: string[], user: HuskUser): HuskProcess {
    const process =
      this.options.open?.(huskId, command) ?? new FakeProcess(huskId, command);
    this.processes.push(process);
    this.processUsers.push(user);
    return process;
  }

  async templateState(template: string): Promise<TemplateState> {
    const made = this.templates.get(template);
    if (!made) return "missing";
    return made.baseUuid === this.baseUuid ? "current" : "stale";
  }

  async removeBuilds(): Promise<void> {
    for (const buildId of this.builds) await this.remove(buildId);
  }

  async startBuild(buildId: string, size: HuskSize): Promise<string> {
    await this.action("startBuild", buildId);
    this.husks.set(buildId, { state: "running", template: "base", size });
    this.builds.add(buildId);
    return this.baseUuid;
  }

  async saveTemplate(
    buildId: string,
    template: string,
    made: { projectId: string; baseUuid: string },
  ): Promise<void> {
    await this.action("saveTemplate", buildId);
    this.husks.delete(buildId);
    this.builds.delete(buildId);
    this.templates.set(template, made);
  }

  async projectTemplates(projectId: string): Promise<string[]> {
    return [...this.templates]
      .filter(([, made]) => made.projectId === projectId)
      .map(([name]) => name);
  }

  async deleteTemplate(template: string): Promise<void> {
    await this.action("deleteTemplate", template);
    this.templates.delete(template);
  }

  private async action(action: string, huskId: string): Promise<void> {
    const key = `${action}:${huskId}`;
    this.calls.set(key, (this.calls.get(key) ?? 0) + 1);
    await this.options.before?.(action, huskId);
  }

  private husk(huskId: string) {
    const husk = this.husks.get(huskId);
    if (!husk) throw new Error(`no VM for husk ${huskId}`);
    return husk;
  }
}
