import type { HuskSize, Job } from "@holographic-donkey/protocol";
import runnerUnit from "../../../husk/agent-runner.service" with {
  type: "text",
};
import socketUnit from "../../../husk/agent-runner.socket" with {
  type: "text",
};
import apiKeyHelper from "../../../husk/api-key-helper.sh" with {
  type: "text",
};
import connectScript from "../../../husk/connect.mjs" with { type: "text" };
import gitCredentialHelper from "../../../husk/git-credential-holographic-donkey.mjs" with {
  type: "text",
};
import relayBridge from "../../../husk/relay-bridge.mjs" with { type: "text" };
import type { HuskDriver } from "./driver.ts";
import {
  cloneRepo,
  HUSK_FILES,
  installHuskFiles,
  REPO_DIR,
} from "./husk-files.ts";

export type BuildTemplateJob = Extract<Job, { kind: "build-template" }>;

/** The base VM that builds copy when the host agent has no other setting. */
export const DEFAULT_BASE = "husk-base";

/** The size of a build VM. The saved template gets TEMPLATE_LIMITS. */
export const SETUP_SIZE: HuskSize = { cpus: 2, memoryMiB: 4096, diskGiB: 10 };

/**
 * The limits of a saved template, so a stopped template holds little of the
 * project's limits. `spawn` sets each husk's own limits on its copy.
 */
export const TEMPLATE_LIMITS = { cpus: 1, memoryMiB: 256 };

/** How a template on the host relates to the current base VM. */
export type TemplateState = "missing" | "current" | "stale";

/** What the host agent needs from a driver to build and keep templates. */
export interface TemplateDriver {
  /**
   * `missing` if there is no such template. `stale` if it was made from
   * another base VM than the current one, or if its save did not end. `current` otherwise, also for a
   * stopped VM that no build made, such as the base VM itself.
   */
  templateState(template: string): Promise<TemplateState>;
  /** Deletes the VMs that earlier builds left, such as after a host agent restart. */
  removeBuilds(): Promise<void>;
  /**
   * Copies the base VM as the build VM `buildId`, starts it, and resolves
   * once it runs commands. Returns the base VM's `volatile.uuid`.
   */
  startBuild(buildId: string, size: HuskSize): Promise<string>;
  /**
   * Stops the build VM and keeps it as `template`, with TEMPLATE_LIMITS, the
   * project ID, and the base VM's UUID.
   */
  saveTemplate(
    buildId: string,
    template: string,
    made: { projectId: string; baseUuid: string },
  ): Promise<void>;
  /** The names of the project's templates on this host. */
  projectTemplates(projectId: string): Promise<string[]>;
  /** Deletes a template once no spawn copies it. A spawn that starts later fails with `no-template`. */
  deleteTemplate(template: string): Promise<void>;
}

/**
 * The template name for a build. A rebuild at the same commit after a
 * secret change gets a new name, so the build never replaces a template
 * that a spawn can copy. Valid as an Incus instance name, and at most 44
 * characters.
 */
export function templateName(job: BuildTemplateJob): string {
  const project = new Bun.CryptoHasher("sha256")
    .update(job.project.id)
    .digest("hex")
    .slice(0, 8);
  return `tpl-${project}-${job.baseCommit.slice(0, 12)}-s${job.secretsVersion}`;
}

/**
 * The files that the agent runner and the token relay depend on, and the
 * text they must have. `.agents/setup` runs as root, so the build checks
 * that it did not change them.
 */
export const CHECKED_FILES: [path: string, text: string][] = [
  ["/etc/systemd/system/agent-runner.service", runnerUnit],
  ["/etc/systemd/system/agent-runner.socket", socketUnit],
  ["/usr/local/bin/hd-api-key-helper", apiKeyHelper],
  [HUSK_FILES.relayBridge, relayBridge],
  [HUSK_FILES.connect, connectScript],
  [HUSK_FILES.gitCredentialHelper, gitCredentialHelper],
];

export interface BuildOptions {
  /** The build job's ID. */
  jobId: string;
  job: BuildTemplateJob;
  /** Gets a read token for the clone from the control plane. */
  cloneToken: () => Promise<string>;
  log: (message: string) => void;
}

/**
 * Builds the project's template at `job.baseCommit`: copies the base VM,
 * clones the repo, runs `.agents/setup` as root, checks CHECKED_FILES, and
 * keeps the stopped VM as the template. Then it deletes the project's older
 * templates. A failed build deletes its VM and saves no template. Returns
 * the template's name. The caller runs one build at a time.
 */
export async function buildProjectTemplate(
  driver: HuskDriver & TemplateDriver,
  { jobId, job, cloneToken, log }: BuildOptions,
): Promise<string> {
  const template = templateName(job);
  const state = await driver.templateState(template);
  if (state === "current") {
    log(`template ${template} exists already; not building it again`);
    return template;
  }
  if (state === "stale") await driver.deleteTemplate(template);
  await driver.removeBuilds();

  // The VM's own ID. The job ID can hold characters that are not in a husk
  // ID, but the driver only makes a VM name from it.
  const buildId = `build-${jobId}`;
  try {
    const baseUuid = await driver.startBuild(buildId, SETUP_SIZE);
    await installHuskFiles(driver, buildId);
    await checkFiles(driver, buildId, (path) => `the base VM's ${path}`);
    log(`cloning ${job.project.repo} at ${job.baseCommit}`);
    await cloneRepo(driver, buildId, job.project, await cloneToken());
    await checkout(driver, buildId, job);
    // #98 adds env.request and the setup wrapper here.
    await runSetup(driver, buildId, log);
    await checkFiles(
      driver,
      buildId,
      (path) => `.agents/setup changed ${path}`,
    );
    // #98 deletes the env files here.
    await driver.saveTemplate(buildId, template, {
      projectId: job.project.id,
      baseUuid,
    });
  } catch (error) {
    await driver.remove(buildId).catch((e) => {
      log(`cannot delete build VM ${buildId}: ${errorMessage(e)}`);
    });
    throw error;
  }
  log(`saved template ${template}`);

  // Only after the save, so a spawn always finds a template of the project.
  for (const old of await driver.projectTemplates(job.project.id)) {
    if (old === template) continue;
    try {
      await driver.deleteTemplate(old);
      log(`deleted older template ${old}`);
    } catch (error) {
      log(`cannot delete older template ${old}: ${errorMessage(error)}`);
    }
  }
  return template;
}

/** Puts the base branch at `baseCommit`. A spawn later fetches the newest commit. */
async function checkout(
  driver: HuskDriver,
  buildId: string,
  job: BuildTemplateJob,
): Promise<void> {
  const { baseBranch } = job.project;
  const output = await driver.exec(
    buildId,
    ["git", "checkout", "--quiet", "--force", "-B", baseBranch, job.baseCommit],
    { user: "husk", cwd: REPO_DIR },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `commit ${job.baseCommit} is not on ${baseBranch}: ${tail(output.stderr)}`,
    );
  }
}

/**
 * Runs `.agents/setup` if the repo has one. The husk user has no sudo, so
 * setup runs as root, with husk's home, so it can install packages. Then
 * husk gets back everything setup wrote there.
 */
async function runSetup(
  driver: HuskDriver,
  buildId: string,
  log: (message: string) => void,
): Promise<void> {
  const setup = await driver.exec(
    buildId,
    [
      "bash",
      "-c",
      "if [ -x .agents/setup ]; then ./.agents/setup; else echo 'no .agents/setup'; fi",
    ],
    {
      user: "root",
      cwd: REPO_DIR,
      env: { HOME: "/home/husk" },
      timeoutMs: 30 * 60_000,
    },
  );
  log(tail(setup.stdout));
  if (setup.exitCode !== 0) {
    throw new Error(
      `.agents/setup failed with exit code ${setup.exitCode}: ${tail(setup.stderr)}`,
    );
  }
  const chown = await driver.exec(
    buildId,
    ["chown", "-R", "husk:husk", "--", "/home/husk", REPO_DIR],
    { user: "root" },
  );
  if (chown.exitCode !== 0) {
    throw new Error(`chown after setup failed: ${tail(chown.stderr)}`);
  }
}

/**
 * Fails with `reason(path)` for the first file in CHECKED_FILES that is
 * missing or differs from the host agent's copy.
 */
async function checkFiles(
  driver: HuskDriver,
  buildId: string,
  reason: (path: string) => string,
): Promise<void> {
  const paths = CHECKED_FILES.map(([path]) => path);
  // sha256sum prints the files it can read, and fails for the others.
  const output = await driver.exec(buildId, ["sha256sum", "--", ...paths], {
    user: "root",
  });
  const found = new Map<string, string>();
  for (const line of output.stdout.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (match?.[1] && match[2]) found.set(match[2], match[1]);
  }
  for (const [path, text] of CHECKED_FILES) {
    const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    if (found.get(path) !== hash) {
      throw new Error(
        `${reason(path)}: it differs from the host agent's husk files`,
      );
    }
  }
}

/** The end of a command's output, for an error message or the log. */
function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 2000 ? `...${trimmed.slice(-2000)}` : trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
