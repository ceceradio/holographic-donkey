import { expect, test } from "bun:test";
import { createLogger } from "./log.ts";

test("fields with secret names are redacted, whatever their values look like", () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));
  const secrets = {
    password: "plain words one",
    newPassword: "plain words two",
    csrfToken: "plainvaluethree",
    authorization: "Basic plainfour",
    code: "123456",
    state: "plainstatesix",
    totpCode: "654321",
    value: "plainvalueeight",
    clientSecret: "plainsecretnine",
  };
  log.info("event", {
    ...secrets,
    nested: { sessionToken: "plainnestedten" },
    route: "/api/x",
  });
  const text = lines.join("\n");
  for (const value of [...Object.values(secrets), "plainnestedten"]) {
    expect(text).not.toContain(value);
  }
  expect(JSON.parse(lines[0] as string).route).toBe("/api/x");
});
