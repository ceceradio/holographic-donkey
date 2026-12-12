import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { api, type SecretInfo } from "../api.ts";
import { ErrorText, Field, formatTime, useAction, useLoad } from "../ui.tsx";

/**
 * Lists the secrets at `path` (`/api/me/secrets` or
 * `/api/projects/:id/secrets`) by name, and adds, replaces, and deletes them.
 * The API never sends a value, and the page drops a value once it is saved.
 * A secret with a name that became reserved after it was stored (#119) has a
 * mark and only a Delete button, because the server refuses a new value.
 */
export function SecretsEditor({
  path,
  about,
}: {
  path: string;
  about: ReactNode;
}) {
  const list = useLoad(() => api.get<{ secrets: SecretInfo[] }>(path), [path]);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const valueInput = useRef<HTMLInputElement>(null);
  const action = useAction();
  const secrets = list.data?.secrets ?? [];
  const secretPath = (secret: string) =>
    `${path}/${encodeURIComponent(secret)}`;

  const save = (event: FormEvent) => {
    event.preventDefault();
    setSaved(null);
    const target = name.trim();
    action.run(async () => {
      await api.sensitive(() => api.put(secretPath(target), { value }));
      // The value is never shown again, so drop it from the page too.
      setValue("");
      setName("");
      setSaved(target);
      list.reload();
    });
  };
  const replace = (secret: string) => {
    setSaved(null);
    setName(secret);
    setValue("");
    valueInput.current?.focus();
  };
  const remove = (secret: string) => {
    setSaved(null);
    action.run(async () => {
      await api.sensitive(() => api.delete(secretPath(secret)));
      list.reload();
    });
  };

  return (
    <>
      <p className="notice">{about}</p>
      <ErrorText error={list.error} />
      {secrets.length > 0 && (
        <ul className="list">
          {secrets.map((secret) => (
            <li key={secret.name}>
              <div>
                <code>{secret.name}</code>
                <div className="muted">
                  updated {formatTime(secret.updatedAt)}
                </div>
                {secret.reserved && (
                  <div className="error">
                    Not sent to husks: this name is reserved.
                  </div>
                )}
              </div>
              <div className="row">
                {!secret.reserved && (
                  <button
                    type="button"
                    className="small"
                    disabled={action.busy}
                    onClick={() => replace(secret.name)}
                  >
                    Replace
                  </button>
                )}
                <button
                  type="button"
                  className="danger small"
                  disabled={action.busy}
                  onClick={() => remove(secret.name)}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {list.data && secrets.length === 0 && (
        <p className="muted">No secrets yet.</p>
      )}
      <form className="row wrap bottom" onSubmit={save}>
        <Field label="Name">
          <input
            autoComplete="off"
            spellCheck={false}
            placeholder="NPM_TOKEN"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="Value">
          <input
            ref={valueInput}
            type="password"
            autoComplete="off"
            required
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
        <button type="submit" className="primary" disabled={action.busy}>
          Save
        </button>
      </form>
      <ErrorText error={action.error} />
      {saved && (
        <p className="ok" role="status">
          Saved {saved}. Its value is not shown again.
        </p>
      )}
    </>
  );
}
