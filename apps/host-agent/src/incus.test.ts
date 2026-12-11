import { afterAll, expect, test } from "bun:test";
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
import { IncusDriver } from "./incus.ts";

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

const driver = new IncusDriver({ project });
afterAll(async () => {
  if (enabled) await driver.remove(huskId).catch(() => {});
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
  if (request.huskId !== huskId) {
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
