# Model proxy

Accepts each turn's token for every model call in that turn, forwards each call with the sender's Anthropic key or subscription, and records usage per user and per turn. The server mounts it, but it lives here so the agent track can own it.

Owned by the **agent** track (`track:agent`). See [PLAN.md](../../PLAN.md#architecture).

## Mount it

```ts
import { createModelProxy } from "@holographic-donkey/model-proxy";

const modelProxy = createModelProxy({
  store, // your ModelProxyStore
  basePath: "/model", // husks get ANTHROPIC_BASE_URL=http://<control plane HUSK_LISTEN address>/model
  onCredentialRejected: (rejection) => {
    // Fail the turn: send turn.stop with { status: "failed", reason: rejection.reason }.
  },
  log: (entry) => logger.info(entry), // never holds a token or a credential
});
// In the HTTP server: if the path starts with /model, return modelProxy(request).
```

The control plane implements `ModelProxyStore`:

| Method | Does |
| --- | --- |
| `findTurnToken(token)` | Returns the token's `TurnTokenClaims` and whether the turn has ended (`revoked`), or `undefined`. |
| `getCredential(userId)` | Returns the sender's `{ kind: "api-key", apiKey }` or `{ kind: "oauth", accessToken }`. |
| `recordUsage(call)` | Stores one call's usage with its turn, thread, and sender. |

`MemoryModelProxyStore` is an in-memory store for tests.

## What it does with each call

- Answers `HEAD /api/hello` without a token.
- Takes the turn token from `x-api-key` or `authorization: Bearer`. It answers 401 for a missing, malformed, unknown, ended, or expired token, or for two different tokens, and forwards nothing.
- Forwards only `POST /v1/messages` and `POST /v1/messages/count_tokens` to Anthropic, and answers 404 for every other path. It drops `x-api-key`, `authorization`, `host`, `content-length`, `connection`, `accept-encoding`, and cookies. It sets `x-api-key` for an API key, or `authorization: Bearer` and adds `oauth-2025-04-20` to `anthropic-beta` for a subscription token (spike #3).
- Streams the response back without `content-encoding`, `content-length`, `transfer-encoding`, `connection`, and `set-cookie`, and reads usage from the SSE events (`message_start` and `message_delta`) or the JSON body. It records the usage seen so far when the stream fails or the husk cancels it partway, such as after `turn.stop`.
- When Anthropic answers 401, or 403 with the error type `authentication_error` or `permission_error`, or the sender has no credential, it calls `onCredentialRejected` and answers 401 or 403 with its own message. Anthropic's body never goes back to the husk. Any other error, such as a 403 for another reason, goes back unchanged, so Claude Code ends the turn with Anthropic's error.
