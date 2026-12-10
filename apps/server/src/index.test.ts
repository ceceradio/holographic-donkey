import { expect, test } from "bun:test";
import * as server from "./index.ts";

test("the server entry point loads", () => {
  expect(server).toEqual({});
});
