import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import {
  AGENT_EVENTS_CLOSED_REASON,
  type AgentEvent,
  type AgentRunnerInput,
  AgentRunnerInputSchema,
  ClaudeCodeEventSchema,
  type EnvEntry,
  encodeLine,
  isReservedEnvName,
  LineDecoder,
  RUNNER_RESTARTED_REASON,
  type TurnEnded,
  type TurnOutcome,
  type TurnStart,
} from "@holographic-donkey/protocol";
import { parseEnvFile } from "./env-file.ts";
import { TurnLog } from "./turn-log.ts";

/** Claude Code's flags for one turn, without `--settings` and `--resume`. */
export const CLAUDE_FLAGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
] as const;

// Environment variables that could give Claude Code a credential of its own.
// Claude Code in a husk gets only the turn token, from `apiKeyHelper`.
const CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "HD_TEST_CLAUDE_OAUTH_TOKEN",
];

// The most bytes of `envFile` the runner reads: more than 200 entries (100
// personal and 100 project secrets) of the longest name and value can take.
const ENV_FILE_MAX_BYTES = 32 * 1024 * 1024;

// The exit code of READ_ENV_FILE when the file does not exist.
const ENV_FILE_MISSING = 3;

// Prints the file in $1, at most $2 bytes. It runs as Claude Code's user.
const READ_ENV_FILE = `[ -e "$1" ] || exit ${ENV_FILE_MISSING}; exec head -c "$2" -- "$1"`;

// Runs as Claude Code's user, after setpriv: reads NAME, NUL, value, NUL
// pairs from fd 3, puts each in %ENV, closes fd 3, and runs Claude Code. Thus
// the env file's entries never reach setpriv or the cgroup wrapper, which run
// with the runner's capabilities. Perl sets each value as it is: a shell
// assignment would run arithmetic for names such as RANDOM and fail for names
// such as SHELLOPTS. `perl` is in perl-base, an essential Ubuntu package.
const APPLY_ENV = [
  'open(my $in, "<&=", 3) or die "could not open fd 3: $!\\n";',
  "my $data = do { local $/; <$in> };",
  "close($in);",
  "my @pairs = split(/\\0/, $data, -1);",
  "pop(@pairs);",
  "while (@pairs >= 2) { my $name = shift(@pairs); $ENV{$name} = shift(@pairs); }",
  'exec { $ARGV[0] } @ARGV or die "could not run $ARGV[0]: $!\\n";',
].join("\n");

const CANNOT_START_REASON = "The agent runner could not start Claude Code.";

export interface AgentRunnerOptions {
  /** Where the runner keeps turn IDs and unacked outcomes. Must survive a husk stop. */
  stateDir: string;
  /** The Claude Code executable. */
  claudePath: string;
  /** Claude Code's working directory, such as `/workspace/repo`. */
  cwd: string;
  /** The model proxy URL, passed as `ANTHROPIC_BASE_URL`. */
  anthropicBaseUrl: string;
  /** The `apiKeyHelper` command Claude Code runs to get the turn token. */
  apiKeyHelper: string;
  /** More Claude Code flags, such as `--model` or `--permission-mode`. */
  extraArgs?: string[];
  /** The environment for Claude Code. Default: the runner's own. Credentials are removed. */
  env?: Record<string, string | undefined>;
  /**
   * A file in the `formatEnvFile()` format, such as `HUSK_ENV_PATH`, that the
   * runner reads at each turn start, as `claudeUser`, and adds to Claude
   * Code's environment. It skips reserved names (`isReservedEnvName()`), and
   * the runner's own values come after the file. If the file is missing,
   * does not parse, or cannot be read in `envFileTimeoutMs`, the turn starts
   * without it. Only a `perl` step that already runs as `claudeUser` gets the
   * entries. Default: no file.
   */
  envFile?: string;
  /** How long the read of `envFile` can take. Default 5 s. */
  envFileTimeoutMs?: number;
  /**
   * The user Claude Code runs as, when it is not the runner's own user. In a
   * husk the runner runs as `hd-runner` with CAP_SETUID and CAP_SETGID, and
   * Claude Code runs as `husk`, so code that agents write cannot reach the
   * runner's socket or its turn log. `HOME` is set to the user's home.
   */
  claudeUser?: { uid: number; gid: number; home: string };
  /**
   * The runner's own delegated cgroup v2 directory, such as
   * `/sys/fs/cgroup/system.slice/agent-runner.service` (see `ownCgroupDir`).
   * When set, each turn runs in a new child cgroup, and a stop kills that
   * whole cgroup after the grace time, which also reaches tools that left
   * Claude Code's process group. Without it, a stop kills the process group.
   */
  cgroupDir?: string;
  /** How long Claude Code gets to exit after SIGTERM before SIGKILL. Default 5 s. */
  killGraceMs?: number;
  /** Diagnostics. Never gets a token or message text. */
  log?: (message: string) => void;
}

interface RunningTurn {
  start: TurnStart;
  child: ChildProcess;
  /** The turn's own cgroup directory, when the runner has `cgroupDir`. */
  cgroup?: string;
  /** The `result` event's outcome, once Claude Code printed it. */
  result?: TurnOutcome;
  /** Set when `turn.stop` or a closed channel ends the turn first. */
  ended: boolean;
  /** Set when the process never started, such as a missing executable. */
  spawnFailed?: boolean;
}

/** A turn whose `envFile` read has not finished, so it has no process yet. */
interface StartingTurn {
  /** Set when `turn.stop` or a closed channel ends the turn first. */
  ended: boolean;
  /** Stops the read. The turn then does not start. */
  cancel: () => void;
}

/** The runner's end of one `agent-events` connection. */
export interface AgentEventsConnection {
  /** Passes bytes the control plane sent. */
  receive(data: Uint8Array): void;
  /** Tells the runner the connection closed. */
  closed(): void;
}

/**
 * Runs one Claude Code process per turn and follows the turn rules in
 * `packages/protocol/src/agent-events.ts`.
 */
export class AgentRunner {
  private readonly log: TurnLog;
  private readonly running = new Map<string, RunningTurn>();
  private readonly starting = new Map<string, StartingTurn>();
  private send?: (data: Uint8Array) => void;
  private readonly diag: (message: string) => void;

  constructor(private readonly options: AgentRunnerOptions) {
    this.diag = options.log ?? (() => {});
    this.log = new TurnLog(options.stateDir);
    // A turn with no outcome on disk was running when the last runner process ended.
    for (const turnId of this.log.interrupted) {
      this.log.saveEnded({
        type: "turn.ended",
        turnId,
        outcome: { status: "failed", reason: RUNNER_RESTARTED_REASON },
      });
    }
  }

  /** Turn IDs whose Claude Code process is running. */
  get runningTurnIds(): string[] {
    return [...this.running.keys()];
  }

  /**
   * Serves a new `agent-events` connection. It replaces any earlier one. The
   * runner first resends every unacked `turn.ended`, oldest first.
   */
  attach(send: (data: Uint8Array) => void): AgentEventsConnection {
    this.send = send;
    const lines = new LineDecoder();
    for (const ended of this.log.unacked.values()) this.emit(ended);
    return {
      receive: (data) => {
        for (const line of lines.push(data)) {
          let message: AgentRunnerInput;
          try {
            message = AgentRunnerInputSchema.parse(JSON.parse(line));
          } catch {
            this.diag(
              "ignored a line that is not a valid agent runner message",
            );
            continue;
          }
          this.receive(message);
        }
      },
      closed: () => {
        if (this.send !== send) return;
        this.send = undefined;
        for (const turnId of [
          ...this.starting.keys(),
          ...this.running.keys(),
        ]) {
          this.stop(turnId, {
            status: "failed",
            reason: AGENT_EVENTS_CLOSED_REASON,
          });
        }
      },
    };
  }

  /**
   * Stops every running turn's process, and the env file read of each
   * starting turn, for a runner shutdown. The turns fail on the next start.
   */
  async shutdown(): Promise<void> {
    for (const turn of this.starting.values()) {
      turn.ended = true;
      turn.cancel();
    }
    const exits = [...this.running.values()].map(
      (turn) =>
        new Promise<void>((resolve) =>
          turn.child.once("close", () => resolve()),
        ),
    );
    const turns = [...this.running.values()];
    for (const turn of turns) {
      turn.ended = true;
      this.kill(turn);
    }
    await Promise.all(exits);
    // The runner is exiting, so end what is left of each turn now.
    for (const turn of turns) {
      const group = turn.child.pid;
      if (turn.cgroup) this.killCgroup(turn.cgroup);
      else if (group !== undefined && groupExists(group)) {
        this.signal(group, "SIGKILL");
      }
    }
    this.log.close();
  }

  private receive(message: AgentRunnerInput): void {
    switch (message.type) {
      case "turn.start": {
        const ended = this.log.unacked.get(message.turnId);
        if (ended) {
          this.emit(ended);
          return;
        }
        // A running turn, or an ended and acked one, starts nothing.
        if (this.log.started.has(message.turnId)) return;
        this.start(message);
        return;
      }
      case "turn.stop":
        if (
          this.running.has(message.turnId) ||
          this.starting.has(message.turnId)
        )
          this.stop(message.turnId, message.outcome);
        return;
      case "turn.ack":
        this.log.saveAcked(message.turnId);
        return;
    }
  }

  private start(start: TurnStart): void {
    // The ID reaches the disk before the process starts.
    this.log.saveStarted(start.turnId);
    this.emit({
      type: "turn.started",
      turnId: start.turnId,
      threadId: start.threadId,
      senderUserId: start.senderUserId,
    });
    if (!this.options.envFile) {
      this.launch(start);
      return;
    }
    const turn: StartingTurn = { ended: false, cancel: () => {} };
    this.starting.set(start.turnId, turn);
    void this.readEnvFile(start.turnId, this.options.envFile, turn).then(
      (entries) => {
        this.starting.delete(start.turnId);
        if (!turn.ended) this.launch(start, entries);
      },
    );
  }

  /**
   * Starts Claude Code for a turn. With `entries` (when the runner has an
   * `envFile`), a `perl` step after `setpriv` reads them on fd 3, puts them
   * in the environment, and runs Claude Code. The runner's own values are reserved names,
   * so no entry can change them.
   */
  private launch(start: TurnStart, entries?: EnvEntry[]): void {
    const args = [
      ...CLAUDE_FLAGS,
      "--settings",
      JSON.stringify({ apiKeyHelper: this.options.apiKeyHelper }),
      ...(this.options.extraArgs ?? []),
      ...(start.resumeSessionId ? ["--resume", start.resumeSessionId] : []),
    ];
    const env: Record<string, string | undefined> = {
      ...(this.options.env ?? process.env),
      ANTHROPIC_BASE_URL: this.options.anthropicBaseUrl,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    for (const name of CREDENTIAL_ENV) delete env[name];

    const user = this.options.claudeUser;
    if (user) env.HOME = user.home;

    let child: ChildProcess;
    let cgroup: string | undefined;
    try {
      let [command, commandArgs] = entries
        ? this.asClaudeUser("perl", [
            "-e",
            APPLY_ENV,
            "--",
            this.options.claudePath,
            ...args,
          ])
        : this.asClaudeUser(this.options.claudePath, args);
      if (this.options.cgroupDir) {
        // A shell moves itself into the turn's new cgroup, then runs Claude
        // Code, so every process the turn starts begins in that cgroup. If
        // the move fails, nothing starts.
        cgroup = join(this.options.cgroupDir, `turn-${randomUUID()}`);
        mkdirSync(cgroup);
        commandArgs = [
          "-c",
          'echo 0 > "$0/cgroup.procs" && exec "$@"',
          cgroup,
          command,
          ...commandArgs,
        ];
        command = "sh";
      }
      child = spawn(command, commandArgs, {
        cwd: this.options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe", ...(entries ? ["pipe" as const] : [])],
        // Its own process group, so a stop's SIGTERM also reaches its tools.
        detached: true,
      });
    } catch (error) {
      this.diag(
        `turn ${start.turnId}: could not start Claude Code: ${(error as Error).message}`,
      );
      if (cgroup) removeCgroup(cgroup);
      this.end(start.turnId, {
        status: "failed",
        reason: CANNOT_START_REASON,
      });
      return;
    }
    const turn: RunningTurn = { start, child, cgroup, ended: false };
    this.running.set(start.turnId, turn);
    if (entries) {
      const pipe = child.stdio[3] as Writable;
      // EPIPE if the step exits before it reads, for example if perl is missing.
      pipe.on("error", () => {});
      pipe.end(
        entries.map(({ name, value }) => `${name}\0${value}\0`).join(""),
      );
    }

    const lines = new LineDecoder();
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const line of lines.push(chunk)) this.onClaudeLine(turn, line);
    });
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    child.stdin?.on("error", () => {});
    child.on("error", (error) => {
      if (child.pid === undefined) turn.spawnFailed = true;
      this.diag(
        `turn ${start.turnId}: could not start Claude Code: ${error.message}`,
      );
    });
    child.on("close", (code, signal) => {
      this.running.delete(start.turnId);
      // A tool can outlive a turn that ended by itself. Its cgroup stays
      // until the unit stops.
      if (cgroup) removeCgroup(cgroup);
      if (turn.ended) return;
      turn.ended = true;
      if (turn.result) {
        this.end(start.turnId, turn.result);
        return;
      }
      if (stderrTail)
        this.diag(
          `turn ${start.turnId}: Claude Code stderr: ${stderrTail.trim()}`,
        );
      if (turn.spawnFailed) {
        this.end(start.turnId, {
          status: "failed",
          reason: CANNOT_START_REASON,
        });
        return;
      }
      const how = signal ? `signal ${signal}` : `exit code ${code}`;
      this.end(start.turnId, {
        status: "failed",
        reason: `Claude Code exited before it finished the turn (${how}).`,
      });
    });

    child.stdin?.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: start.text } })}\n`,
    );
  }

  /**
   * Reads `envFile` as Claude Code's user, so a symbolic link in the file's
   * place cannot read the runner's own files. Gives its entries without
   * reserved names, or none if the file is missing, does not parse, or the
   * read does not end in `envFileTimeoutMs`. The read is asynchronous, so a
   * blocked or stopped helper cannot block the runner, and at the deadline the
   * runner kills the helper's process group. Diagnostics never contain a value.
   */
  private readEnvFile(
    turnId: string,
    path: string,
    turn: StartingTurn,
  ): Promise<EnvEntry[]> {
    const startsWithout = (reason: string) =>
      this.diag(`turn ${turnId}: the turn starts without ${path}: ${reason}`);
    return new Promise((resolve) => {
      const [command, args] = this.asClaudeUser("sh", [
        "-c",
        READ_ENV_FILE,
        "sh",
        path,
        String(ENV_FILE_MAX_BYTES + 1),
      ]);
      let helper: ChildProcess;
      try {
        // Its own process group, so the runner can kill it and its children.
        helper = spawn(command, args, {
          stdio: ["ignore", "pipe", "ignore"],
          detached: true,
        });
      } catch (error) {
        startsWithout(`it could not be read (${(error as Error).message})`);
        resolve([]);
        return;
      }
      let done = false;
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = (entries: EnvEntry[], kill = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        helper.stdout?.destroy();
        if (kill && helper.pid !== undefined)
          this.signal(helper.pid, "SIGKILL");
        resolve(entries);
      };
      const timeoutMs = this.options.envFileTimeoutMs ?? 5000;
      const timer = setTimeout(() => {
        startsWithout(`it could not be read in ${timeoutMs} ms`);
        finish([], true);
      }, timeoutMs);
      turn.cancel = () => finish([], true);
      helper.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        chunks.push(chunk);
        if (size > ENV_FILE_MAX_BYTES) {
          startsWithout(`it has more than ${ENV_FILE_MAX_BYTES} bytes`);
          finish([], true);
        }
      });
      helper.on("error", (error) => {
        startsWithout(`it could not be read (${error.message})`);
        finish([]);
      });
      helper.on("close", (code, signal) => {
        if (done) return;
        if (code === ENV_FILE_MISSING) {
          startsWithout("it does not exist");
          finish([]);
        } else if (code !== 0) {
          startsWithout(
            `it could not be read (${signal ? `signal ${signal}` : `exit code ${code}`})`,
          );
          finish([]);
        } else {
          const text = decodeUtf8(Buffer.concat(chunks));
          const parsed = text === undefined ? undefined : parseEnvFile(text);
          if (parsed === undefined) startsWithout("it is not valid UTF-8");
          else if (!parsed.ok) {
            startsWithout(`it does not parse at line ${parsed.line}`);
          }
          finish(
            parsed?.ok
              ? this.withoutReserved(turnId, path, parsed.entries)
              : [],
          );
        }
      });
    });
  }

  /** Drops reserved names (`isReservedEnvName()`), and names them in a diagnostic. */
  private withoutReserved(
    turnId: string,
    path: string,
    entries: EnvEntry[],
  ): EnvEntry[] {
    const kept: EnvEntry[] = [];
    const skipped: string[] = [];
    for (const entry of entries) {
      if (isReservedEnvName(entry.name)) skipped.push(entry.name);
      else kept.push(entry);
    }
    if (skipped.length > 0) {
      this.diag(
        `turn ${turnId}: skipped reserved names in ${path}: ${skipped.join(", ")}`,
      );
    }
    return kept;
  }

  private onClaudeLine(turn: RunningTurn, line: string): void {
    if (turn.ended) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.diag(
        `turn ${turn.start.turnId}: Claude Code printed a line that is not JSON`,
      );
      return;
    }
    const event = ClaudeCodeEventSchema.safeParse(parsed);
    if (!event.success) {
      this.diag(
        `turn ${turn.start.turnId}: Claude Code printed an event that does not match the contract`,
      );
      return;
    }
    this.emit({
      type: "turn.event",
      turnId: turn.start.turnId,
      event: event.data,
    });
    if (event.data.type !== "result") return;
    const result = event.data as {
      is_error: boolean;
      result?: string;
      api_error_status?: number | null;
    };
    turn.result = result.is_error
      ? { status: "failed", reason: resultReason(result) }
      : { status: "completed" };
    // One message per process: closing stdin lets Claude Code exit cleanly.
    turn.child.stdin?.end();
  }

  private stop(turnId: string, outcome: TurnOutcome): void {
    const turn = this.running.get(turnId) ?? this.starting.get(turnId);
    if (!turn || turn.ended) return;
    turn.ended = true;
    if ("cancel" in turn) turn.cancel();
    else this.kill(turn);
    this.end(turnId, outcome);
  }

  /**
   * Sends SIGTERM to Claude Code's process group, so Claude Code can stop
   * its tools. After the grace time, it kills every process left in the
   * turn's cgroup, or without a cgroup, in the group. The group can outlive
   * its leader: a tool that ignores SIGTERM stays after Claude Code exits.
   * A tool in a new session is not in the group, but it is in the cgroup.
   */
  private kill(turn: RunningTurn): void {
    const group = turn.child.pid;
    if (group === undefined) return;
    this.signal(group, "SIGTERM");
    const timer = setTimeout(() => {
      if (turn.cgroup) this.killCgroup(turn.cgroup);
      else if (groupExists(group)) this.signal(group, "SIGKILL");
    }, this.options.killGraceMs ?? 5000);
    timer.unref?.();
  }

  /** Sends SIGKILL to every process in a turn's cgroup, then removes it once it is empty. */
  private killCgroup(cgroup: string): void {
    try {
      writeFileSync(join(cgroup, "cgroup.kill"), "1");
    } catch (error) {
      // ENOENT: the turn ended and its empty cgroup is already gone.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.diag(`could not kill ${cgroup}: ${(error as Error).message}`);
      }
      return;
    }
    // The processes exit soon after cgroup.kill, but not at once.
    let tries = 0;
    const remove = () => {
      if (removeCgroup(cgroup) || ++tries >= 50) return;
      setTimeout(remove, 100).unref?.();
    };
    remove();
  }

  /**
   * Runs a command as `claudeUser` through `setpriv`, which also clears every
   * capability set and sets no_new_privs, so nothing it runs can gain
   * privileges. Dropping the bounding set needs the runner's CAP_SETPCAP. With Node's `uid` and `gid` alone,
   * Claude Code would keep the runner's CAP_SETUID: Linux clears ambient
   * capabilities on a user change only when the old user is root.
   */
  private asClaudeUser(command: string, args: string[]): [string, string[]] {
    const user = this.options.claudeUser;
    if (!user) return [command, args];
    return [
      "setpriv",
      [
        `--reuid=${user.uid}`,
        `--regid=${user.gid}`,
        "--clear-groups",
        "--no-new-privs",
        "--bounding-set=-all",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--",
        command,
        ...args,
      ],
    ];
  }

  private signal(group: number, signal: "SIGTERM" | "SIGKILL"): void {
    if (!this.options.claudeUser) {
      try {
        process.kill(-group, signal);
      } catch {
        // The group has already exited.
      }
      return;
    }
    // Without CAP_KILL the runner cannot signal another user's processes, so
    // a helper that runs as Claude Code's user sends the signal.
    const [command, args] = this.asClaudeUser("kill", [
      "-s",
      signal.slice(3),
      "--",
      `-${group}`,
    ]);
    const helper = spawn(command, args, { stdio: "ignore" });
    helper.on("error", (error) => {
      this.diag(`could not send ${signal} to Claude Code: ${error.message}`);
    });
  }

  private end(turnId: string, outcome: TurnOutcome): void {
    const ended: TurnEnded = { type: "turn.ended", turnId, outcome };
    // The outcome reaches the disk before `turn.ended` is sent.
    this.log.saveEnded(ended);
    this.emit(ended);
  }

  private emit(message: AgentEvent): void {
    try {
      this.send?.(encodeLine(message));
    } catch {
      // The connection is closing; `closed()` follows.
    }
  }
}

/** The text of UTF-8 bytes, or undefined if they are not valid UTF-8. A BOM stays in the text. */
function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
}

function resultReason(result: {
  result?: string;
  api_error_status?: number | null;
}): string {
  const status = result.api_error_status
    ? ` (HTTP ${result.api_error_status})`
    : "";
  const text = result.result?.trim().slice(0, 500);
  return `Claude Code ended the turn with an error${status}${text ? `: ${text}` : "."}`;
}

/**
 * The cgroup v2 directory of this process, such as
 * `/sys/fs/cgroup/system.slice/agent-runner.service`. The runner can make
 * turn cgroups in it only when systemd delegates it (`Delegate=yes`).
 */
export function ownCgroupDir(): string {
  const line = readFileSync("/proc/self/cgroup", "utf8")
    .split("\n")
    .find((l) => l.startsWith("0::"));
  if (!line) throw new Error("this process is not in a cgroup v2 hierarchy");
  return join("/sys/fs/cgroup", line.slice(3));
}

/** Removes an empty turn cgroup. Returns false while a process is left in it. */
function removeCgroup(cgroup: string): boolean {
  try {
    rmdirSync(cgroup);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** True while a process group has a process, even one of another user. */
function groupExists(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
