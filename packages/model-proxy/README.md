# Model proxy

Mints one token per turn, accepts it for every model call in that turn, forwards each call with the sender's Anthropic key, and records usage per user and per turn. The server mounts it, but it lives here so the agent track can own it.

Owned by the **agent** track (`track:agent`). See [PLAN.md](../../PLAN.md#architecture).
