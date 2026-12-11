import { type FormEvent, useState } from "react";
import {
  type AnthropicCredential,
  api,
  type SessionInfo,
  type Thread,
  type Usage,
} from "../api.ts";
import {
  ErrorText,
  Field,
  formatTime,
  formatTokens,
  maskedCredential,
  useAction,
  useLoad,
} from "../ui.tsx";
import { SecretsEditor } from "./secrets.tsx";

/**
 * Settings › Account: Anthropic credential, personal secrets, usage,
 * sessions, and password.
 */
export function AccountPage({ onLoggedOut }: { onLoggedOut: () => void }) {
  return (
    <>
      <h1>Account</h1>
      <CredentialPanel />
      <section className="panel">
        <h2>Secrets</h2>
        <SecretsEditor
          path="/api/me/secrets"
          about={
            <>
              Values go to <code>~/.env</code> in the husks of threads you
              create. Anyone you share a thread with can read them in its
              terminal. Changes reach a husk the next time it starts or wakes.
            </>
          }
        />
      </section>
      <UsagePanel />
      <SessionsPanel onLoggedOut={onLoggedOut} />
      <PasswordPanel />
    </>
  );
}

function CredentialPanel() {
  const current = useLoad(
    () =>
      api.get<{ credential: AnthropicCredential | null }>(
        "/api/me/anthropic-credential",
      ),
    [],
  );
  const [kind, setKind] = useState<AnthropicCredential["kind"]>("api-key");
  const [value, setValue] = useState("");
  const action = useAction();
  const credential = current.data?.credential ?? null;

  const save = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      await api.sensitive(() =>
        api.put("/api/me/anthropic-credential", { kind, value: value.trim() }),
      );
      // The value is never shown again, so drop it from the page too.
      setValue("");
      current.reload();
    });
  };
  return (
    <section className="panel">
      <h2>Anthropic credential</h2>
      <p className="muted">
        Turns you send run with this credential and are billed to it. It is
        stored encrypted and never shown again; only its last 4 characters are.
      </p>
      <ErrorText error={current.error} />
      {credential ? (
        <div className="row">
          <span>
            {credential.kind === "api-key" ? "API key" : "Subscription token"}{" "}
            <code>{maskedCredential(credential.last4)}</code>
          </span>
          <span className="muted">
            updated {formatTime(credential.updatedAt)}
          </span>
          <button
            type="button"
            className="danger"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                await api.sensitive(() =>
                  api.delete("/api/me/anthropic-credential"),
                );
                current.reload();
              })
            }
          >
            Remove
          </button>
        </div>
      ) : (
        current.data && <p className="notice">No credential yet.</p>
      )}
      <form className="row wrap" onSubmit={save}>
        <select
          aria-label="Credential kind"
          value={kind}
          onChange={(event) =>
            setKind(event.target.value as AnthropicCredential["kind"])
          }
        >
          <option value="api-key">API key</option>
          <option value="subscription">Subscription token</option>
        </select>
        <input
          className="grow"
          type="password"
          autoComplete="off"
          aria-label="Credential value"
          placeholder={credential ? "Replace with a new value" : "sk-ant-…"}
          required
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <button type="submit" className="primary" disabled={action.busy}>
          Save
        </button>
      </form>
      <ErrorText error={action.error} />
    </section>
  );
}

function totalTokens(usage: Usage) {
  return (
    usage.inputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens
  );
}

function UsagePanel() {
  const usage = useLoad(
    () =>
      Promise.all([
        api.get<{
          total: Usage;
          byThread: { threadId: string; usage: Usage }[];
        }>("/api/me/usage"),
        api.get<{ threads: Thread[] }>("/api/threads"),
      ]),
    [],
  );
  if (usage.error) return <ErrorText error={usage.error} />;
  if (!usage.data) return null;
  const [mine, { threads }] = usage.data;
  const title = (id: string) =>
    threads.find((thread) => thread.id === id)?.title ?? "A thread you left";
  return (
    <section className="panel">
      <h2>Your usage</h2>
      <p className="muted">Tokens of the turns you sent, billed to you.</p>
      <table>
        <thead>
          <tr>
            <th>Thread</th>
            <th className="num">Input</th>
            <th className="num">Output</th>
          </tr>
        </thead>
        <tbody>
          {mine.byThread.map((row) => (
            <tr key={row.threadId}>
              <td>{title(row.threadId)}</td>
              <td className="num">{formatTokens(totalTokens(row.usage))}</td>
              <td className="num">{formatTokens(row.usage.outputTokens)}</td>
            </tr>
          ))}
          <tr className="total">
            <td>Total</td>
            <td className="num">{formatTokens(totalTokens(mine.total))}</td>
            <td className="num">{formatTokens(mine.total.outputTokens)}</td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}

function SessionsPanel({ onLoggedOut }: { onLoggedOut: () => void }) {
  const list = useLoad(
    () => api.get<{ sessions: SessionInfo[] }>("/api/me/sessions"),
    [],
  );
  const action = useAction();
  return (
    <section className="panel">
      <h2>Sessions</h2>
      <p className="muted">
        Each browser where you are logged in. Revoke any you do not know.
      </p>
      <ErrorText error={list.error ?? action.error} />
      <ul className="list">
        {list.data?.sessions.map((session) => (
          <li key={session.id}>
            <div>
              <strong>{describeAgent(session.userAgent)}</strong>
              {session.current && <span className="badge">This browser</span>}
              <div className="muted">
                {session.ip} · logged in {formatTime(session.createdAt)} · last
                used {formatTime(session.lastUsedAt)} · expires{" "}
                {formatTime(session.expiresAt)}
              </div>
            </div>
            <button
              type="button"
              className="danger"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  await api.delete(
                    `/api/me/sessions/${encodeURIComponent(session.id)}`,
                  );
                  if (session.current) onLoggedOut();
                  else list.reload();
                })
              }
            >
              {session.current ? "Log out" : "Revoke"}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A short name for a User-Agent, such as "Chrome on macOS". */
function describeAgent(agent: string): string {
  const browser =
    [
      ["Edg/", "Edge"],
      ["Firefox/", "Firefox"],
      ["Chrome/", "Chrome"],
      ["Safari/", "Safari"],
    ].find(([token]) => token && agent.includes(token))?.[1] ?? "Browser";
  const os =
    [
      ["Mac OS X", "macOS"],
      ["iPhone", "iOS"],
      ["Android", "Android"],
      ["Windows", "Windows"],
      ["Linux", "Linux"],
    ].find(([token]) => token && agent.includes(token))?.[1] ?? "";
  return os ? `${browser} on ${os}` : browser;
}

function PasswordPanel() {
  const [form, setForm] = useState({ current: "", next: "", confirm: "" });
  const [done, setDone] = useState(false);
  const action = useAction();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setDone(false);
    if (form.next !== form.confirm) {
      action.setError("The two new passwords are different.");
      return;
    }
    action.run(async () => {
      await api.put("/api/me/password", {
        currentPassword: form.current,
        newPassword: form.next,
      });
      setForm({ current: "", next: "", confirm: "" });
      setDone(true);
    });
  };
  return (
    <section className="panel">
      <h2>Password</h2>
      <form className="stack narrow" onSubmit={submit}>
        <Field label="Current password">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={form.current}
            onChange={(event) =>
              setForm({ ...form, current: event.target.value })
            }
          />
        </Field>
        <Field label="New password" hint="12 to 128 characters.">
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
            maxLength={128}
            value={form.next}
            onChange={(event) => setForm({ ...form, next: event.target.value })}
          />
        </Field>
        <Field label="New password again">
          <input
            type="password"
            autoComplete="new-password"
            required
            value={form.confirm}
            onChange={(event) =>
              setForm({ ...form, confirm: event.target.value })
            }
          />
        </Field>
        <ErrorText error={action.error} />
        {done && (
          <p className="ok" role="status">
            Password changed. Your other sessions are logged out.
          </p>
        )}
        <button type="submit" className="primary" disabled={action.busy}>
          Change password
        </button>
      </form>
    </section>
  );
}
