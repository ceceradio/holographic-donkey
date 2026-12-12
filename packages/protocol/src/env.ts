import { z } from "zod";

// Secrets in a husk's environment (#80). The control plane gives a husk's
// entries to its host agent only in `env.response` (host-protocol.ts). Values
// never travel in a job, a job result, Redis, a log, an audit row, or an error
// message.

/**
 * The file that holds a husk's secrets, owner `husk`, mode 0600. The host
 * agent writes it with `formatEnvFile()` at each spawn and wake. Login and
 * interactive shells, the agent runner, and systemd units with
 * `EnvironmentFile=-/home/husk/.env` read it.
 */
export const HUSK_ENV_PATH = "/home/husk/.env";

/** A secret's name: a letter or `_`, then up to 127 letters, digits, or `_`. */
export const EnvNameSchema = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
    "expected a letter or _, then up to 127 letters, digits, or _",
  );

/**
 * Names a secret may not have. A husk or Holographic Donkey sets the first
 * five. Bash handles the others specially when a shell sources the env file
 * (#109): an assignment to `RANDOM`, `SRANDOM`, `OPTIND`, or `HISTCMD`
 * calculates the value as arithmetic, so a value such as `a[$(cmd)]` runs
 * `cmd`. `SHELLOPTS` and `BASHOPTS` are read-only, and `SHELLOPTS` after
 * `POSIXLY_CORRECT` ends the shell. `UID`, `EUID`, `PPID`, and
 * `BASH_VERSINFO` are read-only, and in POSIX mode an assignment to one ends
 * the shell (#144). Bash runs the value of `PROMPT_COMMAND` and `PS1` in an
 * interactive shell, and of `BASH_ENV` in a new bash process (#144). It also
 * runs the value of `PS0` and `PS2` in an interactive shell, of `PS4` with
 * `set -x`, of `ENV` in `bash --posix -i` and `sh -i`, and the message after
 * `?` in `MAILPATH` when the mail file changes. A bad `BASH_COMPAT` or
 * `BASH_XTRACEFD` prints an error in each new bash (#145).
 */
export const RESERVED_ENV_NAMES = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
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
] as const;

/** Prefixes a secret's name may not start with. `ANTHROPIC_` keeps model calls on the model proxy. */
export const RESERVED_ENV_NAME_PREFIXES = [
  "HD_",
  "ANTHROPIC_",
  "CLAUDE_",
] as const;

/**
 * True for a name in `RESERVED_ENV_NAMES` or with a prefix in
 * `RESERVED_ENV_NAME_PREFIXES`. The control plane refuses these names and
 * never sends them. The host agent and the agent runner skip them too.
 */
export function isReservedEnvName(name: string): boolean {
  return (
    (RESERVED_ENV_NAMES as readonly string[]).includes(name) ||
    RESERVED_ENV_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/** The most bytes a secret's value may have, in UTF-8. */
export const ENV_VALUE_MAX_BYTES = 65_536;

/**
 * A secret's value: 1 to `ENV_VALUE_MAX_BYTES` bytes of UTF-8 with no NUL
 * byte. Newlines are allowed, for example in a private key. Error messages
 * never contain the value.
 */
export const EnvValueSchema = z
  .string()
  .refine((value) => value.isWellFormed(), "expected valid UTF-8")
  .refine((value) => !value.includes("\0"), "expected no NUL byte")
  .refine((value) => {
    const bytes = Buffer.byteLength(value, "utf8");
    return bytes >= 1 && bytes <= ENV_VALUE_MAX_BYTES;
  }, `expected 1 to ${ENV_VALUE_MAX_BYTES} bytes`);

/** One secret in a husk's environment. */
export const EnvEntrySchema = z.strictObject({
  name: EnvNameSchema,
  value: EnvValueSchema,
});
export type EnvEntry = z.infer<typeof EnvEntrySchema>;

/** The first line of each file that `formatEnvFile()` makes. */
export const ENV_FILE_HEADER =
  "# Secrets from Holographic Donkey. The host agent replaces this file at each spawn and wake.";

/**
 * Makes the text of an env file: `ENV_FILE_HEADER`, then one `NAME="value"`
 * line for each entry, in the given order, without `export`. In the value, a
 * backslash goes before each `\`, `"`, `$`, and backtick, and a newline stays
 * as it is. Bash reads the file with `set -a; . file; set +a`, and systemd
 * with `EnvironmentFile=`. With no entries, the file has only the header.
 *
 * It throws if an entry's name or value is not valid; the error names the
 * entry, never its value. It does not skip reserved names: callers drop them
 * with `isReservedEnvName()` first.
 */
export function formatEnvFile(entries: readonly EnvEntry[]): string {
  const lines = [ENV_FILE_HEADER];
  for (const [index, entry] of entries.entries()) {
    if (!EnvEntrySchema.safeParse(entry).success) {
      const name = EnvNameSchema.safeParse(entry.name).success
        ? entry.name
        : `at index ${index}`;
      throw new Error(`The env entry ${name} is not valid.`);
    }
    const value = entry.value.replace(/[\\"$`]/g, "\\$&");
    lines.push(`${entry.name}="${value}"`);
  }
  return `${lines.join("\n")}\n`;
}
