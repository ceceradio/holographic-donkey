import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTransportPair,
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  ENV_FILE_HEADER,
  type EnvAnswer,
  type EnvEntry,
  FakeControlPlane,
  type Frame,
  formatEnvFile,
  HUSK_ENV_PATH,
  type HuskState,
  type Job,
  type JobResult,
  STREAM_INITIAL_WINDOW,
  type TokenRequest,
  type TokenResponse,
  type Transport,
} from "@holographic-donkey/protocol";
import { HostAgent, NOT_SUPPORTED_REASON } from "./agent.ts";
import { keepConnected } from "./connection.ts";
import { JobFailure, spawnProcess } from "./driver.ts";
import { FakeDriver, FakeProcess } from "./fake-driver.ts";
import { cloneRepo, HUSK_FILES, REPO_DIR } from "./husk-files.ts";
import { JobStore } from "./job-store.ts";
import { backupFile, RESUME_LOG, RESUME_WAIT_SECONDS } from "./lifecycle.ts";
import { CHECKED_FILES, type TemplateState, templateName } from "./template.ts";

const HUSK_DIR = join(import.meta.dir, "../../../husk");

/** Lets every queued frame and job step run. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const project = {
  id: "project-1",
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator" as const,
};
const spawn: Job = {
  kind: "spawn",
  huskId: "husk-1",
  project,
  template: "template-project-1",
  size: project.huskSize,
  gpus: 0,
};

/** Grants GitHub tokens only for the project's repo, as the control plane does. */
function projectTokens(request: TokenRequest): TokenResponse["response"] {
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  if (request.request.kind === "turn") {
    return {
      ok: true,
      kind: "turn",
      token: `hdt_${"a".repeat(43)}`,
      expiresAt,
    };
  }
  if (request.request.repo !== project.repo) {
    return {
      ok: false,
      error: { code: "repo-not-allowed", message: "not this project's repo" },
    };
  }
  return {
    ok: true,
    kind: "github",
    token: `ghs_for_${request.huskId}`,
    expiresAt,
    identity: { kind: "creator", login: "cece" },
  };
}

/**
 * Connects the host agent to the control plane through a middle link that
 * checks every frame in both directions with the protocol's validators. The
 * link can hold back `stream.credit` messages, to test the credit window.
 */
function link(cp: FakeControlPlane) {
  const [hostEnd, toHost] = createTransportPair();
  const [toCp, cpEnd] = createTransportPair();
  cp.accept(cpEnd);
  const invalid: string[] = [];
  const held: Frame[] = [];
  const state = {
    holdCredit: false,
    dropAcks: false,
    framesFromHost: [] as Frame[],
  };
  const check = (frame: Frame, decode: (text: string) => unknown) => {
    try {
      if (typeof frame === "string") decode(frame);
      else decodeStreamFrame(frame);
    } catch (error) {
      invalid.push(String(error));
    }
  };
  toHost.onFrame = (frame) => {
    check(frame, decodeHostMessage);
    state.framesFromHost.push(frame);
    if (!toCp.closed) toCp.send(frame);
  };
  toCp.onFrame = (frame) => {
    check(frame, decodeControlPlaneMessage);
    if (
      state.dropAcks &&
      typeof frame === "string" &&
      frame.includes('"job.ack"')
    ) {
      return;
    }
    if (
      state.holdCredit &&
      typeof frame === "string" &&
      frame.includes('"stream.credit"')
    ) {
      held.push(frame);
      return;
    }
    if (!toHost.closed) toHost.send(frame);
  };
  toHost.onClose = () => toCp.close();
  toCp.onClose = () => toHost.close();
  return {
    hostEnd,
    invalid,
    state,
    drop: () => toHost.close(),
    releaseCredit: () => {
      state.holdCredit = false;
      for (const frame of held.splice(0)) toHost.send(frame);
    },
  };
}

const agents: HostAgent[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const agent of agents.splice(0)) agent.stop();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function setup(
  options: {
    driver?: FakeDriver;
    store?: JobStore;
    cp?: FakeControlPlane;
    log?: (message: string) => void;
  } = {},
) {
  const driver = options.driver ?? new FakeDriver();
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver,
    store: options.store,
    log: options.log ?? (() => {}),
  });
  agents.push(agent);
  await agent.init();
  const cp = options.cp ?? new FakeControlPlane({ tokens: projectTokens });
  const wire = link(cp);
  expect((await agent.connect(wire.hostEnd)).type).toBe("register.accepted");
  await settle();
  return { driver, agent, cp, wire };
}

test("a husk goes through spawn, exec, pause, wake, and delete", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) => ({
      exitCode: 0,
      stdout: `${command.join(" ")}\n`,
      stderr: "",
    }),
  });
  const { cp, wire } = await setup({ driver });
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(32768);

  expect(await cp.sendJob("chocolate", spawn)).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  // The clone used a token the control plane gave for this husk's repo.
  const clone = driver.execs.find((e) => e.command.includes(REPO_DIR));
  expect(clone?.command).toContain(project.repo);
  // It reaches the clone on stdin, never in the command's arguments.
  expect(clone?.options.stdin).toBe(
    `${btoa("x-access-token:ghs_for_husk-1")}\n`,
  );
  expect(JSON.stringify(clone?.command)).not.toContain("ghs_for_husk-1");
  // The token relay runs in the new husk.
  expect(
    driver.processes.some((p) =>
      (p as FakeProcess).command.includes(HUSK_FILES.relayBridge),
    ),
  ).toBe(true);

  const exec = await cp.sendJob("chocolate", {
    kind: "exec",
    huskId: "husk-1",
    command: ["echo", "hi"],
  });
  expect(exec).toEqual({
    ok: true,
    output: {
      kind: "exec",
      huskId: "husk-1",
      exitCode: 0,
      stdout: "echo hi\n",
      stderr: "",
    },
  });
  expect(driver.execs.at(-1)?.options).toMatchObject({
    user: "husk",
    cwd: REPO_DIR,
  });

  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  // A paused husk still holds its memory.
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(32768 - 2048);
  const execPaused = await cp.sendJob("chocolate", {
    kind: "exec",
    huskId: "husk-1",
    command: ["true"],
  });
  expect(execPaused.ok ? undefined : execPaused.error.code).toBe(
    "invalid-state",
  );

  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  await settle();
  expect(cp.capacity.get("chocolate")?.memoryMiB.free).toBe(32768);
  expect(cp.stateReports.map((r) => r.state)).toEqual([
    "creating",
    "running",
    "paused",
    "running",
    "deleted",
  ]);
  const missing = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(missing.ok ? undefined : missing.error.code).toBe("husk-not-found");
  expect(wire.invalid).toEqual([]);
});

/**
 * A fake host whose husks have a real git repo and home on this machine.
 * The backup script, the backup reads, and `.agents/resume` run here; the
 * other steps only pass. The "clone" clones a local origin repo.
 */
function localHusks() {
  const root = mkdtempSync(join(tmpdir(), "husks-"));
  tempDirs.push(root);
  const origin = join(root, "origin.git");
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(root, "init", "-q", "-b", "main", "--bare", origin);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README"), "base\n");
  git(seed, "add", "README");
  git(seed, "commit", "-qm", "base");
  git(seed, "push", "-q", origin, "main");
  const repo = (huskId: string) => join(root, huskId, "repo");
  const home = (huskId: string) => join(root, huskId, "home");
  const map = (huskId: string, arg: string) =>
    arg === REPO_DIR
      ? repo(huskId)
      : arg === "/home/husk"
        ? home(huskId)
        : arg === RESUME_LOG
          ? join(home(huskId), "resume.log")
          : arg;
  const runs: { huskId: string; command: string[] }[] = [];
  // A git that plays a private repo: a fetch without the clone's auth
  // header fails. It logs each fetch's header and arguments.
  const bin = join(root, "bin");
  const fetches = join(root, "fetches.log");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ "$1" = fetch ]; then
  printf '%s|%s\\n' "\${GIT_CONFIG_VALUE_1:-}" "$*" >> '${fetches}'
  case "\${GIT_CONFIG_VALUE_1:-}" in
    "Authorization: Basic "?*) ;;
    *) echo "fatal: Authentication failed" >&2; exit 128 ;;
  esac
fi
exec '${Bun.which("git")}' "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const driver = new FakeDriver({
    exec: async (huskId, command, options) => {
      const local =
        (command[0] === "node" && command.includes("--input-type=module")) ||
        (command[0] === "bash" && command.includes(RESUME_LOG)) ||
        (command[0] === "rm" && command.some((a) => a.includes("hd-backup-")));
      if (command[0] === "bash" && command.includes(project.repo)) {
        // A new VM starts empty.
        rmSync(join(root, huskId), { recursive: true, force: true });
        mkdirSync(home(huskId), { recursive: true });
        // A template's clone has only the base branch.
        git(
          root,
          "clone",
          "-q",
          "--no-local",
          "--single-branch",
          "-b",
          "main",
          origin,
          repo(huskId),
        );
      }
      if (!local) return { exitCode: 0, stdout: "", stderr: "" };
      runs.push({ huskId, command });
      const child = Bun.spawn(
        command.map((arg) => map(huskId, arg)),
        {
          cwd: options.cwd ? map(huskId, options.cwd) : root,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
          stdin: Buffer.from(options.stdin ?? ""),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    open: (huskId, command) =>
      command[0] === "head"
        ? spawnProcess(command)
        : new FakeProcess(huskId, command),
  });
  return {
    root,
    repo,
    home,
    git,
    driver,
    runs,
    fetches,
    backupDir: join(root, "backups"),
  };
}

async function setupLocal(options: { backupLimitBytes?: number } = {}) {
  const host = localHusks();
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver: host.driver,
    backupDir: host.backupDir,
    backupLimitBytes: options.backupLimitBytes,
    log: () => {},
  });
  agents.push(agent);
  await agent.init();
  const cp = new FakeControlPlane({ tokens: projectTokens });
  const wire = link(cp);
  expect((await agent.connect(wire.hostEnd)).type).toBe("register.accepted");
  await settle();
  return { ...host, agent, cp, wire };
}

/** Leaves the five kinds of work that a backup keeps in husk-1. */
function makeWork(host: ReturnType<typeof localHusks>) {
  const repo = host.repo("husk-1");
  host.git(repo, "checkout", "-qb", "feature");
  writeFileSync(join(repo, "feature.txt"), "unpushed\n");
  host.git(repo, "add", "feature.txt");
  host.git(repo, "commit", "-qm", "unpushed");
  writeFileSync(join(repo, "README"), "base\nchanged\n");
  writeFileSync(join(repo, "untracked.txt"), "untracked\n");
  mkdirSync(join(repo, ".amp/in/orb-backup"), { recursive: true });
  writeFileSync(join(repo, ".amp/in/orb-backup/kept.txt"), "orb\n");
  const session = join(host.home("husk-1"), ".claude/projects/-workspace-repo");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "session.jsonl"), '{"turn":1}\n');
}

test("stop backs up and shrinks a husk, and a spawn with restoreFrom restores all of its work", async () => {
  const host = await setupLocal();
  const { cp, driver, wire } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  // A symlink out of the repo is kept only as a link, and one in
  // orb-backup is not backed up, so nothing outside is read or written.
  symlinkSync("/etc", join(host.repo("husk-1"), "escape"));
  symlinkSync(
    "/etc/passwd",
    join(host.repo("husk-1"), ".amp/in/orb-backup/passwd"),
  );

  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  // A paused husk is resumed for the backup.
  const stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual([]);
  const file = backupFile(host.backupDir, "husk-1");
  expect(stopped.output.backup?.bytes).toBe(statSync(file).size);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file).includes("root:x:0:0")).toBe(false);
  expect(driver.husks.get("husk-1")).toMatchObject({
    state: "stopped",
    shrunk: true,
  });
  // The relay stopped with the VM.
  expect(
    driver.processes.every((p) => (p as FakeProcess).killed !== false),
  ).toBe(true);

  // A stop of a stopped husk only makes sure of the shrink.
  const again = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  expect(again).toEqual({
    ok: true,
    output: { kind: "stop", huskId: "husk-1", backup: null },
  });
  expect(driver.calls.get("stop:husk-1")).toBe(2);

  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(statSync(file).isFile()).toBe(true);

  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const repo = host.repo("husk-2");
  expect(host.git(repo, "branch", "--show-current")).toBe("feature");
  expect(host.git(repo, "log", "-1", "--format=%s")).toBe("unpushed");
  expect(readFileSync(join(repo, "README"), "utf8")).toBe("base\nchanged\n");
  expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("untracked\n");
  expect(readFileSync(join(repo, ".amp/in/orb-backup/kept.txt"), "utf8")).toBe(
    "orb\n",
  );
  expect(existsSync(join(repo, ".amp/in/orb-backup/passwd"))).toBe(false);
  expect(readlinkSync(join(repo, "escape"))).toBe("/etc");
  expect(
    readFileSync(
      join(
        host.home("husk-2"),
        ".claude/projects/-workspace-repo/session.jsonl",
      ),
      "utf8",
    ),
  ).toBe('{"turn":1}\n');
  // The restore deletes the backup.
  expect(existsSync(file)).toBe(false);
  // Every step in the husk ran as husk.
  expect(
    driver.execs
      .filter((e) => host.runs.some((r) => r.command === e.command))
      .every((e) => e.options.user === "husk"),
  ).toBe(true);

  // Without a backup, a restoreFrom spawn still succeeds.
  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-3",
      restoreFrom: "husk-9",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-3", restored: false },
  });
  expect(wire.invalid).toEqual([]);
});

test("a backup over the limit drops untracked files, then orb-backup, and keeps git and the session", async () => {
  const host = await setupLocal({ backupLimitBytes: 64 * 1024 });
  const { cp } = host;
  await cp.sendJob("chocolate", spawn);
  makeWork(host);
  const big = Buffer.from(crypto.getRandomValues(new Uint8Array(70 * 1024)));
  writeFileSync(join(host.repo("husk-1"), "big-untracked.bin"), big);
  let stopped = await cp.sendJob("chocolate", {
    kind: "stop",
    huskId: "husk-1",
  });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual(["untracked"]);
  expect(stopped.output.backup?.bytes).toBeLessThanOrEqual(64 * 1024);

  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  writeFileSync(join(host.repo("husk-1"), ".amp/in/orb-backup/big.bin"), big);
  stopped = await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  if (!stopped.ok || stopped.output.kind !== "stop")
    throw new Error("stop failed");
  expect(stopped.output.backup?.dropped).toEqual(["untracked", "orb-backup"]);

  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  await cp.sendJob("chocolate", {
    ...spawn,
    huskId: "husk-2",
    restoreFrom: "husk-1",
  });
  const repo = host.repo("husk-2");
  expect(host.git(repo, "log", "-1", "--format=%s")).toBe("unpushed");
  expect(readFileSync(join(repo, "README"), "utf8")).toBe("base\nchanged\n");
  expect(existsSync(join(repo, "untracked.txt"))).toBe(false);
  expect(existsSync(join(repo, ".amp/in/orb-backup"))).toBe(false);
  expect(
    existsSync(
      join(
        host.home("husk-2"),
        ".claude/projects/-workspace-repo/session.jsonl",
      ),
    ),
  ).toBe(true);
});

test("a restore fetches a pushed branch that the template clone lacks, with the clone token and no relay", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  await cp.sendJob("chocolate", spawn);
  const repo1 = host.repo("husk-1");
  host.git(repo1, "checkout", "-qb", "feature");
  writeFileSync(join(repo1, "pushed.txt"), "pushed\n");
  host.git(repo1, "add", "pushed.txt");
  host.git(repo1, "commit", "-qm", "pushed");
  host.git(repo1, "push", "-q", "origin", "feature");
  // As after a push from a husk, origin/feature now names the commit, so
  // the bundle leaves it out and needs it as a prerequisite.
  host.git(
    repo1,
    "fetch",
    "-q",
    "origin",
    "feature:refs/remotes/origin/feature",
  );
  writeFileSync(join(repo1, "unpushed.txt"), "unpushed\n");
  host.git(repo1, "add", "unpushed.txt");
  host.git(repo1, "commit", "-qm", "unpushed");
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });

  const restoreExec = driver.execs.length;
  expect(
    await cp.sendJob("chocolate", {
      ...spawn,
      huskId: "husk-2",
      restoreFrom: "husk-1",
    }),
  ).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-2", restored: true },
  });
  const repo2 = host.repo("husk-2");
  expect(host.git(repo2, "log", "--format=%s", "-2")).toBe("unpushed\npushed");
  expect(host.git(repo2, "branch", "--show-current")).toBe("feature");
  // The fetch had the clone's token as a header, not in its arguments.
  expect(readFileSync(host.fetches, "utf8")).toBe(
    `Authorization: Basic ${btoa("x-access-token:ghs_for_husk-2")}|fetch --quiet origin +refs/heads/*:refs/remotes/origin/*\n`,
  );
  const restore = driver.execs
    .slice(restoreExec)
    .find((e) => e.command.includes("restore"));
  expect(JSON.stringify(restore?.command)).not.toContain("ghs_for_husk-2");
});

test("delete without keepBackup removes the backup, also for a husk that is gone", async () => {
  const host = await setupLocal();
  const { cp } = host;
  const file = backupFile(host.backupDir, "husk-1");
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  expect(existsSync(file)).toBe(true);
  await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" });
  expect(existsSync(file)).toBe(false);

  // A thread delete after a lifecycle delete removes the kept backup.
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(existsSync(file)).toBe(true);
  expect(
    await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" }),
  ).toEqual({
    ok: true,
    output: { kind: "delete", huskId: "husk-1" },
  });
  expect(existsSync(file)).toBe(false);
  // With keepBackup, a husk that does not exist fails.
  const missing = await cp.sendJob("chocolate", {
    kind: "delete",
    huskId: "husk-1",
    keepBackup: true,
  });
  expect(missing.ok ? undefined : missing.error.code).toBe("husk-not-found");
});

test("a wake that Incus refuses for its size fails with no-capacity and leaves the husk stopped", async () => {
  let refuse = false;
  const driver = new FakeDriver({
    // The husk has no repo, so the stop writes no backup.
    exec: (_husk, command) => ({
      exitCode: 0,
      stdout: command[0] === "node" ? '{"repo":false}\n' : "",
      stderr: "",
    }),
    before: (action) => {
      if (refuse && action === "wake") {
        throw new JobFailure("no-capacity", "the project has no room");
      }
    },
  });
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "stop", huskId: "husk-1" });
  refuse = true;
  const woken = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(woken.ok ? undefined : woken.error.code).toBe("no-capacity");
  expect(cp.stateReports.at(-1)?.state).toBe("stopped");
  expect(driver.husks.get("husk-1")).toMatchObject({
    state: "stopped",
    shrunk: true,
  });
  // The VM never ran, so no env file was removed.
  expect(driver.execs.some((e) => e.command[0] === "rm")).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test(".agents/resume runs as husk from the repo after the spawn steps and after a wake, and is not waited for", async () => {
  const host = await setupLocal();
  const { cp, driver } = host;
  // The resume script comes with the clone; add it as the clone runs.
  const resumeRuns = () =>
    driver.execs.filter(
      (e) => e.command[0] === "bash" && e.command.includes(RESUME_LOG),
    );
  await cp.sendJob("chocolate", spawn);
  const steps = driver.execs.map((e) =>
    e.command.includes(RESUME_LOG)
      ? "resume"
      : e.command.includes(HUSK_ENV_PATH)
        ? "env"
        : e.command.includes(project.repo)
          ? "clone"
          : "other",
  );
  expect(steps.filter((s) => s !== "other")).toEqual([
    "clone",
    "env",
    "resume",
  ]);
  expect(resumeRuns()[0]?.options).toMatchObject({
    user: "husk",
    cwd: REPO_DIR,
  });

  const repo = host.repo("husk-1");
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(
    join(repo, ".agents/resume"),
    "#!/bin/sh\necho resumed as $(id -un)\nsleep 60\n",
  );
  chmodSync(join(repo, ".agents/resume"), 0o755);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  const started = Date.now();
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  const took = Date.now() - started;
  expect(took).toBeGreaterThanOrEqual(RESUME_WAIT_SECONDS * 1000 - 500);
  expect(took).toBeLessThan(RESUME_WAIT_SECONDS * 1000 + 5000);
  expect(resumeRuns().length).toBe(2);
  expect(
    readFileSync(join(host.home("husk-1"), "resume.log"), "utf8"),
  ).toContain("resumed as");
  // Stop the sleep that runs on.
  Bun.spawnSync(["pkill", "-f", join(repo, ".agents/resume")]);
}, 30_000);

const build = (
  baseCommit: string,
): Extract<Job, { kind: "build-template" }> => ({
  kind: "build-template",
  project,
  baseCommit,
  secretsVersion: 0,
});
const COMMIT_A = "0123456789abcdef0123456789abcdef01234567";
const COMMIT_B = "fedcba9876543210fedcba9876543210fedcba98";
const sha256 = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/**
 * A fake host whose `sha256sum` sees the husk files as the host agent has
 * them. `changed` names a file that `.agents/setup` changes, and `setup` is
 * the output of the setup command.
 */
function buildDriver(
  options: {
    changed?: string;
    before?: FakeDriverBefore;
    setup?: { exitCode: number; stdout: string; stderr: string };
  } = {},
) {
  const setupRan = new Set<string>();
  return new FakeDriver({
    before: options.before,
    exec: (huskId, command) => {
      if (command[0] === "bash" && command[2]?.includes(".agents/setup")) {
        setupRan.add(huskId);
        if (options.setup) return options.setup;
      }
      if (command[0] !== "sha256sum") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      const stdout = CHECKED_FILES.map(([path, text]) => {
        const changed = setupRan.has(huskId) && path === options.changed;
        return `${sha256(changed ? `${text}# changed\n` : text)}  ${path}\n`;
      }).join("");
      return { exitCode: 0, stdout, stderr: "" };
    },
  });
}
type FakeDriverBefore = (
  action: string,
  huskId: string,
) => void | Promise<void>;

test("a build-template job builds a template with a read token for the build job's ID", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-build-"));
  tempDirs.push(dir);
  const storePath = join(dir, "jobs.json");
  const log: string[] = [];
  const driver = buildDriver();
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  const { wire } = await setup({
    driver,
    cp,
    store: new JobStore(storePath),
    log: (message) => log.push(message),
  });
  // Job IDs can contain `:`.
  const jobId = "build:project-1:1";
  const template = templateName(build(COMMIT_A));
  expect(template).toMatch(/^tpl-[0-9a-f]{8}-0123456789ab-s0$/);
  const built: JobResult = {
    ok: true,
    output: { kind: "build-template", template },
  };
  expect(await cp.sendJob("chocolate", build(COMMIT_A), jobId)).toEqual(built);
  // A retried job ID gets the stored result and builds nothing.
  expect(await cp.sendJob("chocolate", build(COMMIT_A), jobId)).toEqual(built);
  expect(driver.calls.get(`startBuild:build-${jobId}`)).toBe(1);

  expect(asked).toEqual([
    {
      type: "token.request",
      requestId: expect.any(String),
      huskId: jobId,
      request: { kind: "github", repo: project.repo, permission: "read" },
    },
  ]);
  expect(driver.templates.get(template)).toEqual({
    projectId: project.id,
    baseUuid: driver.baseUuid,
  });
  // The build VM is gone, and no husk was reported.
  expect(driver.husks.size).toBe(0);
  expect(cp.stateReports).toEqual([]);

  // Setup ran as root in the repo at the commit, and its file check ran.
  const commands = driver.execs.map((e) => e.command);
  expect(commands).toContainEqual([
    "git",
    "checkout",
    "--quiet",
    "--force",
    "-B",
    project.baseBranch,
    COMMIT_A,
  ]);
  const setupExec = driver.execs.find((e) =>
    e.command[2]?.includes(".agents/setup"),
  );
  expect(setupExec?.options).toMatchObject({ user: "root", cwd: REPO_DIR });

  // The token went to the clone on stdin only: not in any command, the
  // job store file, or the log.
  const token = `ghs_for_${jobId}`;
  const clone = driver.execs.find((e) => e.command[2]?.includes("git clone"));
  expect(atob(String(clone?.options.stdin ?? "").trim())).toBe(
    `x-access-token:${token}`,
  );
  expect(JSON.stringify(commands).includes(token)).toBe(false);
  expect(readFileSync(storePath, "utf8").includes(token)).toBe(false);
  expect(log.join("\n").includes(token)).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("a second build saves the new template, then deletes the older one", async () => {
  const order: string[] = [];
  const driver = buildDriver({
    before: (action, id) => {
      order.push(`${action}:${id}`);
    },
  });
  const { cp } = await setup({ driver });
  const first = templateName(build(COMMIT_A));
  const second = templateName(build(COMMIT_B));
  expect(first).not.toBe(second);
  // A rebuild at the same commit after a secret change gets a new name.
  expect(templateName({ ...build(COMMIT_A), secretsVersion: 1 })).not.toBe(
    first,
  );
  expect((await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok).toBe(true);
  // Another project's template stays.
  driver.templates.set("tpl-other", {
    projectId: "project-2",
    baseUuid: driver.baseUuid,
  });
  order.length = 0;
  expect(await cp.sendJob("chocolate", build(COMMIT_B), "b2")).toEqual({
    ok: true,
    output: { kind: "build-template", template: second },
  });
  expect(order).toEqual([
    "startBuild:build-b2",
    "saveTemplate:build-b2",
    `deleteTemplate:${first}`,
  ]);
  expect([...driver.templates.keys()].sort()).toEqual(
    [second, "tpl-other"].sort(),
  );
});

test("a setup that changes the runner unit fails the build, names the file, and saves no template", async () => {
  const unit = "/etc/systemd/system/agent-runner.service";
  const driver = buildDriver({ changed: unit });
  const { cp } = await setup({ driver });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result).toEqual({
    ok: false,
    error: {
      code: "internal",
      message: `.agents/setup changed ${unit}: it differs from the host agent's husk files`,
    },
  });
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
  expect(driver.husks.size).toBe(0);
});

test("two build-template jobs on one host run one after the other", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const started: string[] = [];
  const driver = buildDriver({
    before: async (action, id) => {
      if (action !== "startBuild") return;
      started.push(id);
      if (id === "build-b1") await held;
    },
  });
  const { cp } = await setup({ driver });
  const first = cp.sendJob("chocolate", build(COMMIT_A), "b1");
  const second = cp.sendJob(
    "chocolate",
    { ...build(COMMIT_B), project: { ...project, id: "project-2" } },
    "b2",
  );
  await settle();
  expect(started).toEqual(["build-b1"]);
  release();
  expect((await first).ok).toBe(true);
  expect((await second).ok).toBe(true);
  expect(started).toEqual(["build-b1", "build-b2"]);
});

test("a spawn during a build copies the first template, which is deleted only after the save", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const order: string[] = [];
  const first = templateName(build(COMMIT_A));
  const atSpawn: TemplateState[] = [];
  const driver: FakeDriver = buildDriver({
    before: async (action, id) => {
      order.push(`${action}:${id}`);
      if (action === "spawn") atSpawn.push(await driver.templateState(first));
      if (action === "saveTemplate" && id === "build-b2") await held;
    },
  });
  const { cp } = await setup({ driver });
  expect((await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok).toBe(true);
  order.length = 0;
  const second = cp.sendJob("chocolate", build(COMMIT_B), "b2");
  for (let i = 0; i < 50 && !order.includes("saveTemplate:build-b2"); i++) {
    await settle();
  }
  expect(order).toContain("saveTemplate:build-b2");
  // The build waits in saveTemplate; a spawn from the first template runs.
  expect(await cp.sendJob("chocolate", { ...spawn, template: first })).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  expect(atSpawn).toEqual(["current"]);
  expect(driver.husks.get("husk-1")?.template).toBe(first);
  release();
  expect((await second).ok).toBe(true);
  expect(order.indexOf(`deleteTemplate:${first}`)).toBeGreaterThan(
    order.indexOf("spawn:husk-1"),
  );
  expect(driver.templates.has(first)).toBe(false);
});

test("a build whose template exists already for the current base VM builds nothing", async () => {
  const driver = buildDriver();
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  await setup({ driver, cp });
  const template = templateName(build(COMMIT_A));
  driver.templates.set(template, {
    projectId: project.id,
    baseUuid: driver.baseUuid,
  });
  expect(await cp.sendJob("chocolate", build(COMMIT_A), "b1")).toEqual({
    ok: true,
    output: { kind: "build-template", template },
  });
  expect(driver.calls.get("startBuild:build-b1")).toBeUndefined();
  expect(driver.calls.get(`deleteTemplate:${template}`)).toBeUndefined();
  expect(asked).toEqual([]);
});

test("a build deletes a template of the same name from an older base VM, then builds it again", async () => {
  const order: string[] = [];
  const driver = buildDriver({
    before: (action, id) => {
      order.push(`${action}:${id}`);
    },
  });
  const { cp } = await setup({ driver });
  {
    const template = templateName(build(COMMIT_A));
    driver.templates.set(template, {
      projectId: project.id,
      baseUuid: "base-uuid-old",
    });
    expect(await cp.sendJob("chocolate", build(COMMIT_A), "b1")).toEqual({
      ok: true,
      output: { kind: "build-template", template },
    });
    expect(order).toEqual([
      `deleteTemplate:${template}`,
      "startBuild:build-b1",
      "saveTemplate:build-b1",
    ]);
    expect(driver.templates.get(template)?.baseUuid).toBe(driver.baseUuid);
  }
});

test("a build deletes the build VMs that an earlier build left", async () => {
  let removeFails = true;
  const driver = buildDriver({
    before: (action, id) => {
      // The first build stops in saveTemplate, and its VM cannot be
      // deleted then, as after a host agent restart.
      if (action === "saveTemplate" && id === "build-b1") {
        throw new Error("the host agent stopped");
      }
      if (action === "remove" && id === "build-b1" && removeFails) {
        removeFails = false;
        throw new Error("cannot delete it now");
      }
    },
  });
  const { cp } = await setup({ driver });
  expect((await cp.sendJob("chocolate", build(COMMIT_A), "b1")).ok).toBe(false);
  expect(driver.husks.has("build-b1")).toBe(true);
  driver.husks.set("husk-9", {
    state: "running",
    template: "tpl-x",
    size: project.huskSize,
  });
  // The next build deletes the left build VM, and the husk stays.
  expect((await cp.sendJob("chocolate", build(COMMIT_B), "b2")).ok).toBe(true);
  expect(driver.husks.has("build-b1")).toBe(false);
  expect(driver.husks.has("husk-9")).toBe(true);
  expect(driver.calls.get("remove:build-b1")).toBe(2);
});

// Dummy values only. One has many lines, as a private key does.
const SETUP_SECRETS = [
  { name: "NPM_TOKEN", value: "npm-token-not-real-0123456789" },
  { name: "DEPLOY_KEY", value: "key-line-1-not-real\nkey-line-2-not-real" },
];

test("a build gives setup the project's secrets in a root 0600 file, never in arguments, and deletes the env files before the save", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-build-"));
  tempDirs.push(dir);
  const storePath = join(dir, "jobs.json");
  const order: string[] = [];
  const driver = buildDriver({
    before: (action, id) => {
      order.push(`${action}:${id}`);
    },
  });
  const asked: string[] = [];
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: (request) => {
      asked.push(request.huskId);
      return { ok: true, entries: SETUP_SECRETS };
    },
  });
  const log: string[] = [];
  const { wire } = await setup({
    driver,
    cp,
    store: new JobStore(storePath),
    log: (message) => log.push(message),
  });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result.ok).toBe(true);
  // One env.request, with the build job's ID.
  expect(asked).toEqual(["b1"]);

  const execs = driver.execs.filter((e) => e.huskId === "build-b1");
  const write = execs.findIndex((e) => e.command[2]?.includes("umask 077"));
  const run = execs.findIndex((e) => e.command[2]?.includes(".agents/setup"));
  const remove = execs.findIndex((e) => e.command[0] === "rm");
  // The file gets the formatEnvFile() text on stdin, as root, and setup
  // reads it after the write; the env files go after setup.
  expect(execs[write]?.options).toMatchObject({
    user: "root",
    stdin: formatEnvFile(SETUP_SECRETS),
  });
  expect(execs[write]?.command.at(-1)).toBe(
    "/run/holographic-donkey/setup.env",
  );
  expect(execs[write]?.command[2]).toContain("umask 077");
  expect(execs[run]?.command.at(-1)).toBe("/run/holographic-donkey/setup.env");
  expect(execs[run]?.options.env).toEqual({ HOME: "/home/husk" });
  expect(execs[remove]?.command).toEqual([
    "rm",
    "-rf",
    "--",
    "/run/holographic-donkey/setup.env",
    HUSK_ENV_PATH,
  ]);
  expect(execs[remove]?.options.user).toBe("root");
  expect(write).toBeLessThan(run);
  expect(run).toBeLessThan(remove);
  // The delete is the last command before the save.
  expect(remove).toBe(execs.length - 1);
  expect(order).toEqual(["startBuild:build-b1", "saveTemplate:build-b1"]);

  // No value in a command, an exec env, the job store, the log, or a frame.
  const outside = JSON.stringify([
    driver.execs.map((e) => [e.command, e.options.env, e.options.cwd]),
    readFileSync(storePath, "utf8"),
    log,
    wire.state.framesFromHost.filter((f) => typeof f === "string"),
  ]);
  for (const { value } of SETUP_SECRETS) {
    for (const part of [value, ...value.split("\n")]) {
      expect(outside.includes(part)).toBe(false);
    }
  }
  expect(wire.invalid).toEqual([]);
});

test("setup output that prints a secret reaches the log and the job result only masked", async () => {
  const [token, key] = SETUP_SECRETS as [EnvEntry, EnvEntry];
  // The token ends 20 characters into the last 2000, so a cut after the
  // mask would leave its end. The key is printed one line at a time.
  const stdout = `token is ${token.value}${"o".repeat(1980)}\n`;
  const stderr = `line 2: ${key.value.split("\n")[1]}\nfull: ${key.value}\n`;
  const log: string[] = [];
  const driver = buildDriver({ setup: { exitCode: 3, stdout, stderr } });
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({ ok: true, entries: SETUP_SECRETS }),
  });
  const { cp: control } = await setup({
    driver,
    cp,
    log: (message) => log.push(message),
  });
  const result = await control.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.message).toBe(
    ".agents/setup failed with exit code 3: line 2: [secret DEPLOY_KEY]\nfull: [secret DEPLOY_KEY]",
  );
  const text = log.join("\n");
  expect(text).toContain("[secret NPM_TOKEN]");
  for (const part of [token.value.slice(-12), ...key.value.split("\n")]) {
    expect(text.includes(part)).toBe(false);
    expect(result.error.message.includes(part)).toBe(false);
  }
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
});

test("a value with \\r\\n line ends reaches the log and the job result only masked", async () => {
  const value = "crlf-line-1-not-real\r\ncrlf-line-2-not-real";
  // Setup prints each line without its `\r`.
  const stdout = "first: crlf-line-1-not-real\n";
  const stderr = "second: crlf-line-2-not-real\n";
  const log: string[] = [];
  const driver = buildDriver({ setup: { exitCode: 1, stdout, stderr } });
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({ ok: true, entries: [{ name: "CRLF_KEY", value }] }),
  });
  await setup({ driver, cp, log: (message) => log.push(message) });
  const result = await cp.sendJob("chocolate", build(COMMIT_A), "b1");
  expect(result.ok).toBe(false);
  if (result.ok) return;
  const text = log.join("\n");
  expect(text).toContain("first: [secret CRLF_KEY]");
  expect(result.error.message).toContain("second: [secret CRLF_KEY]");
  for (const part of ["crlf-line-1-not-real", "crlf-line-2-not-real"]) {
    expect(text.includes(part)).toBe(false);
    expect(result.error.message.includes(part)).toBe(false);
  }
});

test("a build whose env.request fails fails, names the step, and runs no setup", async () => {
  const driver = buildDriver();
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: false,
      error: { code: "husk-not-found", message: "no running build b1" },
    }),
  });
  await setup({ driver, cp });
  expect(await cp.sendJob("chocolate", build(COMMIT_A), "b1")).toEqual({
    ok: false,
    error: {
      code: "internal",
      message:
        "getting the project's secrets for .agents/setup failed: cannot get the husk's secrets: no running build b1",
    },
  });
  expect(
    driver.execs.some((e) => e.command[2]?.includes(".agents/setup")),
  ).toBe(false);
  expect(driver.templates.size).toBe(0);
  expect(driver.calls.get("remove:build-b1")).toBe(1);
});

test("a failed spawn reports the husk as failed with a reason", async () => {
  const driver = new FakeDriver({
    exec: (_husk, command) =>
      command.includes(REPO_DIR)
        ? { exitCode: 128, stdout: "", stderr: "repository not found" }
        : { exitCode: 0, stdout: "", stderr: "" },
  });
  const { cp, wire } = await setup({ driver });
  const result = await cp.sendJob("chocolate", spawn);
  expect(result.ok).toBe(false);
  const failed = cp.stateReports.at(-1);
  expect(failed?.state).toBe("failed");
  expect(failed?.reason).toContain("repository not found");
  expect(wire.invalid).toEqual([]);
});

test("a base branch that looks like a git option fails the spawn before any clone", async () => {
  const driver = new FakeDriver();
  const { cp, wire } = await setup({ driver });
  const result = await cp.sendJob("chocolate", {
    ...spawn,
    project: { ...project, baseBranch: "--upload-pack=x" },
  });
  expect(result.ok).toBe(false);
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(driver.execs.some((e) => e.command.includes(REPO_DIR))).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("the clone script puts -- before the repo and ref in git clone and git fetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clone-"));
  tempDirs.push(dir);
  // A stub git that logs its arguments, one call per line.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "git.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\n`);
  chmodSync(join(bin, "git"), 0o755);
  const repoDir = join(dir, "repo");
  // Run the clone script on this machine, in a scratch directory.
  const driver = new FakeDriver({
    exec: async (_husk, command, options) => {
      const argv = command.map((arg) => (arg === REPO_DIR ? repoDir : arg));
      const child = Bun.spawn(argv, {
        stdin: Buffer.from(options.stdin ?? ""),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
  });
  const target = { repo: project.repo, baseBranch: "main" };

  await cloneRepo(driver, "husk-1", target, "ghs_x");
  expect(readFileSync(log, "utf8").trim()).toBe(
    `clone --quiet --branch=main -- https://github.com/${project.repo}.git ${repoDir}`,
  );

  // A template already has a clone, so the script fetches instead.
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  writeFileSync(log, "");
  await cloneRepo(driver, "husk-1", target, "ghs_x");
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
    "fetch --quiet -- origin main",
    "checkout --quiet --force -B main FETCH_HEAD --",
  ]);
});

test("spawn and wake write the husk's secrets to its env file, and no value leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "env-"));
  tempDirs.push(dir);
  const envPath = join(dir, ".env");
  // Values a shell or systemd could misread, and one that the file format escapes.
  const first = [
    { name: "PROBE_TOKEN", value: 'secret-not-real-1 $HOME `id` \\ "q"' },
    { name: "PROBE_KEY", value: "line1\nline2 'single'" },
    // The control plane never sends a reserved name; the host agent skips it too.
    { name: "ANTHROPIC_BASE_URL", value: "http://secret-not-real-proxy" },
  ];
  let entries = first;
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: (request): EnvAnswer =>
      request.huskId === "husk-1"
        ? { ok: true, entries }
        : { ok: false, error: { code: "husk-not-found", message: "no husk" } },
  });
  // Run the env file script on this machine, with the env file in a scratch
  // directory; the other commands only succeed.
  const order: string[] = [];
  const driver = new FakeDriver({
    exec: async (_husk, command, options) => {
      if (!command.includes(HUSK_ENV_PATH)) {
        if (command.includes(REPO_DIR)) order.push("clone");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      order.push("env");
      const child = Bun.spawn(
        command.map((arg) => (arg === HUSK_ENV_PATH ? envPath : arg)),
        {
          stdin: Buffer.from(options.stdin ?? ""),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    open: (huskId, command) => {
      if (command.includes(HUSK_FILES.relayBridge)) order.push("relay");
      return new FakeProcess(huskId, command);
    },
  });
  const storePath = join(dir, "jobs.json");
  const log: string[] = [];
  const { wire } = await setup({
    driver,
    cp,
    store: new JobStore(storePath),
    log: (message) => log.push(message),
  });

  expect((await cp.sendJob("chocolate", spawn)).ok).toBe(true);
  // After the clone and before the relay starts.
  expect(order).toEqual(["clone", "env", "relay"]);
  const write = driver.execs.find((e) => e.command.includes(HUSK_ENV_PATH));
  expect(write?.options.user).toBe("husk");
  // The values reach the husk on stdin only.
  expect(JSON.stringify(write?.command)).not.toContain("secret-not-real");
  const expected = formatEnvFile(first.slice(0, 2));
  expect(readFileSync(envPath, "utf8")).toBe(expected);
  expect(statSync(envPath).mode & 0o777).toBe(0o600);
  // The temporary file was renamed, so only the env file and the store are left.
  expect(
    Bun.spawnSync(["ls", "-A", dir]).stdout.toString().trim().split("\n"),
  ).toEqual([".env", "jobs.json"]);
  // bash reads each value back exactly.
  const read = Bun.spawnSync(
    [
      "bash",
      "-c",
      'set -a; . "$1"; set +a; printf "%s\\0" "$PROBE_TOKEN" "$PROBE_KEY"',
      "bash",
      envPath,
    ],
    { env: {} },
  );
  expect(read.stdout.toString().split("\0").slice(0, 2)).toEqual(
    first.slice(0, 2).map((e) => e.value),
  );

  // A removed secret leaves the husk at the next wake.
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  entries = [{ name: "PROBE_TOKEN", value: "secret-not-real-2" }];
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(readFileSync(envPath, "utf8")).toBe(
    `${ENV_FILE_HEADER}\nPROBE_TOKEN="secret-not-real-2"\n`,
  );
  // With no entries, the file has only its header.
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  entries = [];
  await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" });
  expect(readFileSync(envPath, "utf8")).toBe(`${ENV_FILE_HEADER}\n`);

  // No value is in a job result, a frame from the host other than through
  // the husk, the job store file, or the log.
  await settle();
  const sent = [
    JSON.stringify(cp.results),
    JSON.stringify(cp.stateReports),
    ...wire.state.framesFromHost.map(String),
    readFileSync(storePath, "utf8"),
    ...log,
  ].join("\n");
  expect(sent).not.toContain("secret-not-real");
  expect(log.join("\n")).toContain("ANTHROPIC_BASE_URL");
  expect(wire.invalid).toEqual([]);
});

test("a wake whose env.request fails leaves the husk paused, with a reason and no value", async () => {
  let answer: EnvAnswer = {
    ok: true,
    entries: [{ name: "PROBE_TOKEN", value: "secret-not-real" }],
  };
  const cp = new FakeControlPlane({ tokens: projectTokens, env: () => answer });
  const { driver, wire } = await setup({ cp });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  await settle();
  const reports = cp.stateReports.length;

  answer = {
    ok: false,
    error: { code: "unavailable", message: "the database is down" },
  };
  const result = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.message).toContain("the database is down");
  expect(result.error.message).not.toContain("secret-not-real");
  // The VM never started, and its state did not change.
  expect(driver.calls.get("wake:husk-1")).toBeUndefined();
  expect(driver.husks.get("husk-1")?.state).toBe("paused");
  await settle();
  expect(cp.stateReports.length).toBe(reports);

  // A later wake with an answer works.
  answer = { ok: true, entries: [] };
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(wire.invalid).toEqual([]);
});

test("a wake whose env file write fails removes the old file, or pauses or stops the VM", async () => {
  // What fails after the write fails, and what the host agent then does.
  const cases: { fail: string[]; state: HuskState; reason: string }[] = [
    { fail: [], state: "running", reason: "removed the old" },
    { fail: ["rm"], state: "paused", reason: "so paused the VM" },
    { fail: ["rm", "pause"], state: "stopped", reason: "so stopped the VM" },
    {
      fail: ["rm", "pause", "stop"],
      state: "running",
      reason: "can run with the old file",
    },
  ];
  for (const { fail, state, reason } of cases) {
    let failWrite = false;
    const driver = new FakeDriver({
      exec: (_husk, command) => {
        if (failWrite && command.includes(HUSK_ENV_PATH)) {
          if (command[0] !== "rm" || fail.includes("rm")) {
            return { exitCode: 1, stdout: "", stderr: "disk full" };
          }
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      before: (action) => {
        if (failWrite && fail.includes(action))
          throw new Error(`${action} broke`);
      },
    });
    const cp = new FakeControlPlane({
      tokens: projectTokens,
      env: () => ({
        ok: true,
        entries: [{ name: "PROBE_TOKEN", value: "secret-not-real" }],
      }),
    });
    const { wire } = await setup({ driver, cp });
    await cp.sendJob("chocolate", spawn);
    await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
    failWrite = true;
    const result = await cp.sendJob("chocolate", {
      kind: "wake",
      huskId: "husk-1",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain(HUSK_ENV_PATH);
    expect(result.error.message).not.toContain("secret-not-real");
    // The state reason says what happened to the old file and the VM.
    await settle();
    const report = cp.stateReports.at(-1);
    expect(report?.state).toBe("failed");
    expect(report?.reason).toContain(reason);
    // The old file is removed as root, after the failed write.
    const remove = driver.execs.find((e) => e.command[0] === "rm");
    expect(remove?.command).toEqual(["rm", "-f", "--", HUSK_ENV_PATH]);
    expect(remove?.options.user).toBe("root");
    expect(driver.husks.get("husk-1")?.state).toBe(state);
    expect(wire.invalid).toEqual([]);
    for (const agent of agents.splice(0)) agent.stop();
  }
});

test("the env file write and remove have a timeout, and a timed-out write fails the wake", async () => {
  let hang = false;
  const driver = new FakeDriver({
    exec: (_husk, command, options) => {
      // The fake driver plays the Incus driver's timeout.
      if (hang && command[0] === "bash" && command.includes(HUSK_ENV_PATH)) {
        throw new JobFailure(
          "timeout",
          `bash ran longer than ${options.timeoutMs} ms`,
        );
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { kind: "pause", huskId: "husk-1" });
  hang = true;
  const result = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(result.ok ? undefined : result.error.code).toBe("timeout");
  const envExecs = driver.execs.filter((e) =>
    e.command.includes(HUSK_ENV_PATH),
  );
  expect(envExecs.map((e) => e.command[0])).toEqual(["bash", "bash", "rm"]);
  for (const e of envExecs) expect(e.options.timeoutMs).toBe(30_000);
  // The lock is free: the next job for the husk runs.
  expect(
    (await cp.sendJob("chocolate", { kind: "delete", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(wire.invalid).toEqual([]);
});

test("a wake of a husk that already runs writes the env file again without a new start", async () => {
  // A host agent that restarted during a wake finds the VM running.
  let answer: EnvAnswer = {
    ok: true,
    entries: [{ name: "PROBE_TOKEN", value: "secret-not-real" }],
  };
  const driver = new FakeDriver();
  driver.husks.set("husk-1", {
    state: "running",
    template: spawn.template,
    size: project.huskSize,
  });
  const cp = new FakeControlPlane({ tokens: projectTokens, env: () => answer });
  const { wire } = await setup({ driver, cp });
  expect(
    (await cp.sendJob("chocolate", { kind: "wake", huskId: "husk-1" })).ok,
  ).toBe(true);
  expect(driver.calls.get("wake:husk-1")).toBeUndefined();
  const write = driver.execs.at(-1);
  expect(write?.command).toContain(HUSK_ENV_PATH);
  expect(write?.options.stdin).toContain("PROBE_TOKEN");

  // If the env.request fails, the running VM loses its old file.
  answer = {
    ok: false,
    error: { code: "unavailable", message: "the database is down" },
  };
  const failed = await cp.sendJob("chocolate", {
    kind: "wake",
    huskId: "husk-1",
  });
  expect(failed.ok).toBe(false);
  expect(driver.execs.at(-1)?.command).toEqual([
    "rm",
    "-f",
    "--",
    HUSK_ENV_PATH,
  ]);
  await settle();
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(wire.invalid).toEqual([]);
});

test("a spawn whose env.request fails fails the husk", async () => {
  const cp = new FakeControlPlane({
    tokens: projectTokens,
    env: () => ({
      ok: false,
      error: { code: "husk-not-found", message: "no such husk" },
    }),
  });
  const { driver, wire } = await setup({ cp });
  const result = await cp.sendJob("chocolate", spawn);
  expect(result.ok).toBe(false);
  expect(cp.stateReports.at(-1)?.state).toBe("failed");
  expect(cp.stateReports.at(-1)?.reason).toContain("no such husk");
  // No env file and no relay.
  expect(driver.execs.some((e) => e.command.includes(HUSK_ENV_PATH))).toBe(
    false,
  );
  expect(driver.processes).toEqual([]);
  expect(wire.invalid).toEqual([]);
});

test("a retried job ID runs once, and a dropped connection mid-job loses nothing", async () => {
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const driver = new FakeDriver({
    before: (action) => (action === "spawn" ? slow : undefined),
  });
  const { agent, cp, wire } = await setup({ driver });

  const result = cp.sendJob("chocolate", spawn, "job-spawn");
  await settle();
  cp.sendJob("chocolate", spawn, "job-spawn");
  await settle();
  // The connection drops while the spawn runs.
  wire.drop();
  await settle();
  expect(cp.isConnected("chocolate")).toBe(false);
  release();
  await settle();
  expect(cp.results).toEqual([]);

  // On reconnect the control plane resends the job; the host agent sends the
  // result it kept instead of running the job again.
  const wire2 = link(cp);
  expect((await agent.connect(wire2.hostEnd)).type).toBe("register.accepted");
  expect(await result).toEqual({
    ok: true,
    output: { kind: "spawn", huskId: "husk-1", restored: false },
  });
  await settle();
  expect(driver.calls.get("spawn:husk-1")).toBe(1);

  // Once acked, a retry still gets the stored result and runs nothing.
  const again = await cp.sendJob("chocolate", spawn, "job-spawn");
  expect(again.ok).toBe(true);
  expect(driver.calls.get("spawn:husk-1")).toBe(1);
  expect([...wire.invalid, ...wire2.invalid]).toEqual([]);
});

test("unacked results are resent after a reconnect and after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-"));
  tempDirs.push(dir);
  const path = join(dir, "jobs.json");
  const { agent, cp, wire } = await setup({ store: new JobStore(path) });
  wire.state.dropAcks = true;
  await cp.sendJob("chocolate", spawn, "job-unacked");
  await settle();

  // The same process reconnects and resends the result.
  wire.drop();
  await settle();
  const cp2 = new FakeControlPlane({ tokens: projectTokens });
  const wire2 = link(cp2);
  wire2.state.dropAcks = true;
  await agent.connect(wire2.hostEnd);
  await settle();
  expect(cp2.results.map((r) => r.jobId)).toEqual(["job-unacked"]);
  agent.stop();

  // A new host agent process reads the store from disk and resends it too.
  const restarted = await setup({ store: new JobStore(path) });
  expect(restarted.cp.results.map((r) => r.jobId)).toEqual(["job-unacked"]);
  expect([
    ...wire.invalid,
    ...wire2.invalid,
    ...restarted.wire.invalid,
  ]).toEqual([]);
});

test("a job running when the host agent stopped fails instead of running twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-agent-"));
  tempDirs.push(dir);
  const path = join(dir, "jobs.json");
  new JobStore(path).start("job-1");
  const store = new JobStore(path);
  expect(store.result("job-1")?.ok).toBe(false);
  expect(store.unacked().map(([jobId]) => jobId)).toEqual(["job-1"]);
});

test("acked job IDs are kept for the retention window, then forgotten", () => {
  const day = 24 * 60 * 60 * 1000;
  let now = 0;
  const store = new JobStore(undefined, () => now);
  const done = (jobId: string) => {
    store.start(jobId);
    store.finish(jobId, { ok: true, output: { kind: "pause", huskId: "h" } });
    store.ack(jobId);
  };
  done("job-1");
  now = day;
  done("job-2");
  expect(store.has("job-1")).toBe(true);
  now = day + 1;
  done("job-3");
  expect(store.has("job-1")).toBe(false);
  expect(store.has("job-2")).toBe(true);
});

/** A driver whose agent runner connections are FakeProcesses the test drives. */
function runnerDriver() {
  const runners: FakeProcess[] = [];
  const driver = new FakeDriver({
    open: (huskId, command) => {
      const process = new FakeProcess(huskId, command);
      if (command.includes(HUSK_FILES.connect)) runners.push(process);
      return process;
    },
  });
  return { driver, runners };
}

test("two agent-events channels on one connection keep their data apart", async () => {
  const { driver, runners } = runnerDriver();
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  await cp.sendJob("chocolate", { ...spawn, huskId: "husk-2" });

  const one = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-1",
  });
  const two = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-2",
  });
  const got = { one: "", two: "" };
  const text = new TextDecoder();
  one.onData = (data) => {
    got.one += text.decode(data);
  };
  two.onData = (data) => {
    got.two += text.decode(data);
  };
  await settle();
  const [r1, r2] = runners;
  expect([r1?.huskId, r2?.huskId]).toEqual(["husk-1", "husk-2"]);
  // The runner socket belongs to hd-runner, so the host agent connects as root.
  expect(driver.processUsers.at(-1)).toBe("root");

  one.write(new TextEncoder().encode("to one\n"));
  two.write(new TextEncoder().encode("to two\n"));
  for (let i = 0; i < 3; i++) {
    r1?.emit(`from one ${i}\n`);
    r2?.emit(`from two ${i}\n`);
  }
  await settle();
  expect(got.one).toBe("from one 0\nfrom one 1\nfrom one 2\n");
  expect(got.two).toBe("from two 0\nfrom two 1\nfrom two 2\n");
  const written = (p?: FakeProcess) =>
    p?.written.map((b) => text.decode(b)).join("");
  expect(written(r1)).toBe("to one\n");
  expect(written(r2)).toBe("to two\n");

  // Closing a channel ends its runner connection only.
  one.close();
  await settle();
  expect(r1?.killed).toBe(true);
  expect(r2?.killed).toBe(false);
  // A runner that exits closes its channel.
  let closed: string | undefined;
  two.onClose = (reason) => {
    closed = reason;
  };
  r2?.end();
  await settle();
  expect(closed).toBe("The agent runner closed the connection.");
  expect(wire.invalid).toEqual([]);
});

test("the host agent stops sending at the credit window", async () => {
  const { driver, runners } = runnerDriver();
  const { cp, wire } = await setup({ driver });
  await cp.sendJob("chocolate", spawn);
  const channel = cp.openStream("chocolate", {
    kind: "agent-events",
    huskId: "husk-1",
  });
  let received = 0;
  channel.onData = (data) => {
    received += data.length;
  };
  await settle();
  wire.state.holdCredit = true;

  const total = STREAM_INITIAL_WINDOW + 100_000;
  const chunk = new Uint8Array(50_000);
  for (let sent = 0; sent < total; sent += chunk.length) {
    runners[0]?.emit(chunk.subarray(0, Math.min(chunk.length, total - sent)));
  }
  await settle();
  const streamBytes = () =>
    wire.state.framesFromHost
      .filter((f): f is Uint8Array => f instanceof Uint8Array)
      .reduce((sum, f) => sum + decodeStreamFrame(f).payload.length, 0);
  expect(streamBytes()).toBe(STREAM_INITIAL_WINDOW);
  expect(received).toBe(STREAM_INITIAL_WINDOW);
  // It also stops reading from the runner, so the runner waits too.
  expect(runners[0]?.unread).toBeGreaterThan(0);

  wire.releaseCredit();
  await settle();
  expect(received).toBe(total);
  expect(runners[0]?.unread).toBe(0);
  expect(wire.invalid).toEqual([]);
});

test("terminal and portal channels close as not supported, and a reused ID is refused", async () => {
  const { cp, wire } = await setup();
  await cp.sendJob("chocolate", spawn);
  const reasons: (string | undefined)[] = [];
  const terminal = cp.openStream("chocolate", {
    kind: "terminal",
    huskId: "husk-1",
    session: "main",
    cols: 80,
    rows: 24,
  });
  terminal.onClose = (reason) => reasons.push(reason);
  const portal = cp.openStream("chocolate", {
    kind: "portal",
    huskId: "husk-1",
    port: 3000,
  });
  portal.onClose = (reason) => reasons.push(reason);
  await settle();
  expect(reasons).toEqual([NOT_SUPPORTED_REASON, NOT_SUPPORTED_REASON]);

  // FakeControlPlane never reuses an ID, so send the open by hand.
  const before = wire.state.framesFromHost.length;
  wire.hostEnd.onFrame?.(
    JSON.stringify({
      type: "stream.open",
      kind: "agent-events",
      channelId: 1,
      huskId: "husk-1",
    }),
  );
  await settle();
  const replies = wire.state.framesFromHost.slice(before).map(String);
  expect(
    replies.some(
      (f) => f.includes('"stream.close"') && f.includes("already used"),
    ),
  ).toBe(true);
  expect(wire.invalid).toEqual([]);
});

test("the git credential helper gets a read token for the project's repo and is refused for another", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  tempDirs.push(dir);
  const socket = join(dir, "relay.sock");
  // The relay bridge runs for real, on this machine, as if in the husk.
  const driver = new FakeDriver({
    open: (huskId, command) =>
      command.includes(HUSK_FILES.relayBridge)
        ? spawnProcess(["node", join(HUSK_DIR, "relay-bridge.mjs"), socket])
        : new FakeProcess(huskId, command),
  });
  const asked: TokenRequest[] = [];
  const cp = new FakeControlPlane({
    tokens: (request) => {
      asked.push(request);
      return projectTokens(request);
    },
  });
  const { wire } = await setup({ driver, cp });
  await cp.sendJob("chocolate", spawn);
  for (let i = 0; i < 100 && !(await Bun.file(socket).exists()); i++) {
    await Bun.sleep(20);
  }

  const askGit = async (path: string) => {
    const child = Bun.spawn(
      ["node", join(HUSK_DIR, "git-credential-holographic-donkey.mjs"), "get"],
      {
        stdin: new TextEncoder().encode(
          `protocol=https\nhost=github.com\npath=${path}\n\n`,
        ),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HD_RELAY_SOCKET: socket },
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };

  const allowed = await askGit(`${project.repo}.git`);
  expect(allowed.code).toBe(0);
  // The host agent filled in the husk's ID; the helper never sent one.
  expect(allowed.stdout).toContain("password=ghs_for_husk-1\n");
  expect(allowed.stdout).toContain("username=x-access-token\n");
  // Not started by `git push`, so it asked for read only.
  expect(asked.at(-1)?.request).toEqual({
    kind: "github",
    repo: project.repo,
    permission: "read",
  });

  const refused = await askGit("someone-else/secrets.git");
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("not this project's repo");

  // Without a connection the relay answers at once, not after a timeout.
  wire.drop();
  await settle();
  const started = Date.now();
  const offline = await askGit(`${project.repo}.git`);
  expect(offline.code).toBe(1);
  expect(offline.stderr).toContain("not connected");
  expect(Date.now() - started).toBeLessThan(5000);
  expect(wire.invalid).toEqual([]);
});

test("the host agent drops a connection after three missed heartbeats", async () => {
  // This control plane accepts with this interval but never sends a heartbeat.
  const cp = new FakeControlPlane({
    heartbeatIntervalMs: 100,
    heartbeats: false,
  });
  const { wire } = await setup({ cp });
  expect(cp.isConnected("chocolate")).toBe(true);
  await Bun.sleep(250);
  // Two intervals of silence: still connected, and sending heartbeats.
  expect(cp.isConnected("chocolate")).toBe(true);
  const sent = wire.state.framesFromHost.filter(
    (f) => typeof f === "string" && f.includes('"heartbeat"'),
  );
  expect(sent.length).toBeGreaterThan(0);
  await Bun.sleep(300);
  expect(cp.isConnected("chocolate")).toBe(false);
  expect(wire.invalid).toEqual([]);
});

test("heartbeats from the control plane keep the connection open", async () => {
  const cp = new FakeControlPlane({ heartbeatIntervalMs: 100 });
  const { wire } = await setup({ cp });
  const timer = setInterval(() => {
    if (!wire.hostEnd.closed) {
      wire.hostEnd.onFrame?.(
        JSON.stringify({ type: "heartbeat", sentAt: new Date().toISOString() }),
      );
    }
  }, 50);
  await Bun.sleep(600);
  clearInterval(timer);
  expect(cp.isConnected("chocolate")).toBe(true);
});

test("keepConnected reconnects after a drop and the host agent registers again", async () => {
  const cp = new FakeControlPlane({ tokens: projectTokens });
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver: new FakeDriver(),
    log: () => {},
  });
  agents.push(agent);
  const links: ReturnType<typeof link>[] = [];
  let opens = 0;
  const connection = keepConnected(agent, {
    minDelayMs: 1,
    log: () => {},
    open: async (): Promise<Transport> => {
      opens++;
      if (opens === 2) throw new Error("refused");
      const wire = link(cp);
      links.push(wire);
      return wire.hostEnd;
    },
  });
  await settle();
  expect(cp.isConnected("chocolate")).toBe(true);
  links[0]?.drop();
  for (let i = 0; i < 50 && links.length < 2; i++) await Bun.sleep(5);
  await settle();
  expect(opens).toBe(3);
  expect(cp.isConnected("chocolate")).toBe(true);
  expect(links.flatMap((l) => l.invalid)).toEqual([]);
  connection.stop();
  await connection.done;
});

test("keepConnected stops when the control plane rejects the protocol version", async () => {
  const cp = new FakeControlPlane({ protocolVersion: 99 });
  const agent = new HostAgent({
    hostId: "chocolate",
    hostAgentVersion: "test",
    driver: new FakeDriver(),
    log: () => {},
  });
  agents.push(agent);
  let opens = 0;
  const connection = keepConnected(agent, {
    minDelayMs: 1,
    log: () => {},
    open: async () => {
      opens++;
      return link(cp).hostEnd;
    },
  });
  await connection.done;
  expect(opens).toBe(1);
  expect(cp.rejections[0]?.requiredProtocolVersion).toBe(99);
});
