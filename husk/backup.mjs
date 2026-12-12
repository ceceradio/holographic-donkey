#!/usr/bin/env node
// Backs up and restores a husk's work. The host agent runs this as the husk
// user, with `node --input-type=module -e <this file> -- <command> ...`, so
// every husk runs the copy that matches its host agent, also a husk that an
// older host agent spawned.
//
// prepare <repo> <home> <limit>
//   Writes the parts of a backup to a new directory in /tmp and prints one
//   JSON line: {"dir", "branch", "head", "parts": {<name>: <bytes>}}, or
//   {"repo": false} if <repo> has no git commit. A part larger than <limit>
//   bytes has the size -1, and is not written. Parts:
//     git         git bundle of the commits that no remote branch has
//     changes     the uncommitted changes, as a binary diff against HEAD
//     untracked   the untracked files that git does not ignore, as a diff
//     session     <home>/.claude/projects/-workspace-repo/
//     orb-backup  <repo>/.amp/in/orb-backup/
// restore <repo> <home>
//   Reads a line with the clone's Basic auth value (or an empty line), then
//   a backup file, from stdin, and restores the backup.
//
// On an error, prints {"error": "..."} and exits with code 1.
//
// A backup comes from a husk, so it is untrusted. This script never follows
// a symlink out of the repo or the session directory: it does not back up
// symlinks in the session and orb-backup directories, and refuses a
// directory on the way to them that is a symlink. It restores only regular
// files and directories there, into a new directory that it then moves into
// place. git refuses to apply a diff through a symlink or out of the repo.

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

const SESSION = [".claude", "projects", "-workspace-repo"];
const ORB_BACKUP = [".amp", "in", "orb-backup"];
const PART_NAMES = ["git", "changes", "untracked", "session", "orb-backup"];
const MAX_INPUT_BYTES = 1024 ** 3;
const FETCH_ALL = "+refs/heads/*:refs/remotes/origin/*";

const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
  delete env[name];
}
// Settings that change the form of a diff, so `git apply` can read it.
const DIFF = [
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.relative=false",
  "diff",
  "--binary",
  "--full-index",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

function git(repo, args, options = {}) {
  const result = spawnSync("git", args, {
    cwd: repo,
    env: { ...env, ...options.env },
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(
      `git ${args[0]} failed: ${String(result.stderr).trim() || `exit code ${result.status}`}`,
    );
  }
  return {
    ok: result.status === 0,
    stdout: String(result.stdout),
  };
}

/** Runs git with stdout to `file`. Stops at `limit` bytes and returns -1. */
function gitToFile(repo, args, file, limit, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const fd = openSync(file, "w", 0o600);
    const child = spawn("git", args, {
      cwd: repo,
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let bytes = 0;
    let over = false;
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (over) return;
      bytes += chunk.length;
      if (bytes > limit) {
        over = true;
        child.kill();
        return;
      }
      writeSync(fd, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      closeSync(fd);
      if (over) {
        rmSync(file, { force: true });
        resolve(-1);
      } else if (code !== 0) {
        reject(new Error(`git ${args[0]} failed: ${stderr.trim()}`));
      } else {
        resolve(bytes);
      }
    });
  });
}

/** True if each of `parts` under `base` is a directory and not a symlink. */
function isRealDir(base, parts) {
  let path = base;
  for (const part of parts) {
    path = join(path, part);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// A file archive is a list of records: one JSON line {"path", "mode",
// "bytes"}, then that many bytes. Only regular files are in it.

/** Writes the regular files under `root` to `file`. Returns the size, or -1 over `limit`. */
function archive(root, file, limit) {
  const fd = openSync(file, "w", 0o600);
  let bytes = 0;
  const write = (data) => {
    bytes += data.length;
    if (bytes > limit) throw new RangeError("over the limit");
    writeSync(fd, data);
  };
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        walk(path, rel);
        continue;
      }
      if (!stat.isFile()) continue;
      // O_NOFOLLOW: a file swapped for a symlink since lstat is not read.
      const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const size = fstatSync(input).size;
        write(
          Buffer.from(
            `${JSON.stringify({ path: rel, mode: stat.mode & 0o777, bytes: size })}\n`,
          ),
        );
        const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
        let left = size;
        while (left > 0) {
          const n = readSync(input, buffer, 0, Math.min(left, buffer.length));
          if (n === 0) throw new Error(`${rel} changed while it was read`);
          write(buffer.subarray(0, n));
          left -= n;
        }
      } finally {
        closeSync(input);
      }
    }
  };
  try {
    walk(root, "");
    return bytes;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    rmSync(file, { force: true });
    return -1;
  } finally {
    closeSync(fd);
  }
}

function checkPath(path) {
  const parts = path.split("/");
  if (
    path.length === 0 ||
    path.length > 4096 ||
    path.includes("\0") ||
    parts.some((p) => p === "" || p === "." || p === "..")
  ) {
    throw new Error(`the backup has a bad path ${JSON.stringify(path)}`);
  }
  return parts;
}

/**
 * Restores a file archive to `parts` under `base`. Each directory on the way
 * must be a real directory or missing. The files go into a new directory,
 * which then replaces the target, so nothing is written through a symlink.
 */
function unarchive(data, base, parts) {
  let parent = base;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    try {
      const stat = lstatSync(parent);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`${parent} is not a directory`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      mkdirSync(parent, { mode: 0o700 });
    }
  }
  const staging = mkdtempSync(join(parent, ".hd-restore-"));
  try {
    let offset = 0;
    while (offset < data.length) {
      const end = data.indexOf(10, offset);
      if (end < 0 || end - offset > 8192) throw new Error("bad archive record");
      const record = JSON.parse(data.subarray(offset, end).toString());
      const names = checkPath(record.path);
      if (!Number.isSafeInteger(record.bytes) || record.bytes < 0) {
        throw new Error("bad archive record");
      }
      const start = end + 1;
      if (start + record.bytes > data.length) throw new Error("short archive");
      let dir = staging;
      for (const name of names.slice(0, -1)) {
        dir = join(dir, name);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const fd = openSync(
        join(dir, names.at(-1)),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        (record.mode & 0o755) | 0o600,
      );
      try {
        writeSync(fd, data.subarray(start, start + record.bytes));
      } finally {
        closeSync(fd);
      }
      offset = start + record.bytes;
    }
    const target = join(parent, parts.at(-1));
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

async function prepare(repo, home, limit) {
  const head = git(repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
    allowFail: true,
  });
  if (!head.ok) return { repo: false };
  const dir = mkdtempSync(join(tmpdir(), "hd-backup-"));
  try {
    return await prepareIn(dir, repo, home, limit, head.stdout.trim());
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function prepareIn(dir, repo, home, limit, head) {
  const parts = {};
  const branch = git(repo, ["symbolic-ref", "-q", "--short", "HEAD"], {
    allowFail: true,
  });

  const unpushed = git(repo, [
    "rev-list",
    "--count",
    "HEAD",
    "--branches",
    "--not",
    "--remotes",
  ]);
  if (Number(unpushed.stdout) > 0) {
    git(repo, [
      "bundle",
      "create",
      "-q",
      join(dir, "git"),
      "HEAD",
      "--branches",
      "--not",
      "--remotes",
    ]);
    const size = lstatSync(join(dir, "git")).size;
    parts.git = size > limit ? -1 : size;
  }

  // A copy of the index, so staged new files count as changes, and the
  // husk's own index does not change.
  const index = { GIT_INDEX_FILE: join(dir, "index") };
  const real = resolvePath(
    repo,
    git(repo, ["rev-parse", "--git-path", "index"]).stdout.trim(),
  );
  try {
    copyFileSync(real, index.GIT_INDEX_FILE);
  } catch {
    git(repo, ["read-tree", "HEAD"], { env: index });
  }
  git(repo, ["add", "-u", "--", "."], { env: index });
  const tracked = git(repo, ["write-tree"], { env: index }).stdout.trim();
  parts.changes = await gitToFile(
    repo,
    [...DIFF, "HEAD", tracked],
    join(dir, "changes"),
    limit,
  );

  const exclude = `:(exclude)${ORB_BACKUP.join("/")}`;
  const untracked = git(repo, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    "--",
    ".",
    exclude,
  ]).stdout.split("\0");
  let untrackedBytes = 0;
  for (const path of untracked.filter(Boolean)) {
    untrackedBytes += lstatSync(join(repo, path)).size;
  }
  if (untrackedBytes > limit) {
    parts.untracked = -1;
  } else if (untrackedBytes > 0 || untracked.length > 1) {
    git(repo, ["add", "-A", "--", ".", exclude], { env: index });
    const all = git(repo, ["write-tree"], { env: index }).stdout.trim();
    parts.untracked = await gitToFile(
      repo,
      [...DIFF, tracked, all],
      join(dir, "untracked"),
      limit,
    );
  }
  rmSync(index.GIT_INDEX_FILE, { force: true });

  if (isRealDir(home, SESSION)) {
    parts.session = archive(
      join(home, ...SESSION),
      join(dir, "session"),
      limit,
    );
  }
  if (isRealDir(repo, ORB_BACKUP)) {
    parts["orb-backup"] = archive(
      join(repo, ...ORB_BACKUP),
      join(dir, "orb-backup"),
      limit,
    );
  }
  for (const [name, size] of Object.entries(parts)) {
    if (size === 0) {
      delete parts[name];
      rmSync(join(dir, name), { force: true });
    }
  }
  return {
    dir,
    branch: branch.ok ? branch.stdout.trim() : null,
    head,
    parts,
  };
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_INPUT_BYTES) throw new Error("the backup is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Parses a backup file: a JSON header line, then the parts in its order. */
function parseBackup(data) {
  const end = data.indexOf(10);
  if (end < 0) throw new Error("the backup has no header");
  const header = JSON.parse(data.subarray(0, end).toString());
  if (header.version !== 1) throw new Error("unknown backup version");
  if (!/^[0-9a-f]{40}$/.test(header.head)) throw new Error("bad head commit");
  if (header.branch !== null && typeof header.branch !== "string") {
    throw new Error("bad branch");
  }
  const parts = {};
  let offset = end + 1;
  for (const { name, bytes } of header.parts) {
    if (!PART_NAMES.includes(name) || name in parts) {
      throw new Error(`bad backup part ${JSON.stringify(name)}`);
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("bad size");
    parts[name] = data.subarray(offset, offset + bytes);
    offset += bytes;
  }
  if (offset !== data.length) throw new Error("the backup has a bad size");
  return { branch: header.branch, head: header.head, parts };
}

async function restore(repo, home) {
  // The first line of stdin is the clone's Basic auth value, or empty. The
  // token relay does not run yet, so a fetch cannot use the credential
  // helper. As in the clone, the value goes to git in GIT_CONFIG_*
  // variables only, never in arguments, and git does not save it.
  const input = await readStdin();
  const newline = input.indexOf(10);
  if (newline < 0 || newline > 4096) throw new Error("no auth line");
  const auth = input.subarray(0, newline).toString();
  if (!/^[A-Za-z0-9+/=]*$/.test(auth)) throw new Error("bad auth line");
  const fetchEnv = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_1: auth ? `Authorization: Basic ${auth}` : "",
  };
  const { branch, head, parts } = parseBackup(input.subarray(newline + 1));
  if (!isRealDir(repo, [".git"])) throw new Error(`${repo} has no git repo`);
  const dir = mkdtempSync(join(tmpdir(), "hd-restore-"));
  try {
    let fetched = false;
    // The bundle and HEAD need commits that a remote branch had. A clone
    // from a template has only the base branch, so fetch the others.
    const fetchOrigin = () => {
      if (fetched) return;
      fetched = true;
      // Every branch: a clone can track only its base branch.
      git(repo, ["fetch", "--quiet", "origin", FETCH_ALL], {
        allowFail: true,
        env: fetchEnv,
      });
    };
    if (parts.git) {
      const bundle = join(dir, "git.bundle");
      writeFileSync(bundle, parts.git);
      if (
        !git(repo, ["bundle", "verify", "-q", bundle], { allowFail: true }).ok
      )
        fetchOrigin();
      const refs = git(repo, ["bundle", "unbundle", bundle]).stdout;
      for (const line of refs.split("\n").filter(Boolean)) {
        const [sha, ref] = line.split(" ");
        if (!ref?.startsWith("refs/heads/") || !/^[0-9a-f]{40}$/.test(sha)) {
          continue;
        }
        git(repo, ["check-ref-format", ref]);
        git(repo, ["update-ref", ref, sha]);
      }
    }
    const exists = () =>
      git(repo, ["cat-file", "-e", `${head}^{commit}`], { allowFail: true }).ok;
    if (!exists()) fetchOrigin();
    if (!exists()) throw new Error(`commit ${head} is not in the repo`);
    if (branch !== null) {
      if (branch.startsWith("-")) throw new Error("bad branch");
      git(repo, ["check-ref-format", "--branch", branch]);
      git(repo, ["checkout", "--quiet", "--force", "-B", branch, head, "--"]);
    } else {
      git(repo, ["checkout", "--quiet", "--force", "--detach", head, "--"]);
    }
    for (const name of ["changes", "untracked"]) {
      if (!parts[name]) continue;
      const patch = join(dir, name);
      writeFileSync(patch, parts[name]);
      git(repo, ["apply", "--binary", "--whitespace=nowarn", patch]);
    }
    if (parts.session) unarchive(parts.session, home, SESSION);
    if (parts["orb-backup"]) unarchive(parts["orb-backup"], repo, ORB_BACKUP);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { restored: true };
}

const [command, repo, home, limit] = process.argv.slice(1);
try {
  let result;
  if (command === "prepare" && repo && home && Number(limit) > 0) {
    result = await prepare(repo, home, Number(limit));
  } else if (command === "restore" && repo && home) {
    result = await restore(repo, home);
  } else {
    throw new Error(
      "usage: prepare <repo> <home> <limit> | restore <repo> <home>",
    );
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
  process.exitCode = 1;
}
