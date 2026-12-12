import { type ReactNode, useCallback, useEffect, useState } from "react";
import { ApiError, api, type Session, type User } from "./api.ts";
import { AccountPage } from "./pages/account.tsx";
import { AdminPage } from "./pages/admin.tsx";
import {
  EnrollPage,
  InvitePage,
  LoginPage,
  SecondFactorPage,
} from "./pages/auth.tsx";
import { GithubPage, ProjectsPage } from "./pages/projects.tsx";
import { ReauthDialog, SecurityPage } from "./pages/security.tsx";
import { ThreadListPage, ThreadPage } from "./pages/threads.tsx";
import { Link, navigate, useLocation } from "./router.tsx";
import { ErrorText } from "./ui.tsx";

/** Decodes one path segment, or null when its percent escapes are broken. */
function segment(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function App() {
  // undefined while the first `GET /api/session` runs; null when logged out.
  const [session, setSession] = useState<Session | null | undefined>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reauth, setReauth] = useState<((ok: boolean) => void) | null>(null);
  const path = useLocation().split("?")[0] ?? "/";

  /** Reads the session, which also gives the CSRF token and `reauthUntil`. */
  const refresh = useCallback(async () => {
    try {
      const result = await api.get<Session>("/api/session");
      setSession({ user: result.user, stage: result.stage });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setSession(null);
      else setLoadError(String(error));
    }
  }, []);

  const loggedOut = useCallback(() => {
    api.forgetSession();
    setSession(null);
  }, []);

  useEffect(() => {
    api.onUnauthenticated = loggedOut;
    api.onReauthRequired = () =>
      new Promise<boolean>((resolve) => setReauth(() => resolve));
    refresh();
  }, [refresh, loggedOut]);

  const onSession = useCallback(
    (next: Session) => {
      // Login responses have no `reauthUntil`, so read the session before an
      // active screen runs a sensitive action.
      if (next.stage === "active") refresh();
      else setSession(next);
    },
    [refresh],
  );
  const logout = useCallback(async () => {
    await api.post("/api/auth/logout").catch(() => undefined);
    loggedOut();
    navigate("/", true);
  }, [loggedOut]);

  const invite = segment(path.match(/^\/invite\/([^/]+)$/)?.[1]);
  let page: ReactNode;
  if (loadError) {
    page = <ErrorText error={`The server did not answer: ${loadError}`} />;
  } else if (session === undefined) {
    page = null;
  } else if (invite) {
    page = session ? (
      <main className="auth">
        <div className="auth-card panel">
          <h1>Invite link</h1>
          <p>
            You are logged in as {session.user.username}. Log out to make a new
            account with this invite.
          </p>
          <button type="button" onClick={logout}>
            Log out
          </button>
        </div>
      </main>
    ) : (
      <InvitePage token={invite} onSession={onSession} />
    );
  } else if (session === null) {
    page = <LoginPage onSession={onSession} />;
  } else if (session.stage === "second-factor") {
    page = (
      <SecondFactorPage
        session={session}
        onSession={onSession}
        onLogout={logout}
      />
    );
  } else if (session.stage === "enroll") {
    page = (
      <EnrollPage session={session} onSession={onSession} onLogout={logout} />
    );
  } else {
    page = (
      <Shell user={session.user} path={path} onLogout={logout}>
        <ActivePage path={path} user={session.user} onLoggedOut={loggedOut} />
      </Shell>
    );
  }

  return (
    <>
      {page}
      {reauth && (
        <ReauthDialog
          onDone={(ok) => {
            reauth(ok);
            setReauth(null);
          }}
        />
      )}
    </>
  );
}

function ActivePage({
  path,
  user,
  onLoggedOut,
}: {
  path: string;
  user: User;
  onLoggedOut: () => void;
}) {
  const id = segment(path.match(/^\/threads\/([^/]+)$/)?.[1]);
  if (id) {
    return (
      <ThreadPage
        key={id}
        threadId={id}
        me={user}
        onSessionEnded={onLoggedOut}
      />
    );
  }
  switch (path) {
    case "/":
      return <ThreadListPage me={user} />;
    case "/projects":
      return <ProjectsPage me={user} />;
    case "/settings/account":
      return <AccountPage onLoggedOut={onLoggedOut} />;
    case "/settings/security":
      return <SecurityPage />;
    case "/settings/github":
      return <GithubPage />;
    case "/admin":
      if (user.isAdmin) return <AdminPage currentUserId={user.id} />;
  }
  return (
    <>
      <h1>Not found</h1>
      <Link to="/">Go to your threads</Link>
    </>
  );
}

function Shell({
  user,
  path,
  onLogout,
  children,
}: {
  user: User;
  path: string;
  onLogout: () => void;
  children: ReactNode;
}) {
  const links: [string, string][] = [
    ["/", "Threads"],
    ["/projects", "Projects"],
    ["/settings/account", "Account"],
    ["/settings/security", "Security"],
    ["/settings/github", "GitHub"],
  ];
  if (user.isAdmin) links.push(["/admin", "Admin"]);
  const current = (to: string) =>
    to === "/" ? path === "/" || path.startsWith("/threads/") : path === to;
  return (
    <>
      <nav className="nav">
        <span className="brand">Holographic Donkey</span>
        {links.map(([to, label]) => (
          <Link key={to} to={to} className={current(to) ? "current" : ""}>
            {label}
          </Link>
        ))}
        <span className="grow" />
        <span className="muted">{user.displayName}</span>
        <button type="button" className="link" onClick={onLogout}>
          Log out
        </button>
      </nav>
      <main className="page">{children}</main>
    </>
  );
}
