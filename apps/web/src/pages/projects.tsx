import { type FormEvent, useEffect, useState } from "react";
import {
  api,
  type HuskSize,
  type Project,
  type Repo,
  type Thread,
} from "../api.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { ErrorText, Field, formatTime, useAction, useLoad } from "../ui.tsx";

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
              <button
                type="button"
                className="primary"
                disabled={action.busy}
                onClick={() =>
                  action.run(async () => {
                    const { url } = await api.post<{ url: string }>(
                      "/api/github/connect",
                    );
                    if (!isGithubUrl(url)) {
                      throw new Error(
                        "The server sent a URL that is not on GitHub.",
                      );
                    }
                    window.location.assign(url);
                  })
                }
              >
                Connect GitHub
              </button>
            </>
          )}
          {github.data.installUrl === null ? (
            <p className="notice">
              This server has no GitHub App, so agents cannot use GitHub repos.
              Ask an admin to set one up.
            </p>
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

/** True for a URL on GitHub itself, so the UI never follows another link. */
export function isGithubUrl(url: string | null) {
  return url?.startsWith("https://github.com/") ?? false;
}

const DEFAULT_SIZE: HuskSize = { cpus: 2, memoryMiB: 4096, diskGiB: 20 };

export function ProjectsPage() {
  const projects = useLoad(
    () => api.get<{ projects: Project[] }>("/api/projects"),
    [],
  );
  const action = useAction();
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
          </li>
        ))}
      </ul>
      {projects.data?.projects.length === 0 && (
        <p className="muted">No projects yet.</p>
      )}
    </>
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
