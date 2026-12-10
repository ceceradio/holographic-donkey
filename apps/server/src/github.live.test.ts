import { expect, test } from "bun:test";
import { RealGithubApp } from "./github.ts";

// Runs against a real test GitHub App installed on a scratch repo. Skipped
// unless these are set (CI does not set them):
//   HD_TEST_GITHUB_APP_ID, HD_TEST_GITHUB_APP_SLUG,
//   HD_TEST_GITHUB_APP_PRIVATE_KEY_FILE, HD_TEST_GITHUB_INSTALLATION_ID,
//   HD_TEST_GITHUB_REPO (owner/name, the scratch repo),
//   HD_TEST_GITHUB_OTHER_REPO (owner/name, a repo the installation also reaches)
const env = process.env;
const ready = [
  "HD_TEST_GITHUB_APP_ID",
  "HD_TEST_GITHUB_APP_SLUG",
  "HD_TEST_GITHUB_APP_PRIVATE_KEY_FILE",
  "HD_TEST_GITHUB_INSTALLATION_ID",
  "HD_TEST_GITHUB_REPO",
  "HD_TEST_GITHUB_OTHER_REPO",
].every((name) => env[name]);

test.skipIf(!ready)(
  "an installation token reaches only the project's repo",
  async () => {
    const app = new RealGithubApp({
      appId: env.HD_TEST_GITHUB_APP_ID as string,
      slug: env.HD_TEST_GITHUB_APP_SLUG as string,
      clientId: "unused",
      clientSecret: "unused",
      privateKey: await Bun.file(
        env.HD_TEST_GITHUB_APP_PRIVATE_KEY_FILE as string,
      ).text(),
    });
    const repo = env.HD_TEST_GITHUB_REPO as string;
    const { token, expiresAt } = await app.installationToken(
      Number(env.HD_TEST_GITHUB_INSTALLATION_ID),
      repo,
      "read",
    );
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    const get = (path: string) =>
      fetch(`https://api.github.com/repos/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    expect((await get(repo)).status).toBe(200);
    expect((await get(env.HD_TEST_GITHUB_OTHER_REPO as string)).status).toBe(
      404,
    );
  },
);
