import connectScript from "../../../husk/connect.mjs" with { type: "text" };
import gitCredentialHelper from "../../../husk/git-credential-holographic-donkey.mjs" with {
  type: "text",
};
import relayBridge from "../../../husk/relay-bridge.mjs" with { type: "text" };
import type { Project } from "../../../packages/protocol/src/index.ts";
import type { HuskDriver } from "./driver.ts";

// The scripts in husk/ travel inside the host agent's binary, and the host
// agent installs them in each husk at spawn, so a husk always runs the
// scripts that match its host agent.

/** Where the host agent installs the husk scripts. */
export const HUSK_FILES_DIR = "/opt/holographic-donkey";
/** Where the project's repo is cloned. The agent runner works there. */
export const REPO_DIR = "/workspace/repo";

export const HUSK_FILES = {
  relayBridge: `${HUSK_FILES_DIR}/relay-bridge.mjs`,
  connect: `${HUSK_FILES_DIR}/connect.mjs`,
  gitCredentialHelper: `${HUSK_FILES_DIR}/git-credential-holographic-donkey.mjs`,
};

const contents: [string, string][] = [
  [HUSK_FILES.relayBridge, relayBridge],
  [HUSK_FILES.connect, connectScript],
  [HUSK_FILES.gitCredentialHelper, gitCredentialHelper],
];

/** Installs the husk scripts and makes git use the credential helper for github.com. */
export async function installHuskFiles(
  driver: HuskDriver,
  huskId: string,
): Promise<void> {
  for (const [path, text] of contents) {
    await run(
      driver,
      huskId,
      "root",
      [
        "sh",
        "-c",
        'mkdir -p "$(dirname "$1")" && cat > "$1" && chmod 755 "$1"',
        "sh",
        path,
      ],
      text,
    );
  }
  await run(driver, huskId, "root", [
    "git",
    "config",
    "--system",
    "credential.https://github.com.helper",
    HUSK_FILES.gitCredentialHelper,
  ]);
  await run(driver, huskId, "root", [
    "git",
    "config",
    "--system",
    "credential.https://github.com.useHttpPath",
    "true",
  ]);
}

// Clones the repo, or brings a template's clone up to date. The token goes in
// an HTTP header given with `-c`, which git does not save, so it is gone once
// the command ends. `credential.helper=` keeps the husk's helper out of it.
const CLONE_SCRIPT = `set -euo pipefail
repo=$1 branch=$2 dir=$3
auth=(-c credential.helper=)
if [ -n "\${HD_CLONE_AUTH:-}" ]; then
  auth+=(-c "http.https://github.com/.extraHeader=Authorization: Basic $HD_CLONE_AUTH")
fi
if [ -d "$dir/.git" ]; then
  cd "$dir"
  git "\${auth[@]}" fetch --quiet origin "$branch"
  git checkout --quiet --force -B "$branch" FETCH_HEAD
else
  git "\${auth[@]}" clone --quiet --branch "$branch" "https://github.com/$repo.git" "$dir"
fi`;

/**
 * Clones the project's repo into REPO_DIR as the husk user, with a token the
 * control plane gave for this clone only. Without a token, clones anonymously.
 */
export async function cloneRepo(
  driver: HuskDriver,
  huskId: string,
  project: Pick<Project, "repo" | "baseBranch">,
  token?: string,
): Promise<void> {
  const env: Record<string, string> = {};
  if (token) env.HD_CLONE_AUTH = btoa(`x-access-token:${token}`);
  const output = await driver.exec(
    huskId,
    [
      "bash",
      "-c",
      CLONE_SCRIPT,
      "bash",
      project.repo,
      project.baseBranch,
      REPO_DIR,
    ],
    { user: "husk", env, timeoutMs: 10 * 60_000 },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `cloning ${project.repo} failed: ${output.stderr.trim() || `exit code ${output.exitCode}`}`,
    );
  }
}

async function run(
  driver: HuskDriver,
  huskId: string,
  user: "root" | "husk",
  command: string[],
  stdin?: string,
): Promise<void> {
  const output = await driver.exec(huskId, command, { user, stdin });
  if (output.exitCode !== 0) {
    throw new Error(
      `${command[0]} failed in the husk: ${output.stderr.trim() || `exit code ${output.exitCode}`}`,
    );
  }
}
