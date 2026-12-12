import type {
  Capacity,
  HuskSize,
  HuskState,
  JobError,
} from "@holographic-donkey/protocol";

/** Who a command in a husk runs as. */
export type HuskUser = "root" | "husk";

export interface ExecOptions {
  user: HuskUser;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Written to the command's stdin, which is then closed. */
  stdin?: string | Uint8Array;
}

export interface ExecOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** A long-lived process in a husk, such as the token relay bridge. */
export interface HuskProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  /** Resolves once the data is handed to the process. */
  write(data: Uint8Array | string): Promise<void>;
  kill(): void;
  readonly exited: Promise<number>;
}

/** A job that fails with one of the contract's error codes. */
export class JobFailure extends Error {
  constructor(
    readonly code: JobError["code"],
    message: string,
  ) {
    super(message);
  }
}

/**
 * Drives the VMs on one host. The host agent keeps each husk's state and
 * decides which actions are allowed; the driver only runs them. The Incus
 * driver is in incus.ts, and tests use FakeDriver from fake-driver.ts.
 */
export interface HuskDriver {
  /** Every husk on the host, read at startup. */
  list(): Promise<{ huskId: string; state: HuskState }[]>;
  /** What the host has room for. Paused husks count as using their memory. */
  capacity(): Promise<Capacity>;
  /** Copies `template`, starts the copy, and resolves once it runs commands. */
  spawn(huskId: string, template: string, size: HuskSize): Promise<void>;
  pause(huskId: string): Promise<void>;
  /** Resumes a paused husk or starts a stopped one, and resolves once it runs commands. */
  wake(huskId: string): Promise<void>;
  /**
   * Writes the guest's data to its disk, then stops the VM at once, as
   * `incus stop --force` does, unless it is stopped already. Then shrinks its quota: saves its size and sets it to
   * 256 MiB and 1 CPU. `wake` sets the saved size back before the VM starts, and
   * throws JobFailure `no-capacity` if the project has no room for it.
   */
  stop(huskId: string): Promise<void>;
  remove(huskId: string): Promise<void>;
  /** Runs a command to its end. Throws JobFailure `timeout` after `timeoutMs`. */
  exec(
    huskId: string,
    command: string[],
    options: ExecOptions,
  ): Promise<ExecOutput>;
  /** Starts a long-lived process with piped stdin and stdout. */
  open(huskId: string, command: string[], user: HuskUser): HuskProcess;
}

/** Wraps a local process as a HuskProcess. The Incus driver runs `incus exec` with it. */
export function spawnProcess(argv: string[]): HuskProcess {
  const child = Bun.spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  return {
    stdout: child.stdout,
    async write(data) {
      child.stdin.write(data);
      await child.stdin.flush();
    },
    kill() {
      child.kill();
    },
    exited: child.exited,
  };
}
