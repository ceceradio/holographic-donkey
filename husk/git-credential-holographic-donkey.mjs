#!/usr/bin/env node
// A git credential helper that gets a short-lived GitHub token for each git
// command from the host agent's token relay. Only the project's repos get a
// token; the control plane refuses the rest.
//
// Install it for github.com with the path sent to the helper, so it knows the repo:
//   git config --system credential.https://github.com.helper <this file>
//   git config --system credential.https://github.com.useHttpPath true
//
// It asks for a `read` token, and for a `write` token only when a `git push`
// started it. Git does not tell a helper which command runs, so the helper
// looks at its parent processes. HD_GIT_PERMISSION forces `read` or `write`.
// HD_RELAY_SOCKET overrides the relay socket.

import { readFileSync } from "node:fs";
import { request } from "node:http";

const socket =
  process.env.HD_RELAY_SOCKET ?? "/run/holographic-donkey/relay.sock";
const permission =
  process.env.HD_GIT_PERMISSION ?? (startedByPush() ? "write" : "read");

/** True when a parent process is `git push`. */
function startedByPush() {
  let pid = process.ppid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    let argv;
    let stat;
    try {
      argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return false;
    }
    if (argv[0]?.split("/").pop() === "git" && argv.includes("push")) {
      return true;
    }
    // The fields after the command name in parentheses: state, then ppid.
    pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  }
  return false;
}

function fail(message) {
  process.stderr.write(`git-credential-holographic-donkey: ${message}\n`);
  process.exit(1);
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () =>
      resolve(Buffer.concat(chunks).toString("utf8")),
    );
  });
}

function askRelay(body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: socket,
        path: "/token",
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new Error(`the relay answered ${res.statusCode}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

// Git sends `get`, `store`, or `erase`. Tokens are fetched fresh each time, so
// only `get` does anything.
if (process.argv[2] !== "get") process.exit(0);

const fields = Object.fromEntries(
  (await readStdin())
    .split("\n")
    .filter((line) => line.includes("="))
    .map((line) => [
      line.slice(0, line.indexOf("=")),
      line.slice(line.indexOf("=") + 1),
    ]),
);
// Leave other hosts to other helpers.
if (fields.protocol !== "https" || fields.host !== "github.com")
  process.exit(0);
if (!fields.path) {
  fail("git sent no repo path; set credential.useHttpPath to true");
}
const repo = fields.path.replace(/\.git$/, "").replace(/\/$/, "");

let response;
try {
  response = await askRelay({ kind: "github", repo, permission });
} catch (error) {
  fail(`cannot reach the token relay at ${socket}: ${error.message}`);
}
if (!response.ok) {
  fail(`no token for ${repo}: ${response.error?.message ?? "refused"}`);
}
const expiry = Math.floor(Date.parse(response.expiresAt) / 1000);
process.stdout.write(
  `username=x-access-token\npassword=${response.token}\npassword_expiry_utc=${expiry}\n`,
);
