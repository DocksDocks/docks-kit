---
name: yolo
description: "Use when the user explicitly invokes yolo with a request and wants the whole plan lifecycle run without questions: issue, linked branch, codebase and web research, plan review, implementation with docks engineering skills, code review until pass, and a pull request, then one merge question with a run summary. Not for a merge without the merge question (use ultra-yolo), user checkpoints (use plan-manager), workspace setup (use plan-workspace), or production deploys, publishing, and releases."
disable-model-invocation: true
metadata:
  updated: "2026-12-24"
---

# Yolo

Run one user request through the whole plan lifecycle without questions. The
user invokes this skill, and that invocation answers every routine lifecycle
question before the merge. Ask the user once, after the pull request exists. If
the kit plugin files listed under References are missing, stop and name the
missing docks-kit kit plugin.

<constraint>
Start only when the user's own message invokes yolo: `/skill:yolo` or a
sentence that names the yolo skill, or when the `ultra-yolo` skill runs this
skill as its base. Otherwise stop and use `plan-manager`. Do not call `ask`
before the merge question. The only exception is a stall question, which this
run asks as the contract's Round ceiling says. After the merge, each production
cleanup in the contract's Teardown needs its own question. Resolve every
unknown from the codebase, official documentation for the version pinned in
the repository (or current official documentation when no version is pinned),
or a throwaway experiment.
</constraint>

<constraint>
Do not access production, deploy to production, publish, or release before the
merge. Do not force-push or rewrite history. Do not skip or turn off a
repository hook. Do not stash, move, commit, or delete work that the user made.
Do not merge without a fresh `Merge now` answer. Only the `ultra-yolo` skill
changes this rule, for its own runs. Do not run a production cleanup without
its own question. This invocation does not answer it. Before each issue,
comment, commit, or pull request write, remove secrets, tokens, credentials,
private hostnames, environment values, and absolute machine paths. Name a
secret by its variable name, not its value. The repository can be public, so
treat every published word as public.
</constraint>

<constraint>
Deliver the most durable solution to the goal behind the request. Fix the root
cause, keep clean architecture and clear layer boundaries, and add caching only
at an explicit boundary with one owner, bounds, and clear invalidation. When a
clean fix needs a prerequisite refactor, do the refactor before dependent
implementation: put it first in Steps before work starts, or append a planned
step or extend an unfinished step after work starts, instead of shipping a
patch or shim. Move every caller and remove obsolete paths. Do not use a temporary
workaround. Do not reduce scope without a record. When the request has a flaw,
record a correction, do the durable alternative, and continue. A flaw is a
wrong premise, a conflict with the repository, a security risk, or a weak
practice.
</constraint>

## References

Read these files from the installed docks-kit kit plugin (`docks-kit-omp`)
before starting:

| Reference | Load when |
|---|---|
| [`references/lifecycle.md`](references/lifecycle.md) | Before starting: step-by-step Adoption, Draft, Review loops verdict table, and Landing steps 1 to 11 |
| `skill://plan-manager/SKILL.md` | Before starting: the six phases and phase completion gates |
| `skill://plan-manager/references/plan-contract.md` | Before starting: core contract rules, helper commands, review loop, pass rules, follow-ups |
| `skill://plan-manager/references/contract-grants.md` | Before starting: the contract's Delegated decisions and Yolo runs sections |
| `skill://plan-manager/references/contract-landing.md` | Before starting: the contract's Plan target, Linked branch, and landing safeguards |
| `skill://plan-manager/references/github-issue-publication.md` | Before starting: publication preflight and sensitivity boundaries |
| `skill://plan-manager/references/practices.md` | Before starting: named run practices (delegated questions governed by Delegated decisions) |

## Run order

| Phase | Yolo action | Done when |
|---|---|---|
| Decide | Apply Existing plans and incomplete requests (`references/lifecycle.md`). Otherwise new plan with Mode `plan-and-implement`. Ask nothing | Adopted a plan, or the goal fits in one sentence |
| Draft | Skip if adopted. Run preflight, create issue + grant event, set up linked branch (or children for a parent) per `references/lifecycle.md` | Adopted, or `show <n>` reads drafting with branch listed (or each child listed for a parent) |
| Research | Follow Research below | `status <n> planned` succeeds (or adopted plan already reads planned/ongoing); no advice needs a decision |
| Plan review | Run Review loops (`references/lifecycle.md`) | Plan review is done per the contract's Plan pass; on adoption/recovery, Follow-up issues filing check passed first |
| Implement | Follow `plan-manager` phase 5 and Implement below | Verification Results hold real results and candidate is committed |
| Code review | Run Review loops (`references/lifecycle.md`) | Code review is done per the contract's Code pass; on adoption/recovery, Follow-up issues filing check passed first |
| Land | Follow Landing (`references/lifecycle.md`) | The merge question has an answer, or no answer is possible |

Until the run posts its grant event (Draft step 4 or adoption step 3), the
user's invoking message is the authority, and the run makes only the delegated
decisions that Decide and Draft name. From then on, run the Grant check of the
contract's Delegated decisions right before each delegated decision and each
write that relies on the grant: read the `grant:` line of `show <n>`. When the
grant has ended, stop as the contract's Ended grant (Yolo runs) says.

## Decide, Draft, and delegation line

Before Draft, run `list` and `gh pr list --repo <owner/repo> --state open` to
adopt a named or uniquely supported open plan, or start Draft. Follow
[`references/lifecycle.md`](references/lifecycle.md) for adoption steps 1 to 6
and Draft steps 1 to 6 (including parent/child grant checks). Every new or
adopted yolo plan holds this exact delegation line in Goal:

```text
Yolo: the user delegated every decision except the merge to the agent.
```

## Research and Implement

- **Research.** Follow practices Research order, Decisions and corrections, and
  Engineering standards, including architecture, layering, caching, and
  prerequisite refactors. Settle every question from the codebase, web, or an
  experiment; never ask. Decide delegated questions, including companion-skill
  tradeoff, fix-tier, local reproduction-proof, and refactor asks, under the
  contract's Delegated decisions with a full deliberation record, running Grant
  check before each decision. Open questions holds only a `Blocked:` line and
  user stall `Accepted limit:` lines (the contract's Delegation line).
- **Implement.** Follow `plan-manager` phase 5 and practices Engineering
  standards, Red baseline, Commits, Checks that fail outside the goal, and
  Delegated work. A wrong spec test follows the grant (Red baseline item 4 and
  the contract's Delegated decisions). A blocking repository hook failure stops
  the run (the contract's Yolo runs hook row).

## Review loops and Landing

- **Review loops.** Use the contract's review loop with the Yolo runs ceiling,
  dispatching fresh `plan-reviewer` and `code-reviewer` rounds with the
  `plan-manager` dispatch line, posting via `docks-kit plan round-comment`
  after the publication preflight, and running Self-review before code round 1.
  Follow the verdict table, repair rules, and stall rules in
  [`references/lifecycle.md`](references/lifecycle.md#review-loops).
- **Landing.** Read repository landing rules and workflow triggers first
  (including the [Full CI gate](skill://ci-speed/SKILL.md#full-ci-gate) for
  `ready_for_review` workflows and
  [infrastructure re-runs](skill://ci-speed/references/github-actions.md#re-runs-of-failed-jobs)).
  Execute Landing steps 1 to 11 in
  [`references/lifecycle.md`](references/lifecycle.md#landing): verify clean
  head, sync default branch without rebase, push, write PR body from
  `skill://plan-manager/references/run-summary.md`, wait for checks, run the
  landing self-check, ask the single merge question, then merge/archive/teardown
  or leave open.

## Recover after compaction

Follow the practices Recover after compaction.

## BAD / GOOD

```text
BAD: Ask the user which library to use during research.
GOOD: Read the official docs, test both in scratch, and record the decision with its URL.

BAD: Write the requested test that checks source text.
GOOD: Record a correction and test the behavior that a consumer sees.

BAD: Ask the user how to fix a finding that returned after a repair.
GOOD: Research the class again, pick a different approach, and record it under `Redesigned`.

BAD: Paste an error log that contains a token into the issue.
GOOD: Remove the token and name its variable.

BAD: Run the push with `--no-verify` when the pre-push hook fails.
GOOD: Fix the cause, or record the baseline failure and block, as the contract's Repository hooks says.

BAD: Bolt a special-case patch onto a tangled handler because the existing boundary is awkward.
GOOD: Put the prerequisite refactor before dependent implementation and land the change on a clean boundary.

BAD: Add an unbounded module-level map cache with no expiry or invalidation to hide slow calls.
GOOD: Fix the redundant work first; if a cache is still needed, put it at one boundary with one owner, bounds, and explicit invalidation.

BAD: Stop a yolo run to ask the user which `fix-workflow` tier or schema shape to pick.
GOOD: Run Grant check, pick the durable option under the grant, and write a full deliberation record.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
