import { useState } from "react";
import { type AdminUser, api, type InviteInfo } from "../api.ts";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

/**
 * Admin: users and invite links. Every admin route needs recent
 * authentication, so loading this page can show the reauth prompt.
 */
export function AdminPage({ currentUserId }: { currentUserId: string }) {
  const data = useLoad(
    () =>
      api.sensitive(() =>
        Promise.all([
          api.get<{ users: AdminUser[] }>("/api/admin/users"),
          api.get<{ invites: InviteInfo[] }>("/api/admin/invites"),
        ]),
      ),
    [],
  );
  // The invite URL holds its token, and the server shows it only once.
  const [newInvite, setNewInvite] = useState<{
    url: string;
    expiresAt: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const action = useAction();
  const users = data.data?.[0].users ?? [];
  const invites = data.data?.[1].invites ?? [];
  const nameOf = (id: string | null) =>
    users.find((user) => user.id === id)?.username ?? "unknown";

  return (
    <>
      <h1>Admin</h1>
      <ErrorText error={data.error ?? action.error} />
      <section className="panel">
        <h2>Invite links</h2>
        <p className="muted">
          A link makes one account. It works one time and expires after 24
          hours.
        </p>
        {newInvite ? (
          <div className="invite-new">
            <p>
              <strong>Copy this link now.</strong> It is shown only once.
            </p>
            <div className="row">
              <input
                className="grow mono"
                readOnly
                aria-label="Invite link"
                value={newInvite.url}
                onFocus={(event) => event.target.select()}
              />
              <button
                type="button"
                onClick={() =>
                  navigator.clipboard
                    .writeText(newInvite.url)
                    .then(() => setCopied(true))
                }
              >
                {copied ? "Copied" : "Copy"}
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setNewInvite(null);
                  setCopied(false);
                }}
              >
                Done
              </button>
            </div>
            <p className="muted small">
              Expires {formatTime(newInvite.expiresAt)}.
            </p>
          </div>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const { invite } = await api.sensitive(() =>
                  api.post<{
                    invite: { id: string; url: string; expiresAt: string };
                  }>("/api/admin/invites"),
                );
                setNewInvite(invite);
                data.reload();
              })
            }
          >
            Make an invite link
          </button>
        )}
        <table>
          <thead>
            <tr>
              <th>Made</th>
              <th>Expires</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {invites.map((invite) => {
              const expired = Date.parse(invite.expiresAt) < Date.now();
              return (
                <tr key={invite.id}>
                  <td>{formatTime(invite.createdAt)}</td>
                  <td>{formatTime(invite.expiresAt)}</td>
                  <td>
                    {invite.usedAt
                      ? `Used by ${nameOf(invite.usedByUserId)}`
                      : expired
                        ? "Expired"
                        : "Open"}
                  </td>
                  <td className="num">
                    {!invite.usedAt && (
                      <button
                        type="button"
                        className="danger small"
                        disabled={action.busy}
                        onClick={() =>
                          action.run(async () => {
                            await api.sensitive(() =>
                              api.delete(
                                `/api/admin/invites/${encodeURIComponent(invite.id)}`,
                              ),
                            );
                            data.reload();
                          })
                        }
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      <section className="panel">
        <h2>Users</h2>
        <table>
          <thead>
            <tr>
              <th>User</th>
              <th>Second factor</th>
              <th>Joined</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id}>
                <td>
                  <strong>{user.displayName}</strong>{" "}
                  <span className="muted">@{user.username}</span>
                  {user.isAdmin && <span className="badge">Admin</span>}
                </td>
                <td>{user.hasSecondFactor ? "Yes" : "Not set up"}</td>
                <td>{formatTime(user.createdAt)}</td>
                <td className="num">
                  {user.id !== currentUserId && user.hasSecondFactor && (
                    <button
                      type="button"
                      className="danger small"
                      disabled={action.busy}
                      onClick={() => {
                        if (
                          !confirm(
                            `Reset the second factor of ${user.username}? This logs them out, and they must set up a new one.`,
                          )
                        ) {
                          return;
                        }
                        action.run(async () => {
                          await api.sensitive(() =>
                            api.post(
                              `/api/admin/users/${encodeURIComponent(user.id)}/reset-second-factor`,
                            ),
                          );
                          data.reload();
                        });
                      }}
                    >
                      Reset second factor
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
