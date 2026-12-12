import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENV_FILE_HEADER,
  ENV_VALUE_MAX_BYTES,
  EnvNameSchema,
  EnvValueSchema,
  formatEnvFile,
  isReservedEnvName,
} from "./env.ts";

// The #80 D3 test set: each value is one that a plausible wrong escape breaks.
const values: Record<string, string> = {
  SINGLE: "a'b",
  DOUBLE: 'x"y',
  DOLLAR: "$HOME and ${PATH}",
  BRACES: "${X}",
  BACKTICK: "`id` and $(id)",
  NEWLINE: "line1\nline2",
  BACKSLASH: "a\\b\\\\c\\",
  ESCAPED_QUOTE: '\\"',
  HASH: "#not a comment",
  SPACES: "  both ends  ",
  KEY: "-----BEGIN KEY-----\nabc\n-----END KEY-----\n",
};

test("bash reads back each value of formatEnvFile() exactly", () => {
  const dir = mkdtempSync(join(tmpdir(), "env-test-"));
  try {
    const file = join(dir, "env");
    const entries = Object.entries(values).map(([name, value]) => ({
      name,
      value,
    }));
    writeFileSync(file, formatEnvFile(entries), { mode: 0o600 });
    // Print each value NUL-terminated, so newlines and spaces stay visible.
    const script = `set -a; . "$1"; set +a; for n in ${Object.keys(values).join(" ")}; do printf '%s\\0' "\${!n}"; done`;
    const run = Bun.spawnSync(["bash", "-c", script, "bash", file], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", X: "expanded" },
    });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    const read = run.stdout.toString().split("\0").slice(0, -1);
    expect(read).toEqual(Object.values(values));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatEnvFile() writes one quoted line for each entry after the header", () => {
  expect(formatEnvFile([])).toBe(`${ENV_FILE_HEADER}\n`);
  expect(
    formatEnvFile([
      { name: "A", value: 'p$"`\\q' },
      { name: "B", value: "1" },
    ]),
  ).toBe(`${ENV_FILE_HEADER}\nA="p\\$\\"\\\`\\\\q"\nB="1"\n`);
});

test("formatEnvFile() refuses a bad entry without its value in the error", () => {
  const secret = "test-token-not-real";
  for (const entry of [
    { name: "BAD-NAME", value: secret },
    { name: "GOOD", value: `${secret}\0` },
  ]) {
    let message = "";
    try {
      formatEnvFile([entry]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/not valid/);
    expect(message).not.toContain(secret);
  }
});

test("names follow the #80 D7 rule", () => {
  for (const name of ["A", "_", "npm_token", `A${"b".repeat(127)}`]) {
    expect(EnvNameSchema.safeParse(name).success).toBe(true);
  }
  for (const name of ["", "1A", "A-B", "A B", "É", `A${"b".repeat(128)}`]) {
    expect(EnvNameSchema.safeParse(name).success).toBe(false);
  }
});

test("reserved names cover the proxy settings and the husk's own variables", () => {
  for (const name of [
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "SHELL",
    "HD_X",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  ]) {
    expect(isReservedEnvName(name)).toBe(true);
  }
  // Only exact names and prefixes, matched with case.
  for (const name of ["HOMEDIR", "MY_PATH", "home", "anthropic_key", "HD"]) {
    expect(isReservedEnvName(name)).toBe(false);
  }
});

test("reserved names cover the bash names whose assignment runs code or ends the shell (#109, #144, #145)", () => {
  for (const name of [
    "RANDOM",
    "SRANDOM",
    "OPTIND",
    "HISTCMD",
    "SHELLOPTS",
    "BASHOPTS",
    "POSIXLY_CORRECT",
    "UID",
    "EUID",
    "PPID",
    "BASH_VERSINFO",
    "PROMPT_COMMAND",
    "PS1",
    "BASH_ENV",
    "PS0",
    "PS2",
    "PS4",
    "ENV",
    "MAILPATH",
    "BASH_COMPAT",
    "BASH_XTRACEFD",
  ]) {
    expect(isReservedEnvName(name)).toBe(true);
    // Bash names match with case, as the rule does: these are ordinary names.
    expect(isReservedEnvName(name.toLowerCase())).toBe(false);
    expect(isReservedEnvName(`${name}_X`)).toBe(false);
  }
  // #109 decided not to reserve LD_*.
  expect(isReservedEnvName("LD_PRELOAD")).toBe(false);
  expect(isReservedEnvName("LD_LIBRARY_PATH")).toBe(false);
});

test("bash runs no code from a value and does not stop for any bash variable name that is not reserved", () => {
  const dir = mkdtempSync(join(tmpdir(), "env-test-"));
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  try {
    const names = Bun.spawnSync(["bash", "--norc", "-c", "compgen -v"], { env })
      .stdout.toString()
      .split("\n")
      // compgen -v in a new shell does not list these names, because they are not set.
      .concat([
        "PROMPT_COMMAND",
        "PS1",
        "BASH_ENV",
        "PS0",
        "PS2",
        "PS4",
        "ENV",
        "MAILPATH",
        "BASH_COMPAT",
        "BASH_XTRACEFD",
      ])
      .filter((name) => name !== "" && !isReservedEnvName(name));
    expect(names).toContain("SECONDS");
    const marker = join(dir, "ran");
    const file = join(dir, "env");
    // The second value is for MAILPATH: bash runs the message after "?" when
    // the file "mail" in the current directory changes.
    const values = [`a[$(touch ${marker})]`, `mail?$(touch ${marker})`];
    // Source the file, then start these shells:
    // - An interactive bash that reads a command (PS0, PS1, PROMPT_COMMAND),
    //   a command on more than one line (PS2), and changes the mail file
    //   (MAILPATH). Bash remembers the start time as the mail file's time, so
    //   the new time is in the future.
    // - An interactive bash in POSIX mode and an interactive sh (ENV).
    // - A non-interactive bash with set -x (BASH_ENV, PS4).
    const input =
      "true\nif true\nthen true\nfi\necho x > mail; touch -m -d tomorrow mail\n";
    const script = [
      'set -a; . "$1"; set +a; rm -f mail',
      `printf '${input}' | MAILCHECK=0 bash --norc -i >/dev/null 2>&1`,
      "bash --norc --posix -i </dev/null >/dev/null 2>&1",
      "sh -i </dev/null >/dev/null 2>&1",
      "bash --norc -xc true 2>/dev/null",
    ].join("\n");
    for (const mode of ["normal", "posix"]) {
      for (const name of names) {
        for (const value of values) {
          writeFileSync(file, formatEnvFile([{ name, value }]));
          const run = Bun.spawnSync(
            [
              "bash",
              "--norc",
              ...(mode === "posix" ? ["--posix"] : []),
              "-c",
              script,
              "bash",
              file,
            ],
            { env, cwd: dir },
          );
          // A read-only name prints "readonly variable". In POSIX mode, the
          // shell also exits with 127. A bad BASH_COMPAT prints an error.
          const result = {
            mode,
            name,
            value,
            stderr: run.stderr.toString(),
            exitCode: run.exitCode,
            ran: existsSync(marker),
          };
          expect(result).toEqual({
            mode,
            name,
            value,
            stderr: "",
            exitCode: 0,
            ran: false,
          });
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("values are 1 to 65,536 UTF-8 bytes with no NUL", () => {
  expect(EnvValueSchema.safeParse("x").success).toBe(true);
  expect(EnvValueSchema.safeParse("a\nb").success).toBe(true);
  expect(
    EnvValueSchema.safeParse("x".repeat(ENV_VALUE_MAX_BYTES)).success,
  ).toBe(true);
  expect(EnvValueSchema.safeParse("").success).toBe(false);
  expect(EnvValueSchema.safeParse("a\0b").success).toBe(false);
  // Counted in bytes, not characters: 32,769 two-byte characters is too long.
  expect(
    EnvValueSchema.safeParse("é".repeat(ENV_VALUE_MAX_BYTES / 2 + 1)).success,
  ).toBe(false);
  // A lone surrogate is not UTF-8.
  expect(EnvValueSchema.safeParse("\ud800").success).toBe(false);
});
