import { expect, test } from "bun:test";

test("the server entry point loads", async () => {
  await expect(import("./index.ts")).resolves.toBeDefined();
});
