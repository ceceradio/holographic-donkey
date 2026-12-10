---
name: pr-review
description: Reviews a holographic-donkey pull request against its linked issue and the repo's standards, posts one review comment on the pull request, and sets the review/agent commit status that merging requires. Use when asked to review a pull request in this repo, or to review one again after a push.
---

# pr-review

Reviews one pull request in `ceceradio/holographic-donkey` on two axes, then records the verdict on GitHub:

- **Standards**: does the code follow the repo's documented standards and avoid the smell baseline below?
- **Spec**: does the change do what its linked issue asks, inside the issue's scope?

Both axes run as parallel subagents with fresh context, so neither masks the other. The skill then posts one review comment and sets the `review/agent` status on the pull request's head commit: `success` when it approves, `failure` with a one-line reason when it does not.

The input is a pull request number. If the user gave none, ask for it.

## 1. Pin the pull request

```bash
gh pr view <n> --json number,title,body,headRefName,headRefOid,baseRefName,files,url,state
git fetch origin main "pull/<n>/head"
```

Record `headRefOid` as the **reviewed SHA**. Every finding and the status refer to that commit. The diff is `git diff origin/main...<reviewed SHA>` and the commits are `git log --oneline origin/main..<reviewed SHA>`. Stop and tell the user if the pull request is closed or the diff is empty.

## 2. Fetch the linked issue

Find `Closes #<m>` (or `Fixes`/`Resolves`) in the pull request body and run `gh issue view <m> --json title,body,labels`. The issue is the spec. Its Scope section names the directories the change may touch, and its Acceptance criteria are what the change must meet.

If the pull request links no issue, that is a blocking finding: CONTRIBUTING.md requires `Closes #<n>`. Skip the Spec subagent, run the Standards subagent, and set `failure`.

## 3. Check scope yourself

These checks are mechanical, so do them before starting the subagents and pass the results to the Spec subagent:

- List the changed paths (`git diff --name-only origin/main...<reviewed SHA>`) and check each against the issue's Scope section, which is prose. A path is in scope when the Scope names it or a parent directory of it, when the Scope clearly describes it (for example, "where Amp loads project skills" covers `.agents/skills/`, and "Document in CONTRIBUTING.md" covers `CONTRIBUTING.md`), or when it sits in a directory the AGENTS.md Layout table gives to the issue's `track:` label. A path that is clearly outside all of these is a blocking finding. A path you cannot place either way is a non-blocking question for the author, not a failure.
- Any path under `packages/protocol/` is a blocking finding unless the issue has the `track:contracts` label.

## 4. Run both subagents in parallel

Start both Task calls in the same turn and wait for both reports. Tell both subagents not to edit files, and give both the diff command, the commit list, the reviewed SHA, and `git show <reviewed SHA>:<path>` for reading whole files.

**Standards subagent.** Give it the standards sources: `AGENTS.md`, `CONTRIBUTING.md`, the `AGENTS.md` and `README.md` of every directory the diff touches, and `biome.json`, `tsconfig.json`, and `package.json`. Paste in the smell baseline below in full. Brief: "Report, per file or hunk, (a) every place the diff breaks a documented standard, citing the file and rule, and (b) any baseline smell, named, with the hunk quoted. Mark each finding blocking or non-blocking. A documented-standard breach can be blocking; a baseline smell is always non-blocking, and a documented repo standard overrides the baseline. Skip what `bun run check` already enforces. Under 400 words."

**Spec subagent.** Give it the full issue (body and labels) and your scope findings from step 3. Brief: "Report (a) acceptance criteria that are missing or partial, (b) behavior the diff adds that the issue did not ask for, (c) criteria that look implemented but wrong, and (d) behavior the diff changes without a test that covers it. Documentation-only and config-only changes need no tests. Quote the issue line for each finding and mark each blocking or non-blocking: (a), (c), (d), and out-of-scope paths are blocking; small scope creep inside the named directories is non-blocking. Under 400 words."

## 5. Decide the verdict

Approve only when neither axis has a blocking finding. Non-blocking findings go in the comment but do not stop approval. For a failure, write a one-line reason under 140 characters that names the worst blocking finding, such as `Edits apps/web, outside #12's scope (packages/model-proxy)`.

## 6. Set the status, then post the comment

Before setting the status, run `gh pr view <n> --json headRefOid`. If the head moved past the reviewed SHA, set no status: the review covers a commit that is no longer the head. Say so in the comment and ask for a new review.

Otherwise set the status with the script in this skill's directory:

```bash
<skill dir>/set-status.sh <reviewed SHA> <success|failure> "<one-line reason, or Approved>" <pull request url>
```

The script's header says why it uses `HD_REVIEW_STATUS_TOKEN` and what its exit codes mean. Never print, echo, or log that variable, and use the normal `gh` token for every other call. When the script exits nonzero, put its message in the comment so the missing status does not go unnoticed.

Then post exactly one review comment with the normal token, using `gh pr review <n> --comment --body-file <file>`. Write it in this shape:

```markdown
## pr-review: <Approved | Changes needed> for <reviewed SHA, first 7 characters>

<One or two sentences: the verdict and the worst blocking finding, if any.>

`review/agent`: <success | failure: reason | not set, and why>

### Spec (#<issue>)

<Spec findings, blocking ones first, each marked Blocking or Non-blocking. "No findings." when empty.>

### Standards

<Standards findings, same marking.>
```

Keep the two axes in separate sections, as the subagents reported them. Do not merge or rerank findings across axes.

Finish by telling the user the verdict, the status that was set, and the comment's URL.

## After a new push

A status belongs to one commit, so a push leaves the new head without `review/agent` until the skill runs again. Each review covers only the head it pinned in step 1.

## Smell baseline

A fixed set of Fowler code smells (_Refactoring_, ch.3). Each is a labelled heuristic ("possible Feature Envy"), never a hard violation, and a documented repo standard overrides it. Each reads *what it is* → *how to fix*:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps**: the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches**: the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

Adapted from the user's `code-review` skill, itself adapted from Matt Pocock's; see `LICENSE` in this directory.
