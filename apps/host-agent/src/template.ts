import type {
  HuskSize,
  Project,
} from "../../../packages/protocol/src/index.ts";
import type { HuskDriver } from "./driver.ts";
import { cloneRepo, installHuskFiles, REPO_DIR } from "./husk-files.ts";

export interface BuildTemplateOptions {
  /** The stopped base VM to start from, such as the one build-base.sh makes. */
  base: string;
  /** The name of the template to make. */
  template: string;
  project: Pick<Project, "repo" | "baseBranch">;
  /** A GitHub token for the clone only. Without one, clones anonymously. */
  token?: string;
  size?: HuskSize;
  log?: (message: string) => void;
}

const SETUP_SIZE: HuskSize = { cpus: 2, memoryMiB: 4096, diskGiB: 10 };

/**
 * Builds a setup snapshot: copies the base VM, clones the project's repo,
 * runs `.agents/setup` if the repo has one, stops the VM, and keeps it as the
 * template new husks copy. A failed build deletes its VM.
 */
export async function buildTemplate(
  driver: HuskDriver & {
    saveTemplate(huskId: string, template: string): Promise<void>;
  },
  options: BuildTemplateOptions,
): Promise<void> {
  const log = options.log ?? ((message) => console.error(message));
  const huskId = `template-build-${options.template}`;
  log(`copying ${options.base}`);
  await driver.spawn(huskId, options.base, options.size ?? SETUP_SIZE);
  try {
    await installHuskFiles(driver, huskId);
    log(`cloning ${options.project.repo} at ${options.project.baseBranch}`);
    await cloneRepo(driver, huskId, options.project, options.token);
    // husk has no sudo, so setup runs as root, with husk's home, so it can
    // install packages. Then husk gets back everything setup wrote there.
    const setup = await driver.exec(
      huskId,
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
    log(setup.stdout.trim());
    if (setup.exitCode !== 0) {
      throw new Error(
        `.agents/setup failed with exit code ${setup.exitCode}: ${setup.stderr.trim()}`,
      );
    }
    const chown = await driver.exec(
      huskId,
      ["chown", "-R", "husk:husk", "--", "/home/husk", REPO_DIR],
      { user: "root" },
    );
    if (chown.exitCode !== 0) {
      throw new Error(`chown after setup failed: ${chown.stderr.trim()}`);
    }
    await driver.saveTemplate(huskId, options.template);
  } catch (error) {
    await driver.remove(huskId).catch(() => {});
    throw error;
  }
  log(`saved template ${options.template}`);
}
