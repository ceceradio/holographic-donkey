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
  *"/instances/tpl-project-1"*) echo '{"name":"tpl-project-1","config":{}}' ;;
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

/**
 * A stub incus with a base VM `base` and the given template instances.
 * Other instance queries fail as not found, as incus does.
 */
function templateStub(
  name: string,
  instances: { name: string; config: Record<string, string> }[],
): string {
  const path = join(dir, `incus-${name}`);
  const cases = instances
    .map(
      (i) => `  *"/1.0/instances/${i.name}?"*) echo '${JSON.stringify(i)}' ;;`,
    )
    .join("\n");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
${cases}
  *"/1.0/instances?recursion=1"*) echo '${JSON.stringify(instances)}' ;;
  "query -- /1.0/instances/"*) echo 'Error: Instance not found' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const size = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
const base = { name: "base", config: { "volatile.uuid": "uuid-new" } };

test("a spawn from a template of an older base VM fails with no-template and deletes it", async () => {
  const incus = templateStub("stale", [
    base,
    { name: "tpl-old", config: { "user.hd.base-uuid": "uuid-old" } },
    { name: "tpl-new", config: { "user.hd.base-uuid": "uuid-new" } },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  const error = await driver.spawn("husk-1", "tpl-old", size).catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("no-template");
  const lines = readFileSync(log, "utf8").split("\n");
  expect(lines.some((l) => l.includes(" copy "))).toBe(false);
  expect(lines).toContain("--project p delete -f -- tpl-old");

  // A template of the current base VM is copied.
  writeFileSync(log, "");
  await driver.spawn("husk-1", "tpl-new", size);
  expect(readFileSync(log, "utf8")).toContain(`-- tpl-new ${vmName("husk-1")}`);
});

test("a spawn from a template that does not exist fails with no-template", async () => {
  const incus = templateStub("missing", [base]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  const error = await driver.spawn("husk-1", "tpl-gone", size).catch((e) => e);
  expect(error).toBeInstanceOf(JobFailure);
  expect(error.code).toBe("no-template");
  expect(readFileSync(log, "utf8")).not.toContain(" copy ");
});

test("a saved template gets 256 MiB, 1 CPU, its project, and the base VM's UUID", async () => {
  const incus = templateStub("save", [
    base,
    { name: "tpl-a", config: { "user.hd.template-project": "project-1" } },
    { name: "tpl-b", config: { "user.hd.template-project": "project-2" } },
    {
      name: "husk-x",
      config: {
        "user.hd.template-project": "project-1",
        "user.hd.husk-id": "x",
      },
    },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  expect(await driver.startBuild("build:1", size)).toBe("uuid-new");
  await driver.saveTemplate("build:1", "tpl-c", {
    projectId: "project-1",
    baseUuid: "uuid-new",
  });
  const name = vmName("build:1");
  const lines = readFileSync(log, "utf8").split("\n");
  expect(lines.find((l) => l.includes(" copy "))).toEndWith(`-- base ${name}`);
  expect(lines).toContain(`--project p move -- ${name} tpl-c`);
  expect(lines).toContain(
    `--project p config set -- ${name} limits.cpu=1 limits.memory=256MiB user.hd.template-project=project-1 user.hd.base-uuid=uuid-new`,
  );
  // A husk copied from a template is not one of the project's templates.
  expect(await driver.projectTemplates("project-1")).toEqual(["tpl-a"]);
});

test("a template delete waits for a copy that runs", async () => {
  const incus = templateStub("wait", [
    base,
    { name: "tpl-a", config: { "user.hd.base-uuid": "uuid-new" } },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  const spawned = driver.spawn("husk-1", "tpl-a", size);
  const deleted = driver.deleteTemplate("tpl-a");
  // A spawn that starts during the delete does not copy it.
  const late = await driver.spawn("husk-2", "tpl-a", size).catch((e) => e);
  expect(late.code).toBe("no-template");
  await Promise.all([spawned, deleted]);
  const lines = readFileSync(log, "utf8").split("\n");
  const copy = lines.findIndex((l) => l.includes(" copy "));
  const del = lines.indexOf("--project p delete -f -- tpl-a");
  expect(copy).toBeGreaterThanOrEqual(0);
  expect(del).toBeGreaterThan(copy);
  expect(lines.filter((l) => l.includes(" copy ")).length).toBe(1);
});

test("removeBuilds deletes only the VMs with a build ID", async () => {
  const incus = templateStub("builds", [
    base,
    { name: "husk-build-1", config: { "user.hd.build-id": "build-1" } },
    { name: "husk-a", config: { "user.hd.husk-id": "a" } },
    { name: "tpl-a", config: { "user.hd.template-project": "project-1" } },
  ]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  await driver.removeBuilds();
  const deletes = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes(" delete "));
  expect(deletes).toEqual(["--project p delete -f -- husk-build-1"]);
});

test("a save whose config step fails leaves the build ID, so the VM is no current template", async () => {
  const name = vmName("build:1");
  // incus fails `config set`; the VM keeps its build ID under its own name.
  const path = join(dir, "incus-save-fails");
  const vm = { name, config: { "user.hd.build-id": "build:1" } };
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *" config set "*) echo 'Error: config failed' >&2; exit 1 ;;
  *"/1.0/instances/base?"*) echo '${JSON.stringify(base)}' ;;
  *"/1.0/instances/${name}?"*) echo '${JSON.stringify(vm)}' ;;
  *"/1.0/instances?recursion=1"*) echo '${JSON.stringify([base, vm])}' ;;
  "query -- /1.0/instances/"*) echo 'Error: Instance not found' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path, 0o755);
  const driver = new IncusDriver({ project: "p", incus: path, base: "base" });
  writeFileSync(log, "");
  const error = await driver
    .saveTemplate("build:1", "tpl-c", {
      projectId: "project-1",
      baseUuid: "uuid-new",
    })
    .catch((e) => e);
  expect(error.message).toContain("config failed");
  const lines = readFileSync(log, "utf8").split("\n");
  // The VM was not renamed and keeps its build ID.
  expect(lines.some((l) => l.includes(" move "))).toBe(false);
  expect(lines.some((l) => l.includes(" unset "))).toBe(false);
  // A VM that still has a build ID is never a current template, and the
  // next build deletes it.
  expect(await driver.templateState(name)).toBe("stale");
  expect(await driver.templateState("tpl-c")).toBe("missing");
  writeFileSync(log, "");
  await driver.removeBuilds();
  expect(readFileSync(log, "utf8")).toContain(`delete -f -- ${name}`);
});

test("a save sets the template keys before the move and drops the build ID last", async () => {
  const incus = templateStub("order", [base]);
  const driver = new IncusDriver({ project: "p", incus, base: "base" });
  writeFileSync(log, "");
  await driver.saveTemplate("build:1", "tpl-c", {
    projectId: "project-1",
    baseUuid: "uuid-new",
  });
  const steps = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" ").slice(2, 4).join(" "));
  expect(steps).toEqual(["stop --", "config set", "move --", "config unset"]);
});

test("a wake becomes no-capacity only when Incus refuses the size for the project quota", async () => {
  const name = vmName("husk-1");
  const errors: [string, string | undefined][] = [
    [
      'Failed checking if instance update allowed: Reached maximum aggregate value "24GiB" for "limits.memory" in project "p"',
      "no-capacity",
    ],
    [
      'Failed checking if instance update allowed: Failed getting usage of project entities: Failed parsing "limits.memory" for instance "x" in project "p"',
      undefined,
    ],
  ];
  for (const [message, code] of errors) {
    const path = join(dir, "incus-wake");
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *"/1.0/instances/${name}"*) echo '{"name":"${name}","status":"Stopped","config":{"user.hd.size":"{\\"cpu\\":\\"2\\",\\"memory\\":\\"2048MiB\\"}"}}' ;;
  *"config set"*) echo 'Error: ${message}' >&2; exit 1 ;;
esac
`,
    );
    chmodSync(path, 0o755);
    writeFileSync(log, "");
    const driver = new IncusDriver({ project: "p", incus: path });
    const error = await driver.wake("husk-1").catch((e) => e);
    expect(error.message).toContain(message);
    if (code) {
      expect(error).toBeInstanceOf(JobFailure);
      expect(error.code).toBe(code);
    } else {
      expect(error).not.toBeInstanceOf(JobFailure);
    }
    // The VM was not started, and the saved size stays.
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain(
      `config set -- ${name} limits.cpu=2 limits.memory=2048MiB`,
    );
    expect(calls.includes(" start ")).toBe(false);
    expect(calls.includes("config unset")).toBe(false);
  }
});
