import { type FormEvent, useEffect, useState } from "react";
import {
  ApiError,
  api,
  errorText,
  type HuskSize,
  type Project,
  type Repo,
  type Thread,
  type User,
} from "../api.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { ErrorText, Field, formatTime, useAction, useLoad } from "../ui.tsx";
import { SecretsEditor } from "./secrets.tsx";

type Connection = {
  connection: { login: string; connectedAt: string } | null;
  /** Null when the server has no GitHub App. */
  installUrl: string | null;
};

/** Settings › GitHub: connect, see, and disconnect the GitHub account. */
export function GithubPage() {
  const location = useLocation();
  const [result] = useState(() => new URLSearchParams(location.split("?")[1]));
  useEffect(() => {
    // Show the callback result once, and keep it out of the history.
    if (location.includes("?")) navigate("/settings/github", true);
  }, [location]);
  const github = useLoad(
    () => api.get<Connection>("/api/github/connection"),
    [],
  );
  const action = useAction();
  const connection = github.data?.connection;
  const noApp = github.data?.installUrl === null;
  const error = result.get("error");
  return (
    <>
      <h1>GitHub</h1>
      {result.get("connected") === "1" && (
        <p className="ok" role="status">
          GitHub is connected.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          GitHub did not connect ({error}). Try again.
        </p>
      )}
      <ErrorText error={github.error ?? action.error} />
      {github.data && (
        <section className="panel">
          <h2>Your GitHub account</h2>
          {connection ? (
            <div className="row">
              <span>
                Connected as <strong>@{connection.login}</strong>
              </span>
              <span className="muted">
                since {formatTime(connection.connectedAt)}
              </span>
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    await api.sensitive(() =>
                      api.delete("/api/github/connection"),
                    );
                    github.reload();
                  })
                }
              >
                Disconnect
              </button>
            </div>
          ) : (
            <>
              <p className="muted">
                Connect GitHub so agents can clone your repos and push branches
                as you.
              </p>
              <div className="row wrap">
                <button
                  type="button"
                  className="primary"
                  disabled={action.busy || noApp}
                  onClick={() =>
                    action.run(
                      async () => {
                        const { url } = await api.post<{ url: string }>(
                          "/api/github/connect",
                        );
                        if (!isGithubUrl(url)) {
                          throw new Error(
                            "The server sent a URL that is not on GitHub.",
                          );
                        }
                        window.location.assign(url);
                      },
                      // The server sends this code also when it has no
                      // GitHub App, so its own message is the correct one.
                      (cause) =>
                        cause instanceof ApiError &&
                        cause.code === "github-not-connected"
                          ? cause.message
                          : errorText(cause),
                    )
                  }
                >
                  Connect GitHub
                </button>
                {noApp && (
                  <span className="notice">
                    This server has no GitHub App yet, so you cannot connect
                    GitHub.
                  </span>
                )}
              </div>
            </>
          )}
          {github.data.installUrl === null ? (
            <GithubAppSetup origin={window.location.origin} />
          ) : (
            isGithubUrl(github.data.installUrl) && (
              <p className="muted small">
                A repo must also have the GitHub App installed.{" "}
                <a
                  href={github.data.installUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Install the GitHub App
                </a>
              </p>
            )
          )}
        </section>
      )}
    </>
  );
}

/** The setup prompt for an admin, with a copy button. */
function GithubAppSetup({ origin }: { origin: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const prompt = githubAppSetupPrompt(origin);
  return (
    <div className="app-setup">
      <p className="muted small">
        An admin can give this prompt to a coding agent, such as Claude Code, to
        set up a GitHub App for this server.
      </p>
      <pre>{prompt}</pre>
      <button
        type="button"
        onClick={() =>
          navigator.clipboard.writeText(prompt).then(
            () => {
              setCopied(true);
              setCopyFailed(false);
            },
            () => setCopyFailed(true),
          )
        }
      >
        {copied ? "Copied" : "Copy prompt"}
      </button>
      {copyFailed && (
        <p className="notice" role="status">
          The copy did not work. Select the prompt and copy it by hand.
        </p>
      )}
    </div>
  );
}

/**
 * Tells a coding agent how to register a GitHub App for the server at
 * `origin`. The URLs, permissions, and variables come from `apps/server`:
 * the callback route, `repoPermissions`, and `loadConfig`. The server has
 * no webhook route, because GitHub cannot reach a LAN server (PLAN.md).
 */
export function githubAppSetupPrompt(origin: string): string {
  return `Set up a GitHub App for the Holographic Donkey server at ${origin}.

1. On GitHub, register a new GitHub App (Settings > Developer settings > GitHub Apps > New GitHub App) with these settings:
   - Homepage URL: ${origin}
   - Callback URL: ${origin}/api/github/callback
   - Webhook: clear "Active". The server has no webhook URL. GitHub cannot reach it on the LAN, so it polls GitHub.
   - Repository permissions: Contents: Read and write. Pull requests: Read and write. GitHub adds Metadata: Read-only.
2. Generate a client secret and a private key for the app. Do not print them, and do not commit them.
3. Set these environment variables for the server:
   - GITHUB_APP_ID: the App ID.
   - GITHUB_APP_SLUG: the app's slug, from https://github.com/apps/<slug>.
   - GITHUB_APP_CLIENT_ID: the Client ID.
   - GITHUB_APP_CLIENT_SECRET: the client secret.
   - GITHUB_APP_PRIVATE_KEY_FILE: the path of the private key .pem file.
   - WEB_ORIGIN must be ${origin}.
4. Restart the server, because it reads these variables when it starts.
5. Install the app on the accounts or organizations whose repos the agents use.`;
}

/** True for a URL on GitHub itself, so the UI never follows another link. */
export function isGithubUrl(url: string | null) {
  return url?.startsWith("https://github.com/") ?? false;
}

/** How often the page reads the projects again while a template builds. */
const BUILD_POLL_MS = 5000;
const DEFAULT_SIZE: HuskSize = { cpus: 2, memoryMiB: 4096, diskGiB: 20 };

export function ProjectsPage({ me }: { me: User }) {
  const projects = useLoad(
    () => api.get<{ projects: Project[] }>("/api/projects"),
    [],
  );
  const action = useAction();
  const building = projects.data?.projects.some(
    (project) => project.template?.state === "building",
  );
  const { reload } = projects;
  useEffect(() => {
    // The API sends no event when a build ends, so read the projects again.
    if (!building) return;
    const timer = setInterval(reload, BUILD_POLL_MS);
    return () => clearInterval(timer);
  }, [building, reload]);
  return (
    <>
      <h1>Projects</h1>
      <NewProject onCreated={projects.reload} />
      <ErrorText error={projects.error ?? action.error} />
      <ul className="cards">
        {projects.data?.projects.map((project) => (
          <li key={project.id} className="panel">
            <div className="row">
              <strong className="grow">{project.repo}</strong>
              <button
                type="button"
                className="primary"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    const { thread } = await api.post<{ thread: Thread }>(
                      "/api/threads",
                      { projectId: project.id },
                    );
                    navigate(`/threads/${encodeURIComponent(thread.id)}`);
                  })
                }
              >
                New thread
              </button>
              <button
                type="button"
                className="danger"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    await api.delete(
                      `/api/projects/${encodeURIComponent(project.id)}`,
                    );
                    projects.reload();
                  })
                }
              >
                Delete
              </button>
            </div>
            <div className="muted">
              Base branch <code>{project.baseBranch}</code> · husk{" "}
              {project.huskSize.cpus} CPUs, {project.huskSize.memoryMiB / 1024}{" "}
              GiB memory, {project.huskSize.diskGiB} GiB disk · pushes as{" "}
              {project.githubIdentity === "creator"
                ? "the thread's creator"
                : "the GitHub App bot"}
            </div>
            <TemplateStatus
              project={project}
              isOwner={project.ownerUserId === me.id}
              onRebuilt={projects.reload}
            />
            <ProjectSecrets projectId={project.id} />
          </li>
        ))}
      </ul>
      {projects.data?.projects.length === 0 && (
        <p className="muted">No projects yet.</p>
      )}
    </>
  );
}

/** The short form of a commit, as GitHub shows it. */
const shortCommit = (commit: string | null) => commit?.slice(0, 7) ?? "unknown";

/** The project's newest setup template build, and a rebuild button for the owner. */
function TemplateStatus({
  project,
  isOwner,
  onRebuilt,
}: {
  project: Project;
  isOwner: boolean;
  onRebuilt: () => void;
}) {
  const action = useAction();
  const template = project.template;
  let state: string;
  if (!template) state = "Not built yet.";
  else if (template.state === "building") {
    state = `Building at commit ${shortCommit(template.commit)}. New threads wait until it is ready.`;
  } else if (template.state === "ready") {
    state = `Ready at commit ${shortCommit(template.commit)}, built ${formatTime(template.builtAt)}.`;
  } else {
    state = `Failed at commit ${shortCommit(template.commit)}, ${formatTime(template.builtAt)}. New husks start without setup until a build succeeds.`;
  }
  return (
    <div className={`template template-${template?.state ?? "none"}`}>
      <div className="row">
        <span className="grow">
          <strong>Setup template:</strong> {state}
        </span>
        {isOwner && (
          <button
            type="button"
            className="small"
            disabled={action.busy || template?.state === "building"}
            onClick={() =>
              action.run(async () => {
                await api.post(
                  `/api/projects/${encodeURIComponent(project.id)}/rebuild`,
                  {},
                );
                onRebuilt();
              })
            }
          >
            Rebuild
          </button>
        )}
      </div>
      {template?.state === "failed" && template.reason && (
        <pre className="template-reason">{template.reason}</pre>
      )}
      <ErrorText error={action.error} />
    </div>
  );
}

/** A project's secrets, loaded when the user opens the section. */
function ProjectSecrets({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="secrets"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Secrets</summary>
      {open && (
        <SecretsEditor
          path={`/api/projects/${encodeURIComponent(projectId)}/secrets`}
          about={
            <>
              Values go to <code>~/.env</code> in each husk of this project, and{" "}
              <code>.agents/setup</code> gets them during a template build.
              Anyone you share a thread with can read them in its terminal. A
              change rebuilds the project's template, so the next new husk waits
              for setup.
            </>
          }
        />
      )}
    </details>
  );
}

function NewProject({ onCreated }: { onCreated: () => void }) {
  const repos = useLoad(
    () => api.get<{ repos: Repo[] }>("/api/github/repos"),
    [],
  );
  const [repo, setRepo] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [size, setSize] = useState(DEFAULT_SIZE);
  const [identity, setIdentity] =
    useState<Project["githubIdentity"]>("creator");
  const action = useAction();
  const notConnected =
    repos.error !== null && repos.data === undefined && !repos.loading;
  const selected = repos.data?.repos.find((r) => r.repo === repo);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      await api.post("/api/projects", {
        repo,
        ...(baseBranch.trim() ? { baseBranch: baseBranch.trim() } : {}),
        huskSize: size,
        githubIdentity: identity,
      });
      setRepo("");
      setBaseBranch("");
      onCreated();
    });
  };
  const number = (key: keyof HuskSize) => (value: string) =>
    setSize({ ...size, [key]: Number(value) });

  return (
    <section className="panel">
      <h2>New project</h2>
      {notConnected ? (
        <p className="notice">
          {repos.error}{" "}
          <Link to="/settings/github">Connect GitHub in settings.</Link>
        </p>
      ) : (
        <form className="stack" onSubmit={submit}>
          <Field
            label="Repository"
            hint="Repos that both your GitHub account and the GitHub App reach."
          >
            <select
              required
              value={repo}
              onChange={(event) => setRepo(event.target.value)}
            >
              <option value="">Choose a repository</option>
              {repos.data?.repos.map((r) => (
                <option key={r.repo} value={r.repo}>
                  {r.repo}
                  {r.private ? " (private)" : ""}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid">
            <Field label="Base branch">
              <input
                placeholder={selected?.defaultBranch ?? "default branch"}
                value={baseBranch}
                onChange={(event) => setBaseBranch(event.target.value)}
              />
            </Field>
            <Field label="CPUs">
              <input
                type="number"
                min={1}
                max={64}
                value={size.cpus}
                onChange={(event) => number("cpus")(event.target.value)}
              />
            </Field>
            <Field label="Memory (MiB)">
              <input
                type="number"
                min={256}
                step={256}
                value={size.memoryMiB}
                onChange={(event) => number("memoryMiB")(event.target.value)}
              />
            </Field>
            <Field label="Disk (GiB)">
              <input
                type="number"
                min={1}
                value={size.diskGiB}
                onChange={(event) => number("diskGiB")(event.target.value)}
              />
            </Field>
          </div>
          <fieldset className="radios">
            <legend>Push to GitHub as</legend>
            <label className="check">
              <input
                type="radio"
                name="identity"
                checked={identity === "creator"}
                onChange={() => setIdentity("creator")}
              />
              The thread's creator
            </label>
            <label className="check">
              <input
                type="radio"
                name="identity"
                checked={identity === "bot"}
                onChange={() => setIdentity("bot")}
              />
              The GitHub App bot
            </label>
          </fieldset>
          <ErrorText error={action.error} />
          <div>
            <button type="submit" className="primary" disabled={action.busy}>
              Create project
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
