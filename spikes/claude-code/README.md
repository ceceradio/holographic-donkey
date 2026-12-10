# Claude Code spike

Throwaway code for issue #3. Results are in the issue's comments.

- `proxy.mjs` is a stub model proxy. It accepts only the turn token in `state/<scenario>/current-token`, then forwards to Anthropic with the subscription OAuth token from `HD_SPIKE_ANTHROPIC_API_KEY`. `MODE=capture` forwards nothing and logs the headers Claude Code sends, with secrets redacted.
- `api-key-helper.sh` is Claude Code's `apiKeyHelper`. It prints the current turn token and logs each call.
- `driver.mjs` runs Claude Code 2.1.337 with stream-json in and out, switches the token before each turn, then resumes the session in a new process.

```sh
npm ci
node driver.mjs long-lived        # also: ttl-long, ttl-short, restart-per-turn
```

Each run writes its stream-json events, proxy log, helper log, and a `summary.json` to `state/<scenario>/`, which git ignores.
