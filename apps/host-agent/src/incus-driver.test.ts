import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobFailure } from "./driver.ts";
import { IncusDriver, vmName } from "./incus.ts";

// IncusDriver against a stub `incus` that logs its arguments and answers
// `incus query` with fixed JSON. The real Incus test is incus.test.ts.

const dir = mkdtempSync(join(tmpdir(), "incus-stub-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const log = join(dir, "log");
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function stub(diskLimit: number): string {
  const path = join(dir, `incus-${diskLimit}`);
  const state = {
    resources: {
      cpu: { limit: 12, usage: 3 },
      memory: { limit: 24 * GiB, usage: 2 * GiB + 512 * MiB },
      disk: { limit: diskLimit, usage: 11 * GiB + 1 },
    },
  };
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/storage-pools/pool-a/resources"*) echo '{"space":{"total":${150 * GiB},"used":${20 * GiB + 5}}}' ;;
  *"/profiles/default"*) echo '{"devices":{"eth0":{"type":"nic"},"root":{"type":"disk","path":"/","pool":"pool-a"}}}' ;;
  *"/projects/p/state"*) echo '${JSON.stringify(state)}' ;;
  *"/1.0/resources"*) echo '{"cpu":{"total":16},"memory":{"total":${64 * GiB}}}' ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

test("capacity is the project's limits less its usage", async () => {
  const driver = new IncusDriver({ project: "p", incus: stub(40 * GiB) });
  expect(await driver.capacity()).toEqual({
    cpus: { total: 12, free: 9 },
    memoryMiB: { total: 24 * 1024, free: 24 * 1024 - 2560 },
    // 11 GiB and one byte used rounds up to 12.
    diskGiB: { total: 40, free: 28 },
    gpus: [],
  });
});

test("without a project disk limit, disk is the root pool's real size and free space", async () => {
  const driver = new IncusDriver({ project: "p", incus: stub(-1) });
  expect((await driver.capacity()).diskGiB).toEqual({ total: 150, free: 129 });
});

test("a template name that is not an Incus instance name never reaches incus", async () => {
  const driver = new IncusDriver({ project: "p", incus: stub(-1) });
  writeFileSync(log, "");
  const size = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
  for (const template of ["--help", "remote:name", "-x", "a b", "tpl-"]) {
    const error = await driver.spawn("husk-1", template, size).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailure);
    expect(error.message).toContain("not a valid Incus instance name");
  }
  expect(readFileSync(log, "utf8")).toBe("");

  // A valid name goes after `--`, so incus reads it as a name only.
  await driver.spawn("husk-1", "tpl-project-1", size);
  const copy = readFileSync(log, "utf8")
    .split("\n")
    .find((l) => l.includes(" copy "));
  expect(copy?.endsWith(`-- tpl-project-1 ${vmName("husk-1")}`)).toBe(true);
});

test("VM names for husk IDs are valid Incus instance names", () => {
  for (const id of [
    "husk-1",
    "--help",
    "remote:name",
    "Ünïcode/ID",
    "x".repeat(128),
    "-",
  ]) {
    expect(vmName(id)).toMatch(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/);
  }
});

test("an exec whose process never reads a large stdin times out, and the next exec runs", async () => {
  // A stub incus whose exec of `hang` never reads stdin, as a husk process
  // that stops `cat` with SIGSTOP. Other commands log their arguments.
  const path = join(dir, "incus-hang");
  writeFileSync(
    path,
    `#!/bin/sh
case "$*" in
  *" hang"*) exec sleep 60 ;;
esac
printf '%s\\n' "$*" >> '${log}'
`,
  );
  chmodSync(path, 0o755);
  const driver = new IncusDriver({ project: "p", incus: path });
  writeFileSync(log, "");
  const started = Date.now();
  const error = await driver
    .exec("husk-1", ["hang"], {
      user: "husk",
      // About as large as the biggest env file: 100 values of 64 KiB, escaped.
      stdin: "x".repeat(13 * 1024 * 1024),
      timeoutMs: 500,
    })
    .catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("timeout");
  expect(Date.now() - started).toBeLessThan(5000);
  // The driver is not stuck: the next command, such as the remove, runs.
  const remove = await driver.exec("husk-1", ["rm", "-f", "--", "/x"], {
    user: "root",
    timeoutMs: 500,
  });
  expect(remove.exitCode).toBe(0);
  expect(readFileSync(log, "utf8")).toContain("-- rm -f -- /x");
}, 15_000);
