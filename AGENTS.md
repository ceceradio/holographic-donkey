# Holographic Donkey

A control plane that runs Claude Code agent threads in husks: Incus VMs on our own LAN hosts. [PLAN.md](PLAN.md) has the architecture, decisions, and build order.

## Workflow

Follow [CONTRIBUTING.md](CONTRIBUTING.md). In short:

- Work only from a GitHub issue. Before writing code, check that its spec is complete. If a question needs a person, ask it on the issue and stop.
- Work on a branch named `<issue number>-<short-slug>`, and change only the directories the issue's scope names.
- Never edit `packages/protocol` unless your issue is labeled `track:contracts`.
- Open a pull request that says `Closes #<n>`, using the pull request template.
- Open a follow-up issue, labeled `needs-spec` and linking your issue, for work outside your scope. Do not do that work in your pull request.

## Commands

Run `bun run check` before you open a pull request. CI runs the same command on every pull request and every push to `main`. It runs these three checks, which you can also run alone:

| Command | What it checks |
| --- | --- |
| `bun run lint` | Biome lint and formatting for code and config files. `bunx biome check --write .` fixes most findings. |
| `bun run typecheck` | `tsc` in strict mode, first with the root `tsconfig.json`, then with `apps/web/tsconfig.json` |
| `bun run test` | `bun test`, which runs every `*.test.ts` file |

A new orb runs `.agents/setup`, which installs Bun and the dependencies. Elsewhere, run `bun install` first.

## Incus in orbs

Orbs on the `chocolate-incus` provider can run `incus` in the project `orb-vms`. `.agents/setup` sets `INCUS_CONF` for this. The project has no default CPU or memory limits, so give them to each VM, or the launch fails with "has no limits.cpu config":

```sh
incus launch images:ubuntu/24.04 t --vm -c limits.cpu=1 -c limits.memory=2GiB
incus delete -f t
```

The project caps are 12 CPU, 24 GiB memory, and 40 GiB disk in total. Delete your VMs when you are done.

## Layout

| Directory | Owner |
| --- | --- |
| `apps/server` | Control plane track |
| `apps/web` | Web UI track |
| `apps/host-agent` | Host track |
| `packages/protocol` | Contracts track (orchestrator) |
| `packages/model-proxy`, `packages/agent-runner` | Agent track |
| `husk` | Host track, except `apiKeyHelper` (agent track) |
| `spikes` | Each spike issue owns its own folder |
| `.github` | Tooling track |
| `.agents/skills` | Tooling track |
| `deploy` | Tooling track |

Each directory's README says what it holds.
