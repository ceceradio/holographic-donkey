import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import { type FormEvent, useState } from "react";
import { encode } from "uqr";
import {
  api,
  type FactorAdded,
  type PasskeyCreationOptions,
  type PasskeyRequestOptions,
  type SecondFactors,
  totpErrorText,
} from "../api.ts";
import { ErrorText, Field, formatTime, useAction, useLoad } from "../ui.tsx";

/** Draws a QR code as SVG elements. No HTML strings and no inline styles. */
export function QrCode({ value, label }: { value: string; label: string }) {
  const { data, size } = encode(value, { border: 2 });
  let path = "";
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`;
    });
  });
  return (
    <svg
      className="qr"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/**
 * Shows new recovery codes. The codes live only in the parent's state, so they
 * are gone once the user continues: the server keeps only their hashes.
 */
export function RecoveryCodes({
  codes,
  onDone,
}: {
  codes: string[];
  onDone: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <section className="panel recovery">
      <h2>Save your recovery codes</h2>
      <p>
        Each code logs you in one time if you lose your passkey or authenticator
        app. <strong>This is the only time you see them.</strong>
      </p>
      <ol className="codes">
        {codes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ol>
      <div className="row">
        <button
          type="button"
          onClick={() =>
            navigator.clipboard
              .writeText(codes.join("\n"))
              .then(() => setCopied(true))
          }
        >
          {copied ? "Copied" : "Copy codes"}
        </button>
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.target.checked)}
        />
        I saved these codes in a safe place.
      </label>
      <button
        type="button"
        className="primary"
        disabled={!saved}
        onClick={onDone}
      >
        Continue
      </button>
    </section>
  );
}

/**
 * Adds a second factor: an authenticator app (TOTP) or a passkey. In stage
 * `enroll` the first factor needs no reauthentication; later ones do.
 */
export function SecondFactorSetup({
  enrolling,
  hasTotp,
  onAdded,
}: {
  enrolling: boolean;
  hasTotp: boolean;
  onAdded: (result: FactorAdded) => void;
}) {
  const guard = <T,>(action: () => Promise<T>) =>
    enrolling ? action() : api.sensitive(action);
  const [totp, setTotp] = useState<{ secret: string; url: string } | null>(
    null,
  );
  const [code, setCode] = useState("");
  const [passkeyName, setPasskeyName] = useState("");
  const action = useAction();
  const webAuthn = browserSupportsWebAuthn();

  const startTotp = () =>
    action.run(async () => {
      const result = await guard(() =>
        api.post<{ secret: string; otpauthUrl: string }>("/api/me/totp/setup"),
      );
      setTotp({ secret: result.secret, url: result.otpauthUrl });
    });

  const confirmTotp = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      const result = await guard(() =>
        api.post<FactorAdded>("/api/me/totp/confirm", { code: code.trim() }),
      );
      setTotp(null);
      setCode("");
      onAdded(result);
    }, totpErrorText);
  };

  const addPasskey = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      const result = await guard(async () => {
        const { options } = await api.post<{
          options: PasskeyCreationOptions;
        }>("/api/me/passkeys/options");
        const response = await startRegistration({ optionsJSON: options });
        return api.post<FactorAdded>("/api/me/passkeys", {
          response,
          name: passkeyName.trim() || "Passkey",
        });
      });
      setPasskeyName("");
      onAdded(result);
    });
  };

  return (
    <div className="factor-setup">
      <section className="panel">
        <h3>Passkey</h3>
        <p className="muted">
          Use Touch ID, Windows Hello, a phone, or a security key. A passkey can
          also replace your password when you log in.
        </p>
        {webAuthn ? (
          <form className="row" onSubmit={addPasskey}>
            <input
              className="grow"
              aria-label="Passkey name"
              placeholder="Name, such as Work laptop"
              value={passkeyName}
              maxLength={64}
              onChange={(event) => setPasskeyName(event.target.value)}
            />
            <button type="submit" className="primary" disabled={action.busy}>
              Add a passkey
            </button>
          </form>
        ) : (
          <p className="muted">This browser does not support passkeys.</p>
        )}
      </section>
      {!hasTotp && (
        <section className="panel">
          <h3>Authenticator app</h3>
          {totp === null ? (
            <>
              <p className="muted">
                Use an app such as 1Password, Google Authenticator, or Aegis.
              </p>
              <button type="button" disabled={action.busy} onClick={startTotp}>
                Set up an authenticator app
              </button>
            </>
          ) : (
            <form className="totp-setup" onSubmit={confirmTotp}>
              <QrCode value={totp.url} label="QR code for your authenticator" />
              <div>
                <p>Scan the code with your app, or type this key:</p>
                <p>
                  <code className="secret">{totp.secret}</code>
                </p>
                <Field label="6-digit code from the app">
                  <input
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                  />
                </Field>
                <button
                  type="submit"
                  className="primary"
                  disabled={action.busy}
                >
                  Confirm
                </button>
              </div>
            </form>
          )}
        </section>
      )}
      <ErrorText error={action.error} />
    </div>
  );
}

/**
 * Asks the user's authenticator for a passkey assertion, for login, the
 * second-factor check, or reauthentication.
 */
export async function passkeyAssertion() {
  const { options } = await api.post<{ options: PasskeyRequestOptions }>(
    "/api/auth/passkey/options",
  );
  return startAuthentication({ optionsJSON: options });
}

/** Asks for a password, an authenticator code, or a passkey again. */
export function ReauthDialog({ onDone }: { onDone: (ok: boolean) => void }) {
  const [method, setMethod] = useState<"password" | "totp">("password");
  const [value, setValue] = useState("");
  const action = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    action.run(
      async () => {
        await api.post(
          "/api/auth/reauth",
          method === "password" ? { password: value } : { totpCode: value },
        );
        onDone(true);
      },
      method === "totp" ? totpErrorText : undefined,
    );
  };
  const passkey = () =>
    action.run(async () => {
      await api.post("/api/auth/reauth", { passkey: await passkeyAssertion() });
      onDone(true);
    });

  return (
    <div className="overlay">
      <form
        className="dialog panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="reauth-title"
        onSubmit={submit}
      >
        <h2 id="reauth-title">Confirm it is you</h2>
        <p className="muted">
          This action changes your security settings or credentials. Confirm
          your identity to continue. It stays confirmed for 10 minutes.
        </p>
        <div className="tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={method === "password"}
            onClick={() => {
              setMethod("password");
              setValue("");
            }}
          >
            Password
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={method === "totp"}
            onClick={() => {
              setMethod("totp");
              setValue("");
            }}
          >
            Authenticator code
          </button>
        </div>
        {method === "password" ? (
          <Field label="Password">
            <input
              type="password"
              autoComplete="current-password"
              required
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </Field>
        ) : (
          <Field label="6-digit code">
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              required
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </Field>
        )}
        <ErrorText error={action.error} />
        <div className="row">
          <button type="submit" className="primary" disabled={action.busy}>
            Confirm
          </button>
          {browserSupportsWebAuthn() && (
            <button type="button" disabled={action.busy} onClick={passkey}>
              Use a passkey
            </button>
          )}
          <button type="button" onClick={() => onDone(false)}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}

/** Settings › Security: second factors and recovery codes. */
export function SecurityPage() {
  const factors = useLoad(
    () => api.get<SecondFactors>("/api/me/second-factors"),
    [],
  );
  const [codes, setCodes] = useState<string[] | null>(null);
  const action = useAction();

  if (codes) {
    return <RecoveryCodes codes={codes} onDone={() => setCodes(null)} />;
  }
  const data = factors.data;
  const remove = (path: string) =>
    action.run(async () => {
      await api.sensitive(() => api.delete(path));
      factors.reload();
    });

  return (
    <>
      <h1>Security</h1>
      <ErrorText error={factors.error ?? action.error} />
      {data && (
        <section className="panel">
          <h2>Second factors</h2>
          <ul className="list">
            {data.totp && (
              <li>
                <div>
                  <strong>Authenticator app</strong>
                  <div className="muted">Time-based codes</div>
                </div>
                <button
                  type="button"
                  className="danger"
                  disabled={action.busy}
                  onClick={() => remove("/api/me/totp")}
                >
                  Remove
                </button>
              </li>
            )}
            {data.passkeys.map((passkey) => (
              <li key={passkey.id}>
                <div>
                  <strong>{passkey.name}</strong>
                  <div className="muted">
                    Passkey · added {formatTime(passkey.createdAt)} · last used{" "}
                    {formatTime(passkey.lastUsedAt)}
                  </div>
                </div>
                <button
                  type="button"
                  className="danger"
                  disabled={action.busy}
                  onClick={() =>
                    remove(`/api/me/passkeys/${encodeURIComponent(passkey.id)}`)
                  }
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {data && (
        <section className="panel">
          <h2>Recovery codes</h2>
          <p>
            {data.recoveryCodesLeft} of 10 codes left. New codes replace all old
            ones.
          </p>
          <button
            type="button"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const result = await api.sensitive(() =>
                  api.post<{ recoveryCodes: string[] }>(
                    "/api/me/recovery-codes",
                  ),
                );
                setCodes(result.recoveryCodes);
                factors.reload();
              })
            }
          >
            Make new recovery codes
          </button>
        </section>
      )}
      {data && (
        <>
          <h2>Add a second factor</h2>
          <SecondFactorSetup
            enrolling={false}
            hasTotp={data.totp}
            onAdded={() => factors.reload()}
          />
        </>
      )}
    </>
  );
}
