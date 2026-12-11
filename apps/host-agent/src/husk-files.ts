import {
  type EnvEntry,
  formatEnvFile,
  HUSK_ENV_PATH,
  type Project,
} from "@holographic-donkey/protocol";
import connectScript from "../../../husk/connect.mjs" with { type: "text" };
import gitCredentialHelper from "../../../husk/git-credential-holographic-donkey.mjs" with {
  type: "text",
};
import relayBridge from "../../../husk/relay-bridge.mjs" with { type: "text" };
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

// Clones the repo, or brings a template's clone up to date. The token comes
// on stdin and goes to git as an HTTP header through GIT_CONFIG_* variables,
// so it is in no process's arguments, on the host or in the husk, and git
// does not save it. `credential.helper=` keeps the husk's helper out of it.
const CLONE_SCRIPT = `set -euo pipefail
repo=$1 branch=$2 dir=$3
IFS= read -r auth || true
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=
export GIT_CONFIG_KEY_1=http.https://github.com/.extraHeader GIT_CONFIG_VALUE_1=
if [ -n "$auth" ]; then GIT_CONFIG_VALUE_1="Authorization: Basic $auth"; fi
if [ -d "$dir/.git" ]; then
  cd "$dir"
  git fetch --quiet -- origin "$branch"
  git checkout --quiet --force -B "$branch" FETCH_HEAD --
else
  git clone --quiet --branch="$branch" -- "https://github.com/$repo.git" "$dir"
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
  if (project.baseBranch.startsWith("-")) {
    throw new Error(
      `the base branch ${project.baseBranch} is not a branch name`,
    );
  }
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
    {
      user: "husk",
      stdin: `${token ? btoa(`x-access-token:${token}`) : ""}\n`,
      timeoutMs: 10 * 60_000,
    },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `cloning ${project.repo} failed: ${output.stderr.trim() || `exit code ${output.exitCode}`}`,
    );
  }
}

// Replaces the env file as the husk user, so the file belongs to husk:husk.
// The text comes on stdin. mktemp makes a new 0600 file next to the target,
// and `mv -T` renames it over the target, so a reader never sees half a file
// and a directory at the target fails the write.
const WRITE_ENV_SCRIPT = `set -eu
umask 077
tmp=$(mktemp "$1.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
chmod 600 "$tmp"
mv -fT "$tmp" "$1"`;

/**
 * How long writing or removing the env file may take. A hung `incus exec`, or
 * a husk process that stops the script, then fails the step instead of
 * holding the job and the husk's lock.
 */
export const ENV_FILE_TIMEOUT_MS = 30_000;

/**
 * Writes `HUSK_ENV_PATH` in the husk with `formatEnvFile(entries)`, owner
 * husk:husk, mode 0600. With no entries, the file has only its header, so a
 * removed secret leaves the husk. The values go on stdin only, and an error
 * names the step, never a value.
 */
export async function writeEnvFile(
  driver: HuskDriver,
  huskId: string,
  entries: readonly EnvEntry[],
): Promise<void> {
  const output = await driver.exec(
    huskId,
    ["bash", "-c", WRITE_ENV_SCRIPT, "bash", HUSK_ENV_PATH],
    {
      user: "husk",
      stdin: formatEnvFile(entries),
      timeoutMs: ENV_FILE_TIMEOUT_MS,
    },
  );
  if (output.exitCode !== 0) {
    throw new Error(
      `writing ${HUSK_ENV_PATH} failed: ${output.stderr.trim() || `exit code ${output.exitCode}`}`,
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
