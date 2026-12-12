import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useRef,
  useState,
} from "react";
import {
  ApiError,
  type ApiTurn,
  api,
  type Husk,
  type Project,
  type SecretInfo,
  type Thread,
  type User,
} from "../api.ts";
import { Link, navigate } from "../router.tsx";
import { ThreadTimeline } from "../thread/ThreadTimeline.tsx";
import { useThreadStream } from "../thread/useThreadStream.tsx";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

const huskLabels: Record<string, string> = {
  pending: "Husk pending",
  creating: "Starting husk",
  running: "Husk running",
  paused: "Husk paused",
  stopped: "Husk stopped",
  deleted: "Husk deleted",
  failed: "Husk failed",
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** The delete warning shows in the last 3 days before the husk is deleted. */
const DELETE_WARNING_MS = 3 * DAY_MS;

/** What the thread header says about the husk. */
function huskLabel(husk: Husk | null, preparing: boolean): string {
  if (preparing) return "Preparing the project";
  return husk ? (huskLabels[husk.state] ?? husk.state) : "No husk yet";
}

/**
 * True if the husk could not restore its thread's earlier husk, and a turn
 * ran in that earlier husk. If the thread's first husk failed before any
 * turn ran, the next husk also reports `restored: false` (#128), but the
 * agent lost nothing. A turn that failed and never started marks such a
 * failed husk, so only a turn that ran before it counts.
 */
export function forgotEarlierTurns(
  husk: Husk | null,
  turns: ApiTurn[],
): boolean {
  if (husk?.restored !== false) return false;
  const failedSpawns = turns.filter(
    (t) => t.status === "failed" && t.startedAt === null,
  );
  const newestFailedSpawn = failedSpawns
    .map((t) => t.createdAt)
    .sort()
    .at(-1);
  return turns.some(
    (t) =>
      t.startedAt !== null &&
      (newestFailedSpawn === undefined || t.createdAt < newestFailedSpawn),
  );
}

/** Why a queued turn waits, in words. */
function waitText(turn: ApiTurn, isMe: boolean, name: string): string | null {
  switch (turn.waiting) {
    case "cap":
      return isMe
        ? "Waits: you already have your maximum number of running turns. This turn starts when one of your turns ends."
        : `Waits: ${name} already has their maximum number of running turns. This turn starts when one of their turns ends.`;
    case "room":
      return "Waits: no host has room for a husk now. This turn starts when room comes back.";
    case "template":
      return "Waits: the project's setup script runs in a new template. This turn starts when the template is ready. This can take some minutes.";
    default:
      return null;
  }
}

export function ThreadListPage({ me }: { me: User }) {
  const data = useLoad(
    () =>
      Promise.all([
        api.get<{ threads: Thread[] }>("/api/threads"),
        api.get<{ projects: Project[] }>("/api/projects"),
      ]),
    [],
  );
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const action = useAction();
  const threads = data.data?.[0].threads ?? [];
  const projects = data.data?.[1].projects ?? [];

  const create = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      const { thread } = await api.post<{ thread: Thread }>("/api/threads", {
        projectId,
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      navigate(`/threads/${encodeURIComponent(thread.id)}`);
    });
  };

  return (
    <>
      <h1>Threads</h1>
      <section className="panel">
        {data.data && projects.length === 0 ? (
          <p className="muted">
            Start with a project: <Link to="/projects">create a project</Link>{" "}
            from a GitHub repo.
          </p>
        ) : (
          <form className="row wrap" onSubmit={create}>
            <select
              aria-label="Project"
              required
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">Choose a project</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.repo}
                </option>
              ))}
            </select>
            <input
              className="grow"
              aria-label="Title"
              placeholder="Title (optional)"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
            <button type="submit" className="primary" disabled={action.busy}>
              New thread
            </button>
          </form>
        )}
        <ErrorText error={action.error} />
      </section>
      <ErrorText error={data.error} />
      <ul className="thread-list">
        {threads.map((thread) => {
          const others = thread.members.filter((m) => m.id !== me.id);
          return (
            <li key={thread.id}>
              <Link
                to={`/threads/${encodeURIComponent(thread.id)}`}
                className="thread-row panel"
              >
                <div className="row">
                  <strong className="grow">{thread.title}</strong>
                  {thread.activeTurnId && (
                    <span className="badge running">Running</span>
                  )}
                  {others.length > 0 && (
                    <span className="badge shared">Shared</span>
                  )}
                </div>
                <div className="muted">
                  {thread.repo} ·{" "}
                  {thread.husk ? huskLabels[thread.husk.state] : "No husk yet"}{" "}
                  · {thread.members.map((m) => m.displayName).join(", ")} ·
                  updated {formatTime(thread.updatedAt)}
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
      {data.data && threads.length === 0 && (
        <p className="muted">No threads yet.</p>
      )}
    </>
  );
}

export function ThreadPage({
  threadId,
  me,
  onSessionEnded,
}: {
  threadId: string;
  me: User;
  onSessionEnded: () => void;
}) {
  const loaded = useLoad(
    () =>
      Promise.all([
        api.get<{ thread: Thread }>(
          `/api/threads/${encodeURIComponent(threadId)}`,
        ),
        api.get<{ turns: ApiTurn[] }>(
          `/api/threads/${encodeURIComponent(threadId)}/turns`,
        ),
      ]),
    [threadId],
  );
  if (loaded.error) return <ErrorText error={loaded.error} />;
  if (!loaded.data) return <p className="muted">Loading…</p>;
  // The stream opens only once the thread loaded, so a thread the user cannot
  // see never opens a socket.
  return (
    <ThreadView
      thread={loaded.data[0].thread}
      initialTurns={loaded.data[1].turns}
      me={me}
      onSessionEnded={onSessionEnded}
    />
  );
}

export function ThreadView({
  thread: loadedThread,
  initialTurns,
  me,
  onSessionEnded,
}: {
  thread: Thread;
  initialTurns: ApiTurn[];
  me: User;
  onSessionEnded: () => void;
}) {
  const stream = useThreadStream(loadedThread.id, onSessionEnded);
  const action = useAction();
  const thread = stream.thread ?? loadedThread;
  const turns: Record<string, ApiTurn> = {};
  for (const turn of initialTurns) turns[turn.id] = turn;
  Object.assign(turns, stream.turns);

  const names = new Map(thread.members.map((m) => [m.id, m.displayName]));
  const userName = (id: string) =>
    id === me.id
      ? `${names.get(id) ?? me.displayName} (you)`
      : (names.get(id) ?? "Former member");
  const shown = new Set(stream.timeline.turns.map((t) => t.turnId));
  // Turns the runner never started: queued, or cancelled while queued.
  const waiting = Object.values(turns).filter(
    (turn) =>
      (turn.status === "queued" || turn.status === "cancelled") &&
      !shown.has(turn.id),
  );
  const active = thread.activeTurnId ? turns[thread.activeTurnId] : undefined;
  const husk = thread.husk;
  const preparing = waiting.some(
    (turn) => turn.status === "queued" && turn.waiting === "template",
  );
  const deletesAt = husk?.deletesAt ? Date.parse(husk.deletesAt) : null;
  const deleteSoon =
    deletesAt !== null && deletesAt - Date.now() <= DELETE_WARNING_MS;
  const forgot = forgotEarlierTurns(husk, Object.values(turns));

  return (
    <div className="thread-page">
      <header className="thread-head">
        <div className="grow">
          <h1>{thread.title}</h1>
          <div className="muted">
            {thread.repo} ·{" "}
            <span
              className={`husk-state husk-${preparing ? "preparing" : (husk?.state ?? "none")}`}
            >
              {huskLabel(husk, preparing)}
            </span>
            {!stream.connected && !stream.closedReason && " · reconnecting…"}
          </div>
          <HuskNote husk={husk} preparing={preparing} />
        </div>
      </header>
      <SharePanel thread={thread} me={me} />
      {stream.closedReason && (
        <p className="error" role="alert">
          {stream.closedReason}
        </p>
      )}
      <ThreadTimeline
        timeline={stream.timeline}
        userName={userName}
        billed={(turnId) => turns[turnId]?.usage}
        sender={(turnId) => turns[turnId]?.senderUserId}
      />
      {waiting.map((turn) => (
        <article
          key={turn.id}
          className={`turn turn-${turn.status}`}
          data-turn-id={turn.id}
        >
          <header className="turn-header">
            <span className="turn-sender">{userName(turn.senderUserId)}</span>
            <span
              className={`turn-status status-${turn.status}${turn.waiting ? " waiting" : ""}`}
            >
              {turn.status === "queued"
                ? turn.waiting
                  ? "Waiting"
                  : "Queued"
                : "Cancelled"}
            </span>
            {turn.status === "queued" && (
              <button
                type="button"
                className="small"
                disabled={action.busy}
                onClick={() => action.run(() => cancel(thread.id, turn.id))}
              >
                Cancel
              </button>
            )}
          </header>
          <p className="item-prompt">{turn.text}</p>
          {turn.status === "queued" && turn.waiting && (
            <p className="turn-wait small">
              {waitText(
                turn,
                turn.senderUserId === me.id,
                names.get(turn.senderUserId) ?? "The sender",
              )}
            </p>
          )}
        </article>
      ))}
      {stream.timeline.turns.length === 0 && waiting.length === 0 && (
        <p className="muted">No messages yet. Send the first one below.</p>
      )}
      <ErrorText error={action.error} />
      <div className="composer">
        {active && active.status === "running" && (
          <div className="row running-bar">
            <span className="grow">
              {userName(active.senderUserId)}'s turn is running.
            </span>
            <button
              type="button"
              className="danger"
              disabled={action.busy}
              onClick={() => action.run(() => cancel(thread.id, active.id))}
            >
              Cancel turn
            </button>
          </div>
        )}
        {forgot && (
          <p className="husk-callout" role="note">
            This thread has a new husk, and the earlier husk could not be
            restored. The agent does not remember the earlier turns of this
            thread, and changes that were not pushed are not in the new husk.
            Tell the agent again what it must know.
          </p>
        )}
        {deleteSoon && husk?.deletesAt && (
          <p className="husk-callout warning" role="note">
            The husk will be deleted on {formatTime(husk.deletesAt)}. Unpushed
            work and the agent's session are saved on the host, and the next
            husk gets them back. Send a message to keep the husk.
          </p>
        )}
        <ReplyBox threadId={thread.id} busy={Boolean(thread.activeTurnId)} />
      </div>
    </div>
  );
}

/** What a paused, stopped, or preparing husk means for the next message. */
function HuskNote({
  husk,
  preparing,
}: {
  husk: Husk | null;
  preparing: boolean;
}) {
  let text: string | null = null;
  if (preparing) {
    text =
      "The project's setup script runs in a new template. The first turn starts when the template is ready.";
  } else if (husk?.state === "paused") {
    text = `The husk is paused, and its programs are kept. A message wakes it at once.${
      husk.stopsAt
        ? ` If nobody uses it, it stops at ${formatTime(husk.stopsAt)}.`
        : ""
    }`;
  } else if (husk?.state === "stopped") {
    text =
      "The husk is stopped, and the programs that ran in it ended. A message starts it again in about 10 seconds. Then the repo's .agents/resume script runs again.";
  }
  return text ? <p className="husk-note muted small">{text}</p> : null;
}

async function cancel(threadId: string, turnId: string) {
  await api.post(
    `/api/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/cancel`,
  );
}

function ReplyBox({ threadId, busy }: { threadId: string; busy: boolean }) {
  const [text, setText] = useState("");
  // One turn ID per message, kept across retries so a resend starts nothing new.
  const turnId = useRef<string | null>(null);
  const action = useAction();

  const send = useCallback(() => {
    const message = text.trim();
    if (message === "") return;
    turnId.current ??= crypto.randomUUID();
    const id = turnId.current;
    action.run(async () => {
      try {
        await api.post(
          `/api/threads/${encodeURIComponent(threadId)}/messages`,
          { turnId: id, text: message },
        );
      } catch (error) {
        // Only a 4xx other than 429 says the turn did not start. After a
        // network error, a 5xx, or a 429, the server may have queued it, so
        // a resend keeps the ID and starts nothing new.
        if (
          error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          turnId.current = null;
        }
        throw error;
      }
      turnId.current = null;
      setText("");
    });
  }, [text, threadId, action]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  };
  return (
    <form
      className="reply"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <textarea
        aria-label="Message"
        placeholder={
          busy
            ? "A turn is running. Your message waits in the queue."
            : "Message the agent"
        }
        rows={3}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          turnId.current = null;
        }}
        onKeyDown={onKeyDown}
      />
      <div className="row">
        <ErrorText error={action.error} />
        <span className="grow muted small">Ctrl+Enter to send</span>
        <button
          type="submit"
          className="primary"
          disabled={action.busy || text.trim() === ""}
        >
          Send
        </button>
      </div>
    </form>
  );
}

const noSecrets = Promise.resolve(false);

/**
 * True if the user has a personal secret or the project has a secret. The
 * husk gets both, so a member can read them in its terminal. A 404 on the
 * project's secrets means the user does not own the project, so it has none
 * for this user to warn about.
 */
async function creatorHasSecrets(projectId: string): Promise<boolean> {
  const count = (path: string) =>
    api.get<{ secrets: SecretInfo[] }>(path).then((r) => r.secrets.length);
  const [mine, project] = await Promise.all([
    count("/api/me/secrets"),
    count(`/api/projects/${encodeURIComponent(projectId)}/secrets`).catch(
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return 0;
        throw error;
      },
    ),
  ]);
  return mine + project > 0;
}

function SharePanel({ thread, me }: { thread: Thread; me: User }) {
  const [username, setUsername] = useState("");
  const action = useAction();
  const isCreator = thread.creatorUserId === me.id;
  const base = `/api/threads/${encodeURIComponent(thread.id)}/members`;
  const secrets = useLoad(
    () => (isCreator ? creatorHasSecrets(thread.projectId) : noSecrets),
    [isCreator, thread.projectId],
  );
  // If the check fails, warn: a missing warning is worse than an extra one.
  const warn = isCreator && (secrets.data === true || secrets.error !== null);

  const add = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      await api.post(base, { username: username.trim().toLowerCase() });
      setUsername("");
    });
  };
  const remove = (user: User) =>
    action.run(async () => {
      await api.delete(`${base}/${encodeURIComponent(user.id)}`);
      if (user.id === me.id) navigate("/");
    });

  return (
    <details className="panel share">
      <summary>
        Members ({thread.members.length})
        {thread.members.length > 1 && (
          <span className="badge shared">Shared</span>
        )}
      </summary>
      <p className="muted small">
        Members can read the thread, send messages, and cancel turns. Each
        member's turns are billed to their own Anthropic credential.
      </p>
      <ul className="list">
        {thread.members.map((member) => (
          <li key={member.id}>
            <div>
              <strong>{member.displayName}</strong>{" "}
              <span className="muted">@{member.username}</span>
              {member.id === thread.creatorUserId && (
                <span className="badge">Creator</span>
              )}
            </div>
            {member.id !== thread.creatorUserId &&
              (isCreator || member.id === me.id) && (
                <button
                  type="button"
                  className="danger small"
                  disabled={action.busy}
                  onClick={() => remove(member)}
                >
                  {member.id === me.id ? "Leave" : "Remove"}
                </button>
              )}
          </li>
        ))}
      </ul>
      {warn && (
        <p className="notice" role="note">
          Members can read your personal secrets and this project's secrets
          through the terminal.
        </p>
      )}
      {isCreator && (
        <form className="row" onSubmit={add}>
          <input
            className="grow"
            aria-label="Username to add"
            placeholder="Username"
            autoComplete="off"
            required
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
          {/* Wait for the secrets check, so the warning shows before a share. */}
          <button type="submit" disabled={action.busy || secrets.loading}>
            Share
          </button>
        </form>
      )}
      <ErrorText error={action.error} />
    </details>
  );
}
