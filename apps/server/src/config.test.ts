import { expect, test } from "bun:test";
import { ConfigError, checkDomains, loadConfig } from "./config.ts";

test("the server refuses portals on the web UI's registrable domain", () => {
  expect(() =>
    checkDomains("https://hd.example.lan", "husks.example-portals.lan"),
  ).not.toThrow();
  for (const portal of [
    "husks.example.lan",
    "*.husks.example.lan",
    "example.lan",
    "a.b.example.lan",
  ]) {
    expect(() => checkDomains("https://hd.example.lan", portal)).toThrow(
      ConfigError,
    );
  }
  // Public suffixes count: two sites under github.io are different domains.
  expect(() => checkDomains("https://hd.co.uk", "portals.co.uk")).not.toThrow();
  expect(() => checkDomains("https://a.hd.co.uk", "b.hd.co.uk")).toThrow();
  expect(() => checkDomains("http://hd.example.lan", "p.other.lan")).toThrow(
    "https",
  );
});

test("the web and husk listeners need different ports", async () => {
  const env = {
    WEB_ORIGIN: "https://hd.example.lan",
    PORTAL_DOMAIN: "husks.example-portals.lan",
  };
  const config = await loadConfig(env);
  expect(config.webListen.port).not.toBe(config.huskListen.port);
  await expect(
    loadConfig({
      ...env,
      WEB_LISTEN: "0.0.0.0:3000",
      HUSK_LISTEN: "0.0.0.0:3000",
    }),
  ).rejects.toThrow(ConfigError);
  await expect(
    loadConfig({ ...env, PORTAL_DOMAIN: "portals.example.lan" }),
  ).rejects.toThrow("registrable domain");
});
