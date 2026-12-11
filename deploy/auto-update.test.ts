// Tests the auto-update decisions in auto-update.sh without Incus, GitHub, or
// git: each test sources the file in bash and replaces those calls with stubs.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const lib = join(import.meta.dir, "auto-update.sh");
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-auto-update-"));
  mkdirSync(join(dir, "src/deploy"), { recursive: true });
  mkdirSync(join(dir, "deploy"));
  writeFileSync(join(dir, "src/deploy/hd-setup"), "new\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Run = {
  name: string;
  status: string;
  conclusion: string | null;
  app?: { slug: string };
};
// Check runs from GitHub Actions, unless a run names another app.
const checkRuns = (runs: Run[]) =>
  JSON.stringify({
    check_runs: runs.map((r, i) => ({
      id: i + 1,
      app: { slug: "github-actions" },
      ...r,
    })),
  });
const ok = (name: string): Run => ({
  name,
  status: "completed",
  conclusion: "success",
});
// The runs of the workflow incus.yml for the head: none, or one.
const noIncusRun = JSON.stringify({ total_count: 0, workflow_runs: [] });
const incusRun = JSON.stringify({
  total_count: 1,
  workflow_runs: [{ path: ".github/workflows/incus.yml" }],
});

// Runs `body` in bash after the stubs. Each stub records its call in `calls`,
// and in_ctl records its commands in `ctl`. FAIL_UPDATE and FAIL_HEALTH make
// the update or the health check fail. DUMP_MADE says that the failed update
// made its pre-update dump. OFF_BRANCH puts the head off the branch.
function sh(body: string, env: Record<string, string> = {}) {
  const prelude = `
set -euo pipefail
state_dir=${dir} backups=/var/backups/holographic-donkey deploy=${dir}/deploy
src=${dir}/src branch=main gh_repo=owner/repo state=${dir}/setup-state
say() { printf '%s\\n' "$*"; }
step() { say "== $*"; }
change() { say "+ $*"; }
die() { say "die: $*"; exit 1; }
. ${lib}
call() { printf '%s\\n' "$*" >>"$state_dir/calls"; }
git() { :; }
in_ctl() {
  printf '%s\\n' "$*" >>"$state_dir/ctl"
  [[ $1 != test || -n \${DUMP_MADE:-} ]]
}
commit_on_branch() { [[ -z \${OFF_BRANCH:-} ]]; }
deployed_commit() { printf '%s\\n' "$DEPLOYED"; }
commit_is_newer() { [[ \${NEWER:-1} == 1 ]]; }
running_turns() { printf '%s\\n' "\${RUNNING:-0}"; }
github_api() {
  case $1 in
  branches/main) printf '{"commit":{"sha":"%s"}}' "$HEAD" ;;
  commits/*/check-runs*) printf '%s' "$CHECKS" ;;
  actions/workflows/incus.yml/runs?head_sha=$HEAD*) printf '%s' "$RUNS" ;;
  esac
}
update_containers() {
  call "update $1"
  [[ -z \${FAIL_UPDATE:-} ]]
}
services_healthy() { [[ -z \${FAIL_HEALTH:-} ]]; }
rollback_containers() { call "rollback $1 $2"; }
rebuild_template() { call "rebuild $1 $2"; }
auto_update_off() { call "off"; }
`;
  const r = Bun.spawnSync(["bash", "-c", prelude + body], {
    env: {
      PATH: process.env.PATH ?? "",
      DEPLOYED: OLD,
      HEAD: NEW,
      CHECKS: checkRuns([ok("check")]),
      RUNS: noIncusRun,
      ...env,
    },
  });
  return {
    code: r.exitCode,
    out: r.stdout.toString() + r.stderr.toString(),
  };
}

const read = (name: string) => {
  try {
    return readFileSync(join(dir, name), "utf8");
  } catch {
    return "";
  }
};
const value = (key: string) =>
  read("auto-update")
    .split("\n")
    .find((l) => l.startsWith(`${key}=`))
    ?.slice(key.length + 1);

function decide(env: Record<string, string>) {
  return sh(
    `decide_commit "$DEPLOYED" "$HEAD" "$CHECKS" "$RUNS"; printf '%s|%s' "$auto_target" "$auto_reason"`,
    env,
  ).out;
}

test("the update takes a newer head only when each check it needs passed", () => {
  // No test-incus run: the commit changes no path of incus.yml, so check
  // alone decides, as for 17f9ce9.
  expect(decide({})).toBe(`${NEW}|`);
  expect(
    decide({
      RUNS: incusRun,
      CHECKS: checkRuns([ok("check"), ok("test-incus")]),
    }),
  ).toBe(`${NEW}|`);
  const testIncus = (status: string, conclusion: string | null): Run[] => [
    ok("check"),
    { name: "test-incus", status, conclusion },
  ];
  const cases: [Run[], string, string][] = [
    // incus.yml has a run, but its job has no check run yet: pending, not
    // "no run".
    [[ok("check")], incusRun, "the check test-incus is pending"],
    [testIncus("queued", null), incusRun, "the check test-incus is pending"],
    [
      testIncus("in_progress", null),
      incusRun,
      "the check test-incus is pending",
    ],
    [
      testIncus("completed", "failure"),
      incusRun,
      "the check test-incus is failure",
    ],
    [
      testIncus("completed", "cancelled"),
      incusRun,
      "the check test-incus is cancelled",
    ],
    [[], noIncusRun, "the check check is missing"],
    [
      [{ name: "check", status: "queued", conclusion: null }],
      noIncusRun,
      "the check check is pending",
    ],
    [
      [{ name: "check", status: "completed", conclusion: "failure" }],
      noIncusRun,
      "the check check is failure",
    ],
    [
      [{ name: "check", status: "completed", conclusion: "cancelled" }],
      noIncusRun,
      "the check check is cancelled",
    ],
    // The newest run of a check counts: a failed rerun after a success.
    [
      [
        ok("check"),
        { name: "check", status: "completed", conclusion: "failure" },
      ],
      noIncusRun,
      "the check check is failure",
    ],
  ];
  for (const [runs, wf, reason] of cases) {
    expect(decide({ CHECKS: checkRuns(runs), RUNS: wf })).toBe(
      `|${NEW.slice(0, 12)}: ${reason}`,
    );
  }
  // A passed rerun after a failure counts too.
  expect(
    decide({
      CHECKS: checkRuns([
        { name: "check", status: "completed", conclusion: "failure" },
        ok("check"),
      ]),
    }),
  ).toBe(`${NEW}|`);
  expect(decide({ HEAD: OLD })).toBe(`|up to date at ${OLD.slice(0, 12)}`);
  expect(decide({ NEWER: "0" })).toContain("is not newer than the deployed");
});

test("the idle wait ends when no turn runs, or after the maximum wait", () => {
  const idle = (running: number, since: string, now: number) =>
    sh(`decide_idle ${running} "${since}" ${now}; printf %s "$auto_idle"`).out;
  expect(idle(0, "", 5000)).toBe("go");
  expect(idle(0, "1000", 99999)).toBe("go");
  expect(idle(2, "", 5000)).toBe("wait");
  expect(idle(2, "1000", 1000 + 3599)).toBe("wait");
  expect(idle(2, "1000", 1000 + 3600)).toBe("force");
});

test("a run waits while turns run, keeps the wait start, and forces after 1 hour", () => {
  const first = sh("auto_run", { RUNNING: "2" });
  expect(first.code).toBe(0);
  const since = value("WAIT_SINCE");
  expect(since).toMatch(/^\d+$/);
  expect(value("LAST_RESULT")).toStartWith("waiting: 2 turn(s) run.");
  expect(value("LAST_CHECK")).toMatch(/^\d+$/);
  expect(read("calls")).toBe("");

  // A later run, such as after a reboot, keeps the first wait start.
  sh("sleep 1; auto_run", { RUNNING: "2" });
  expect(value("WAIT_SINCE")).toBe(since);
  expect(read("calls")).toBe("");

  // One hour after the wait start, the update runs although turns run.
  sh(`aset WAIT_SINCE $(( $(date +%s) - 3600 )); auto_run`, { RUNNING: "2" });
  expect(read("calls")).toContain(`update ${NEW}`);
  expect(value("WAIT_SINCE")).toBeUndefined();
});

test("a run updates when no turn runs, and records the result", () => {
  const r = sh("auto_run");
  expect(r.code).toBe(0);
  expect(read("calls")).toBe(`update ${NEW}\nrebuild ${OLD} ${NEW}\n`);
  expect(value("LAST_RESULT")).toBe(
    `updated from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}`,
  );
  // The next run uses the deploy/ files of the new commit.
  expect(read("deploy/hd-setup")).toBe("new\n");
  expect(read("auto-update.failed")).toBe("");
  expect(value("UPDATING")).toBeUndefined();
});

test("a run with a failing check, or with no new commit, changes nothing", () => {
  sh("auto_run", {
    CHECKS: checkRuns([
      { name: "check", status: "completed", conclusion: "failure" },
    ]),
  });
  expect(value("LAST_RESULT")).toBe(
    `no update: ${NEW.slice(0, 12)}: the check check is failure`,
  );
  sh("auto_run", { HEAD: OLD });
  expect(value("LAST_RESULT")).toBe(
    `no update: up to date at ${OLD.slice(0, 12)}`,
  );
  expect(read("calls")).toBe("");
});

const dump = `/var/backups/holographic-donkey/pre-update-${OLD.slice(0, 12)}-${NEW.slice(0, 12)}.dump`;

test("a failed update rolls back, restores only its own dump, and turns auto-update off", () => {
  for (const fail of ["FAIL_UPDATE", "FAIL_HEALTH"]) {
    for (const made of [true, false]) {
      for (const f of ["calls", "ctl", "auto-update"]) {
        rmSync(join(dir, f), { force: true });
      }
      const r = sh("auto_run", {
        [fail]: "1",
        ...(made ? { DUMP_MADE: "1" } : {}),
      });
      expect(r.code).toBe(1);
      // A dump with the same name from an earlier try goes first, so the
      // rollback cannot restore it.
      expect(read("ctl").split("\n")[0]).toBe(`rm -f ${dump}`);
      const calls = read("calls").split("\n");
      expect(calls).toContain(`rollback ${OLD} ${made ? dump : ""}`);
      expect(calls).toContain("off");
      expect(calls.some((c) => c.startsWith("rebuild"))).toBe(false);
      const why =
        fail === "FAIL_UPDATE"
          ? `the install of ${NEW.slice(0, 12)} failed`
          : "the services do not answer after the restart";
      const failed = read("auto-update.failed");
      expect(failed).toContain(
        `The update from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)} failed: ${why}.`,
      );
      if (made) {
        expect(failed).toContain(`It restored the pre-update dump ${dump}`);
      } else {
        expect(failed).toContain("did not restore the database");
        expect(failed).not.toContain("restored the");
      }
      expect(value("LAST_RESULT")).toStartWith("failed: ");
      expect(value("LAST_RESULT")).toEndWith("Auto-update is off.");
      expect(value("UPDATING")).toBeUndefined();
      // The deploy/ files of the failed commit are not used again.
      expect(read("deploy/hd-setup")).toBe("");
    }
  }
});

test("a failed rollback says so, and names the dump only if this run made it", () => {
  const body = `rollback_containers() { call "rollback $1 $2"; false; }; auto_run`;
  sh(body, { FAIL_HEALTH: "1", DUMP_MADE: "1" });
  expect(read("auto-update.failed")).toContain("The rollback to");
  expect(read("auto-update.failed")).toContain(
    `dump of the database before the update is ${dump}`,
  );
  sh(body, { FAIL_HEALTH: "1" });
  expect(read("auto-update.failed")).toContain("The rollback to");
  expect(read("auto-update.failed")).not.toContain("dump");
});

test("a run after an update that stopped in the middle does not update again", () => {
  // A reboot stopped the run after it wrote UPDATING.
  const r = sh(`aset UPDATING "from aaaa to bbbb"; auto_run`);
  expect(r.code).toBe(1);
  expect(read("calls")).toBe("off\n");
  expect(read("auto-update.failed")).toContain(
    "The update from aaaa to bbbb stopped before it ended",
  );
  expect(value("UPDATING")).toBeUndefined();
});

test("a run refuses data from GitHub or hd-control that is not in the expected form", () => {
  const pwned = join(dir, "pwned");
  const bad: [Record<string, string>, string][] = [
    [{ DEPLOYED: "../../../tmp/x" }, "cannot read the deployed commit"],
    [{ DEPLOYED: "-x" }, "cannot read the deployed commit"],
    [{ HEAD: "--output=/tmp/x" }, "cannot read the head of main"],
    [{ HEAD: NEW.toUpperCase() }, "cannot read the head of main"],
    // Bash arithmetic would run the command in the subscript.
    [{ RUNNING: `a[$(touch ${pwned})]` }, "cannot count the running turns"],
  ];
  for (const [env, reason] of bad) {
    rmSync(join(dir, "calls"), { force: true });
    const r = sh("auto_run", env);
    expect(r.code).toBe(1);
    expect(value("LAST_RESULT")).toStartWith(`error: ${reason}`);
    expect(read("calls")).toBe("");
  }
  // A wait start that is not a number counts as no wait start.
  sh(`aset WAIT_SINCE 'a[$(touch ${pwned})]'; auto_run`, { RUNNING: "2" });
  expect(value("WAIT_SINCE")).toMatch(/^\d+$/);
  expect(read("calls")).toBe("");
  expect(existsSync(pwned)).toBe(false);
});

test("only known conclusions from GitHub Actions count, and the head must be on the branch", () => {
  // A conclusion with a newline cannot add a line to the state file.
  sh("auto_run", {
    CHECKS: checkRuns([
      { name: "check", status: "completed", conclusion: "x\nWAIT_SINCE=0" },
    ]),
  });
  expect(value("LAST_RESULT")).toBe(
    `no update: ${NEW.slice(0, 12)}: the check check is unknown`,
  );
  expect(value("WAIT_SINCE")).toBeUndefined();
  // A check run with the right name from another app does not count.
  expect(
    decide({
      CHECKS: checkRuns([{ ...ok("check"), app: { slug: "some-app" } }]),
    }),
  ).toBe(`|${NEW.slice(0, 12)}: the check check is missing`);
  expect(decide({ CHECKS: '{"check_runs":{}}' })).toBe(
    `|${NEW.slice(0, 12)}: the check check is unknown`,
  );
  // Runs of incus.yml that are not a list do not mean "no run".
  expect(decide({ RUNS: '{"workflow_runs":{}}' })).toBe(
    `|${NEW.slice(0, 12)}: the runs of incus.yml from the GitHub API are not a list`,
  );
  expect(decide({ OFF_BRANCH: "1" })).toBe(
    `|${NEW.slice(0, 12)} is not on origin/main`,
  );
});

test("a run with no target clears the wait start", () => {
  sh("aset WAIT_SINCE 1000; auto_run", {
    CHECKS: checkRuns([{ name: "check", status: "queued", conclusion: null }]),
  });
  expect(value("WAIT_SINCE")).toBeUndefined();
});

test("the update stops at its first failed step", () => {
  // The real update_containers, with an incus that fails to push to hd-host.
  const r = sh(
    `unset -f update_containers; . ${lib}
incus() { call "incus $*"; [[ $* != *"file push"*hd-host/* ]]; }
if update_containers "$HEAD" "$src/deploy"; then echo passed; else echo failed; fi`,
  );
  expect(r.out).toEndWith("failed\n");
  const calls = read("calls").trim().split("\n");
  expect(calls).toHaveLength(3);
  expect(calls[1]).toContain(`hd-control -- env HD_BRANCH=main`);
  expect(calls[1]).toEndWith(`install.sh control ${NEW}`);
  expect(calls[2]).toContain("file push");
});

test("a run does nothing while another update holds the lock", () => {
  const r = sh(`exec 8>"$state_dir/update.lock"; flock 8; auto_run`);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Another update runs.");
  expect(read("calls")).toBe("");
  expect(value("LAST_CHECK")).toBeUndefined();
});

test("the repo to follow comes from the clone URL", () => {
  const repo = (url: string) =>
    sh(`github_repo '${url}' || echo none`).out.trim();
  expect(repo("https://github.com/ceceradio/holographic-donkey.git")).toBe(
    "ceceradio/holographic-donkey",
  );
  expect(repo("https://github.com/someone/fork")).toBe("someone/fork");
  expect(repo("git@github.com:someone/fork.git")).toBe("someone/fork");
  expect(repo("https://gitlab.com/someone/fork.git")).toBe("none");
});
