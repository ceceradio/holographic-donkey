# Holographic Donkey — build plan

Dec 9, 2026 · @cece

Holographic Donkey is an open-source control plane that runs agent threads in sandboxes we call husks, our version of Amp's orbs, on our own LAN, with Claude Code as the agent. The web UI and portals are reachable only on the LAN. Several people share threads, and each person's own Anthropic credentials pay for the turns they start. It is a new, standalone project, not part of Atlas.

## Goal and scope

Amp already runs self-hosted orbs and accepts a Claude subscription. What it still needs is ampcode.com, which holds the threads, starts and stops orbs, carries the terminal and portal traffic, and stores secrets. This project replaces that part with something we own and can read.

**In scope**

- Users connect their GitHub accounts and create projects from the repos they can reach
- One sandbox (a husk) per thread, created from a prepared snapshot of the project's repo
- A control plane that runs the web UI and orchestrates, and separate husk hosts that run the husks. One machine can be both, and more hosts join as a cluster.
- Claude Code running headless inside each husk
- Several users from the start: threads can be shared, and each turn is billed to the Anthropic credentials of the person whose message started it
- A web UI to start threads, follow the agent's output, reply, and open a shared terminal
- Portals: authenticated links to dev servers running inside a husk
- Pause when idle, wake on a new message, without losing running processes
- The work leaves the husk as a git branch
- Read Amp's repo files (`.agents/setup`, `.agents/resume`, `.amp/services.yaml`) as they are, so one repo works in both systems

**Not in scope (for now)**

- Our own agent loop. Claude Code is the agent.
- Several people sharing one Claude subscription
- An editor extension

## How Amp's orbs run today

The machines are already ours. Everything that decides what runs on them, and how we reach them, runs on ampcode.com.

On this machine, an LXD container named `amp-orbs` runs `amp orb provider /opt/amp-orbs/dispatch.sh`. It keeps an outbound connection to ampcode.com and runs the dispatch script when Amp asks it to spawn, pause or delete an orb. Inside each orb, `amp orb bootstrap` connects back to Amp, and `amp --headless=<thread id>` is the agent working the thread.

| Capability | Runs on | How Amp does it |
| --- | --- | --- |
| Orb machines | Our LAN | Dispatch script receives `ORB_OPERATION` = spawn, pause or delete |
| Agent | Our LAN (inside the orb) | Amp CLI, headless, one per thread |
| Model calls | Anthropic, via Amp | Claude subscription connected to Amp |
| Threads and history | ampcode.com | Stored centrally, shared with the workspace |
| Deciding when to spawn, pause, wake | ampcode.com | Pause 5 min after the agent finishes or 20 min after the last interaction, whichever is later; wake on a message, portal request or automation |
| Setup snapshots | ampcode.com | `.agents/setup` runs once; new threads start from the snapshot; rebuilt when the base branch moves |
| Terminal | ampcode.com tunnel | Browser tab on a tmux session shared with the agent |
| Portals | ampcode.com tunnel | `t-…-p<port>.onamp.dev` links, viewable by anyone who can see the thread |
| Services | Orb, config from repo | `.amp/services.yaml`, run as systemd units |
| Secrets | ampcode.com | Workspace, project and personal levels, written to `~/.env` in the orb |
| Getting work out | Orb + Amp CLI | `amp sync <thread>` mirrors the orb's changes into a local checkout |

Sources: [Orbs overview](https://ampcode.com/manual/orbs), [Self-hosted orbs](https://ampcode.com/docs/orbs/self-hosted), [Customizing](https://ampcode.com/docs/orbs/customizing), [Portals](https://ampcode.com/docs/orbs/portals), [Handling secrets](https://ampcode.com/docs/orbs/handling-secrets).

## Architecture

The control plane runs the web UI and decides what runs where, but runs no husks itself. Each husk host runs a host agent that connects out to the control plane and drives Incus on that host. One machine can run both, and adding a machine means installing the host agent and pointing it at the control plane.

```mermaid
flowchart TB
    browser["Browser<br/>Web UI, terminal, portal links"]

    subgraph cp["Control plane"]
        ts["Thread server<br/>API + WebSocket"]
        q["Job queue and scheduler<br/>Redis"]
        hub["Host hub<br/>Host connections, terminal and portal streams"]
        db["Postgres<br/>Users, projects, threads, hosts, secrets"]
        mp["Model proxy<br/>Swaps turn tokens for the sender's key, records usage"]
    end

    subgraph h1["Husk host 1: Incus + btrfs or ZFS"]
        ha1["Host agent"]
        a["Husk, thread A (running)<br/>Incus VM copied from a template<br/>Claude Code, headless<br/>Services from services.yaml<br/>tmux shared with the terminal"]
        b["Husk, thread B (paused)<br/>Memory and processes kept"]
    end

    subgraph h2["Husk host 2: Incus + btrfs or ZFS, GPUs"]
        ha2["Host agent"]
        c["Husk, thread C (running)<br/>GPU passed through"]
    end

    anthropic["Anthropic"]
    git["GitHub"]

    browser -- "HTTPS" --> cp
    ha1 -- "outbound WebSocket" --> hub
    ha2 -- "outbound WebSocket" --> hub
    ha1 --> a
    ha1 --> b
    ha2 --> c
    a --> mp
    a --> git
    c --> mp
    mp --> anthropic
    c --> git
```

A message from the browser goes to the thread server. If the thread has no husk, the scheduler picks a host that has room and the resources the thread asks for, such as a GPU, and sends that host's agent a job over its connection. The host agent creates or wakes the husk and passes the message to Claude Code inside it. The agent's events, the terminal, and portal traffic all travel back over the same outbound connection, so the control plane never needs to reach a host directly and hosts can sit behind NAT.

No Anthropic key ever enters a husk. When a message starts a turn, the control plane mints a turn token that names the turn and its sender. Claude Code in the husk gets that token through its `apiKeyHelper` script, which asks the host agent for the current one, and sends every model call in the turn to the control plane's model proxy with it. The agent runner starts a new Claude Code process for each turn and resumes the thread's session with `--resume`, so the turn's first call already uses that turn's token. The proxy forwards each call with the sender's key or subscription, records the usage against them, and rejects the token once the turn ends. The turn ID doubles as an idempotency key: a message sent twice or a retried wake job starts one turn, not two.

GitHub works like Amp's. The control plane is registered as a GitHub App, each user connects their GitHub account through it, and a project is one of the repos their connection can reach. No long-lived GitHub token enters a husk either. The clone at spawn uses a token that is thrown away afterwards. After that, git and `gh` in the husk use a credential helper that asks the control plane for a short-lived token each time they contact GitHub. Two identities apply on a shared thread: GitHub actions run as the thread's creator, or as the app's bot account if the project chooses it, while model calls are billed to whoever sent the message that started the turn. Because the control plane is LAN only, GitHub cannot send it webhooks, so it polls for base branch moves and CI results.

## Components

The thread server and web UI are the largest pieces. The host agent is new work, but what it drives on each host is Incus, which already exists.

| Component | What we build | Built on |
| --- | --- | --- |
| Thread server | Threads, messages and husk records in Postgres; a job queue that spawns, pauses and wakes husks; WebSocket stream to the browser | TypeScript, Postgres, Redis |
| Web UI | Thread list, live agent output, reply box, terminal and portal tabs | React + xterm.js |
| Host agent | Runs on each husk host and connects out to the control plane; reports capacity and GPUs; creates VMs by copying a stopped template VM, starts, pauses, resumes, deletes, runs commands; carries terminal and portal streams back; reconnects after drops | TypeScript compiled to one binary with Bun, Incus VMs, ZFS or btrfs for instant copies |
| Scheduler | Picks a host for each new husk by free memory, CPU and GPU; keeps a woken husk on the host that has it | Part of the thread server |
| Agent runner | Start a new Claude Code process in the husk for each turn, resuming the thread's session, so each turn's first model call gets a fresh token from `apiKeyHelper`; send it the message; stream its events back | Claude Code 2.1.337, `claude -p --input-format stream-json --output-format stream-json --verbose --resume <session>` |
| Setup snapshots | Run `.agents/setup` in a base VM, stop it, and keep it as the template that new husks copy; rebuild when the base branch moves; each host builds or fetches its own copy | `incus copy` of a stopped template VM, which takes 0.1 s on btrfs. Incus snapshots are untested here; a restricted Incus project blocks them unless the host agent's project sets `restricted.snapshots=allow`. |
| Pause and wake | Idle timers, freeze and unfreeze, run `.agents/resume` after a wake | `incus pause` and resume take about 0.05 s each and keep memory and processes |
| Terminal | Browser terminal on a tmux session the agent also uses | xterm.js over WebSocket, through the host agent to `incus exec <husk> -- tmux attach` |
| Portals | `<thread>-<port>.husks.<domain>` links to ports inside a husk, behind login; traffic goes through the host agent | Caddy or NGINX in front of the host hub, wildcard DNS from dnsmasq or Pi-hole |
| Services | Read `.amp/services.yaml`, run each entry as a systemd unit, report health | systemd in the husk |
| Secrets | Store encrypted, write `~/.env` at spawn, keep them out of snapshots | Postgres + a key on the control plane |
| Model proxy | Mint one token per turn, naming the turn and its sender; accept it for every call in that turn, including retries, and reject it once the turn ends; forward each call with the sender's API key, or with a subscription token as `Authorization: Bearer` with `oauth-2025-04-20` added to `anthropic-beta`; when the sender's credential is revoked or invalid, have the control plane fail the turn with a clear error and the agent runner stop that turn's Claude Code process, since Claude Code keeps retrying a rejected call; record usage per user and per turn; start one turn per turn ID | `ANTHROPIC_BASE_URL` pointed at the control plane, `apiKeyHelper` in Claude Code's settings that fetches the current turn's token from the host agent |
| GitHub | GitHub App registration; each user connects their account; projects from the repos they can reach; clone at spawn; a credential helper for git and `gh` that fetches a short-lived token per command, as the thread's creator or the project's bot; polling for base branch moves and CI; the UI links pushed branches and pull requests | GitHub App, git credential helpers |
| Users and auth | Accounts, login for the web UI and portals, thread sharing, each user's Anthropic credentials, usage per user | Session login |

## Build order

Agent threads do the building, run by an orchestrator agent, so the order is set to let as many threads work at once as possible. Repo tooling and the shared contracts come before any parallel building. After that, each track is one thread that owns its own directory and tests against fakes of the other tracks, so the tracks meet only at the gates. The project is usable after phase 2; phase 3 brings it to the feature set of Amp's orbs.

```mermaid
flowchart LR
    s1["Spike: Incus"] --> c["Contracts and specs"]
    s3["Repo tooling and CI"] --> c
    s2["Spike: Claude Code"] --> c
    c --> cp["Control plane"]
    c --> ho["Host"]
    c --> ag["Agent"]
    c --> ui["Web UI"]
    cp --> g2["Gate: real task<br/>from the web UI"]
    ho --> g2
    ag --> g2
    ui --> g2
    g2 --> t["Terminal"]
    g2 --> p["Portals"]
    g2 --> sv["Services"]
    g2 --> se["Secrets"]
    g2 --> lc["Lifecycle"]
    t --> g3["Gate: a week of work<br/>off ampcode.com"]
    p --> g3
    sv --> g3
    se --> g3
    lc --> g3
```

### Phase 0: Spike and tooling, three tracks

| Track | Work | Gate |
| --- | --- | --- |
| Incus | Create an Incus VM by hand, copy it from a snapshot, run a command in it, pause and resume it with processes intact | A copied VM boots and resumes with its processes running |
| Claude Code | Run Claude Code headless with stream-json in and out; `--resume` a session; point `ANTHROPIC_BASE_URL` at a stub proxy and check that `apiKeyHelper` reruns after the proxy rejects a token | A multi-turn task finishes, with a token switch between turns |
| Repo tooling | Bun workspace with one directory per track; TypeScript in strict mode; Biome for linting and formatting; `bun test` for tests; GitHub Actions running lint, typecheck and tests on every pull request, required before merging; `.agents/setup` so agent threads start with dependencies installed; an `AGENTS.md` with the commands every thread runs before it finishes | A pull request with a lint error fails CI, and a fresh agent thread runs every check without setup |

The Claude Code and tooling tracks need no Incus host. The two spike tracks answer the riskiest question: whether Claude Code runs reliably headless inside an Incus VM.

Both spikes passed. The [Claude Code results](https://github.com/ceceradio/holographic-donkey/issues/3#issuecomment-7572670134) and [Incus results](https://github.com/ceceradio/holographic-donkey/issues/2#issuecomment-7572716117) have the full measurements.

### Phase 1: Contracts and specs, one thread

| Contract | Defines |
| --- | --- |
| Projects and identities | The project record (repo, base branch, husk size, GitHub identity: thread creator or bot) and how the credential helper and `apiKeyHelper` ask the control plane for tokens |
| Host protocol | Messages between the control plane and a host agent: register, capacity and GPUs, spawn, pause, wake, delete, exec, and stream channels for the terminal, portals and agent events. Pause, wake and streams are in it from the start, even though they are built later. |
| Agent event schema | How one turn's events reach the browser: Claude Code's stream-json wrapped with the turn ID and sender; how a turn starts and ends; how a turn's token is minted and fetched |

All three live in one shared package, with types and a fake of each side. After this phase, only the orchestrator changes them, and every track updates in the same change.

The same thread writes the issues for the phase 2 tracks. Specs live in GitHub issues: each says what the track owns, which contract it implements, what it must not touch, and the tests that show it is done. Each phase 2 thread starts from its issue, so the orchestrator hands out a link instead of re-explaining the plan.

### Rules for every track

[CONTRIBUTING.md](CONTRIBUTING.md) has the full workflow.

- Every piece of work starts from a GitHub issue whose spec is complete. Agent threads may open follow-up issues themselves.
- Each track works in its own directory and opens pull requests to `main`. The orchestrator merges once CI passes and the code review skill has approved.
- Each pull request adds or updates tests for the behavior it changes. Tests that need a real Incus host run in a separate CI job on a self-hosted runner on the LAN, so the main checks stay fast.
- A change that needs a contract change goes to the orchestrator; a track never edits the shared package on its own.
- Phase 3 issues are written at the end of phase 2, once the core has settled.

### Phase 2: Core, four tracks

| Track | Builds | Tests against |
| --- | --- | --- |
| Control plane | Thread server, Postgres schema with users and projects from the start, queue, scheduler, host hub, GitHub App connections and token minting | A fake host agent, a test GitHub App on a scratch repo |
| Host | Host agent, Incus VM driver, clone at spawn, git credential helper, setup snapshots, pause and wake | A fake control plane and a real Incus host |
| Agent | Agent runner around Claude Code, model proxy with per-turn tokens | Claude Code on any machine; no husk needed |
| Web UI | Thread list, live output, reply box, sharing, login screens, connecting GitHub, creating projects | Recorded agent events |

Gate: **used for a real task from the web UI**, by two users on one shared thread, with each user's turns billed to them and the branch pushed as the thread's creator.

### Phase 3: Inside the husk and lifecycle, five tracks

| Track | Builds |
| --- | --- |
| Terminal | Browser terminal over a stream channel to the husk's shared tmux session |
| Portals | `<thread>-<port>.husks.<domain>` links over stream channels, behind login; wildcard DNS |
| Services | `.amp/services.yaml` entries as systemd units in the husk, with health reported |
| Secrets | Encrypted storage, written to `~/.env` at spawn, kept out of snapshots |
| Lifecycle | Idle timers, stopping long-idle husks and cleanup, a cap on concurrent agents per user, rebuilding snapshots when polling sees the base branch move |

Gates: a dev server opens through a portal, then **a week of work off ampcode.com**. Amp keeps running the current orbs until that last gate passes.

## Risks and decisions

**Risks**

| Risk | Effect | Mitigation |
| --- | --- | --- |
| GitHub access through a shared thread | Anyone with a terminal in the husk can use the credential helper to act on GitHub as the thread's creator, on any repo the creator's connection reaches | The helper only serves tokens for the project's repos; the project can act as the bot instead; sharing a thread means trusting its members with this |
| Turn token used by someone else | Anyone with a terminal in the husk can read the current turn's token and make model calls billed to that turn's sender until the turn ends | The token dies with the turn; the proxy caps tokens per turn; usage shows per turn so misuse is visible |
| Credential that never becomes valid | Claude Code keeps rerunning `apiKeyHelper` and retrying a rejected call. In the spike it retried at about 1, 1, 2, 4, 10, and 20 s and never gave up; it was still retrying when the spike killed it at 60 s. The retries probably do not show in stream-json: a single 401 retry did not, but the never-valid run used JSON output | The control plane fails the turn with a clear error when the sender's credential is revoked or invalid, and the agent runner stops that turn's Claude Code process |
| Subscription usage limits | Several husks working at once use up a Max plan's limits much faster than one interactive session | Cap concurrent agents per user; queue the rest |
| Subscription terms | A subscription covers Claude Code used by its owner; sharing one account across people is not allowed | Each turn runs on the credentials of the person who sent the message, so nobody's subscription answers someone else |
| GPUs in VM husks | PCI passthrough gives a whole GPU to one VM, so a host with two GPUs serves two GPU husks at a time. Passthrough is untested; [#19](https://github.com/ceceradio/holographic-donkey/issues/19) will try it, and both RTX 3060s on `chocolate` may go to VMs. It is not a priority, and nothing in phases 1 and 2 depends on it. | Request a GPU per thread and queue the rest; look at SR-IOV or vGPU on cards that support it |
| VM overhead | Each VM holds the memory its guest has touched, up to its allocation, and a husk copied from a template takes about 8 s from start to its first `incus exec` | Size husks per project; wake paused husks, which resume in about 0.05 s, instead of booting new ones; keep a few booted VMs warm if the 8 s boot hurts |
| Pause is not stop | A paused VM frees no host memory, even though pause and resume take only about 0.05 s and keep processes running | Count paused husks against a host's memory; stop husks after a longer idle period; keep only the git state and a small backup folder |
| Claude Code headless interface changes | Its stream-json events and flags can change between releases | Pin Claude Code 2.1.337, the version the spike tested, in the husk image; one adapter module |
| Wildcard DNS on the LAN | mDNS cannot serve `*.husks.<domain>` | dnsmasq or Pi-hole, or path-based portals as a fallback |

**Decided**

- [x] The project is called Holographic Donkey.
- [x] Licence: Apache-2.0.
- [x] The web UI and portals are LAN only. Nobody needs to reach them from outside for now.
- [x] Husks are Incus VMs. Containers may come later as a per-host or per-project option.
- [x] The thread server is TypeScript, shared with the React web UI.
- [x] Husk hosts run Incus from the start, so nothing migrates off LXD later.
- [x] GitHub works like Amp's: a GitHub App, each user connects their account, projects come from their repos, and a credential helper fetches short-lived tokens. Agents push branches straight to GitHub.
- [x] On a shared thread, GitHub actions run as the thread's creator (or the project's bot), and model calls are billed to whoever sent the message.
- [x] Each husk host runs a host agent that connects out to the control plane. Hosts are not joined into an Incus cluster.
- [x] Several users from the start, each paying for their own turns with their own Anthropic credentials.
- [x] Anthropic keys stay in the control plane. Husks get a token per turn that names the sender and stops working when the turn ends; the model proxy bills each call to that sender.
- [x] The agent runner starts Claude Code for each turn with `--resume` instead of keeping one long-lived process. A long-lived process also works, but it sends the previous turn's token first, takes a 401, and retries about a second later; restarting avoids that.
- [x] Tailscale is not required. It was mainly a way to lend our GPUs to Amp-hosted orbs; husk hosts can expose their GPUs directly.
