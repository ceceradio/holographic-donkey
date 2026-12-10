import { expect, test } from "bun:test";

// The root `bun run typecheck` checks only `.ts` files, without JSX or DOM
// types. This runs `tsc` with this app's tsconfig, so `bun run check` also
// checks the `.tsx` files.
test("apps/web type checks", () => {
  const result = Bun.spawnSync([
    "bunx",
    "tsc",
    "--noEmit",
    "-p",
    import.meta.dir,
  ]);
  const output = result.stdout.toString() + result.stderr.toString();
  expect(output).toBe("");
  expect(result.exitCode).toBe(0);
}, 60_000);
