# Self-hosted orbs on the LAN — build plan

Dec 9, 2026 · @cece · [Live doc](https://claude.ai/artifact/WEVAgDoX9qpZooxe16277v)

We are building an open-source control plane that runs agent threads in orb-style sandboxes on our own LAN, with Claude Code as the agent on a personal Claude subscription. It is a new, standalone project, not part of Atlas. Expect a usable version in about 5 weeks and close to Amp's orb feature set in about 8.

## Goal and scope

Amp already runs self-hosted orbs and accepts a Claude subscription. What it still needs is ampcode.com, which holds the threads, starts and stops orbs, carries the terminal and portal traffic, and stores secrets. This project replaces that part with something we own and can read.

**In scope**

- One sandbox ("orb") per thread, created from a prepared snapshot of the repo, running on a host on the LAN
- Claude Code running headless inside each orb, logged in with a personal subscription token
- A web UI to start threads, follow the agent's output, reply, and open a shared terminal
- Portals: authenticated links to dev servers running inside an orb
- Pause when idle, wake on a new message, without losing running processes
- The work leaves the orb as a git branch
- Read Amp's repo files (`.agents/setup`, `.agents/resume`, `.amp/services.yaml`) as they are, so one repo works in both systems

**Not in scope (for now)**

- Our own agent loop. Claude Code is the agent.
- Several people sharing one Claude subscription
- Hosting outside the LAN. Remote access goes through Tailscale.
- An editor extension

## How orbs run today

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

The control plane is the only new software. It runs next to the orb host on the LAN, and the orbs only reach out to Anthropic and the git server.

```mermaid
flowchart TB
    browser["Browser<br/>Web UI, terminal, portal links"]

    subgraph cp["Control plane (this project)"]
        ts["Thread server<br/>API + WebSocket"]
        q["Job queue<br/>Redis"]
        px["Reverse proxy<br/>Portals, terminal"]
        db["Postgres<br/>Threads, secrets"]
    end

    subgraph host["Orb host: Incus + ZFS"]
        a["Orb, thread A (running)<br/>Repo, copied from a snapshot<br/>Claude Code, headless<br/>Services from services.yaml<br/>tmux shared with the terminal"]
        b["Orb, thread B (paused)<br/>Frozen with incus pause<br/>Memory and processes kept"]
    end

    anthropic["Anthropic<br/>Claude subscription"]
    git["Git server<br/>Forgejo or GitHub"]

    browser -- "HTTPS; Tailscale when off the LAN" --> cp
    q -- "spawn, pause, wake" --> host
    px -- "ports, tmux, agent events" --> host
    host --> anthropic
    host --> git
```

A message from the browser goes to the thread server, which wakes the orb if needed and passes the message to Claude Code inside it. The agent's events stream back the same way. The reverse proxy carries the terminal and portal traffic straight to the orb.

## Components and effort

The total is about 25–40 working days for one developer. The thread server and web UI are the largest piece; everything on the orb host reuses tools that already exist.

| Component | What we build | Built on | Effort (days) |
| --- | --- | --- | --- |
| Thread server | Threads, messages and orb records in Postgres; a job queue that spawns, pauses and wakes orbs; WebSocket stream to the browser | Node/TypeScript or Go, Postgres, Redis | 5–8 |
| Web UI | Thread list, live agent output, reply box, terminal and portal tabs | React + xterm.js | 5–7 |
| Orb host driver | Create a container from a snapshot, start, pause, resume, delete, run a command in it | Incus or LXD, ZFS or btrfs for instant copies | 2–4 |
| Agent runner | Start Claude Code in the orb, send it messages, stream its events back, resume after a wake | `claude -p --input-format stream-json --output-format stream-json`, `--resume <session>` | 2–4 |
| Setup snapshots | Run `.agents/setup` in a base container, snapshot it, rebuild when the base branch moves | Incus snapshots | 2–3 |
| Pause and wake | Idle timers, freeze and unfreeze, run `.agents/resume` after a wake | `incus pause` keeps memory and processes | 1–2 |
| Terminal | Browser terminal on a tmux session the agent also uses | xterm.js over WebSocket to `incus exec <orb> -- tmux attach` | 2–3 |
| Portals | `<thread>-<port>.orbs.<domain>` links to ports inside an orb, behind login | Caddy or NGINX, wildcard DNS from dnsmasq or Pi-hole | 2–3 |
| Services | Read `.amp/services.yaml`, run each entry as a systemd unit, report health | systemd in the orb | 1–2 |
| Secrets | Store encrypted, write `~/.env` at spawn, keep them out of snapshots | Postgres + a key on the host | 1 |
| Git out | Agent pushes a branch; the UI links it | Forgejo/Gitea on the LAN, or GitHub | 1 |
| Auth | Login for the web UI and portals | One user to start; Tailscale identity or a simple session login | 1–2 |

## Milestones

The project is usable after the Threads phase; the last two phases bring it to Amp's orb feature set.

| Phase | When | Work | Gate that ends it |
| --- | --- | --- | --- |
| Spike | Week 1 | One orb by hand; Incus copy of a snapshot; Claude Code headless; stream-json round trip | Agent finishes a task in an orb |
| Threads | Weeks 2–5 | Thread server + queue; web UI with live output; agent runner with resume; git branch out, login | **Used for a real task from the web UI** |
| Inside the orb | Weeks 6–7 | Browser terminal; portals with wildcard DNS; services.yaml units; secrets into `~/.env` | Dev server opens through a portal |
| Lifecycle | Week 8 | Setup snapshots; pause and wake; idle stop and cleanup; cap on concurrent agents | A week of work off ampcode.com |

The spike answers the riskiest question first: whether Claude Code runs reliably headless inside an Incus container on a subscription token. Amp keeps running the current orbs until the last gate passes.

## Risks and open questions

**Risks**

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Subscription usage limits | Several orbs working at once use up a Max plan's limits much faster than one interactive session | Cap concurrent agents; queue the rest |
| Subscription terms | A subscription covers Claude Code used by its owner; sharing one account across people is not allowed | One user per subscription; an API key if others join |
| Docker inside orbs | Repos that need Docker or Compose fail in a plain container | `security.nesting=true` on the orb's Incus profile, or VM-based orbs |
| Pause is not stop | `incus pause` keeps memory in RAM, so paused orbs still use host memory | Stop orbs after a longer idle period; keep only the git state and a small backup folder |
| Claude Code headless interface changes | Its stream-json events and flags can change between releases | Pin the Claude Code version in the orb image; one adapter module |
| Wildcard DNS on the LAN | mDNS cannot serve `*.orbs.<domain>` | dnsmasq or Pi-hole, or path-based portals as a fallback |

**Open questions**

- [ ] Project name and licence
- [ ] Language for the thread server: TypeScript (matches Atlas) or Go (one static binary on the host)
- [ ] Incus or stay on LXD (this machine already runs LXD)
- [ ] Containers or VMs for orbs
- [ ] Where branches land: a git server on the LAN or straight to GitHub
- [ ] Single user only, or plan for a second person from the start
- [ ] Is remote access through Tailscale enough, or do we need a public tunnel
