import { expect, test } from "bun:test";
import { ENV_FILE_HEADER, formatEnvFile } from "@holographic-donkey/protocol";
import { parseEnvFile } from "./env-file.ts";

test("parseEnvFile() gives back each entry that formatEnvFile() wrote", () => {
  // The #80 D3 test set. packages/protocol tests that bash reads the same values.
  const entries = Object.entries({
    SINGLE: "a'b",
    DOUBLE: 'x"y',
    DOLLAR: `$HOME and \${PATH}`,
    BACKTICK: "`id` and $(id)",
    NEWLINE: "line1\nline2",
    BACKSLASH: "a\\b\\\\c\\",
    ESCAPED_QUOTE: '\\"',
    LITERAL_N: "a\\nb",
    HASH: "#not a comment",
    COMMENT_LINE: 'x\n# not a comment\nB="not an entry"',
    SPACES: "  both ends  ",
    KEY: "-----BEGIN KEY-----\nabc\n-----END KEY-----\n",
  }).map(([name, value]) => ({ name, value }));
  expect(parseEnvFile(formatEnvFile(entries))).toEqual({ ok: true, entries });
  expect(parseEnvFile(formatEnvFile([]))).toEqual({ ok: true, entries: [] });
});

test("a later entry replaces an earlier one with the same name, as in bash", () => {
  expect(parseEnvFile('A="1"\n\nB="2"\nA="3"')).toEqual({
    ok: true,
    entries: [
      { name: "B", value: "2" },
      { name: "A", value: "3" },
    ],
  });
});

test("text that bash could read in a different way does not parse, and the failure gives the line", () => {
  const cases: [string, number][] = [
    ['A="$HOME"', 1],
    ['A="`id`"', 1],
    ['A="$(id)"', 1],
    ['A="x\\ny"', 1],
    ['A="x\\\ny"', 1],
    ["A=plain", 1],
    ["A='single'", 1],
    ['export A="1"', 1],
    [' A="1"', 1],
    ['A="1" # comment', 1],
    ['A="1"B="2"', 1],
    ['A="1"\r', 1],
    ['A=""', 1],
    ['A="open', 1],
    [`${ENV_FILE_HEADER}\nA="1"\nB="two\nlines"\nC="\${X}"`, 5],
    [`${ENV_FILE_HEADER}\nA="two\nlines\nthen $X"`, 4],
    [`B="1"\nA="unterminated\nvalue`, 2],
  ];
  for (const [text, line] of cases) {
    expect({ text, parsed: parseEnvFile(text) }).toEqual({
      text,
      parsed: { ok: false, line },
    });
  }
});
