import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTransportPair,
  type EnvEntry,
  encodeLine,
  FakeControlPlane,
  HUSK_ENV_PATH,
  type Job,
  type JobResult,
  LineDecoder,
  type TokenRequest,
  type TokenResponse,
} from "@holographic-donkey/protocol";
import { HostAgent } from "./agent.ts";
import { BASE_UUID_KEY, IncusDriver, SIZE_KEY, vmName } from "./incus.ts";
import { backupFile, RESUME_LOG } from "./lifecycle.ts";

// Runs the host agent against a real Incus host, with FakeControlPlane in
// place of the control plane. Opt in with `bun run test:incus` in
// apps/host-agent. It needs:
//   HD_INCUS_TEMPLATE      a stopped base VM from husk/build-base.sh (default husk-base)
//   HD_INCUS_PROJECT       the Incus project (default orb-vms; ci-vms on the CI runner)
//   HD_TEST_GITHUB_TOKEN   a GitHub token that can read REPO, which plays the
//                          control plane's short-lived token
// The test deletes its husk at the end.

const enabled = process.env.HD_INCUS_TEST === "1";
const project = process.env.HD_INCUS_PROJECT ?? "orb-vms";
const template = process.env.HD_INCUS_TEMPLATE ?? "husk-base";
const githubToken = process.env.HD_TEST_GITHUB_TOKEN ?? "";
const REPO = "ceceradio/holographic-donkey";
const huskId = `incus-test-${Date.now()}`;
// The stop, backup, and restore test spawns two husks of one thread.
const stopId = `${huskId}-stop`;
const restoreId = `${huskId}-restore`;
const testHusks = new Set([huskId, stopId, restoreId]);

const driver = new IncusDriver({ project, base: template });
const backupDir = mkdtempSync(join(tmpdir(), "hd-backups-"));
/** Templates and husks the template test made, deleted at the end. */
const made = { templates: new Set<string>(), husks: new Set<string>() };
afterAll(async () => {
  rmSync(backupDir, { recursive: true, force: true });
  if (!enabled) return;
  for (const id of testHusks) await driver.remove(id).catch(() => {});
  for (const id of made.husks) await driver.remove(id).catch(() => {});
  for (const name of made.templates) {
    await driver.deleteTemplate(name).catch(() => {});
  }
  await driver.removeBuilds().catch(() => {});
});

const asked: TokenRequest[] = [];

// Values that a shell or systemd could misread (#80 D3). Dummy values only.
const SECRETS: EnvEntry[] = [
  { name: "PROBE_QUOTE", value: "a'b x\"y" },
  { name: "PROBE_DOLLAR", value: "$HOME and ${PATH}" },
  { name: "PROBE_CMD", value: "`id` $(id)" },
  { name: "PROBE_NEWLINE", value: "line1\nline2" },
  { name: "PROBE_BACKSLASH", value: "a\\b\\\\c" },
  { name: "PROBE_HASH", value: "#not a comment" },
  { name: "PROBE_SPACES", value: "  spaces at both ends  " },
];
let secrets = SECRETS;
const NAMES = SECRETS.map((e) => e.name);
// Prints each name's value, then a NUL byte. A script, so systemd does not
// expand the variables in its command line.
const PRINT_ENV = `for n in ${NAMES.join(" ")}; do printf '%s\\0' "$(printenv "$n")"; done`;

function tokens(request: TokenRequest): TokenResponse["response"] {
  asked.push(request);
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  if (!testHusks.has(request.huskId)) {
    return { ok: false, error: { code: "unavailable", message: "wrong husk" } };
  }
  if (request.request.kind === "turn") {
    return {
      ok: true,
      kind: "turn",
      token: `hdt_${"t".repeat(43)}`,
      expiresAt,
    };
  }
  if (request.request.repo !== REPO) {
    return {
      ok: false,
      error: {
        code: "repo-not-allowed",
        message: `${request.request.repo} is not this project's repo`,
      },
    };
  }
  return {
    ok: true,
    kind: "github",
    token: githubToken,
    expiresAt,
    identity: { kind: "creator", login: "ceceradio" },
  };
}

function output(result: JobResult) {
  if (!result.ok)
    throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.output;
}

test.skipIf(!enabled)(
  "a real husk spawns from a template, runs exec, keeps a process across pause and wake, and is deleted",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({
      tokens,
      heartbeatIntervalMs: 60_000,
      env: (request) =>
        request.huskId === huskId
          ? { ok: true, entries: secrets }
          : {
              ok: false,
              error: { code: "husk-not-found", message: "wrong husk" },
            },
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const exec = async (command: string[]) => {
      const out = output(
        await cp.sendJob("incus-test", {
          kind: "exec",
          huskId,
          command,
        } as Job),
      );
      if (out.kind !== "exec") throw new Error("not an exec result");
      return out;
    };

    try {
      const started = Date.now();
      output(
        await cp.sendJob("incus-test", {
          kind: "spawn",
          huskId,
          project: {
            id: "project-1",
            repo: REPO,
            baseBranch: "main",
            huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
            githubIdentity: "creator",
          },
          template,
          size: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
          gpus: 0,
        }),
      );
      console.error(`spawn took ${Date.now() - started} ms`);

      // exec runs as the husk user in the clone.
      const whoami = await exec([
        "sh",
        "-c",
        "id -un; pwd; git log -1 --format=%H",
      ]);
      expect(whoami.exitCode).toBe(0);
      const [user, cwd, head] = whoami.stdout.trim().split("\n");
      expect(user).toBe("husk");
      expect(cwd).toBe("/workspace/repo");
      expect(head).toMatch(/^[0-9a-f]{40}$/);
      // The env file belongs to husk, mode 0600, and hd-runner cannot read it.
      const root = (command: string[]) =>
        driver.exec(huskId, command, { user: "root" });
      expect(
        (await root(["stat", "-c", "%U:%G %a", HUSK_ENV_PATH])).stdout,
      ).toBe("husk:husk 600\n");
      const runner = await root([
        "setpriv",
        "--reuid=hd-runner",
        "--regid=hd-runner",
        "--init-groups",
        "cat",
        HUSK_ENV_PATH,
      ]);
      expect(runner.exitCode).not.toBe(0);
      expect(runner.stderr).toContain("Permission denied");
      // Login and interactive bash shells of husk, and a systemd unit with
      // EnvironmentFile=, read each value back exactly.
      const expected = `${SECRETS.map((e) => `${e.value}\0`).join("")}`;
      const login = await root([
        "sudo",
        "-u",
        "husk",
        "bash",
        "-lc",
        PRINT_ENV,
      ]);
      expect(login.stdout).toBe(expected);
      const interactive = await exec(["bash", "-ic", PRINT_ENV]);
      expect(interactive.stdout).toBe(expected);
      await root([
        "sh",
        "-c",
        `printf '%s\\n' "$1" > /usr/local/bin/print-env && chmod 755 /usr/local/bin/print-env`,
        "sh",
        PRINT_ENV,
      ]);
      const unit = await root([
        "systemd-run",
        "--quiet",
        "--wait",
        "--pipe",
        "--uid=husk",
        `--property=EnvironmentFile=-${HUSK_ENV_PATH}`,
        "/bin/bash",
        "/usr/local/bin/print-env",
      ]);
      expect(unit.stdout).toBe(expected);

      // The clone token is not saved anywhere in the repo's config.
      const config = await exec(["git", "config", "--list", "--local"]);
      expect(config.stdout.includes(githubToken)).toBe(false);

      asked.length = 0;
      // The git credential helper gets a token through the relay for the
      // project's repo, and is refused for another repo.
      const allowed = await exec([
        "sh",
        "-c",
        `printf 'protocol=https\\nhost=github.com\\npath=${REPO}.git\\n\\n' | git credential fill`,
      ]);
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stdout.includes("username=x-access-token")).toBe(true);
      expect(allowed.stdout.includes(`password=${githubToken}`)).toBe(true);
      // Only a push asks for write. The repo is public, so a fetch needs no
      // token at all; the `credential fill` above asked for read. The push is
      // a dry run, so nothing reaches GitHub.
      const permissions = () =>
        asked.flatMap((r) =>
          r.request.kind === "github" ? [r.request.permission] : [],
        );
      expect(permissions()).toEqual(["read"]);
      expect((await exec(["git", "fetch", "--quiet", "origin"])).exitCode).toBe(
        0,
      );
      expect(permissions()).toEqual(["read"]);
      const push = await exec([
        "git",
        "push",
        "--dry-run",
        "origin",
        "HEAD:refs/heads/hd-incus-test-dry-run",
      ]);
      expect(push.exitCode).toBe(0);
      expect(permissions()).toEqual(["read", "write"]);
      // husk has no sudo.
      expect((await exec(["sudo", "-n", "true"])).exitCode).not.toBe(0);
      const refused = await exec([
        "sh",
        "-c",
        "printf 'protocol=https\\nhost=github.com\\npath=octocat/Hello-World.git\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill",
      ]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain("is not this project's repo");

      // Both sockets are 0600: the relay's owned by husk, the runner's by hd-runner.
      const sockets = await exec([
        "stat",
        "-c",
        "%a %U",
        "/run/holographic-donkey/relay.sock",
        "/run/holographic-donkey/agent-runner.sock",
      ]);
      expect(sockets.stdout).toBe("600 husk\n600 hd-runner\n");

      // An agent-events channel reaches the agent runner in the husk.
      const channel = cp.openStream("incus-test", {
        kind: "agent-events",
        huskId,
      });
      const lines = new LineDecoder();
      const fromRunner: string[] = [];
      channel.onData = (data) => fromRunner.push(...lines.push(data));
      channel.write(
        encodeLine({
          type: "turn.start",
          threadId: "thread-1",
          turnId: "turn-1",
          senderUserId: "user-1",
          text: "hello",
          resumeSessionId: null,
        }),
      );
      for (let i = 0; i < 100 && fromRunner.length === 0; i++)
        await Bun.sleep(100);
      expect(JSON.parse(fromRunner[0] ?? "{}")).toMatchObject({
        type: "turn.started",
        turnId: "turn-1",
      });

      // The runner started Claude Code as husk, with no capabilities.
      let claude: string[] = [];
      for (let i = 0; i < 50 && claude.length === 0; i++) {
        const procs = await exec([
          "sh",
          "-c",
          'for d in /proc/[0-9]*; do [ "${d#/proc/}" = $$ ] && continue; [ "$(stat -c %U "$d" 2>/dev/null)" = husk ] || continue; c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null); case "$c" in *claude*) echo "$(grep -E "^Cap(Prm|Eff|Amb)" "$d/status" | awk "{print \\$2}" | tr "\\n" " ")$c";; esac; done',
        ]);
        claude = procs.stdout.split("\n").filter(Boolean);
        if (claude.length === 0) await Bun.sleep(200);
      }
      expect(claude.length).toBeGreaterThan(0);
      for (const line of claude) {
        expect(
          line.startsWith(
            "0000000000000000 0000000000000000 0000000000000000 ",
          ),
        ).toBe(true);
      }
      // Stop the turn, so one whole turn goes through the runner: it ends as
      // cancelled, and the ack lets the runner forget it.
      channel.write(
        encodeLine({
          type: "turn.stop",
          turnId: "turn-1",
          outcome: { status: "cancelled" },
        }),
      );
      const ended = () =>
        fromRunner
          .map((line) => JSON.parse(line))
          .find((m) => m.type === "turn.ended" && m.turnId === "turn-1");
      for (let i = 0; i < 100 && !ended(); i++) await Bun.sleep(100);
      expect(ended()).toEqual({
        type: "turn.ended",
        turnId: "turn-1",
        outcome: { status: "cancelled" },
      });
      channel.write(encodeLine({ type: "turn.ack", turnId: "turn-1" }));
      await Bun.sleep(200);
      channel.close();

      // husk cannot open the runner's socket.
      const probe = await exec([
        "node",
        "-e",
        "require('net').connect('/run/holographic-donkey/agent-runner.sock').on('connect',()=>{console.log('connected');process.exit(0)}).on('error',(e)=>{console.log(e.code);process.exit(1)})",
      ]);
      expect(probe.stdout.trim()).toBe("EACCES");

      // A process keeps running across pause and wake.
      await exec(["tmux", "new-session", "-d", "-s", "keep", "sleep 100000"]);
      const pid = (
        await exec(["tmux", "display", "-p", "-t", "keep", "#{pane_pid}"])
      ).stdout.trim();
      expect(pid).toMatch(/^\d+$/);
      output(await cp.sendJob("incus-test", { kind: "pause", huskId }));
      // A secret removed while the husk is paused leaves it at the wake.
      secrets = SECRETS.slice(1);
      expect(
        (await driver.list()).find((h) => h.huskId === huskId)?.state,
      ).toBe("paused");
      await Bun.sleep(3000);
      output(await cp.sendJob("incus-test", { kind: "wake", huskId }));
      const after = await exec([
        "tmux",
        "display",
        "-p",
        "-t",
        "keep",
        "#{pane_pid}",
      ]);
      expect(after.stdout.trim()).toBe(pid);
      const file = await driver.exec(huskId, ["cat", HUSK_ENV_PATH], {
        user: "root",
      });
      expect(file.stdout.includes("PROBE_QUOTE")).toBe(false);
      expect(file.stdout.includes("PROBE_DOLLAR")).toBe(true);

      output(await cp.sendJob("incus-test", { kind: "delete", huskId }));
      expect((await driver.list()).some((h) => h.huskId === huskId)).toBe(
        false,
      );
      expect(cp.stateReports.map((r) => r.state)).toEqual([
        "creating",
        "running",
        "paused",
        "running",
        "deleted",
      ]);
    } finally {
      agent.stop();
      // Secret names may be in the log; values never are.
      for (const { value } of SECRETS) {
        expect(log.join("\n").includes(value)).toBe(false);
      }
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  300_000,
);

test.skipIf(!enabled)(
  "a build-template job builds a project template, replaces it, and a spawn refuses one from an older base VM",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      log: (message) => log.push(message),
    });
    await agent.init();
    const buildTokens: TokenRequest[] = [];
    const cp = new FakeControlPlane({
      heartbeatIntervalMs: 60_000,
      tokens: (request) => {
        if (request.huskId.startsWith("build:")) buildTokens.push(request);
        return {
          ok: true,
          kind: "github",
          token: githubToken,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          identity: { kind: "creator", login: "ceceradio" },
        };
      },
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const stamp = Date.now();
    const testProject = {
      id: `template-test-${stamp}`,
      repo: REPO,
      baseBranch: "main",
      huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
      githubIdentity: "creator" as const,
    };
    const buildAt = async (baseCommit: string, jobId: string) => {
      const out = output(
        await cp.sendJob(
          "incus-test",
          {
            kind: "build-template",
            project: testProject,
            baseCommit,
            secretsVersion: 0,
          },
          jobId,
        ),
      );
      if (out.kind !== "build-template") throw new Error("not a build result");
      made.templates.add(out.template);
      return out.template;
    };
    const spawnFrom = (id: string, tpl: string) => {
      made.husks.add(id);
      return cp.sendJob("incus-test", {
        kind: "spawn",
        huskId: id,
        project: testProject,
        template: tpl,
        size: testProject.huskSize,
        gpus: 0,
      });
    };

    try {
      // The repo's own .agents/setup installs Bun in husk's home.
      const heads = Bun.spawnSync([
        "git",
        "ls-remote",
        `https://github.com/${REPO}.git`,
        "refs/heads/main",
      ]);
      const head = heads.stdout.toString().split("\t")[0] ?? "";
      expect(head).toMatch(/^[0-9a-f]{40}$/);

      let started = Date.now();
      const first = await buildAt(head, `build:${stamp}:1`);
      console.error(`first build took ${Date.now() - started} ms`);
      // The build asked for a read token with its job ID, and only that.
      expect(buildTokens.map((r) => [r.huskId, r.request])).toEqual([
        [
          `build:${stamp}:1`,
          { kind: "github", repo: REPO, permission: "read" },
        ],
      ]);
      // The template holds 256 MiB and 1 CPU of the project's limits.
      const config = (
        await Bun.$`incus --project ${project} config show -- ${first}`.text()
      ).toString();
      expect(config).toContain('limits.cpu: "1"');
      expect(config).toContain("limits.memory: 256MiB");

      // A husk from the template has what setup wrote.
      const husk1 = `${huskId}-a`;
      output(await spawnFrom(husk1, first));
      const bun = await driver.exec(
        husk1,
        [
          "bash",
          "-lc",
          "test -x /home/husk/.bun/bin/bun && stat -c %U /home/husk/.bun/bin/bun",
        ],
        { user: "husk" },
      );
      expect(bun.stdout.trim()).toBe("husk");
      const parent = (
        await driver.exec(husk1, ["git", "rev-parse", `${head}~1`], {
          user: "husk",
          cwd: "/workspace/repo",
        })
      ).stdout.trim();
      expect(parent).toMatch(/^[0-9a-f]{40}$/);
      await driver.remove(husk1);

      // A second build at another commit. While it runs, the first
      // template stays. After the save, the first template is gone. The
      // test keeps at most three VMs, for the project's disk limit, so a
      // spawn during the build is tested with a stub in incus-driver.test.ts.
      started = Date.now();
      let building = true;
      const second = buildAt(parent, `build:${stamp}:2`).finally(() => {
        building = false;
      });
      let sawBoth = false;
      while (building && !sawBoth) {
        const names =
          await Bun.$`incus --project ${project} list --format csv --columns n`.text();
        sawBoth =
          names.includes("husk-build-") &&
          (await driver.templateState(first)) === "current";
        await Bun.sleep(500);
      }
      expect(sawBoth).toBe(true);
      const secondName = await second;
      console.error(`second build took ${Date.now() - started} ms`);
      expect(secondName).not.toBe(first);
      expect(await driver.templateState(first)).toBe("missing");
      expect(await driver.templateState(secondName)).toBe("current");

      // After the base VM is rebuilt, a spawn from an older template fails
      // with no-template and deletes it. A changed UUID plays the rebuild.
      await Bun.$`incus --project ${project} config set -- ${secondName} ${BASE_UUID_KEY}=00000000-0000-0000-0000-000000000000`;
      const husk3 = `${huskId}-c`;
      const refused = await spawnFrom(husk3, secondName);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe("no-template");
      expect(await driver.templateState(secondName)).toBe("missing");

      // No build VM is left.
      const left = (
        await Bun.$`incus --project ${project} list --format csv --columns n`.text()
      )
        .split("\n")
        .filter((n) => n.startsWith("husk-build-"));
      expect(left).toEqual([]);
    } finally {
      agent.stop();
      expect(log.join("\n").includes(githubToken)).toBe(false);
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  1_200_000,
);

/** The project's memory usage in MiB, as Incus counts it for its limits. */
async function memoryUsageMiB(): Promise<number> {
  const proc = Bun.spawnSync([
    "incus",
    "query",
    `/1.0/projects/${project}/state?project=${project}`,
  ]);
  const state = JSON.parse(proc.stdout.toString());
  return state.resources.memory.usage / 1024 / 1024;
}

test.skipIf(!enabled)(
  "a real husk stops with a backup and a shrunk quota, wakes, and its work comes back in the thread's next husk",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver,
      backupDir,
      log: (message) => log.push(message),
    });
    await agent.init();
    const cp = new FakeControlPlane({ tokens, heartbeatIntervalMs: 60_000 });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");
    const size = { cpus: 1, memoryMiB: 1024, diskGiB: 10 };
    const spawnJob = (id: string, restoreFrom?: string): Job => ({
      kind: "spawn",
      huskId: id,
      project: {
        id: "project-1",
        repo: REPO,
        baseBranch: "main",
        huskSize: size,
        githubIdentity: "creator",
      },
      template,
      size,
      gpus: 0,
      ...(restoreFrom ? { restoreFrom } : {}),
    });
    const sh = async (id: string, script: string) => {
      const out = await driver.exec(id, ["bash", "-c", script], {
        user: "husk",
        cwd: "/workspace/repo",
      });
      if (out.exitCode !== 0) throw new Error(`${script}: ${out.stderr}`);
      return out.stdout;
    };
    try {
      output(await cp.sendJob("incus-test", spawnJob(stopId)));
      // The five kinds of work, a resume script that sleeps 60 s, and a
      // symlink out of the repo.
      await sh(
        stopId,
        `set -e
git config user.email t@t; git config user.name t
git checkout -qb hd-backup-test
echo unpushed > unpushed.txt; git add unpushed.txt; git commit -qm unpushed
echo changed >> README.md
echo untracked > untracked.txt
mkdir -p .amp/in/orb-backup .agents
echo orb > .amp/in/orb-backup/kept.txt
ln -s /etc/shadow .amp/in/orb-backup/shadow
ln -s /etc escape
printf '#!/bin/sh\\necho resume ran as $(id -un)\\nsleep 60\\n' > .agents/resume
chmod 755 .agents/resume
mkdir -p ~/.claude/projects/-workspace-repo
echo '{"turn":1}' > ~/.claude/projects/-workspace-repo/session.jsonl`,
      );

      const before = await memoryUsageMiB();
      const stopped = output(
        await cp.sendJob("incus-test", { kind: "stop", huskId: stopId }),
      );
      if (stopped.kind !== "stop") throw new Error("not a stop result");
      expect(stopped.backup?.dropped).toEqual([]);
      expect(existsSync(backupFile(backupDir, stopId))).toBe(true);
      // The project's memory usage counts 256 MiB for the stopped husk.
      expect(before - (await memoryUsageMiB())).toBe(1024 - 256);
      const configGet = (key: string) =>
        Bun.spawnSync([
          "incus",
          "--project",
          project,
          "config",
          "get",
          "--",
          vmName(stopId),
          key,
        ])
          .stdout.toString()
          .trim();
      const saved = configGet(SIZE_KEY);
      expect(JSON.parse(saved)).toEqual({ cpu: "1", memory: "1024MiB" });
      // A second stop of the stopped VM writes no backup, keeps the saved
      // size, and does not save the shrunk size over it.
      const again = output(
        await cp.sendJob("incus-test", { kind: "stop", huskId: stopId }),
      );
      expect(again).toEqual({ kind: "stop", huskId: stopId, backup: null });
      expect(configGet(SIZE_KEY)).toBe(saved);
      expect(configGet("limits.memory")).toBe("256MiB");
      expect(configGet("limits.cpu")).toBe("1");

      // The wake sets the size back and runs .agents/resume, but waits for
      // it only about 10 s.
      const started = Date.now();
      output(await cp.sendJob("incus-test", { kind: "wake", huskId: stopId }));
      const took = Date.now() - started;
      console.error(`wake took ${took} ms`);
      expect(took).toBeLessThan(40_000);
      expect((await memoryUsageMiB()) - before).toBe(0);
      expect(
        (await driver.exec(stopId, ["cat", RESUME_LOG], { user: "root" }))
          .stdout,
      ).toContain("resume ran as husk");
      const owner = await driver.exec(
        stopId,
        ["stat", "-c", "%U", RESUME_LOG],
        { user: "root" },
      );
      expect(owner.stdout.trim()).toBe("husk");

      output(await cp.sendJob("incus-test", { kind: "stop", huskId: stopId }));
      output(
        await cp.sendJob("incus-test", {
          kind: "delete",
          huskId: stopId,
          keepBackup: true,
        }),
      );
      const restored = output(
        await cp.sendJob("incus-test", spawnJob(restoreId, stopId)),
      );
      expect(restored).toEqual({
        kind: "spawn",
        huskId: restoreId,
        restored: true,
      });
      expect(existsSync(backupFile(backupDir, stopId))).toBe(false);
      const state = await sh(
        restoreId,
        `git branch --show-current
git log -1 --format=%s
tail -1 README.md
cat untracked.txt .amp/in/orb-backup/kept.txt ~/.claude/projects/-workspace-repo/session.jsonl
readlink escape
test -e .amp/in/orb-backup/shadow && echo shadow || echo no-shadow`,
      );
      expect(state).toBe(
        'hd-backup-test\nunpushed\nchanged\nuntracked\norb\n{"turn":1}\n/etc\nno-shadow\n',
      );
      // The resume script came back with the repo, and ran after the spawn.
      expect(
        (await driver.exec(restoreId, ["cat", RESUME_LOG], { user: "root" }))
          .stdout,
      ).toContain("resume ran as husk");

      // A wake that Incus refuses for lack of quota fails with no-capacity,
      // and the husk stays stopped and shrunk.
      output(
        await cp.sendJob("incus-test", { kind: "stop", huskId: restoreId }),
      );
      const incus = (...args: string[]) =>
        Bun.spawnSync(["incus", "--project", project, ...args])
          .stdout.toString()
          .trim();
      incus(
        "config",
        "set",
        "--",
        vmName(restoreId),
        `${SIZE_KEY}={"cpu":"1","memory":"1000GiB"}`,
      );
      const refused = await cp.sendJob("incus-test", {
        kind: "wake",
        huskId: restoreId,
      });
      expect(refused.ok ? undefined : refused.error.code).toBe("no-capacity");
      expect(agent.huskState(restoreId)).toBe("stopped");
      expect(
        incus("config", "get", "--", vmName(restoreId), "limits.memory"),
      ).toBe("256MiB");
      expect(
        (await driver.list()).find((h) => h.huskId === restoreId)?.state,
      ).toBe("stopped");

      output(
        await cp.sendJob("incus-test", { kind: "delete", huskId: restoreId }),
      );
    } finally {
      agent.stop();
      if (log.length > 0) console.error(log.join("\n"));
    }
  },
  600_000,
);

test.skipIf(!enabled)(
  "a build gives .agents/setup the project's secrets, never in incus arguments, and the template has no env file",
  async () => {
    if (!githubToken) throw new Error("set HD_TEST_GITHUB_TOKEN");
    // A dummy value with characters that a shell could misread.
    const value = `setup-secret-not-real 'q' "d" $HOME \\ end`;
    // The test plays a repo whose .agents/setup writes the value to a file,
    // prints it, and copies the env to /home/husk/.env. It replaces the
    // clone's setup just before the setup wrapper runs.
    const setupScript = `#!/usr/bin/env bash
set -eu
printf %s "$PROBE_SETUP" > /home/husk/setup-saw
if [ -e /run/holographic-donkey/setup.env ]; then echo present; else echo gone; fi > /home/husk/setup-env-seen
env | grep '^PROBE_SETUP=' > /home/husk/.env
echo "setup sees $PROBE_SETUP"
sleep 5
`;
    class SetupDriver extends IncusDriver {
      override async exec(
        id: string,
        command: string[],
        options: Parameters<IncusDriver["exec"]>[2],
      ) {
        if (command[2]?.includes("exec ./.agents/setup")) {
          const write = await super.exec(
            id,
            [
              "bash",
              "-c",
              "mkdir -p .agents && cat > .agents/setup && chmod 755 .agents/setup",
            ],
            { user: "root", cwd: "/workspace/repo", stdin: setupScript },
          );
          if (write.exitCode !== 0) throw new Error(write.stderr);
        }
        return super.exec(id, command, options);
      }
    }
    const setupDriver = new SetupDriver({ project, base: template });
    const log: string[] = [];
    const agent = new HostAgent({
      hostId: "incus-test",
      hostAgentVersion: "test",
      driver: setupDriver,
      log: (message) => log.push(message),
    });
    await agent.init();
    const envAsked: string[] = [];
    const cp = new FakeControlPlane({
      heartbeatIntervalMs: 60_000,
      tokens: () => ({
        ok: true,
        kind: "github",
        token: githubToken,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        identity: { kind: "creator", login: "ceceradio" },
      }),
      env: (request) => {
        envAsked.push(request.huskId);
        return { ok: true, entries: [{ name: "PROBE_SETUP", value }] };
      },
    });
    const [hostEnd, cpEnd] = createTransportPair();
    cp.accept(cpEnd);
    expect((await agent.connect(hostEnd)).type).toBe("register.accepted");

    const stamp = Date.now();
    const testProject = {
      id: `setup-secrets-test-${stamp}`,
      repo: REPO,
      baseBranch: "main",
      huskSize: { cpus: 1, memoryMiB: 1024, diskGiB: 10 },
      githubIdentity: "creator" as const,
    };
    const heads = Bun.spawnSync([
      "git",
      "ls-remote",
      `https://github.com/${REPO}.git`,
      "refs/heads/main",
    ]);
    const head = heads.stdout.toString().split("\t")[0] ?? "";
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const buildAt = async (secretsVersion: number, jobId: string) => {
      const out = output(
        await cp.sendJob(
          "incus-test",
          {
            kind: "build-template",
            project: testProject,
            baseCommit: head,
            secretsVersion,
          },
          jobId,
        ),
      );
      if (out.kind !== "build-template") throw new Error("not a build result");
      made.templates.add(out.template);
      return out.template;
    };

    // Reads every process's arguments on this host while the build runs.
    // `incus exec` of the setup wrapper shows that setup runs.
    let building = true;
    let scans = 0;
    let scansInSetup = 0;
    const withValue: string[] = [];
    const scan = (async () => {
      while (building) {
        let inSetup = false;
        for (const pid of readdirSync("/proc")) {
          if (!/^\d+$/.test(pid)) continue;
          let args: string;
          try {
            args = readFileSync(`/proc/${pid}/cmdline`, "utf8");
          } catch {
            continue;
          }
          if (args.includes("setup-secret-not-real")) withValue.push(pid);
          if (args.startsWith("incus\0") && args.includes("./.agents/setup")) {
            inSetup = true;
          }
        }
        scans++;
        if (inSetup) scansInSetup++;
        await Bun.sleep(100);
      }
    })();

    const husk = `${huskId}-setup`;
    try {
      const first = await buildAt(3, `build:${stamp}:s3`).finally(() => {
        building = false;
      });
      await scan;
      expect(first.endsWith("-s3")).toBe(true);
      expect(envAsked).toEqual([`build:${stamp}:s3`]);
      console.error(`${scans} scans, ${scansInSetup} while setup ran`);
      expect(scansInSetup).toBeGreaterThan(0);
      expect(withValue).toEqual([]);

      // A copy of the template, started without a spawn job, so no host
      // agent step writes ~/.env, shows what the template holds.
      made.husks.add(husk);
      await driver.spawn(husk, first, testProject.huskSize);
      const read = async (script: string) =>
        (await driver.exec(husk, ["bash", "-c", script], { user: "root" }))
          .stdout;
      expect(await read("cat /home/husk/setup-saw")).toBe(value);
      expect(await read("cat /home/husk/setup-env-seen")).toBe("gone\n");
      expect(
        await read(
          `for f in ${HUSK_ENV_PATH} /run/holographic-donkey/setup.env; do if [ -e "$f" ]; then echo "$f"; fi; done`,
        ),
      ).toBe("");
      await driver.remove(husk);

      // A rebuild after a secret change gets a new name, and the older
      // template is deleted after the save.
      const second = await buildAt(4, `build:${stamp}:s4`);
      expect(second.endsWith("-s4")).toBe(true);
      expect(await driver.templateState(second)).toBe("current");
      expect(await driver.templateState(first)).toBe("missing");
    } finally {
      building = false;
      agent.stop();
      const text = log.join("\n");
      if (log.length > 0) console.error(text);
      expect(text.includes("setup-secret-not-real")).toBe(false);
      expect(text.includes(githubToken)).toBe(false);
    }
    // Setup printed the value; the log has it masked.
    expect(log.join("\n")).toContain("setup sees [secret PROBE_SETUP]");
  },
  1_200_000,
);
