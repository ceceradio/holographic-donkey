/**
 * The host protocol's version. A host agent sends it in `register`, and the
 * control plane accepts only the version it speaks. Bump it on any change to a
 * message in this package that an older host agent or control plane would
 * misread.
 */
export const PROTOCOL_VERSION = 2;

export type VersionCheck = { ok: true } | { ok: false; message: string };

/** Decides whether the control plane accepts a host agent's protocol version. */
export function checkProtocolVersion(
  hostVersion: number,
  required: number = PROTOCOL_VERSION,
): VersionCheck {
  if (hostVersion === required) return { ok: true };
  const action =
    hostVersion < required
      ? "Upgrade the host agent."
      : "Upgrade the control plane, or run an older host agent.";
  return {
    ok: false,
    message: `This control plane needs host protocol version ${required}, but the host agent speaks version ${hostVersion}. ${action}`,
  };
}
