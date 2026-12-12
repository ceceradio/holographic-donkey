// Tests the auto-update decisions in auto-update.sh without Incus, GitHub, or
// git: each test sources the file in bash and replaces those calls with stubs.
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const lib = join(import.meta.dir, "auto-update.sh");
const hdSetup = join(import.meta.dir, "hd-setup");
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const NEWER = "c".repeat(40);
const APPROVER_ID = 509475;
const WF_PATH = ".github/workflows/deploy-approval.yml";
const WF_ID = 111;

// Many tests start bash once for each case, and take up to 3 times longer on
// CI than on a fast machine. Give each test in this file 30 s, not 5 s.
setDefaultTimeout(30_000);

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

type GateRun = {
  id?: unknown;
  run_attempt?: unknown;
  workflow_id?: unknown;
  path?: unknown;
  event?: unknown;
  head_branch?: unknown;
  head_sha?: unknown;
  status?: unknown;
};
// Runs of the approval workflow, as GET .../actions/workflows/{id}/runs
// gives them. Each run is a valid run for NEW unless it says otherwise.
const gateRun = (r: GateRun = {}) => ({
  id: 900,
  run_attempt: 1,
  workflow_id: WF_ID,
  path: WF_PATH,
  event: "push",
  head_branch: "main",
  head_sha: NEW,
  status: "completed",
  ...r,
});
const gateRuns = (runs: GateRun[]) =>
  JSON.stringify({ total_count: runs.length, workflow_runs: runs });
// One entry of GET .../actions/runs/{id}/approvals.
const review = (
  r: { state?: unknown; userId?: unknown; env?: unknown } = {},
) => ({
  state: r.state ?? "approved",
  comment: "",
  environments: [{ id: 7, name: r.env ?? "chocolate" }],
  user: { login: "someone", id: r.userId ?? APPROVER_ID, type: "User" },
});
const approved = JSON.stringify([review()]);

// Runs `body` in bash after the stubs. Each stub records its call in `calls`,
// and in_ctl records its commands in `ctl`. FAIL_UPDATE and FAIL_HEALTH make
// the update or the health check fail. DUMP_MADE says that the failed update
// made its pre-update dump. OFF_BRANCH puts the head off the branch.
// github_api records each path in `api`. CANDIDATES are the commits after the
// deployed one, newest first. GATE_RUNS are the runs of the approval
// workflow, APPROVALS the review record of each run, and APPROVALS_<id> the
// review record of the run <id>. ENV_JSON and WF_JSON are the environment
// and the workflow that `auto-update on` reads.
//
// With `cli`, the body runs in all of hd-setup instead of only in
// auto-update.sh, with the install state in `dir`. Then the body can call
// `main <arguments>`, and the gate settings come from the install state.
function sh(body: string, env: Record<string, string> = {}, cli = false) {
  const vars = `state_dir=${dir} backups=/var/backups/holographic-donkey deploy=${dir}/deploy
state=${dir}/setup-state`;
  const source = cli
    ? `
. ${hdSetup}
${vars}
id() { echo 0; }
cmp() { true; }
put_unit() { say "unit $1"; }
`
    : `
${vars}
src=${dir}/src branch=main gh_repo=owner/repo
approval_env=chocolate approvers=${APPROVER_ID} approval_workflow=${WF_PATH} approval_workflow_id=\${WF_ID_SET-${WF_ID}}
say() { printf '%s\\n' "$*"; }
step() { say "== $*"; }
change() { say "+ $*"; }
die() { say "die: $*"; exit 1; }
. ${lib}
`;
  const prelude = `
set -euo pipefail
${source}
call() { printf '%s\\n' "$*" >>"$state_dir/calls"; }
# hd-setup checks the branch name with git check-ref-format --branch.
git() { if [[ $1 == check-ref-format ]]; then printf '%s\\n' "$3"; fi; }
in_ctl() {
  printf '%s\\n' "$*" >>"$state_dir/ctl"
  [[ $1 != test || ( $2 == -f && -n \${DUMP_MADE:-} ) ]]
}
commit_on_branch() { [[ -z \${OFF_BRANCH:-} ]]; }
commits_after() { printf '%s\\n' \${CANDIDATES:-$HEAD}; }
deployed_commit() { printf '%s\\n' "$DEPLOYED"; }
commit_is_newer() { [[ \${NEWER:-1} == 1 ]]; }
running_turns() { printf '%s\\n' "\${RUNNING:-0}"; }
github_api() {
  printf '%s\\n' "$1" >>"$state_dir/api"
  local v
  case $1 in
  branches/main) printf '{"commit":{"sha":"%s"}}' "$HEAD" ;;
  commits/*/check-runs*) printf '%s' "$CHECKS" ;;
  actions/workflows/incus.yml/runs?head_sha=*) printf '%s' "$RUNS" ;;
  "actions/workflows/${WF_ID}/runs?event=push&branch=main&per_page=100") printf '%s' "$GATE_RUNS" ;;
  actions/runs/*/approvals)
    v=\${1#actions/runs/}
    v=APPROVALS_\${v%/approvals}
    printf '%s' "\${!v:-$APPROVALS}"
    ;;
  environments/chocolate) [[ -n \${ENV_JSON:-} ]] && printf '%s' "$ENV_JSON" ;;
  actions/workflows/deploy-approval.yml) printf '%s' "$WF_JSON" ;;
  # Records that the gate must not trust. The timer must not read them.
  *deployments* | *statuses*) printf '[{"state":"success"}]' ;;
  *) return 22 ;;
  esac
}
update_containers() {
  call "update $1"
  [[ -z \${FAIL_UPDATE:-} ]]
}
services_healthy() { [[ -z \${FAIL_HEALTH:-} ]]; }
rollback_containers() { call "rollback $1 $2"; }
rebuild_template() { call "rebuild $1 $2"; }
auto_update_off() { call "off $*"; }
`;
  const r = Bun.spawnSync(["bash", "-c", prelude + body], {
    env: {
      PATH: process.env.PATH ?? "",
      DEPLOYED: OLD,
      HEAD: NEW,
      CHECKS: checkRuns([ok("check")]),
      RUNS: noIncusRun,
      GATE_RUNS: gateRuns([gateRun()]),
      APPROVALS: approved,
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
      const calls = read("calls").split("\n");
      expect(calls).toContain(`rollback ${OLD} ${made ? dump : ""}`);
      // The check cannot wait for itself, so it keeps the service file.
      expect(calls).toContain("off keep");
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

test("a run after an update that stopped in the middle does not update again, and names its dump", () => {
  // A reboot stops the run in the install.
  sh(`update_containers() { exit 9; }; auto_run`);
  rmSync(join(dir, "calls"), { force: true });
  const r = sh("auto_run");
  expect(r.code).toBe(1);
  expect(read("calls")).toBe("off keep\n");
  expect(read("auto-update.failed")).toContain(
    `An update stopped before it ended, for example because of a reboot: from ${OLD.slice(0, 12)} to ${NEW.slice(0, 12)}, with the pre-update dump ${dump} in hd-control. If that dump exists,`,
  );
  expect(value("UPDATING")).toBeUndefined();
});

test("a new try keeps the dump of an earlier try with another name, restores only its own dump, and starts with no earlier dump", () => {
  // in_ctl runs on this machine, in a backups directory in the test dir.
  const backups = join(dir, "backups");
  const own = join(
    backups,
    `pre-update-${OLD.slice(0, 12)}-${NEW.slice(0, 12)}.dump`,
  );
  for (const made of [true, false]) {
    rmSync(backups, { recursive: true, force: true });
    mkdirSync(backups);
    rmSync(join(dir, "calls"), { force: true });
    writeFileSync(own, "earlier try\n");
    // The install makes its dump, as install.sh does, and then fails.
    const install = made ? `printf 'this try\\n' >${own};` : "";
    const r = sh(`backups=${backups}
in_ctl() { "$@"; }
update_containers() { call "update $1"; ${install} false; }
auto_run`);
    expect(r.code).toBe(1);
    const kept = readdirSync(backups).filter((f) =>
      /^pre-update-a{12}-b{12}-\d+\.dump$/.test(f),
    );
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(backups, kept[0] ?? ""), "utf8")).toBe(
      "earlier try\n",
    );
    expect(r.out).toContain(
      `Kept the dump of an earlier try as ${join(backups, kept[0] ?? "")}`,
    );
    expect(read("calls")).toContain(`rollback ${OLD} ${made ? own : ""}\n`);
  }
  // With no earlier dump, the update starts and no file gets a new name.
  rmSync(backups, { recursive: true, force: true });
  mkdirSync(backups);
  rmSync(join(dir, "calls"), { force: true });
  const r = sh(`backups=${backups}
in_ctl() { "$@"; }
auto_run`);
  expect(r.code).toBe(0);
  expect(read("calls")).toContain(`update ${NEW}\n`);
  expect(readdirSync(backups)).toEqual([]);
  expect(r.out).not.toContain("Kept the dump");
});

test("a failed check for an earlier dump stops the update", () => {
  const r = sh(`in_ctl() { [[ $1 != sh ]]; }; auto_run`);
  expect(r.code).toBe(1);
  expect(value("LAST_RESULT")).toBe(
    `error: cannot check or rename the old dump ${dump} in hd-control`,
  );
  expect(read("calls")).toBe("");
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

// One auto_run with the files of earlier runs removed. Returns the result,
// the update calls, and the GitHub API paths that the run read.
function runOnce(env: Record<string, string>) {
  for (const f of ["calls", "api", "auto-update"]) {
    rmSync(join(dir, f), { force: true });
  }
  const r = sh("auto_run", env);
  return {
    code: r.code,
    out: r.out,
    result: value("LAST_RESULT") ?? "",
    calls: read("calls"),
    api: read("api"),
  };
}

test("the timer deploys only a commit with an approval in the review record of a valid run", () => {
  // The control: a valid run and an approval by a listed user ID deploys.
  expect(runOnce({}).calls).toContain(`update ${NEW}`);
  const noReview = `no update: no commit after ${OLD.slice(0, 12)} has an approval in the environment chocolate`;
  const refused: [string, Record<string, string>][] = [
    // A deployment object or a commit status with no review: GitHub has
    // them, but the review record is empty, and the check runs pass.
    ["no review", { APPROVALS: "[]" }],
    ["no run", { GATE_RUNS: gateRuns([]) }],
    [
      "another workflow file",
      { GATE_RUNS: gateRuns([gateRun({ path: ".github/workflows/ci.yml" })]) },
    ],
    [
      "another workflow ID",
      { GATE_RUNS: gateRuns([gateRun({ workflow_id: 222 })]) },
    ],
    [
      "workflow_dispatch",
      { GATE_RUNS: gateRuns([gateRun({ event: "workflow_dispatch" })]) },
    ],
    [
      "pull_request",
      { GATE_RUNS: gateRuns([gateRun({ event: "pull_request" })]) },
    ],
    [
      "another branch",
      { GATE_RUNS: gateRuns([gateRun({ head_branch: "evil" })]) },
    ],
    [
      "another head_sha",
      { GATE_RUNS: gateRuns([gateRun({ head_sha: "d".repeat(40) })]) },
    ],
    [
      "a user ID not in the list",
      { APPROVALS: JSON.stringify([review({ userId: 1 })]) },
    ],
    [
      "a rejected review",
      { APPROVALS: JSON.stringify([review({ state: "rejected" })]) },
    ],
    [
      "a pending review",
      { APPROVALS: JSON.stringify([review({ state: "pending" })]) },
    ],
    [
      "another environment",
      { APPROVALS: JSON.stringify([review({ env: "staging" })]) },
    ],
    // Answers that are not arrays, or that have unexpected types.
    ["approvals not a list", { APPROVALS: JSON.stringify(review()) }],
    ["approvals not JSON", { APPROVALS: "<html>" }],
    [
      "user ID as a string",
      { APPROVALS: JSON.stringify([review({ userId: String(APPROVER_ID) })]) },
    ],
    [
      "state in capitals",
      { APPROVALS: JSON.stringify([review({ state: "APPROVED" })]) },
    ],
    [
      "environments not a list",
      {
        APPROVALS: JSON.stringify([
          { ...review(), environments: { name: "chocolate" } },
        ]),
      },
    ],
    // One malformed entry makes the whole record unknown.
    [
      "a malformed entry next to an approval",
      {
        APPROVALS: JSON.stringify([
          review(),
          { state: "approved", user: null, environments: [] },
        ]),
      },
    ],
    ["run ID as a string", { GATE_RUNS: gateRuns([gateRun({ id: "900" })]) }],
    ["run ID not an integer", { GATE_RUNS: gateRuns([gateRun({ id: 9.5 })]) }],
    [
      "attempt as a string",
      { GATE_RUNS: gateRuns([gateRun({ run_attempt: "1" })]) },
    ],
    [
      "head_sha in capitals",
      { GATE_RUNS: gateRuns([gateRun({ head_sha: NEW.toUpperCase() })]) },
    ],
    [
      "an unknown status",
      { GATE_RUNS: gateRuns([gateRun({ status: "approved" })]) },
    ],
    [
      "a run that is not an object",
      { GATE_RUNS: JSON.stringify({ workflow_runs: [[gateRun()]] }) },
    ],
  ];
  for (const [name, env] of refused) {
    const r = runOnce(env);
    expect([name, r.code, r.calls]).toEqual([name, 0, ""]);
    expect([name, r.result]).toEqual([name, noReview]);
    // The gate never reads deployments or statuses.
    expect(r.api).not.toMatch(/deployments|statuses/);
  }
  // Runs that are not a list are an error, not "no run".
  const r = runOnce({ GATE_RUNS: '{"workflow_runs":{}}' });
  expect(r.code).toBe(1);
  expect(r.result).toBe(
    `error: the runs of ${WF_PATH} from the GitHub API are not a list`,
  );
  expect(r.calls).toBe("");
  // A run of the stored workflow ID with a gate that is not set refuses.
  const unset = runOnce({ WF_ID_SET: "" });
  expect(unset.result).toStartWith("error: the approval gate is not set");
  expect(unset.api).toBe("");
});

test("an approval of a newer commit deploys it, and the timer never goes back", () => {
  const runs = gateRuns([
    gateRun({ id: 902, head_sha: NEWER, status: "in_progress" }),
    gateRun({ id: 901, head_sha: NEW, status: "waiting" }),
  ]);
  // NEW waits for approval, NEWER has one: NEWER deploys, NEW with it.
  const r = runOnce({ CANDIDATES: `${NEWER} ${NEW}`, GATE_RUNS: runs });
  expect(r.calls).toBe(`update ${NEWER}\nrebuild ${OLD} ${NEWER}\n`);
  expect(r.api).toContain("actions/runs/902/approvals");
  expect(r.api).not.toContain("actions/runs/901/approvals");

  // NEW has an approval, NEWER waits: NEW deploys, and status names NEWER.
  const older = gateRuns([
    gateRun({ id: 902, head_sha: NEWER, status: "waiting" }),
    gateRun({ id: 901, head_sha: NEW, status: "completed" }),
  ]);
  const s = runOnce({ CANDIDATES: `${NEWER} ${NEW}`, GATE_RUNS: older });
  expect(s.calls).toContain(`update ${NEW}\n`);
  expect(value("PENDING")).toBe(NEWER);
  expect(value("PENDING_RUN")).toBe("902");
  expect(value("APPROVED")).toBe(NEW);

  // An approved commit that is not after the deployed commit (git does not
  // list it) does not deploy.
  const back = runOnce({
    CANDIDATES: NEWER,
    GATE_RUNS: gateRuns([gateRun({ head_sha: NEW })]),
  });
  expect(back.calls).toBe("");
  // Nor does one that is not newer than the deployed commit.
  const notNewer = runOnce({ NEWER: "0" });
  expect(notNewer.calls).toBe("");
  expect(notNewer.result).toContain("is not newer than the deployed commit");
  // An approval before CI passes waits for CI, and a failed CI deploys nothing.
  for (const conclusion of ["failure", "in_progress"]) {
    const ci = runOnce({
      CHECKS: checkRuns([
        {
          name: "check",
          status: conclusion === "failure" ? "completed" : "in_progress",
          conclusion: conclusion === "failure" ? "failure" : null,
        },
      ]),
    });
    expect(ci.calls).toBe("");
    expect(ci.result).toStartWith(
      `no update: ${NEW.slice(0, 12)}: the check check is`,
    );
  }
});

test("the timer reads a review record only for a new candidate, and makes at most 30 API calls each hour", () => {
  // Up to date: one call, and no approval call.
  const upToDate = runOnce({ HEAD: OLD });
  expect(upToDate.api).toBe("branches/main\n");

  // A completed run without an approval is read once. A later check with
  // the same runs does not read it again.
  rmSync(join(dir, "auto-update"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run; auto_run", { APPROVALS: "[]" });
  expect(read("api").match(/approvals/g)).toHaveLength(1);

  // An approval that the timer found is kept, so it is not read again.
  rmSync(join(dir, "auto-update"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run; auto_run", { RUNNING: "2" });
  expect(read("api").match(/approvals/g)).toHaveLength(1);

  // A run that waits for approval has no review yet, so it is not read.
  // Twenty checks in one hour, each with two calls, stop at 30 calls.
  rmSync(join(dir, "auto-update"), { force: true });
  rmSync(join(dir, "api"), { force: true });
  sh("for i in $(seq 20); do auto_run; done", {
    GATE_RUNS: gateRuns([gateRun({ status: "waiting" })]),
  });
  const api = read("api").trim().split("\n");
  expect(api).toHaveLength(30);
  expect(api.some((p) => p.includes("approvals"))).toBe(false);
  expect(value("LAST_RESULT")).toBe(
    "no update: the timer used its 30 GitHub API calls of the last hour. A later check goes on.",
  );
  // Calls older than one hour do not count.
  sh(
    `aset API_CALLS "$(( $(date +%s) - 3600 )) $(date +%s)"; api_spent && echo spent || echo free`,
  );
  expect(value("API_CALLS")?.split(" ")).toHaveLength(2);
  expect(
    sh(
      `aset API_CALLS "$(( $(date +%s) - 3600 ))"; api_spent && echo spent || echo free`,
    ).out,
  ).toBe("free\n");
});

test("auto-update on stops if the environment, its reviewers, its branch rule, or the approver IDs are missing", () => {
  const env = (
    rules: unknown[],
    policy: unknown = {
      protected_branches: false,
      custom_branch_policies: true,
    },
  ) =>
    JSON.stringify({
      name: "chocolate",
      protection_rules: rules,
      deployment_branch_policy: policy,
    });
  const reviewers = {
    type: "required_reviewers",
    reviewers: [{ type: "User", reviewer: { id: APPROVER_ID } }],
  };
  const wf = JSON.stringify({ id: 4242, path: WF_PATH, state: "active" });
  const check = (vars: string, envJson: string | null, wfJson = wf) =>
    sh(
      `${vars}
gate_check; echo "id=$approval_workflow_id"`,
      { ENV_JSON: envJson ?? "", WF_JSON: wfJson },
    ).out;
  expect(check("", env([reviewers]))).toBe("id=4242\n");
  expect(check("", null)).toStartWith(
    "die: the environment chocolate does not exist",
  );
  expect(check("", env([]))).toStartWith(
    "die: the environment chocolate has no required reviewers",
  );
  expect(
    check("", env([{ type: "required_reviewers", reviewers: [] }])),
  ).toStartWith("die: the environment chocolate has no required reviewers");
  expect(check("", env([reviewers], null))).toStartWith(
    "die: the environment chocolate allows deployments from all branches",
  );
  expect(check("approvers=''", env([reviewers]))).toStartWith(
    "die: no approver IDs are set",
  );
  expect(check("approvers=ceceradio", env([reviewers]))).toStartWith(
    "die: the approver IDs must be numeric",
  );
  expect(check("approval_env='../x'", env([reviewers]))).toStartWith(
    "die: the environment name must",
  );
  expect(
    check("approval_workflow=.github/workflows/../x.yml", env([reviewers])),
  ).toStartWith("die: the approval workflow must");
  expect(
    check(
      "",
      env([reviewers]),
      JSON.stringify({
        id: 4242,
        path: ".github/workflows/ci.yml",
        state: "active",
      }),
    ),
  ).toStartWith("die: the workflow");
  expect(
    check(
      "",
      env([reviewers]),
      JSON.stringify({ id: 4242, path: WF_PATH, state: "disabled_manually" }),
    ),
  ).toStartWith("die: the workflow");
  expect(
    check(
      "",
      env([reviewers]),
      JSON.stringify({ id: "4242", path: WF_PATH, state: "active" }),
    ),
  ).toStartWith("die: the workflow");
});

test("status shows the newest approved commit, and the run to approve", () => {
  const out = sh(`exists() { false; }
aset APPROVED ${NEW}
aset PENDING ${NEWER}
aset PENDING_RUN 902
auto_status`).out;
  expect(out).toContain(`newest approved commit: ${NEW}`);
  expect(out).toContain(
    `waits for approval: ${NEWER}. Approve it at https://github.com/owner/repo/actions/runs/902`,
  );
  expect(out).toContain(
    "approval gate: environment chocolate, approver IDs 509475",
  );
});

test("a pending entry is a known state: it does not count, and a completed run is not read again", () => {
  rmSync(join(dir, "api"), { force: true });
  sh("auto_run; auto_run", {
    APPROVALS: JSON.stringify([review({ state: "pending" })]),
  });
  expect(read("api").match(/approvals/g)).toHaveLength(1);
  expect(read("calls")).toBe("");
  // A pending entry next to an approval does not hide the approval.
  const both = runOnce({
    APPROVALS: JSON.stringify([review({ state: "pending" }), review()]),
  });
  expect(both.calls).toContain(`update ${NEW}`);
});

// The environment and the workflow of a complete gate, for `auto-update on`.
const gateEnv = {
  ENV_JSON: JSON.stringify({
    name: "chocolate",
    protection_rules: [
      {
        type: "required_reviewers",
        reviewers: [{ type: "User", reviewer: { id: APPROVER_ID } }],
      },
    ],
    deployment_branch_policy: {
      protected_branches: false,
      custom_branch_policies: true,
    },
  }),
  WF_JSON: JSON.stringify({ id: WF_ID, path: WF_PATH, state: "active" }),
};
const setting = (key: string) =>
  read("setup-state")
    .split("\n")
    .filter((l) => l.startsWith(`set ${key}=`))
    .pop()
    ?.slice(`set ${key}=`.length);

test("auto-update on with other approvers clears the approvals found before, so they do not deploy", () => {
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=control\nset APPROVERS=${APPROVER_ID}\nset APPROVAL_WORKFLOW_ID=${WF_ID}\n`,
  );
  mkdirSync(join(dir, "src/.git"), { recursive: true });
  // Approver 509475 approved NEW, and the timer stored it.
  writeFileSync(
    join(dir, "auto-update"),
    `APPROVED=${NEW}\nREVIEWED=900.1 \nPENDING=${NEWER}\nPENDING_RUN=902\n`,
  );
  const on = sh(
    `systemctl() { :; }; install() { :; }; main auto-update on --approvers 42,43`,
    gateEnv,
    true,
  );
  expect(on.out).toContain("Auto-update is on.");
  expect(setting("APPROVERS")).toBe("42,43");
  expect(setting("APPROVAL_ENV")).toBe("chocolate");
  expect(setting("APPROVAL_WORKFLOW")).toBe(WF_PATH);
  expect(setting("APPROVAL_WORKFLOW_ID")).toBe(String(WF_ID));
  for (const key of ["APPROVED", "REVIEWED", "PENDING", "PENDING_RUN"]) {
    expect([key, value(key)]).toEqual([key, undefined]);
  }
  // The timer reads the approval of 509475 again, and it no longer counts.
  rmSync(join(dir, "api"), { force: true });
  const run = sh("main auto-update run", {}, true);
  expect(read("calls")).toBe("");
  expect(read("api")).toContain("actions/runs/900/approvals");
  expect(run.out).toContain("has an approval in the environment chocolate");
  expect(value("APPROVED")).toBeUndefined();
});

test("auto-update on reads the gate flags, and stops for bad values before it changes anything", () => {
  const on = (args: string) => {
    writeFileSync(join(dir, "setup-state"), "set ROLE=control\n");
    mkdirSync(join(dir, "src/.git"), { recursive: true });
    const r = sh(
      `systemctl() { :; }; install() { :; }; main auto-update on ${args}`,
      gateEnv,
      true,
    );
    return { code: r.code, out: r.out, approvers: setting("APPROVERS") };
  };
  const good = on(
    `--approvers 1,22 --approval-env chocolate --approval-workflow ${WF_PATH}`,
  );
  expect([good.code, good.approvers]).toEqual([0, "1,22"]);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join();
  expect(on(`--approvers ${ids(20)}`).approvers).toBe(ids(20));
  const bad: [string, string][] = [
    ["", "no approver IDs are set"],
    ["--approvers ceceradio", "the approver IDs must be numeric"],
    ["--approvers 1,,2", "the approver IDs must be numeric"],
    ["--approvers 0", "the approver IDs must be numeric"],
    ["--approvers '1 2'", "the approver IDs must be numeric"],
    // At most 20 IDs.
    [`--approvers ${ids(21)}`, "the approver IDs must be numeric GitHub user IDs (at most 20)"],
    ["--approvers 1 --approval-env ../x", "the environment name must"],
    ["--approvers 1 --approval-env 'a b'", "the environment name must"],
    [
      "--approvers 1 --approval-workflow .github/workflows/../x.yml",
      "the approval workflow must",
    ],
    ["--approvers 1 --approval-workflow ci.yml", "the approval workflow must"],
    // The environment does not exist with another name.
    [
      "--approvers 1 --approval-env staging",
      "the environment staging does not exist",
    ],
  ];
  for (const [args, message] of bad) {
    const r = on(args);
    expect([args, r.code]).toEqual([args, 1]);
    expect(r.out).toContain(message);
    expect([args, r.approvers]).toEqual([args, undefined]);
  }
  // A flag without a value is a usage error.
  expect(on("--approvers").code).not.toBe(0);
});

test("auto-update on does nothing while another update holds the lock", () => {
  writeFileSync(
    join(dir, "setup-state"),
    `set ROLE=control\nset APPROVERS=${APPROVER_ID}\n`,
  );
  mkdirSync(join(dir, "src/.git"), { recursive: true });
  const r = sh(
    `exec 8>"$state_dir/update.lock"; flock 8
git() { if [[ $1 == check-ref-format ]]; then printf '%s\\n' "$3"; else call "git $*"; fi; }
systemctl() { :; }; install() { :; }; main auto-update on --approvers 42`,
    gateEnv,
    true,
  );
  expect(r.code).toBe(1);
  expect(r.out).toContain("another hd-setup command or an auto-update runs");
  expect(read("calls")).toBe("");
  expect(read("api")).toBe("");
  expect(setting("APPROVERS")).toBe(String(APPROVER_ID));
});

test("auto-update off stops the timer first, and waits for a check that runs, up to a limit", () => {
  // The real auto_update_off, with the units in the test dir. The check
  // runs for ACTIVE polls of its state.
  const off = (args: string, active: number) => {
    const units = join(dir, "units");
    rmSync(units, { recursive: true, force: true });
    mkdirSync(units);
    for (const f of ["hd-auto-update.timer", "hd-auto-update.service"]) {
      writeFileSync(join(units, f), "");
    }
    writeFileSync(
      join(dir, "setup-state"),
      "set ROLE=control\nunit hd-auto-update.timer\nunit hd-auto-update.service\n",
    );
    for (const f of ["calls", "polls"]) rmSync(join(dir, f), { force: true });
    const r = sh(
      `. ${lib}
auto_unit_dir=${units} auto_off_wait=2
systemctl() {
  call "systemctl $*"
  if [[ $1 == show ]]; then
    local n=$(( $(cat "$state_dir/polls" 2>/dev/null || echo 0) + 1 ))
    echo "$n" >"$state_dir/polls"
    if ((n <= ${active})); then echo activating; else echo inactive; fi
  fi
}
sleep() { call "sleep $*"; command sleep 0.1; }
auto_update_off ${args}`,
      {},
      true,
    );
    return {
      code: r.code,
      out: r.out,
      calls: read("calls").trim().split("\n"),
      timer: existsSync(join(units, "hd-auto-update.timer")),
      service: existsSync(join(units, "hd-auto-update.service")),
      records: read("setup-state")
        .split("\n")
        .filter((l) => l.startsWith("unit ")),
    };
  };
  const never = 1_000_000;

  // auto_fail, inside the check: no wait, and the service file and its
  // record stay.
  const keep = off("keep", never);
  expect(keep.code).toBe(0);
  expect([keep.timer, keep.service]).toEqual([false, true]);
  expect(keep.records).toEqual(["unit hd-auto-update.service"]);
  expect(keep.calls.some((c) => c.startsWith("sleep"))).toBe(false);

  // A check that ends after 3 polls: the timer stops before the first
  // poll, and both units go after the check.
  const ends = off("", 3);
  expect(ends.code).toBe(0);
  expect(ends.calls[0]).toBe(
    "systemctl disable --now --quiet hd-auto-update.timer",
  );
  expect(ends.calls.filter((c) => c.startsWith("sleep")).length).toBe(2);
  expect([ends.timer, ends.service]).toEqual([false, false]);
  expect(ends.records).toEqual([]);
  expect(ends.out).toContain("Auto-update is off.");

  // A check that never ends: off stops at the limit and keeps the service.
  const hung = off("", never);
  expect(hung.code).toBe(1);
  expect([hung.timer, hung.service]).toEqual([false, true]);
  expect(hung.records).toEqual(["unit hd-auto-update.service"]);
  expect(hung.out).toContain(
    "When the check ends, run again: sudo deploy/hd-setup auto-update off",
  );
  expect(hung.out).not.toContain("Auto-update is off.");
});
