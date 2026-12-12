import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Backup, BackupPart } from "@holographic-donkey/protocol";
import backupScript from "../../../husk/backup.mjs" with { type: "text" };
import type { HuskDriver } from "./driver.ts";
import { REPO_DIR } from "./husk-files.ts";

// The steps around a stop and a start: the backup that `stop` writes, the
// restore in a `spawn` with `restoreFrom`, and `.agents/resume`. The husk
// side of the backup is husk/backup.mjs, which runs as the husk user.

export const HUSK_HOME = "/home/husk";
/** The default size limit of a backup file. */
export const DEFAULT_BACKUP_LIMIT_BYTES = 100 * 1024 * 1024;
export const RESUME_LOG = `${HUSK_HOME}/.cache/holographic-donkey/resume.log`;
/** How long a spawn or wake waits for `.agents/resume` before it lets it run on. */
export const RESUME_WAIT_SECONDS = 10;

/** The backup parts in the order they are in the file. */
const PARTS = ["git", "changes", "untracked", "session", "orb-backup"] as const;
type PartName = (typeof PARTS)[number];
/** The parts that may be left out, in the order the host agent drops them. */
const DROP_ORDER: BackupPart[] = ["untracked", "orb-backup"];
const STEP_TIMEOUT_MS = 10 * 60_000;
const READ_TIMEOUT_MS = 2 * 60_000;

/** The backup file of a husk: a hash of its ID, so the ID is never a path. */
export function backupFile(dir: string, huskId: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(huskId).digest("hex");
  return join(dir, `${hash}.backup`);
}

function backupCommand(args: string[]): string[] {
  return ["node", "--input-type=module", "-e", backupScript, "--", ...args];
}

/** The last JSON line that husk/backup.mjs printed. */
function scriptResult(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.trim().split("\n").at(-1);
  try {
    const value = JSON.parse(line ?? "");
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Backs up a husk's work to `file`, which replaces the earlier backup. The
 * file is a JSON header line, then the parts in the header's order. Returns
 * `null`, and writes nothing, if the husk has no repo with a commit.
 */
export async function writeBackup(
  driver: HuskDriver,
  huskId: string,
  file: string,
  limit: number,
): Promise<Backup | null> {
  const output = await driver.exec(
    huskId,
    backupCommand(["prepare", REPO_DIR, HUSK_HOME, String(limit)]),
    { user: "husk", timeoutMs: STEP_TIMEOUT_MS },
  );
  const result = scriptResult(output.stdout);
  if (output.exitCode !== 0 || !result || "error" in result) {
    throw new Error(
      `the backup failed in the husk: ${String(result?.error ?? (output.stderr.trim() || `exit code ${output.exitCode}`))}`,
    );
  }
  if (result.repo === false) return null;
  const { dir, branch, head, parts } = result as {
    dir: unknown;
    branch: unknown;
    head: unknown;
    parts: Record<string, unknown>;
  };
  if (typeof dir !== "string" || !/^\/tmp\/hd-backup-[A-Za-z0-9]+$/.test(dir)) {
    throw new Error("the backup in the husk gave a bad directory");
  }
  try {
    const sizes = new Map<PartName, number>();
    for (const name of PARTS) {
      const size = parts?.[name];
      if (size === undefined) continue;
      if (!Number.isSafeInteger(size) || (size as number) < -1) {
        throw new Error(`the backup in the husk gave a bad size for ${name}`);
      }
      sizes.set(name, size as number);
    }
    // A part of -1 bytes is larger than the limit, and the husk did not write it.
    const dropped: BackupPart[] = [];
    const kept = () =>
      PARTS.filter(
        (name) =>
          (sizes.get(name) ?? -1) >= 0 && !dropped.includes(name as BackupPart),
      );
    const header = () =>
      Buffer.from(
        `${JSON.stringify({
          version: 1,
          branch,
          head,
          parts: kept().map((name) => ({ name, bytes: sizes.get(name) })),
        })}\n`,
      );
    const total = () =>
      kept().reduce((sum, name) => sum + (sizes.get(name) ?? 0), 0) +
      header().length;
    for (const part of DROP_ORDER) {
      if (!sizes.has(part)) continue;
      if (sizes.get(part) === -1 || total() > limit) dropped.push(part);
    }
    for (const name of PARTS) {
      if (sizes.get(name) === -1 && !dropped.includes(name as BackupPart)) {
        throw new Error(
          `the ${name} part of the backup is larger than ${limit} bytes`,
        );
      }
    }
    if (total() > limit) {
      throw new Error(
        `the backup is ${total()} bytes without the parts that may be dropped, over the limit of ${limit} bytes`,
      );
    }
    const chunks: Uint8Array[] = [header()];
    for (const name of kept()) {
      chunks.push(
        await readHuskFile(
          driver,
          huskId,
          `${dir}/${name}`,
          sizes.get(name) ?? 0,
        ),
      );
    }
    const data = Buffer.concat(chunks);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.tmp`;
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, file);
    return { bytes: data.length, dropped };
  } finally {
    await driver
      .exec(huskId, ["rm", "-rf", "--", dir], {
        user: "husk",
        timeoutMs: 30_000,
      })
      .catch(() => {});
  }
}

/**
 * Reads a file of exactly `bytes` bytes from the husk as the husk user. It
 * counts the bytes as they come, and stops at one byte over the size.
 */
async function readHuskFile(
  driver: HuskDriver,
  huskId: string,
  path: string,
  bytes: number,
): Promise<Buffer> {
  const reader = driver.open(
    huskId,
    ["head", "-c", String(bytes + 1), "--", path],
    "husk",
  );
  const timer = setTimeout(() => reader.kill(), READ_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of reader.stdout) {
      total += chunk.length;
      if (total > bytes) break;
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(timer);
    reader.kill();
  }
  if (total !== bytes) {
    throw new Error(
      `the backup part ${path} is not ${bytes} bytes as the husk said`,
    );
  }
  return Buffer.concat(chunks);
}

/**
 * Restores the backup in `file` into the husk as the husk user, then deletes
 * the file. Returns false if there is no file. `token` is the clone's token.
 * The restore fetches `origin` with it if the clone lacks commits that the
 * backup needs, because the token relay does not run yet. The token goes on
 * stdin only.
 */
export async function restoreBackup(
  driver: HuskDriver,
  huskId: string,
  file: string,
  token?: string,
): Promise<boolean> {
  let data: Buffer;
  try {
    data = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const output = await driver.exec(
    huskId,
    backupCommand(["restore", REPO_DIR, HUSK_HOME]),
    {
      user: "husk",
      stdin: Buffer.concat([
        Buffer.from(`${token ? btoa(`x-access-token:${token}`) : ""}\n`),
        data,
      ]),
      timeoutMs: STEP_TIMEOUT_MS,
    },
  );
  const result = scriptResult(output.stdout);
  if (output.exitCode !== 0 || result?.restored !== true) {
    throw new Error(
      `the restore failed in the husk: ${String(result?.error ?? (output.stderr.trim() || `exit code ${output.exitCode}`))}`,
    );
  }
  rmSync(file, { force: true });
  return true;
}

/** Removes a husk's backup file, if it has one. */
export function removeBackup(file: string): void {
  rmSync(file, { force: true });
}

// Starts .agents/resume in its own session, with its output in the log, and
// waits for it up to $2 seconds. It then runs on after this script ends.
const RESUME_SCRIPT = `set -u
log=$1
mkdir -p -- "\${log%/*}"
if [ ! -e .agents/resume ]; then echo absent; exit 0; fi
( exec setsid ./.agents/resume ) </dev/null >"$log" 2>&1 &
pid=$!
sleep "$2" &
timer=$!
wait -n "$pid" "$timer"
if kill -0 "$pid" 2>/dev/null; then echo running; else echo ended; fi
kill "$timer" 2>/dev/null
exit 0`;

/**
 * Runs `.agents/resume` as the husk user from the repo root, if the repo has
 * one. Waits up to RESUME_WAIT_SECONDS, then lets it run on. The output goes
 * to RESUME_LOG. Returns `absent`, `ended`, or `running`.
 */
export async function runResume(
  driver: HuskDriver,
  huskId: string,
): Promise<string> {
  const output = await driver.exec(
    huskId,
    [
      "bash",
      "-c",
      RESUME_SCRIPT,
      "bash",
      RESUME_LOG,
      String(RESUME_WAIT_SECONDS),
    ],
    {
      user: "husk",
      cwd: REPO_DIR,
      timeoutMs: (RESUME_WAIT_SECONDS + 30) * 1000,
    },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `.agents/resume did not start: ${output.stderr.trim() || `exit code ${output.exitCode}`}`,
    );
  }
  return output.stdout.trim();
}
