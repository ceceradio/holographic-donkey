import { type EnvEntry, EnvEntrySchema } from "@holographic-donkey/protocol";

/** The result of `parseEnvFile()`. A failure gives a line number, never the text. */
export type ParsedEnvFile =
  | { ok: true; entries: EnvEntry[] }
  | { ok: false; line: number };

// A backslash goes before these characters in a value (#80 D3).
const ESCAPED = new Set(["\\", '"', "$", "`"]);
const ASSIGNMENT = /([A-Za-z_][A-Za-z0-9_]*)="/y;
const PLAIN = /[^"\\$`\n]+/y;

/**
 * Reads the text that `formatEnvFile()` (packages/protocol) writes: comment
 * lines that start with `#`, empty lines, and `NAME="value"` entries. In a
 * value, a backslash comes only before `\`, `"`, `$`, or a backtick, and a
 * newline stays as it is. For each such file, the entries are the values that
 * `set -a; . file` gives in bash. Text that bash could read in a different
 * way, such as `$X`, a command, `export`, or a backslash before another
 * character, does not parse. A later entry with the same name replaces an
 * earlier one, as in bash.
 */
export function parseEnvFile(text: string): ParsedEnvFile {
  const entries = new Map<string, EnvEntry>();
  let at = 0;
  let line = 1;
  const fail = (failedLine: number): ParsedEnvFile => ({
    ok: false,
    line: failedLine,
  });
  while (at < text.length) {
    if (text[at] === "#") {
      const end = text.indexOf("\n", at);
      if (end === -1) break;
      at = end + 1;
      line++;
      continue;
    }
    if (text[at] === "\n") {
      at++;
      line++;
      continue;
    }
    const entryLine = line;
    ASSIGNMENT.lastIndex = at;
    const name = ASSIGNMENT.exec(text)?.[1];
    if (name === undefined) return fail(entryLine);
    at = ASSIGNMENT.lastIndex;
    let value = "";
    for (;;) {
      PLAIN.lastIndex = at;
      const plain = PLAIN.exec(text)?.[0];
      if (plain !== undefined) {
        value += plain;
        at += plain.length;
      }
      const char = text[at];
      if (char === undefined) return fail(entryLine);
      if (char === '"') {
        at++;
        break;
      }
      if (char === "\n") {
        value += char;
        at++;
        line++;
        continue;
      }
      if (char !== "\\") return fail(line);
      const escaped = text[at + 1];
      if (escaped === undefined || !ESCAPED.has(escaped)) return fail(line);
      value += escaped;
      at += 2;
    }
    if (at < text.length && text[at] !== "\n") return fail(line);
    at++;
    line++;
    const entry = { name, value };
    if (!EnvEntrySchema.safeParse(entry).success) return fail(entryLine);
    entries.delete(name);
    entries.set(name, entry);
  }
  return { ok: true, entries: [...entries.values()] };
}
