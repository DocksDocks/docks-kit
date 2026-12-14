---
name: plan-manager
description: "Use when a goal may need the six-phase plan flow: decide, draft, research, plan review, implement, code review; an issue-backed canonical plan; the change path, one reviewed pull request without a plan issue; or lifecycle handling. Not for workspace setup (use plan-workspace), plan criticism (use plan-reviewer), or code-review agent work."
user-invocable: true
metadata:
  pattern: tool-wrapper
  updated: "2026-12-14"
  content_hash: "9ce9b0ae1a75965705f3ecdb21098b4a21460d8a85f76c7becd8bbba35337388"
---

# Plan Manager

Own the user goal through six phases. Read
[`references/plan-contract.md`](references/plan-contract.md) before phase 1.
Read [`references/contract-landing.md`](references/contract-landing.md) before
the first step that confirms the plan target, sets up the linked branch, or
drafts a gated plan (a Goal with a closing reference, the contract's
Disposition gate): in phase 2 for a gated plan, in a run that resumes a plan,
in a recovery after compaction, in phase 5, and in the Startup of a yolo or
ultra-yolo run. Read it again before the landing pull request when a
compaction happened since. Read
[`references/contract-grants.md`](references/contract-grants.md) before phase 1
in a yolo or ultra-yolo run, when the Goal holds a delegation line, or when
`show <n>` prints a `grant:` line that does not read `none`, and before you
write a grant line when the user hands the decisions to you. A change, and a
new plan-only run that drafts no gated plan and holds no grant, read neither
part. The contract, with these two parts, owns the path criteria, record
shapes, commands, normalization, ownership, the review loop, review trust, and
landing safeguards. This skill
owns the phase order and what each phase must finish. Do not copy contract rules here.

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
`../ultra-yolo/references/runs.md` allows. A production cleanup in the
contract's Teardown needs its own in-session question.
A grant in the contract's Delegated decisions answers none of these questions.
In a yolo run, the contract's Yolo runs section replaces every question in this
skill except the merge and production cleanup questions. In an ultra-yolo run,
`../ultra-yolo/references/runs.md` also replaces the merge question while every
gate of its Merge without the question holds.
</constraint>

## Resolve the helper

The helper is the `docks-kit plan` command of the kit CLI. Run it as
`docks-kit plan <command>` from the target repository root. Before the first
write of a run, run the version checks and pick the one launcher of the
contract's Helper commands and output. Never copy a helper into the project or
recreate it when the command is unavailable. Take the arguments from the
contract's command table. Each refusal names its recovery.

## Six phases

### 1. Decide

Apply the path criteria in the contract (Record and mode). If the request does
not settle the path and the Mode, ask with these options: `Plan and implement now`,
`Plan only, stop at planned`, `Change: one reviewed pull request`,
`Implement directly`. Do not ask only for permission to begin.

If `ask` is unavailable, implement directly only when the request meets the
direct-implementation criteria, and report that assumption. Otherwise create no
plan issue and report the missing decision.

A change follows [`references/change.md`](references/change.md) and skips
phases 2 to 6.

Done when: the path is direct implementation, a change, or a plan with a
settled Mode.

### 2. Draft

Complete the preflight in
[`references/github-issue-publication.md`](references/github-issue-publication.md).
Create the issue with `new` and the settled mode. Report its number. Draft the
outcome, research hypothesis, provisional steps, scope, and acceptance proof. Keep
the plan drafting while those claims remain provisional. When the work needs more
than one landing pull request, also for independent areas (the practices Split
by area), draft a parent plan with no linked branch, and create one child per
pull request with `new --parent <n>`, as the contract's Record and mode says.
The parent is an index: the Task of each row names the Goal outcomes that its
child owns, and its Acceptance holds the one archive row of the contract.
Write no proof of a child outcome into the parent.
The parent runs phases 3 and 4 only. Each child runs these
six phases as its own plan, and starts only after the parent passes plan review.

Done when: `show <n>` prints the header strip with status `drafting`, and for a
parent, one `child #<c>` line per child.

### 3. Research

Export the issue and edit the exported file. Follow the practices Research order,
Decisions and corrections, and Engineering standards. Bind research findings to
repository paths and symbols or official URLs. Name the durable fix and the
temporary approach it replaces. Make the Files cells cover the intended scope.

Fill acceptance with runnable proof, with each test row as the practices Test
rows says and each text row as its Text rows says. Write the threat-model line
of the contract's Record and mode in Research. Then use `edit` to publish the
export.
Read all advice and resolve any decision it exposes. A defaulted plan-only
mode never authorizes implementation. Use a fresh export for each later body
edit, and keep its provenance sidecar intact.

Done when: `status <n> planned` succeeds and no advice needs a decision.

### 4. Plan review

Run the contract's review loop with `plan-reviewer`. For each round, run
`docks-kit plan review-inputs <n> --repo <host>/<owner>/<repo> --kind plan --round <k>`,
with the host and repository of the plan issue URL, and dispatch
`plan-reviewer` with the issue number, the `export.md` of the inputs folder
that it prints, and the round number; a `delta` round also gets its
`delta.diff`, `previous.md`, and the rejection and repair record files of round
k-1 that exist, which you write from your response to that round before the
dispatch, as the contract's review loop says. A round without a plan diff
reviews the whole export.

Start the task text of each reviewer dispatch with one dispatch line, also for
each panel lens and for each new dispatch of a round:
`Dispatch: <host>/<owner>/<repo>#<n> <plan|code> round <k> <lens>; reason <reason>`.
`<lens>` is `full` or `delta` for a plan round, and `full`, `delta`,
`correctness`, `spec-and-tests`, or `text-and-safety` for a code round.
`<reason>` is the first of these that applies:

- `redispatch`: the same round and lens again, after a failed, refused, or
  `blocked` dispatch.
- `first-round`: round 1 of the phase.
- `re-entry`: the first round after a `Plan pass:` or `Landing:` record.
- `repair-check`: a review of the repairs and rejections of the previous round.
- `base-moved`: a code round because the default branch moved.
- `new-head`: a code round on a new head for another cause.

The line feeds `docks-kit telemetry` only; it changes no review.

In each plan round, put one more line after it: `Children: #<a>, #<b>`, with
the number of each `child #` line that `docks-kit plan show <n>` prints, or
`Children: none` when it prints no such line. The reviewer reads from it
whether the plan is a parent. Without the line, it returns no block for a plan
with parent rows: dispatch it again with the line.

Before the post, run the publication preflight of
`references/github-issue-publication.md` on the exact block and response
files: when they disclose a credential or a sensitive finding, post nothing
and follow its Ask boundaries. Then post with
`docks-kit plan round-comment <n> --repo <host>/<owner>/<repo> --kind plan --round <k> --inputs <folder> --block <file>`,
from round 2 with `--response <file>`, unless the plan already holds your response to round k-1
as its own comment, such as a pending or a pass response; it sends only those bytes and prints its
outcome as phase 6 says. A re-review round after a repair may use the plan
`delta` mode, as the contract's review loop allows. If no wrapper exists,
dispatch a fresh read-only reviewer with the `plan-reviewer` skill. Each
reviewer dispatch of a round or a
re-review round follows the practices Delegated work; item 1 uses the session
checkout until the plan worktree exists. Route a user-only decision through Open
questions and `ask`, unless a grant answers it (the contract's Delegated
decisions; its Grant check reads the `grant:` line of `show <n>`).
Never implement a repaired plan that has not passed review. Repair each plan
finding in the order of the practices Plan repairs: remove or narrow before you
add.

After each plan pass, apply the contract's Plan pass: it checks each note with
the Grade table of the `plan-reviewer` skill and completes the pass only when no
`blocking` finding stays open.

A plan-only run stops after the pass, at planned. Report the issue and verdict.
When the pass completed with open findings, the final report also holds the
`Open findings` entry of `references/run-summary.md`: each finding with its
rating and the follow-up issue URL, or `not filed (follow-up reuse)` as that
entry says. Do not create a branch or pull request, or implement, without a new
instruction.

Done when: `show <n>` reports `plan=pass`, and the contract's Plan pass finds
plan review done for verified and current review evidence. On a resume, the
filing check of the contract's Follow-up issues runs before any write; when it
stops, the run stops. For a gated plan (the contract's Disposition gate), plan
review is done, also on a resume, only once the record comment of that round
follows its pass response and, for Plan pass item 3 filed through a pending
response, the receipt of its follow-up issue; a legacy response that holds its
follow-up URL needs only the record. When plan review is otherwise done, post
the missing record comment of that round with `docks-kit plan record`, with no
new response and no new filing.

### 5. Implement

Confirm the plan target as the contract's Plan target says, then move the plan
to ongoing. Set up the linked branch with the contract's Linked branch steps
before you change code. Set each step in-flight, implement or delegate it, run
its proof, then mark it done. Honor the Effect confirmation gate; before any
block after implementation changed files, run the contract's
Work preservation. Follow the practices Engineering standards, Red baseline, Commits,
Checks that fail outside the goal, and Delegated work. Before you mark
acceptance, run each Acceptance row that runs a driven surface end to end.
Run it through a flow of the project `verify` skill
(`.agents/skills/verify/SKILL.md`) when a flow covers that row, and directly
otherwise, as the practices Research order says. Run all acceptance commands and
record real results in Verification Results through the export/edit flow.
Skip the gate row of the contract's Disposition gate here and in each rerun
before code review; that section says when it runs.
Review plan edits after the pass as the contract's Phases and review comments
says. Once work starts, put new work into a child plan, and act on split
advice, as the contract's Status, ownership, and frozen state says.

Every commit that you make, also each candidate and repair commit, carries a
`Verified:` trailer. The `commit-discipline` skill owns the trailer format. List
the commands that ran on the committed bytes, as `Verified: <command>[; <command>]`.
When no command ran on them, write `Verified: none - <reason>`.

Done when: every step that can run before the merge is done or skipped, and
Verification Results hold real acceptance results.

### 6. Code review

Run the contract's review loop with `code-reviewer`. The contract's Code-review
rounds section picks the mode of each round and names its inputs. Before round
1, run the practices Self-review in code review: it commits its fixes and
posts the `Self-review` comment before you build the round 1 diffs. Before each
round, commit the candidate on the linked branch and set its reviewed commits.
First check the default branch
name: it passes the name rule of the contract's Branch check, does not start
with `-`, and `git check-ref-format --branch "<default>"` exits 0 and prints
it unchanged; otherwise stop and dispatch nothing. Run this block, and each run
of the base-instructions block below, with `GIT_NO_REPLACE_OBJECTS=1` exported:

```bash
export GIT_NO_REPLACE_OBJECTS=1
scratch=$(git rev-parse --git-path docks-review)
mkdir -p "$scratch" && chmod 700 "$scratch"
git fetch origin -- "+refs/heads/<default>:refs/remotes/origin/<default>"
tip=$(git rev-parse --verify "refs/remotes/origin/<default>") && head=$(git rev-parse HEAD)
base=$(git merge-base "$tip" "$head")
```

When the fetch or `git rev-parse --verify` fails, stop and dispatch nothing.
When `git merge-base --is-ancestor "$tip" HEAD` fails, update the branch from
the default branch (merge it into the linked branch), commit, and set the
commits again. Run the round's checks for those commits before the folder build.
Dispatch no reviewer while a required check fails. A code round reviews only committed
bytes, as the contract's Code-review rounds says: every input comes from `$base`,
`$head`, and `$prev`, never from the working tree. The
base-instructions block below and `docks-kit plan review-inputs` take the same
three variables. Right before the dispatch, read
`gh api --hostname <verified host> repos/<owner>/<repo>/commits/<default> --jq .sha`;
when it differs from `$tip`, discard the pending dispatch, run the fetch of the
block above, update the branch from the default branch and commit when the new
tip is not an ancestor of HEAD, set the commits again, and apply the contract's
Code-review rounds check rules to the new pair. Then rebuild the base-instructions
folder and review inputs.

Before each dispatch, run this stop check on the reviewed head:

```bash
leading_bom() {
  git ls-tree -r -z --full-tree --name-only "$head" > "$scratch/attr-paths" || return 2
  while IFS= read -r -d '' p; do
    case $p in .gitattributes|*/.gitattributes) ;; *) continue ;; esac
    git cat-file blob "$head:$p" > "$scratch/attr-file" || return 2
    first=$(head -c 3 "$scratch/attr-file") || return 2
    if [ "$first" = "$(printf '\357\273\277')" ]; then printf '%s\n' "$p"; fi
  done < "$scratch/attr-paths"
}
marked=$(leading_bom) && [ -z "$marked" ] ||
  { echo "review inputs: a read failed, or a committed .gitattributes starts with a byte order mark: $marked" >&2; false; }
```

When the check fails, dispatch nothing: remove the mark, commit, and set the
commits again, or repair the failed read.

Build the base-instructions folder for every round too: the merge-base copy of
each `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` above a changed path. Set `prev`
to the head of the record of the previous round's trusted
round comment, read by the one rule of the contract's Code-review rounds.
Leave it empty in round 1, and also when no trusted round comment establishes
the previous reviewed head; then the round builds no delta diff, runs as a
`full` or `panel` round, and keeps its round number. The
`docks-kit plan base-blob` command reads each file. When git or the command
fails, the block writes no `MANIFEST`, prints an error, and exits with a
non-zero status. Then do not dispatch the round; a failed read is not an absent
file. Each run of the block makes a new folder with `mktemp -d` and removes
nothing, so name the `$inst` of the run that wrote `MANIFEST` in the dispatch:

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

Then run
`docks-kit plan review-inputs <n> --repo <host>/<owner>/<repo> --kind code --round <k> --head "$head" --base "$base" --instructions "$inst"`,
with `--prev "$prev"` when `prev` is set. It fetches nothing. When it refuses,
dispatch nothing. It prints the inputs folder with the full, focus, and delta
patches, the plan copy, `previous.md`, and the plan diff `plan.diff`. Name the
base-instructions folder in every dispatch, because the reviewer reads
instruction files only from it. Start every dispatch with the dispatch line of
phase 4, with `code` and the lens of that reviewer. A `panel`
round gives each lens its focus diff, and a `delta` round gives its reviewer
the delta diff, `previous.md`, and the rejection and repair record files of
the previous round that exist, instead of the full diff; write those files
from your response to that round before the dispatch. When the plan changed
after its last plan pass by edits that need no plan-review round, give every
reviewer of the round the plan diff `plan.diff` that `review-inputs` writes,
from the export of the latest plan pass to the plan copy. State in each
dispatch that the plan diff is required and whether its `plan diff sections:`
line reads `exempt only: yes`; `round-comment` builds the plan diff again and
posts nothing when it differs.

Dispatch the three lens reviewers of a `panel` round in one message, so they
run at the same time. In each dispatch message, name each changed path that is
outside the Steps Files cells. Right before the post, build the
base-instructions folder again in a new folder with the block above, with
`GIT_NO_REPLACE_OBJECTS=1` exported, and run
the publication preflight of `references/github-issue-publication.md` on the
exact block and response files: when they disclose a credential or a sensitive
finding, post nothing and follow its Ask boundaries. Then post with
`docks-kit plan round-comment <n> --repo <host>/<owner>/<repo> --kind code --round <k> --inputs <folder> --block <file> --instructions <new folder>`:
one `--block` for a `full` or `delta` round, three in lens order for a `panel`
round, and from round 2 `--response <file>`, unless the plan already holds your response to round k-1
as its own comment. It sends only those bytes and
prints one outcome. `refused` wrote nothing to the issue. Only on
`the inputs changed`, a correctable input failure, update the branch from the
default branch when it moved, commit, set the commits again, and run the round
again under the same number. On a block or a response that the grammar
refuses, dispatch that reviewer again or correct the response. On any failed
Comment check, stop as the contract's Comment check says. `posted` names the
comment. `unknown` means that the post may have landed: reconcile with the
issue comments before any retry.
Record the models of each round in the `Models` list of its manager response,
from the runtime records that the contract names. While any round runs, do the
practices Work during a round. Follow the practices Delegated work for each
dispatch of a round and of its repairs.

After each code pass, apply the contract's Code pass: it decides whether the
pass lands. A pass that lands changes no reviewed byte, and its pass response
follows it as its own comment, as the contract's review loop says. A code
pass that enters Code pass item 5 is a repair round: repair or reject its
findings as for any repair round; land only on a `pass` that `show <n>`
derives, after a fresh round when you reject a posted HIGH or CRITICAL
finding, a delta round only when the contract's Code-review rounds allows
one. Example: round 1 passes with findings A and B. A code repair fixes A, and
B needs a decision. The response to round 1 has a `Repaired` line for A and
names B under `Open`. Round 2 reviews the new head. A `delta` round repeats B
as open. A `full` or `panel` round, which the round rules can force, gets no
earlier comment and can miss B: reproduce B on the new head yourself. B is an
open finding of that pass in both cases, so the pass lands under item 4 with
the follow-up issue for B, and no second repair round runs.
After
`fixes-required`, or a pass that Code pass item 6 keeps open, fix or reject
every finding of the round before the next round, as the contract's Repairs
says. When a finding returns after a repair, redesign the fix yourself,
in the practices Redesign order when it returned after two different approaches,
and ask the user only in the cases that item 5 of the contract's review loop
names. Record a code repair that adds no decision as the contract's Repairs
item 4 says: only on paths that a Files cell lists, in the `Repaired` line with
its commit, and with check results, renewed for a new reviewed head when the
Checklist needs them, in Verification Results. Add no step and no Research text
for it; a repair that needs another path is a plan repair.

Make each repair complete, as the contract's Repairs says, before you commit
it. When a tool can decide the defect class of a finding, add that check in the
repair (Repairs item 5). When a repair adds a branch, a list split, a parser
rule, or a refusal, add a case that fails when that branch is removed: a row in
the data provider of the test of that behavior, or a new test for a new
behavior. Each case meets the test-purpose rule of the `tests` skill
(`references/test-purpose.md`).
When a repair changes a parser or a matcher, list its input forms, such as
delimiters, white space, quotes, `--`, aliases, and nested fields, and test
each form before the commit. Prefer a property test with generated inputs for
those forms, for example with fast-check, Hypothesis, or proptest. Test
round-trip and idempotency first.

When a code reviewer returns `blocked` because it left hunks unread, dispatch it
again as the contract's Code-review rounds says. Resolve unreadable input before
you request a verdict. If you block after implementation, run the contract's
Work preservation before you record the blocker, so repairs are not stranded.
Post the pending manager response first, as the contract's review loop says.
Then run the contract's Teardown for an exit without a merge.

Done when: the contract's Code pass finds code review done for the current
reviewed head. On a resume, the filing check of the contract's Follow-up
issues runs before any write; when it stops, the run stops. After the contract's
landing currency check passes, Code pass reads the `Reviewed head:` line of the
trusted round comment: a passing round with the current head and the current
base tip, the default-branch tip of a new fetch, but no `Landing:` line resumes
under Code pass; a missing line, or one that names another head or another base
tip, needs a fresh round on the current head, also when an update from the
default branch left the head unchanged. When the latest plan pass is newer than
the latest code round of the loop, a recovery or an adoption runs a fresh code
round and applies Code pass to no older round. For a gated plan, code review is
done
only once the record comment of the landing round follows its pass response and,
for Code pass item 4 filed through a pending response, the receipt of its
follow-up issue; a legacy response that holds its follow-up URL needs only the
record. Before the gate, post a missing record comment of that round with
`docks-kit plan record`, with no new response and no new filing.

## Landing and reporting

After the code pass lands, follow the contract's Landing and archive proof:
commit and push the reviewed bytes, open or update the pull request, wait for
checks, ask afresh for `Merge now` or `Leave pull request open`, and merge only
on `Merge now`. Before the landing push, run the contract's Disposition gate
as its Linked branch says. Write the description from
`references/run-summary.md`, as the
practices Run summary says. Build the `## Checklist` section and run the landing
self-check as the contract's Checklist and Checks and merge say. After each push,
rebuild the ticks and update the body before any wait for checks. The merge
question and its `Merge now` option state what the contract's Checks and merge
lists. A v5 plan has no partial merge; each part lands as a child
plan. Only a v4 plan whose work started runs `reopen <n> --pr <pr>` after a
partial merge, as the contract states. After the landing merge, run each step that
runs after the merge. Once every step is terminal, run `archive <n> --pr <pr>`
with the landing pull request. For a child, run the filing check of the
contract's Follow-up issues on its parent before the first write on the parent,
and stop when it stops; then set its parent row done; when
`show <parent>` lists no open child and a `done` row owns each Goal outcome
(the contract's Record and mode), run `archive <parent>`, as the contract's
Archive says. After archive, run the contract's Teardown. Without `Merge now`, run
Teardown's exit without a merge. Report Kept resources in both cases. Then run
the `self-improvement` skill when the run had one of its events.

Render the body only when the user names the plan and asks to see it. After a
write, report the header strip and changed lines.

Done when: `archive <n> --pr <pr>` prints `plan #<n> finished (closed by <pr-url>)`
(and for the last child, `archive <parent>` prints
`plan #<parent> finished (all <k> children finished)`) and you reported Kept
resources, or the user chose `Leave pull request open` and you reported the
open pull request and Kept resources.

## Recover after compaction

Rebuild the run state as the practices Recover after compaction says.

## BAD / GOOD

```text
BAD: Repair the plan and implement without another review.
GOOD: Export the changed plan and get a fresh pass.

BAD: Merge because checks passed earlier.
GOOD: Verify the reviewed head and obtain a fresh Merge now answer.

BAD: Merge a partial pull request on a v5 plan.
GOOD: Open a child plan with `new --parent <n>`; each child lands with `Closes #<c>`.

BAD: Post the repairs of a round as a separate issue comment.
GOOD: Put them in the manager response after the blocks of the next round comment.

BAD: Run `git branch -D` after `git branch -d` refuses.
GOOD: Keep the branch and list it under Kept resources.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
