import { beforeEach, describe, expect, test } from "bun:test";
import {
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
} from "../test-dom.tsx";
import { GithubPage, isGithubUrl } from "./projects.tsx";

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
  history.replaceState(null, "", "/settings/github");
});

async function openGithubPage(installUrl: string | null) {
  net.answer("GET /api/github/connection", {
    status: 200,
    body: { connection: null, installUrl },
  });
  const page = await render(<GithubPage />);
  await settle();
  return page;
}

describe("Settings › GitHub", () => {
  test("says the server has no GitHub App when installUrl is null", async () => {
    const page = await openGithubPage(null);
    expect(page.textContent).toContain("This server has no GitHub App");
    expect(page.querySelectorAll("a")).toHaveLength(0);
  });

  test("links to the GitHub App install page on github.com", async () => {
    const url = "https://github.com/apps/hd/installations/new";
    const page = await openGithubPage(url);
    const links = page.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(url);
    expect(page.textContent).not.toContain("no GitHub App");
  });

  test("shows no install link for a URL that is not on github.com", async () => {
    const page = await openGithubPage("https://github.test/apps/hd");
    expect(page.querySelectorAll("a")).toHaveLength(0);
    expect(page.textContent).not.toContain("no GitHub App");
  });
});

describe("isGithubUrl", () => {
  test("accepts only https://github.com/ URLs", () => {
    expect(isGithubUrl(null)).toBe(false);
    expect(isGithubUrl("https://github.com/apps/hd")).toBe(true);
    expect(isGithubUrl("https://github.com.evil.test/")).toBe(false);
    expect(isGithubUrl("javascript:alert(1)")).toBe(false);
  });
});
