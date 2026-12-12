import { beforeEach, describe, expect, test } from "bun:test";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
} from "../test-dom.tsx";
import {
  GithubPage,
  githubAppSetupPrompt,
  isGithubUrl,
  ProjectsPage,
} from "./projects.tsx";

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
  test("with no GitHub App, disables Connect GitHub and shows the reason and the setup prompt", async () => {
    const page = await openGithubPage(null);
    expect(button(page, "Connect GitHub").disabled).toBe(true);
    expect(page.textContent).toContain("This server has no GitHub App yet");
    expect(page.querySelectorAll("a")).toHaveLength(0);
    const prompt = page.querySelector("pre")?.textContent ?? "";
    expect(prompt).toBe(githubAppSetupPrompt("http://localhost"));

    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    try {
      await step(() => button(page, "Copy prompt").click());
      expect(copied).toBe(prompt);
      expect(button(page, "Copied")).toBeDefined();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("tells the user to copy the prompt by hand if the copy fails", async () => {
    const page = await openGithubPage(null);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    try {
      await step(() => button(page, "Copy prompt").click());
      await settle();
      expect(page.querySelector('[role="status"]')?.textContent).toBe(
        "The copy did not work. Select the prompt and copy it by hand.",
      );
      expect(button(page, "Copy prompt")).toBeDefined();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("links to the GitHub App install page on github.com", async () => {
    const url = "https://github.com/apps/hd/installations/new";
    const page = await openGithubPage(url);
    const links = page.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(url);
    expect(page.textContent).not.toContain("no GitHub App");
    expect(page.querySelector("pre")).toBeNull();
    expect(button(page, "Connect GitHub").disabled).toBe(false);
  });

  test("shows the server's message when connect answers 409", async () => {
    const page = await openGithubPage(
      "https://github.com/apps/hd/installations/new",
    );
    net.answer("POST /api/github/connect", {
      status: 409,
      body: {
        error: {
          code: "github-not-connected",
          message: "No GitHub App is configured.",
        },
      },
    });
    await step(() => button(page, "Connect GitHub").click());
    await settle();
    const alert = page.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("No GitHub App is configured.");
  });

  test("shows no install link for a URL that is not on github.com", async () => {
    const page = await openGithubPage("https://github.test/apps/hd");
    expect(page.querySelectorAll("a")).toHaveLength(0);
    expect(page.textContent).not.toContain("no GitHub App");
  });
});

describe("githubAppSetupPrompt", () => {
  // The values that apps/server uses: the callback route in routes/github.ts,
  // repoPermissions in github.ts, and the variables in config.ts.
  test("names the server's URLs, permissions, and variables", () => {
    const prompt = githubAppSetupPrompt("https://hd.example.lan");
    for (const part of [
      "Homepage URL: https://hd.example.lan\n",
      "Callback URL: https://hd.example.lan/api/github/callback\n",
      "The server has no webhook URL.",
      "Contents: Read and write.",
      "Pull requests: Read and write.",
      "GITHUB_APP_ID:",
      "GITHUB_APP_SLUG:",
      "GITHUB_APP_CLIENT_ID:",
      "GITHUB_APP_CLIENT_SECRET:",
      "GITHUB_APP_PRIVATE_KEY_FILE:",
      "WEB_ORIGIN must be https://hd.example.lan.",
    ]) {
      expect(prompt).toContain(part);
    }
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

describe("project template", () => {
  const project = (ownerUserId: string) => ({
    id: "proj-1",
    repo: "owner/repo",
    baseBranch: "main",
    huskSize: { cpus: 2, memoryMiB: 4096, diskGiB: 20 },
    githubIdentity: "creator",
    ownerUserId,
    createdAt: "2026-12-10T00:00:00Z",
    template: {
      state: "failed",
      commit: "9f3c2a1b7e6d5c4b",
      builtAt: "2026-12-10T00:00:00Z",
      reason: "setup exited with code 1",
    },
  });
  const me = {
    id: "user-alice",
    username: "alice",
    displayName: "Alice",
    isAdmin: false,
  };

  async function openProjects(ownerUserId: string) {
    net.answer("GET /api/projects", {
      status: 200,
      body: { projects: [project(ownerUserId)] },
    });
    net.answer("GET /api/github/repos", { status: 200, body: { repos: [] } });
    const page = await render(<ProjectsPage me={me} />);
    await settle();
    return page;
  }

  test("shows a failed build with its reason, and the owner rebuilds", async () => {
    const page = await openProjects(me.id);
    expect(page.textContent).toContain("Failed at commit 9f3c2a1");
    expect(page.querySelector(".template-reason")?.textContent).toBe(
      "setup exited with code 1",
    );
    net.answer("POST /api/projects/proj-1/rebuild", {
      status: 202,
      body: { project: project(me.id) },
    });
    await step(() => button(page, "Rebuild").click());
    await settle();
    expect(net.sent("POST /api/projects/proj-1/rebuild")).toHaveLength(1);
  });

  test("has no rebuild button for a user who is not the owner", async () => {
    const page = await openProjects("user-bob");
    expect(() => button(page, "Rebuild")).toThrow();
  });
});
