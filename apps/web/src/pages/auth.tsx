import {
  browserSupportsWebAuthn,
  startAuthentication,
} from "@simplewebauthn/browser";
import { type FormEvent, type ReactNode, useState } from "react";
import {
  type AuthResult,
  api,
  type FactorAdded,
  type PasskeyRequestOptions,
  type Session,
  totpErrorText,
} from "../api.ts";
import { navigate } from "../router.tsx";
import { ErrorText, Field, formatTime, useAction, useLoad } from "../ui.tsx";
import { RecoveryCodes, SecondFactorSetup } from "./security.tsx";

type OnSession = (session: Session) => void;

function AuthCard({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <main className="auth">
      <div className="auth-card panel">
        <p className="brand">Holographic Donkey</p>
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

async function passkeyLogin(): Promise<AuthResult> {
  const { options } = await api.post<{ options: PasskeyRequestOptions }>(
    "/api/auth/passkey/options",
  );
  const response = await startAuthentication({ optionsJSON: options });
  return api.post<AuthResult>("/api/auth/passkey", { response });
}

export function LoginPage({ onSession }: { onSession: OnSession }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const action = useAction();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    action.run(async () => {
      onSession(
        await api.post<AuthResult>("/api/auth/login", { username, password }),
      );
    });
  };
  return (
    <AuthCard title="Log in">
      <form className="stack" onSubmit={submit}>
        <Field label="Username">
          <input
            autoComplete="username webauthn"
            required
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </Field>
        <Field label="Password">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        <ErrorText error={action.error} />
        <button type="submit" className="primary" disabled={action.busy}>
          Log in
        </button>
        {browserSupportsWebAuthn() && (
          <button
            type="button"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => onSession(await passkeyLogin()))
            }
          >
            Log in with a passkey
          </button>
        )}
      </form>
      <p className="muted small">
        No account? Ask an admin for an invite link.
      </p>
    </AuthCard>
  );
}

export function SecondFactorPage({
  session,
  onSession,
  onLogout,
}: {
  session: Session;
  onSession: OnSession;
  onLogout: () => void;
}) {
  const [mode, setMode] = useState<"totp" | "recovery">("totp");
  const [code, setCode] = useState("");
  const [codesLeft, setCodesLeft] = useState<number | null>(null);
  const action = useAction();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    action.run(
      async () => {
        if (mode === "totp") {
          onSession(
            await api.post<AuthResult>("/api/auth/second-factor/totp", {
              code: code.trim(),
            }),
          );
          return;
        }
        const result = await api.post<
          AuthResult & { recoveryCodesLeft: number }
        >("/api/auth/second-factor/recovery", { code: code.trim() });
        setCodesLeft(result.recoveryCodesLeft);
        // Let the user read how many codes are left before going on.
        setTimeout(() => onSession(result), 2500);
      },
      mode === "totp" ? totpErrorText : undefined,
    );
  };
  return (
    <AuthCard title="Verify it is you">
      <p className="muted">
        Logged in as {session.user.username}. Use your second factor to
        continue.
      </p>
      {browserSupportsWebAuthn() && (
        <button
          type="button"
          className="primary wide"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => onSession(await passkeyLogin()))
          }
        >
          Use a passkey
        </button>
      )}
      <form className="stack" onSubmit={submit}>
        {mode === "totp" ? (
          <Field label="6-digit code from your authenticator app">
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
        ) : (
          <Field label="Recovery code">
            <input
              autoComplete="off"
              required
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </Field>
        )}
        <ErrorText error={action.error} />
        {codesLeft !== null && (
          <p className="notice" role="status">
            {codesLeft} recovery codes left. Make new ones in Settings ›
            Security if you are low.
          </p>
        )}
        <button type="submit" className="primary" disabled={action.busy}>
          Verify
        </button>
        <button
          type="button"
          className="link"
          onClick={() => {
            setMode(mode === "totp" ? "recovery" : "totp");
            setCode("");
          }}
        >
          {mode === "totp"
            ? "Use a recovery code instead"
            : "Use an authenticator code instead"}
        </button>
        <button type="button" className="link" onClick={onLogout}>
          Log out
        </button>
      </form>
    </AuthCard>
  );
}

/** Stage `enroll`: the account must add a second factor before it can go on. */
export function EnrollPage({
  session,
  onSession,
  onLogout,
}: {
  session: Session;
  onSession: OnSession;
  onLogout: () => void;
}) {
  const [added, setAdded] = useState<FactorAdded | null>(null);
  if (added?.recoveryCodes) {
    const codes = added.recoveryCodes;
    return (
      <AuthCard title="Second factor added">
        <RecoveryCodes
          codes={codes}
          onDone={() => onSession({ user: session.user, stage: added.stage })}
        />
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Add a second factor">
      <p className="muted">
        Welcome, {session.user.displayName}. Every account needs a passkey or an
        authenticator app before it can use Holographic Donkey.
      </p>
      <SecondFactorSetup
        enrolling
        hasTotp={false}
        onAdded={(result) => {
          if (result.recoveryCodes) setAdded(result);
          else onSession({ user: session.user, stage: result.stage });
        }}
      />
      <button type="button" className="link" onClick={onLogout}>
        Log out
      </button>
    </AuthCard>
  );
}

export function InvitePage({
  token,
  onSession,
}: {
  token: string;
  onSession: OnSession;
}) {
  const invite = useLoad(
    () =>
      api.get<{ expiresAt: string }>(
        `/api/invites/${encodeURIComponent(token)}`,
      ),
    [token],
  );
  const [form, setForm] = useState({
    username: "",
    displayName: "",
    password: "",
    confirm: "",
  });
  const action = useAction();
  const set = (key: keyof typeof form) => (value: string) =>
    setForm({ ...form, [key]: value });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (form.password !== form.confirm) {
      action.setError("The two passwords are different.");
      return;
    }
    action.run(async () => {
      const result = await api.post<AuthResult>(
        `/api/invites/${encodeURIComponent(token)}/accept`,
        {
          username: form.username.trim().toLowerCase(),
          displayName: form.displayName.trim(),
          password: form.password,
        },
      );
      // Take the token out of the address bar and the history.
      navigate("/", true);
      onSession(result);
    });
  };
  if (invite.loading) return <AuthCard title="Create your account" />;
  if (invite.error) {
    return (
      <AuthCard title="Invite link">
        <ErrorText error={invite.error} />
        <a href="/">Go to the login page</a>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Create your account">
      <p className="muted">
        This invite works one time and expires{" "}
        {formatTime(invite.data?.expiresAt ?? null)}.
      </p>
      <form className="stack" onSubmit={submit}>
        <Field label="Username" hint="Lowercase letters, digits, - and _.">
          <input
            autoComplete="username"
            required
            pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]{1,31}"
            value={form.username}
            onChange={(event) => set("username")(event.target.value)}
          />
        </Field>
        <Field label="Display name">
          <input
            autoComplete="name"
            required
            value={form.displayName}
            onChange={(event) => set("displayName")(event.target.value)}
          />
        </Field>
        <Field label="Password" hint="12 to 128 characters. Any characters.">
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
            maxLength={128}
            value={form.password}
            onChange={(event) => set("password")(event.target.value)}
          />
        </Field>
        <Field label="Password again">
          <input
            type="password"
            autoComplete="new-password"
            required
            value={form.confirm}
            onChange={(event) => set("confirm")(event.target.value)}
          />
        </Field>
        <ErrorText error={action.error} />
        <button type="submit" className="primary" disabled={action.busy}>
          Create account
        </button>
      </form>
    </AuthCard>
  );
}
