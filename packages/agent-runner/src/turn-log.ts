import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { type TurnEnded, TurnEndedSchema } from "@holographic-donkey/protocol";

type LogRecord =
  | { op: "started"; turnId: string }
  | { op: "ended"; ended: TurnEnded }
  | { op: "acked"; turnId: string };

/**
 * The runner's memory of turns, on the husk's disk: every turn ID it has
 * started, and each outcome until the control plane acks it. It is an
 * append-only file of JSON lines, and each write waits for `fsync`, so a write
 * that returned survives a crash. A torn last line from a crash is ignored.
 */
export class TurnLog {
  /** Turn IDs started, in order. */
  readonly started = new Set<string>();
  /** Outcomes not yet acked, oldest first. */
  readonly unacked = new Map<string, TurnEnded>();
  private readonly ended = new Set<string>();
  private readonly fd: number;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // Only the runner's user may read or change its memory of turns.
    chmodSync(stateDir, 0o700);
    const path = join(stateDir, "turns.jsonl");
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const line of text.split("\n")) {
      if (line) this.apply(parse(line));
    }
    this.fd = openSync(path, "a", 0o600);
    // A torn last line has no newline. Start the next record on a new line.
    if (text.length > 0 && !text.endsWith("\n")) this.write("");
  }

  /** Turns started but not ended: they were running when the last process ended. */
  get interrupted(): string[] {
    return [...this.started].filter((turnId) => !this.ended.has(turnId));
  }

  /** Saves a turn ID. Call before starting the turn's Claude Code process. */
  saveStarted(turnId: string): void {
    this.append({ op: "started", turnId });
  }

  /** Saves an outcome. Call before sending its `turn.ended`. */
  saveEnded(ended: TurnEnded): void {
    this.append({ op: "ended", ended });
  }

  saveAcked(turnId: string): void {
    if (this.unacked.has(turnId)) this.append({ op: "acked", turnId });
  }

  close(): void {
    closeSync(this.fd);
  }

  private append(record: LogRecord): void {
    this.write(`${JSON.stringify(record)}`);
    this.apply(record);
  }

  private write(line: string): void {
    writeSync(this.fd, `${line}\n`);
    fsyncSync(this.fd);
  }

  private apply(record: LogRecord | undefined): void {
    switch (record?.op) {
      case "started":
        this.started.add(record.turnId);
        return;
      case "ended":
        this.started.add(record.ended.turnId);
        this.ended.add(record.ended.turnId);
        this.unacked.set(record.ended.turnId, record.ended);
        return;
      case "acked":
        this.unacked.delete(record.turnId);
        return;
    }
  }
}

function parse(line: string): LogRecord | undefined {
  try {
    const record = JSON.parse(line) as LogRecord;
    if (record.op === "ended") {
      TurnEndedSchema.parse(record.ended);
      return record;
    }
    if (record.op !== "started" && record.op !== "acked") return undefined;
    return typeof record.turnId === "string" ? record : undefined;
  } catch {
    return undefined;
  }
}
