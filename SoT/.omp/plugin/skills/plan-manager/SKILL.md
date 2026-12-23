---
name: plan-manager
description: "Use when a goal may need the six-phase plan flow (decide, draft, research, plan review, implement, code review), an issue-backed plan, the one-PR change path, lifecycle-only plan handling, or manager-owned agent dispatch for internal plan or code review. Not for workspace setup (use plan-workspace), ad hoc code review (use code-review), standalone plan-review agent work, or code-review agent work."
metadata:
  updated: "2026-12-23"
---

# Plan Manager

Own the user goal through six phases. The plan contract owns path criteria,
record shapes, commands, normalization, ownership, the review loop, review
trust, and landing safeguards. This skill owns the phase order and what each
phase must finish. Do not copy contract rules here.

<constraint>
Before phase 1, read the Safety rules of
[`references/practices.md`](references/practices.md), which owns the named
practices. Apply them to every issue, comment, commit, and pull request write.
</constraint>

<constraint>
Main context owns mode selection, questions, edits, implementation, review
publication, and lifecycle changes. Reviewers stay read-only. Use
`plan-workspace` for repository setup and `plan-reviewer` for plan review.
Deliver the durable solution that the contract defines.
</constraint>

<constraint>
Ask in-session immediately before running a non-local Effect step. Persisted
intent is not permission. If confirmation is unavailable, block the step and
plan with a reason. The settled mode covers routine issue publication and
linked-branch landing work. Every merge needs a fresh `Merge now` answer,
except the merge that Merge without the question in
`skill://ultra-yolo/references/runs.md` allows. A production cleanup in the
contract's Teardown needs its own in-session question. A grant in the
contract's Delegated decisions answers none of these questions. In a yolo run,
the contract's Yolo runs section replaces every question in this skill except
the merge and production cleanup questions. In an ultra-yolo run,
`skill://ultra-yolo/references/runs.md` also replaces the merge question while
every gate of its Merge without the question holds.
</constraint>

## References

Load each reference at the point below. A change, and a new plan-only run that
drafts no gated plan and holds no grant, read neither `contract-landing.md` nor
`contract-grants.md`.

| Reference | Load when |
|---|---|
| [`references/plan-contract.md`](references/plan-contract.md) | Before phase 1: canonical record shapes, helper commands, review loop, pass rules, follow-ups |
| [`references/contract-landing.md`](references/contract-landing.md) | Before confirming plan target, setting up a linked branch, or drafting a gated plan (a Goal with a closing reference, the contract's Disposition gate): in phase 2 for a gated plan, on resume, after compaction, in phase 5, at yolo/ultra-yolo start, and again before the landing PR after compaction |
| [`references/contract-grants.md`](references/contract-grants.md) | Before phase 1 in yolo/ultra-yolo, when Goal holds a delegation line, when `show <n>` prints a non-`none` `grant:` line, or before writing a grant line |
| [`references/practices.md`](references/practices.md) | Before phase 1: Safety rules, Research order, Decisions and corrections, Engineering standards, Split by area, Delegated work, Self-review, Compaction recovery |
| [`references/change.md`](references/change.md) | Phase 1 when the work qualifies for the single-PR change path (skips phases 2 to 6) |
| [`references/github-issue-publication.md`](references/github-issue-publication.md) | Phase 2 preflight, and before posting every plan-review or code-review comment |
| [`references/review-dispatch.md`](references/review-dispatch.md) | Phases 4 and 6: `Dispatch:` line, `Children:` line, git/BOM/base-instructions scripts, `round-comment` outcomes, repair test rules, resume rules |
| [`references/run-summary.md`](references/run-summary.md) | Landing: PR description and final run summary |

## Resolve the helper

Run `docks-kit plan <command>` from the target repo root. Before the first
write of a run, run the version checks and pick one launcher (the contract's
Helper commands and output). Never vendor or recreate the helper; take
arguments from the contract's command table and follow each refusal's recovery.

## Six phases

### 1. Decide

Apply the contract's Record and mode criteria. If path and Mode are unsettled,
ask: `Plan and implement now`, `Plan only, stop at planned`,
`Change: one reviewed pull request`, `Implement directly` (never ask only for
permission to begin). Without `ask`, implement directly only if
direct-implementation criteria hold and report that assumption; else create no
issue and report the missing decision. A change follows
[`references/change.md`](references/change.md) and skips phases 2 to 6. Done
when: direct implementation, a change, or a plan with settled Mode.

### 2. Draft

Complete [`references/github-issue-publication.md`](references/github-issue-publication.md)
preflight, create the issue with `new` and settled mode, report its number, and
draft provisional outcome, research hypothesis, steps, scope, and acceptance.
For multiple landing PRs (including independent areas, practices Split by
area), draft a parent plan (no linked branch; index rows naming child Goal
outcomes; one archive Acceptance row; no child proof) and create one child per
PR with `new --parent <n>` (the contract's Record and mode); parents run phases
3 and 4 only, and children start after parent pass. Done when: `show <n>`
prints `drafting` (plus one `child #<c>` line per child for a parent).

### 3. Research

Export and edit the issue per practices Research order, Decisions and
corrections, and Engineering standards. Bind findings to repo paths/symbols or
official URLs, name the durable fix vs temporary approach, cover scope in Files
cells, fill runnable Acceptance rows (Test rows and Text rows), add
`Threat model:` (the contract's Record and mode), and publish with `edit`.
Resolve all advice; a defaulted plan-only mode never authorizes implementation.
Always use a fresh export and keep its sidecar. Done when: `status <n> planned`
succeeds with no unresolved advice.

### 4. Plan review

Start each reviewer dispatch with
`Dispatch: <host>/<owner>/<repo>#<n> <plan|code> round <k> <lens>; reason <reason>`
and run the contract's review loop with `plan-reviewer` per
[`references/review-dispatch.md`](references/review-dispatch.md). Never
implement an unreviewed repaired plan; repair per practices Plan repairs
(remove or narrow before adding). Apply the contract's Plan pass (grading notes
via `plan-reviewer`'s Grade table). A plan-only run stops after the pass, at
planned. Report the issue and verdict. Do not create a branch or pull request,
or implement, without a new instruction. Done when: `show <n>` reports
`plan=pass`, Plan pass verifies current evidence, any resume Follow-up issues
filing check passed, and a gated plan's record comment (the contract's
Disposition gate) follows the pass response.

### 5. Implement

Confirm the contract's Plan target, move to ongoing, and set up the linked
branch (the contract's Linked branch) before editing code. Mark steps
in-flight, implement or delegate, run proof, then mark done. Honor the Effect
confirmation gate; before blocking after file edits, run the contract's Work
preservation. Follow practices Engineering standards, Red baseline, Commits,
Checks that fail outside the goal, and Delegated work. Run each end-to-end
Acceptance row through `.agents/skills/verify/SKILL.md` when covered (else
directly). Run all acceptance commands and record real results in Verification
Results via export/edit (skipping the Disposition gate row until its section
says). Review post-pass edits per the contract's Phases and review comments;
once started, move new scope to child plans and act on split advice (the
contract's Status, ownership, and frozen state). Every commit carries a
`Verified:` trailer (`commit-discipline`, or `Verified: none - <reason>`). Done
when: all pre-merge steps are done or skipped and Verification Results hold
real acceptance results.

### 6. Code review

Run the contract's review loop with `code-reviewer` (mode and inputs from
Code-review rounds) per
[`references/review-dispatch.md`](references/review-dispatch.md) (Self-review,
`GIT_NO_REPLACE_OBJECTS=1` git setup, `.gitattributes` BOM stop check,
`review-inputs`, panel/delta dispatch, `round-comment`, repair test and
property-test rules, `blocked` and resume checks). Dispatch no reviewer while a
required check fails; every input comes from committed bytes (`$base`, `$head`,
`$prev`), never the working tree. Build the base-instructions folder for every
round with `GIT_NO_REPLACE_OBJECTS=1` exported (and again right before posting;
do not dispatch without `MANIFEST`):

```bash
prev="<previous-reviewed-head or empty>"
inst=$(mktemp -d "$scratch/code-review-<n>-round-<k>-base-instructions.XXXXXX") && (
  set -o pipefail
  { git diff --name-only --no-renames -z "$base" "$head" &&
      { [ -z "$prev" ] || git diff --name-only --no-renames -z "$prev" "$head"; }; } |
  while IFS= read -r -d '' path; do
    dir=$path
    while [ "$dir" != . ]; do
      case $dir in */*) dir=${dir%/*} ;; *) dir=. ;; esac
      for name in AGENTS.md CLAUDE.md REVIEW.md; do
        if [ "$dir" = . ]; then printf '%s\0' "$name"; else printf '%s\0' "$dir/$name"; fi
      done
    done
  done | sort -zu |
  while IFS= read -r -d '' file; do
    oid=$(docks-kit plan base-blob "$base" "$file")
    case $? in
      0) copy="$inst/$file"
        mkdir -p "${copy%/*}" && git cat-file blob "$oid" > "$copy" || exit 1
        printf 'copied %s\n' "$file" ;;
      1) printf 'absent %s\n' "$file" ;;
      *) exit 1 ;;
    esac
  done > "$inst/MANIFEST.part"
) && mv "$inst/MANIFEST.part" "$inst/MANIFEST" ||
  { echo "base instructions: a read failed; ${inst:-the folder} has no MANIFEST" >&2; false; }
```

Apply the contract's Code pass after each pass. Done when: Code pass is done
for current head and base tip, landing currency and resume Follow-up issues
filing check pass, and a gated plan's record comment follows the pass response
(and receipt for item 4).

## Landing and reporting

Follow the contract's Landing and archive proof: run the contract's Disposition
gate before the landing push, push reviewed bytes, write the PR body from
[`references/run-summary.md`](references/run-summary.md) with `## Checklist`
(rebuilding ticks after each push before waiting), run the landing self-check,
wait for checks, ask afresh for `Merge now` or `Leave pull request open`, and
merge only on `Merge now`. No partial merge on v5 (only started v4 runs
`reopen <n> --pr <pr>`). After merge, run post-merge steps, then
`archive <n> --pr <pr>`. For a child, run the parent Follow-up issues filing
check before the first parent write, set its parent row done, and archive the
parent when all children are terminal and `done` rows own every Goal outcome
(the contract's Archive). Run the contract's Teardown (or exit without merge),
report Kept resources, and run `self-improvement` if triggered. Render the body
only when the user names the plan and asks to see it; after writes, report the
header strip and changed lines.

Done when: `archive <n> --pr <pr>` prints `plan #<n> finished (closed by <pr-url>)`
(and `archive <parent>` for the last child) with Kept resources reported, or
the user chose `Leave pull request open` and you reported the PR and Kept
resources.

## Recover after compaction

Rebuild the run state as practices Recover after compaction says.

## BAD / GOOD

```text
BAD: Repair the plan and implement without another review, or merge on old checks.
GOOD: Export the changed plan for a fresh pass; verify reviewed head and get a fresh Merge now.

BAD: Merge a partial PR on a v5 plan, or post round repairs as a separate comment.
GOOD: Open a child plan with `new --parent <n>`; put repairs in the manager response of the next round.

BAD: Run `git branch -D` after `git branch -d` refuses.
GOOD: Keep the branch and list it under Kept resources.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
