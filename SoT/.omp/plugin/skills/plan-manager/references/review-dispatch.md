# Review dispatch and round execution

Detailed dispatch rules, shell checks, and repair procedures for phases 4 and 6
of `SKILL.md`. The plan contract (`plan-contract.md` and `contract-landing.md`)
owns the review loop, review trust, and pass rules.

## Contents

- [Dispatch line and plan-round metadata](#dispatch-line-and-plan-round-metadata)
- [Plan-review dispatch and completion](#plan-review-dispatch-and-completion)
- [Code-review pre-round git setup](#code-review-pre-round-git-setup)
- [Leading BOM stop check](#leading-bom-stop-check)
- [Base-instructions folder build](#base-instructions-folder-build)
- [Code-review dispatch and posting](#code-review-dispatch-and-posting)
- [Code pass, repairs, and tests](#code-pass-repairs-and-tests)
- [Stage 2 finding verification](#stage-2-finding-verification)
- [Blocked reviewers and code-review resume](#blocked-reviewers-and-code-review-resume)

## Dispatch line and plan-round metadata

Start the task text of each reviewer dispatch with one dispatch line, also for
each panel lens and for each new dispatch of a round:

`Dispatch: <host>/<owner>/<repo>#<n> <plan|code> round <k> <lens>; reason <reason>`

- `<lens>` is `full` or `delta` for a plan round, and `full`, `delta`,
  `correctness`, `spec-and-tests`, or `text-and-safety` for a code round.
- `<reason>` is the first of these that applies:
  - `redispatch`: the same round and lens again, after a failed, refused, or
    `blocked` dispatch.
  - `first-round`: round 1 of the phase.
  - `re-entry`: the first round of a new loop in the same phase (a plan round
    after `Plan pass:`, or a code round after `Landing:`).
  - `repair-check`: a review of the repairs and rejections of the previous round.
  - `base-moved`: a code round because the default branch moved.
  - `new-head`: a code round for another cause, such as a new head or a newer
    plan pass.

The line feeds `docks-kit telemetry` only; it changes no review.

In each plan round, put one more line after it: `Children: #<a>, #<b>`, with
the number of each `child #` line that `docks-kit plan show <n>` prints, or
`Children: none` when it prints no such line. The reviewer reads from it
whether the plan is a parent. Without the line, it returns no block for a plan
with parent rows: dispatch it again with the line.

## Plan-review dispatch and completion

For each plan-review round, run:

```bash
docks-kit plan review-inputs <n> --repo <host>/<owner>/<repo> --kind plan --round <k>
```

Use the host and repository of the plan issue URL. Dispatch `plan-reviewer`
with the issue number, the `export.md` of the inputs folder that it prints, and
the round number. A `delta` round also gets its `delta.diff`, `previous.md`,
and the rejection and repair record files of round k-1 that exist, which you
write from your response to that round before the dispatch, as the contract's
review loop says. A round without a plan diff reviews the whole export.

Before the post, run the publication preflight of
[`github-issue-publication.md`](github-issue-publication.md) on the exact block
and response files: when they disclose a credential or a sensitive finding,
post nothing and follow its Ask boundaries. Then post with:

```bash
docks-kit plan round-comment <n> --repo <host>/<owner>/<repo> --kind plan --round <k> --inputs <folder> --block <file>
```

From round 2, pass `--response <file>`, unless the plan already holds your
response to round k-1 as its own comment, such as a pending or a pass response.
It sends only those bytes and prints its outcome as in
[Code-review dispatch and posting](#code-review-dispatch-and-posting). A
re-review round after a repair may use the plan `delta` mode, as the contract's
review loop allows. If no wrapper exists, dispatch a fresh read-only reviewer
with the `plan-reviewer` skill.

Each reviewer dispatch of a round or a re-review round follows the practices
Delegated work (`practices.md`); item 1 uses the session checkout until the
plan worktree exists. Route a user-only decision through Open questions and
`ask`, unless a grant answers it (the contract's Delegated decisions; its Grant
check reads the `grant:` line of `show <n>`). Never implement a repaired plan
that has not passed review. Before repairing plan findings or accepting a
blocking verdict, you may run
[Stage 2 finding verification](#stage-2-finding-verification). Repair each plan
finding in the order of the practices Plan repairs: remove or narrow before you
add.

After each plan pass, apply the contract's Plan pass: it checks each note with
the Grade table of the `plan-reviewer` skill and completes the pass only when
no `blocking` finding stays open.

On a resume, the filing check of the contract's Follow-up issues runs before
any write; when it stops, the run stops. For a gated plan (the contract's
Disposition gate), plan review is done, also on a resume, only once the record
comment of that round follows its pass response. When plan review is otherwise
done, post the missing record comment of that round with `docks-kit plan record`,
with no new response and no new filing; after a pending filing, only as the
contract's Follow-up issues item 3 allows.

## Code-review pre-round git setup

Before round 1, run the practices Self-review in code review (`practices.md`):
commit its fixes and post the `Self-review` comment before you build the round
1 diffs. Before each round, commit the candidate on the linked branch and set
its reviewed commits.

First check the default branch name: it passes the name rule of the contract's
Branch check, does not start with `-`, and
`git check-ref-format --branch "<default>"` exits 0 and prints it unchanged;
otherwise stop and dispatch nothing. Run this block, and each run of the
base-instructions block in [`../SKILL.md`](../SKILL.md#6-code-review), with
`GIT_NO_REPLACE_OBJECTS=1` exported:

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
commits again. Run the round's checks for those commits before the folder
build. Dispatch no reviewer while a required check fails.

A code round reviews only committed bytes, as the contract's Code-review rounds
says: every input comes from `$base`, `$head`, and `$prev`, never from the
working tree. The base-instructions block in
[`../SKILL.md`](../SKILL.md#6-code-review) and
`docks-kit plan review-inputs` take the same three variables.

Right before the dispatch, read
`gh api --hostname <verified host> repos/<owner>/<repo>/commits/<default> --jq .sha`;
when it differs from `$tip`, discard the pending dispatch, run the fetch of the
block above, update the branch from the default branch and commit when the new
tip is not an ancestor of HEAD, set the commits again, and apply the contract's
Code-review rounds check rules to the new pair. Then rebuild the
base-instructions folder and review inputs.

## Leading BOM stop check

Before each code-review dispatch, run this stop check on the reviewed head:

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

## Base-instructions folder build

Build the base-instructions folder for every code round using the
`base-instructions` bash block in [`../SKILL.md`](../SKILL.md#6-code-review):
it copies the merge-base version of each `AGENTS.md`, `CLAUDE.md`, and
`REVIEW.md` above every changed path via `docks-kit plan base-blob`.

- Set `prev` to the head of the record of the previous round's trusted round
  comment (the contract's Code-review rounds). Leave it empty in round 1, and
  when no trusted round comment establishes the previous reviewed head; then
  the round builds no delta diff, runs as `full` or `panel`, and keeps its
  round number.
- When git or `base-blob` fails, the block writes no `MANIFEST`, prints an
  error, and exits non-zero. Do not dispatch the round; a failed read is not an
  absent file.
- Each run makes a new folder with `mktemp -d` and removes nothing, so pass the
  `$inst` of the run that wrote `MANIFEST` in the dispatch.

## Code-review dispatch and posting

Run `review-inputs` with the recorded commits (adding `--prev "$prev"` when
`prev` is set):

```bash
docks-kit plan review-inputs <n> --repo <host>/<owner>/<repo> --kind code --round <k> --head "$head" --base "$base" --instructions "$inst"
```

It fetches nothing. When it refuses, dispatch nothing. It prints the inputs
folder with the full, focus, and delta patches, the plan copy, `previous.md`,
and the plan diff `plan.diff`.

- Name the base-instructions folder in every dispatch, because the reviewer
  reads instruction files only from it.
- Start every dispatch with the dispatch line, with `code` and the lens of that
  reviewer.
- A `panel` round gives each lens its focus diff; dispatch the three lens
  reviewers in one message so they run at the same time.
- A `delta` round gives its reviewer the delta diff, `previous.md`, and the
  rejection and repair record files of the previous round that exist, instead
  of the full diff; write those files from your response to that round before
  the dispatch.
- When the plan changed after its last plan pass by edits that need no
  plan-review round, give every reviewer of the round `plan.diff` (from the
  export of the latest plan pass to the plan copy) and state in each dispatch
  that the plan diff is required; `round-comment` builds the plan diff again
  and posts nothing when it differs.
- In each dispatch message, name each changed path that is outside the Steps
  Files cells.

Right before the post, build the base-instructions folder again in a new folder
with the base-instructions block in [`../SKILL.md`](../SKILL.md#6-code-review)
(with `GIT_NO_REPLACE_OBJECTS=1` exported), and run the
publication preflight of
[`github-issue-publication.md`](github-issue-publication.md) on the exact block
and response files: when they disclose a credential or a sensitive finding,
post nothing and follow its Ask boundaries. Then post with:

```bash
docks-kit plan round-comment <n> --repo <host>/<owner>/<repo> --kind code --round <k> --inputs <folder> --block <file> --instructions <new-folder>
```

Pass one `--block` for a `full` or `delta` round, three in lens order for a
`panel` round, and from round 2 `--response <file>`, unless the plan already
holds your response to round k-1 as its own comment. It sends only those bytes
and prints one outcome:

| Outcome | Action |
|---|---|
| `refused` | Nothing was written. Only on `the inputs changed` (a correctable input failure), update from the default branch if it moved, commit, set the commits again, and run the round again under the same number. On a grammar refusal, dispatch that reviewer again or correct the response. On any failed Comment check, stop as the contract's Comment check says. |
| `posted` | Names the posted comment. |
| `unknown` | The post may have landed: reconcile with the issue comments before any retry. |

Record the models of each round in the `Models` list of its manager response,
from the runtime records that the contract names. While any round runs, do the
practices Work during a round. Follow the practices Delegated work for each
dispatch of a round and of its repairs.

## Code pass, repairs, and tests

After each code pass, apply the contract's Code pass: it decides whether the
pass lands. A pass that lands changes no reviewed byte, and its pass response
follows it as its own comment, as the contract's review loop says. A code pass
that enters Code pass item 5 is a repair round: repair or reject its findings
as for any repair round; land only on a `pass` that `show <n>` derives, after a
fresh round when you reject a posted HIGH or CRITICAL finding, a delta round
only when the contract's Code-review rounds allows one.

Example: round 1 passes with findings A and B. A code repair fixes A, and B
needs a decision. The response to round 1 has a `Repaired` line for A and names
B under `Open`. Round 2 reviews the new head. A `delta` round repeats B as
open. A `full` or `panel` round, which the round rules can force, gets no
earlier comment and can miss B: reproduce B on the new head yourself. B is an
open finding of that pass in both cases, so the pass lands under item 4 with
the follow-up issue for B, and no second repair round runs.

After `fixes-required`, or a pass that Code pass item 6 keeps open, fix or
reject every finding of the round before the next round, as the contract's
Repairs says. Before applying repairs or rejecting a finding, you may run
[Stage 2 finding verification](#stage-2-finding-verification). When a finding
returns after a repair, redesign the fix yourself, in the practices Redesign
order when it returned after two different approaches, and ask the user only in
the cases that item 5 of the contract's review loop names. Record a code repair
that adds no decision as the contract's Repairs item 4 says: only on paths that
a Files cell lists, in the `Repaired` line with its commit, and with check
results, renewed for a new reviewed head when the Checklist needs them, in
Verification Results. Add no step and no Research text for it; a repair that
needs another path is a plan repair.

Make each repair complete, as the contract's Repairs says, before you commit
it:

- When a tool can decide the defect class of a finding, add that check in the
  repair (Repairs item 5).
- When a repair adds a branch, a list split, a parser rule, or a refusal, add a
  case that fails when that branch is removed: a row in the data provider of
  the test of that behavior, or a new test for a new behavior. Each case meets
  the test-purpose rule of the `tests` skill (`skill://tests/references/test-purpose.md`).
- When a repair changes a parser or a matcher, list its input forms, such as
  delimiters, white space, quotes, `--`, aliases, and nested fields, and test
  each form before the commit. Prefer a property test with generated inputs for
  those forms, for example with fast-check, Hypothesis, or proptest. Test
  round-trip and idempotency first.

## Stage 2 finding verification

After Stage 1 (`plan-reviewer` or `code-reviewer`) returns findings in
[Plan-review dispatch and completion](#plan-review-dispatch-and-completion) or
[Code pass, repairs, and tests](#code-pass-repairs-and-tests), and before
applying repairs or accepting a blocking verdict, the manager may dispatch the
read-only cross-family `review-verifier` agent (`@review_verifier`) with the
round inputs and candidate findings. The verifier classifies each finding as
`keep` (confirmed or uncertain, retained for manager verification),
`downgrade`, or `reject`.

- Assign one unique temporary ID per candidate finding, for example
  `r<k>-<lens>-<n>` for panel rounds or `r<k>-<n>` for single-reviewer or plan
  rounds. Keep the mapping to the original finding and lens attribution without
  modifying posted Stage 1 blocks, and pass each ID with its locator and full
  finding text.
- Treat `review-verifier` verdicts as advisory only. They change no rating,
  kind, or derived verdict, and close no finding. Every finding still requires
  independent manager reproduction and grading, and a `Repaired`, `Rejected`,
  `Transferred`, or `Open` disposition wherever `Plan pass`, `Code pass`, and
  `Repairs` require one. The `Repairs` item 3 exemptions still apply to open
  findings on a landing code pass or completing plan pass, and to findings left
  `Open` under `Code pass` item 5. Never alter posted Stage 1 reviewer blocks.
  On a trusted checkout, targeted reproduction covers code findings as required
  by `Code pass`, not limited only to `keep`.
- A `review-verifier` dispatch carries no `Dispatch:` line and no `Children:`
  line. It is not a round dispatch, does not count toward the failed-dispatch
  stall, and is omitted from the round's `Models` list, preserving
  `plan-contract.md` and `roundTelemetry`.

## Blocked reviewers and code-review resume

When a code reviewer returns `blocked` because it left hunks unread, dispatch
it again as the contract's Code-review rounds says. Resolve unreadable input
before you request a verdict. If you block after implementation, run the
contract's Work preservation before you record the blocker, so repairs are not
stranded. Post the pending manager response first, as the contract's review
loop says. Then run the contract's Teardown for an exit without a merge.

Code review completion on resume:

1. Run the filing check of the contract's Follow-up issues before any write;
   when it stops, the run stops.
2. After the contract's landing currency check passes, Code pass reads the
   `Reviewed head:` line of the trusted round comment: a passing round with the
   current head and the current base tip (the default-branch tip of a new
   fetch), but no `Landing:` line resumes under Code pass; a missing line, or
   one that names another head or another base tip, needs a fresh round on the
   current head, also when an update from the default branch left the head
   unchanged.
3. When the latest plan pass is newer than the latest code round of the loop, a
   recovery or an adoption runs a fresh code round and applies Code pass to no
   older round.
4. For a gated plan, code review is done only once the record comment of the
   landing round follows its pass response and, for Code pass item 4 filed
   through a pending response, the receipt of its follow-up issue; a pass
   response that holds its follow-up URL needs only the record. Before the
   gate, post a missing record comment of that round with
   `docks-kit plan record`, with no new response and no new filing; after a
   pending filing, only as the contract's Follow-up issues item 3 allows.
