import type { z } from "zod";
import { TokenRequestSchema, TokenResponseSchema } from "./host-protocol.ts";

// The interfaces inside a husk between the host track and the agent track,
// as #25 proposed them
// (https://github.com/ceceradio/holographic-donkey/issues/25#issuecomment-7574248226).

/**
 * The token relay's Unix socket in each husk. The host agent serves it; the
 * git credential helper and `apiKeyHelper` call it.
 */
export const RELAY_SOCKET_PATH = "/run/holographic-donkey/relay.sock";

/**
 * The agent runner's Unix socket in each husk. A systemd unit in the husk
 * image starts the runner; the host agent only connects. Each connection is
 * one `agent-events` channel, and its bytes go through unchanged in both
 * directions. When either side closes, the channel closes.
 */
export const AGENT_RUNNER_SOCKET_PATH =
  "/run/holographic-donkey/agent-runner.sock";

/** Where the host agent clones the project's repo; Claude Code runs there. */
export const HUSK_REPO_PATH = "/workspace/repo";

/**
 * The relay's one endpoint, served as HTTP over `RELAY_SOCKET_PATH`. For
 * example: `curl -s --unix-socket /run/holographic-donkey/relay.sock -d
 * '{"kind":"turn"}' http://relay/token`.
 */
export const RELAY_TOKEN_ENDPOINT = { method: "POST", path: "/token" } as const;

/**
 * The body of `POST /token`: the `request` of `token.request`. The husk never
 * sends `huskId`; the host agent adds it, so a husk cannot ask for another
 * husk's tokens.
 */
export const RelayTokenRequestSchema = TokenRequestSchema.shape.request;
export type RelayTokenRequest = z.infer<typeof RelayTokenRequestSchema>;

/**
 * The body of every `POST /token` response: the `response` of
 * `token.response`, unchanged.
 */
export const RelayTokenResponseSchema = TokenResponseSchema.shape.response;
export type RelayTokenResponse = z.infer<typeof RelayTokenResponseSchema>;

/** The status of a `POST /token` response whose body is not a valid request. */
export const RELAY_BAD_REQUEST_STATUS = 400;

/**
 * The status of a `POST /token` response for a valid request: 200 for a
 * token, 403 for `no-active-turn` and `repo-not-allowed`, and 503 for
 * `unavailable`. The host agent answers `unavailable` when it has no control
 * plane connection.
 */
export function relayTokenStatus(
  response: RelayTokenResponse,
): 200 | 403 | 503 {
  if (response.ok) return 200;
  return response.error.code === "unavailable" ? 503 : 403;
}
