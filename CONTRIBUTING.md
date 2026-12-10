# Contributing

Holographic Donkey is built mostly by agent threads that an orchestrator agent runs, with people deciding what gets built. The same workflow applies to people and agents. [PLAN.md](PLAN.md) describes what we are building and in what order.

## Start from an issue

Every piece of work starts from a GitHub issue, written with the [Feature or spike template](.github/ISSUE_TEMPLATE/work.md). The issue is the spec. Its sections are Goal, Context, Scope, Out of scope, Acceptance criteria, and Open questions.

Before writing code, whoever picks up an issue checks that its spec is complete and fills in anything missing. If a question needs a person to decide, ask it on the issue and stop until it is answered. An issue labeled `needs-spec` is not ready to build.

## Work on a branch

Name the branch `<issue number>-<short-slug>`, such as `1-repo-structure`. Change only the directories the issue's scope names. Each directory's README says which track owns it.

`packages/protocol` holds the shared contracts. Only issues the orchestrator owns change it, and such a change updates every affected track in the same pull request.

## Open a pull request

Open a pull request to `main` with the [pull request template](.github/pull_request_template.md). It links the issue with `Closes #<n>`, says what changed, and says how it was verified.

## Review

A code review agent skill reviews every pull request. The author addresses its findings, and the skill reviews again until it approves.

The skill records approval as a `review/agent` commit status on the pull request's head commit, not as a GitHub review. Agents push as the person who created their thread, and GitHub does not let an account approve its own pull request. A new push moves the head to a commit without the status, so every push needs a new review.

The skill is `pr-review`, in [.agents/skills/pr-review](.agents/skills/pr-review/SKILL.md), so every agent thread on this repo has it. The orchestrator invokes it in a thread on this repo by asking, for example, "Use the pr-review skill on pull request #42", and again after each push. The skill reviews the pull request against the issue it closes, posts one review comment with its findings, and sets `review/agent` to `success` or to `failure` with a one-line reason. It sets the status with the `HD_REVIEW_STATUS_TOKEN` Amp secret, a fine-grained token limited to this repo with only *Commit statuses: write*, because Amp's own GitHub token cannot write statuses. If the secret is missing, the review comment says so.

## Merge

The orchestrator merges with a squash merge once CI passes and `review/agent` is green. Branch protection on `main` requires both, so nothing merges without them.

## Follow-up work

Work you find outside your issue's scope goes in a new issue, not in your current pull request. Agent threads open these issues themselves. A follow-up links the issue it came from and starts with the `needs-spec` label until its spec is complete. List follow-ups in the pull request description.

## Spikes

Spikes are issues too. Their results go on the issue or into PLAN.md. Spike code lives under `spikes/<name>/` and is never imported by product code.

## Labels

| Label | Meaning |
| --- | --- |
| `track:control-plane`, `track:host`, `track:agent`, `track:web` | The phase 2 track the work belongs to |
| `track:tooling` | Repo tooling, CI, and templates |
| `track:contracts` | The shared contracts in `packages/protocol`, owned by the orchestrator |
| `phase:0` to `phase:3` | The build phase in PLAN.md |
| `spike` | Work that answers a question instead of shipping product code |
| `needs-spec` | The spec is incomplete, so the issue is not ready to build |
