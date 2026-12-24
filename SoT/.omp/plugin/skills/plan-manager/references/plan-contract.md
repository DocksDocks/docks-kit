# Plan contract v5

Run the plan helper as `docks-kit plan` from the target repository root,
through one launcher for the whole run (Helper commands and output).

## Contents

| Section | File | Subsections |
|---|---|---|
| [Record and mode](#record-and-mode) | `plan-contract.md` | none |
| [Steps, acceptance, and effects](#steps-acceptance-and-effects) | `plan-contract.md` | none |
| [Status, ownership, and frozen state](#status-ownership-and-frozen-state) | `plan-contract.md` | none |
| [Phases and review comments](#phases-and-review-comments) | `plan-contract.md` | Repairs, Code-review rounds, Plan pass, Code pass, Follow-up issues |
| [Helper commands and output](#helper-commands-and-output) | `plan-contract.md` | none |
| [Normalization, advice, and refusals](#normalization-advice-and-refusals) | `plan-contract.md` | none |
| [Landing and archive proof](contract-landing.md#landing-and-archive-proof) | `contract-landing.md` | Plan target, Linked branch, Work preservation, Repository hooks, Worktree hooks, Disposition gate, Pull requests, Checks and merge, Steps after the landing merge, Archive, Teardown |
| [Delegated decisions](contract-grants.md#delegated-decisions) | `contract-grants.md` | Grant and revocation, Authority events, Grant check, Answered and kept questions, Delegated records, Stall rule |
| [Yolo runs](contract-grants.md#yolo-runs) | `contract-grants.md` | Delegation line, Effects before the landing merge, Linked branch timing, Round ceiling, Ended grant, Merge question, Published text |
| [Ultra-yolo runs](contract-grants.md#ultra-yolo-runs) | `contract-grants.md` | none |

"The contract's <section>" or "(<section>)" refers to the section of that name
in the file listed above.

## Record and mode

A plan is a GitHub issue recording a goal, research, ordered work, and
evidence. Reviews live in comments. Never track plan bodies in repository
files, and never open or inventory `docs/plans/finished/`.

Choose the path before any other work:

| Path | Use it when |
|---|---|
| Direct implementation | One clear, reversible, low-risk local change with one bounded acceptance path. Creates no plan issue, reviewer, or automatic commit, and needs no Mode. |
| Change | One PR without a risk signal of `change.md` (the `plan-manager` skill). Creates no plan issue and needs no Mode. |
| Plan | Shows a risk signal of `change.md`, or needs explicit planning. |

Work needing more than one landing PR uses one parent plan and one child plan
per PR. Independent areas (practices Split by area, `practices.md`) land in
separate PRs unless a plan-review round records that practice's split proposal
for areas that cannot split. `new --parent <n>` creates each child as a
sub-issue of parent `<n>`, up to 100 per parent. The parent is an index: it
holds the Goal, shared Research and decisions, and one Steps row per child
(Files `-`, Effect `local`, Done when `child #<c> finished`). Each row's Task
names the Goal outcomes its child owns. Its Acceptance holds one row:
`docks-kit plan archive <n>` prints `plan #<n> finished`. Each child proves its
own outcomes and lands on a tested merge with the default branch (Checks and
merge), so the parent runs no check of its own. A plan is a parent only when
every Steps row has Files `-` and Done when `child #<c> finished`, it has
children, every `<c>` is one of its sub-issues, and each child is named once;
any other plan with children archives with `--pr`. The parent gets plan review
of its decisions and split (with standard repairs and rounds), no linked
branch, and no code review. Each child is a full plan with its own review,
linked branch, and `Closes #<c>` landing PR.

A child owning every requirement of an issue in the parent's inventory names
that issue in a closing reference of its Goal and states its gate in one short
Acceptance row (Disposition gate). A child contributing only some findings of
an external issue names it without a closing keyword. Only the landing plan
that owns and proves every requirement of an issue closes it.

Start the first child only after the parent's plan pass, moving the parent to
ongoing then. Set each parent row `in-flight` when its child starts, `done`
when finished, and `skipped` (with reason in the record) when retired or
duplicate. Before skipping a row, transfer each Goal outcome it owns to a new
or unfinished child (taking it into that child's Goal), or remove it from the
Goal: parent archive needs only one finished child. A `done` row takes no
outcome. Archive the parent only when `done` rows own every Goal outcome.
Before the first parent write of a run on any child path, run the filing check
of Follow-up issues on the parent; when it stops, stop.

Settle Mode with the user before implementation: `plan-and-implement` authorizes
the full lifecycle; `plan-only` stops after plan review. A defaulted Mode never
authorizes implementation. The settled Mode covers routine issue publication
and landing work, which stay outside Steps.

Solve the root cause, move every caller to the new path, and remove obsolete
paths. Use a temporary workaround only with user approval.

The body starts with `<!-- plan-contract: v5 -->` and a blank line, with no
frontmatter, then seven level-2 sections in order:

| Section | Agent content |
|---|---|
| Goal | Outcome, scope, and `Mode: plan-and-implement` or `Mode: plan-only` |
| Research | Repository facts, official sources, and decisions supporting the work |
| Steps | Ordered work with dependencies, effects, state, and completion evidence |
| Acceptance | Commands and expected observable results; for a parent, the one archive row |
| Do not touch | Explicit exclusions |
| Open questions | Unresolved decisions; put `Blocked: <reason>` first when blocked |
| Verification Results | Commands run, results, and relevant limitations |

Research records the version of each external program run by a Step or
Acceptance command, with its source (`--version` output and date, or a repo pin
such as a lockfile or CI workflow).

Research holds one line
`Threat model: <trusted inputs>; <untrusted inputs that a step reads>`.
Trusted inputs are the sole assignee's comments and the run's own checkout.
Name every other input as untrusted (another author's comment, fork PR,
registry response, release asset), or write `none`. Reviewers apply these rules
in order:

1. A refusal listed by the plan, this contract, or the code that claims to
   catch an input keeps the normal rating of a missed finding.
2. A finding needing deliberate tampering with a trusted input (such as a
   crafted checkout) is out of scope: report no finding.
3. Any other input, including one whose source the plan leaves unestablished,
   keeps its normal rating.

The helper inserts missing sections and normalizes heading and table-header
spelling; spend no review effort on it.

## Steps, acceptance, and effects

Use these table headers:

```markdown
| # | Id | Task | Files | Depends | Effect | Status | Done when |
|---|---|---|---|---|---|---|---|
| ID | Command | Expected |
|---|---|---|
```

Each Steps row is one bounded task: `#` display number, `Id` durable command
identifier, `Files` comma-separated repo-relative paths (optionally backticked),
`Depends` `-` or comma-separated display numbers/ids, `Done when` observable
completion (not activity). Two steps listing the same path need a Depends chain
or one owner for the shared edit.

Acceptance rows name portable commands with repo-relative paths and expected
results covering the goal (not only single steps). Add one Acceptance row for
each check that the repository instructions require for the paths in Files. A
test row runs selected tests to prove a named outcome (practices Test rows,
`practices.md`); a text row proves changed text by phrases (practices Text
rows).

When Files changes code or config of a user- or program-driven surface, such as
a CLI, hook, service, or UI, at least one Acceptance row drives that surface
end to end as its user does and names the observable result. A test file that
starts the real surface and checks its output counts; a unit test of internal
functions does not. Prose, skill text, or reviewer prompts alone have no driven
surface.

| Token | Meaning |
|---|---|
| `planned` | Work has not started |
| `in-flight` | Work is in progress |
| `done` | Completion evidence exists |
| `blocked` | A decision or prerequisite prevents work |
| `skipped` | The step will not run; explain why in the record |
| `local` | Local work with no external effect |
| `probe` | External observation or request |
| `production_access` | Access to production systems or data |
| `publish` | Publish an artifact or public content |
| `push` | Push repository changes |
| `release` | Create a release |
| `deploy` | Deploy a system |

A read-only subagent or model dispatch for local work or verification counts as
`local` when it reads only the repository or official documentation. Any other
access by the dispatched agent keeps its specific table token:
`production_access`, `publish`, `push`, `release`, or `deploy` stays as listed,
and any other external observation or request uses `probe`.

Every non-local step needs an in-session `ask` immediately before running (a
yolo run uses the effect table in Yolo runs instead). Persisted Effect records
intent, not permission. If `ask` is unavailable, block the step, run Work
preservation, then block the plan with a reason. An unknown token prints advice
and authorizes no effect. Finish dependencies before starting dependent work.

A non-production target is one named by repo config or docs with a
non-production name of `rule://remote-cleanup`. Every other target is
production.

## Status, ownership, and frozen state

| GitHub state | Derived status |
|---|---|
| Open, one phase label | `drafting`, `planned`, `ongoing`, or `blocked` |
| Open, no phase label | `unlabelled` |
| Open, multiple phase labels | `unreadable` |
| Closed, `COMPLETED` | `finished` |
| Closed, `NOT_PLANNED` | `retired` |
| Closed, `DUPLICATE` | `duplicate` |

Work has started when status is neither drafting nor planned, or label history
shows `plan:ongoing`. Before that, any open status moves to any open status;
after it, only ongoing and blocked. Blocked requires a single-line reason at the
start of Open questions; leaving blocked removes it. `planned` and `ongoing`
require a non-empty Research section other than `_Not researched yet._`.

`step` requires an ongoing plan; done and skipped steps are immutable. A
finished plan permits only done or skipped targets. Use `step`, not `edit`, to
change step state.

After work starts, `edit` freezes each existing step's Id, display number,
Depends, Effect, Status, and presence. New rows are planned and follow existing
rows. Scope also freezes when work starts: put new work into a new child plan
(`new --parent <n>`). On a started plan, an `edit` adding a Steps row or Files
path or changing Task or Done when prints
`advice: check for new scope; move new work into a child plan (new --parent <n>)`.
A fix under Repairs, or a step for a new decision (Repairs item 4), is a
repair: make it and state why in its `Repaired` line. On
`split into child plans: <reason>`, move unstarted work into child plans and
set moved steps `skipped` with their child number in the record.

A write refuses with `plan #<n> is owned by <login>`, adding no assignee, when
its read shows another assignee. A write on an unassigned plan claims it for
the acting login. Read the issue again before each write. Never start a session
on a plan another session is working on; no check stops two sessions of one
login.

## Phases and review comments

Run this review loop for plan review and code review:

1. Build inputs with `docks-kit plan review-inputs`. For plan review, it writes
   `export.md` and stores it as a Git blob under
   `refs/docks-review/plan-<n>-<phase>-round-<k>` (`<phase>` is `plan`); blob
   ID `<oid>` is the only identity of the reviewed export. For code review, it
   writes diffs of Code-review rounds from the commits you pass. Give reviewers
   these files.
2. Post the round's blocks unchanged in one comment with
   `docks-kit plan round-comment`. It runs the comment check, verifies the
   inputs and that the issue body still matches the dispatched export, and
   posts nothing if a check fails. On `the inputs changed`, rerun the round
   under the same number. Return a refused block to its reviewer or correct it,
   and correct a refused response. For plan review, it appends
   `Reviewed export: plan-review round <k> blob <oid>` after a blank line. From
   round 2, pass `--response <file>` for round k-1 unless that trusted response
   is already its own comment after that round. Never store a review in the
   body.
3. Run `show <n>`. A plan pass ends the loop only when it completes (Plan pass),
   and a code pass only when it lands (Code pass), including any gated-plan
   record comment. Otherwise continue with item 4.
4. In plan review, when a non-parent holds multiple independent areas, apply
   practices Split by area first (split from round 3 when allowed, else record
   its split proposal in the manager response to round k). Reproduce remaining
   findings, fix confirmed defects (Repairs), and reject others with evidence.
   In plan review, apply each graded note with its repair or reject it in
   `Rejected`; a note adds no round. Write the manager response to round k,
   then start the next round.
5. When a finding returns after a repair, research its defect class again, pick
   a different approach, and record it under `Redesigned`. After two different
   approaches, follow practices Redesign order. A review loop starts at round
   1, or at the first round of its phase after a trusted `Plan pass:` or
   `Landing:` record; round numbers continue. Its ceiling is 8 plan or 6 code
   rounds, plus a one-time extension of 4. A loop stalls when the same finding
   returns after two different approaches, repairs changed one decision or step
   3 times, the ceiling's last round ends without a completing pass (item 3),
   or dispatch fails twice without a relevant change. Ask the user only on a
   stall, or for a user-owned tradeoff (accepting a known limit, changing Goal
   or scope, or a non-local effect). Under a grant, follow the answered and
   kept lists of Delegated decisions; ultra-yolo follows Stalls
   (`skill://ultra-yolo/references/runs.md`). On a stall (also under a grant),
   ask: `Narrow the scope`, `Split the plan`, `Accept a known limit`,
   `Continue 4 rounds` (if extension unused), or `Leave plan blocked`.
   `Continue 4 rounds`, and at the ceiling every answer except
   `Leave plan blocked`, uses the extension; at the ceiling with it used, ask
   nothing and block. Apply the answer, then post the pending response with
   `Ceiling: extended by 4` only when the extension is used; without an answer,
   post it without that line and block with the stall reason.
   `Accept a known limit` adds to Open questions:
   `Accepted limit: <accepted behavior>; scope: <files, step, or decision>; finding: <round and locator>; answer: <YYYY-MM-DD>`;
   the finding keeps its rating, and no `Security` or confirmed `HIGH` or
   `CRITICAL` code finding may be accepted. Dispatch only when `loops:` in
   `show <n>` reads `none`, `complete`, or an open loop without a ceiling mark;
   otherwise block.

The manager response to round k starts with the exact line
`#### Manager response to round <k>` and holds these lists:

- `Repaired`: per fixed finding, its round and locator, the commit or plan line
  that fixes it, and under it each class instance fixed (Repairs). In every
  code repair round, name the rating and kind reproduced (Code pass item 2) for
  each repaired locator and class instance (a shared rating counts only when
  applied explicitly to each locator). End with `check:` (Repairs item 5).
- `Rejected`: per rejected finding, its round and locator, then the evidence.
- `Transferred`: when a split moves a finding to a sibling (practices Split by
  area), one line `Transferred: <finding> to #<sibling>` per finding and
  sibling naming the original round and only the moved locators. Each locator
  has one owner (the named sibling or this plan). A transfer closes no finding:
  the sibling reproduces it, then repairs or rejects it before starting work.
  This plan's next round reviews the whole export, not a `delta`.
- `Redesigned`: per returned finding (item 5), the new approach, rejected
  approaches with reasons, and evidence. A partly fixed finding gets both a
  `Repaired` line and a `Rejected` line; a wholly rejected finding gets no
  `Repaired` line. After a finding with both lines, the next round is not a
  `delta` round.
- `Models`: per dispatch,
  `Reviewer model: <provider/model>, <agent>, lens <lens>` and `Effort: <level>`
  from its runtime record (in omp, the task result `model` field,
  `provider/model:effort`); `<lens>` is the panel lens or round mode (`full` or
  `delta`). Then `Intended route: <value>` from agent model settings (in omp,
  `task.agentModelOverrides` and `modelRoles`), and `Fallback: none` when equal,
  else `Fallback: <intended> to <observed>`. Once per response,
  `Manager model: <provider/model>` from your runtime. Write `unknown` if no
  runtime record shows a value; never take a model from the reviewer block or
  config alone.

The response holds no bracketed severity, and no line starts with `critical`,
`high`, `severity`, `plan review`, or `code review`. When stopping between
rounds, post the pending response as its own comment (at a block or before a
question, except as item 5 orders at a stall). When a loop ends on a pass, post
the pass response as its own comment right after it, holding the rating of each
open finding (Follow-up issues).

Comment check: the helper counts a record only when its author is the sole
assignee. Right before each `gh` issue comment, read every assigned actor
(users and bots):

```bash
gh api graphql -f query='query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){assignedActors(first:100){nodes{... on Actor{login}}}}}}' \
  -f owner=<owner> -f name=<repo> -F n=<n> --jq '[.data.repository.issue.assignedActors.nodes[].login]'
```

Post only when the list holds exactly `gh api user --jq .login`. Otherwise, or
if the read fails, write nothing to the issue, run Work preservation if
implementation changed files, and stop as `plan #<n> is owned by <login>` does.

Reviewers never fetch the issue. Before dispatching round k+1, write from the
response to round k (`<phase>` is `plan-review` or `code-review`) and give each
non-empty file to a delta reviewer:

- `Rejected` as `<phase>-<n>-round-<k>-rejected.md`, first line
  `Rejected review findings, round <k>`.
- `Repaired` and `Redesigned` as `<phase>-<n>-round-<k>-repairs.md`, first line
  `Repaired review findings, round <k>`.

A plan re-review after a repair can use `delta` mode (`plan-reviewer`
`references/delta.md`) with its required inputs; otherwise review the whole
export. Every round runs at configured effort.

After `plan=pass`, only an edit changing goal or scope needs a plan-review
round (`delta` when offered, with a plan diff from the passed export), before
dependent code or the next code-review round if sooner:

- An edit to Goal or Do not touch, except one that only adds the delegation
  line (Yolo runs) that a yolo invocation decides, sets the Mode line in a Goal
  that holds one yolo or ultra-yolo delegation line, or removes the line of a
  child after a newer parent event (Authority events).
- Removing, reordering, or renaming a step, changing text around the Steps
  table, adding a non-`local` step, or changing a step unless its Effect stays
  `local` or only a Files path is added.
- Changing the finding inventory or Dispositions list.
- In a parent, also editing Acceptance or a Steps row, except adding `local`
  child rows.
- In a plan with a finding list or a closing reference in Goal, also any other
  edit to Steps or Acceptance (except an appended `local` step) and, before the
  landing PR, changing a Research fact a later step relies on.

Other edits and Status changes need no plan round; code rounds inspect them in
the plan diff (Code-review rounds).

Landing currency check: before the landing PR, and before any adoption or
recovery path completing code review, compare the live body with the kept plan
copy whose blob is named in `Reviewed head:` of the last posted code round
(Code-review rounds). Run a fresh `full` or `panel` round when that line names
no plan copy, no kept copy has that blob, or the two differ outside
Verification Results, Open questions, and Steps Status cells. Run this before
restoring or posting any completion record and before an existing `Landing:`
line counts. On a merge path, run it after the path's other checks; only PR/CI
gates and the final grant read follow it.

Do not invent approval.

`round-comment` checks review grammar before posting, and `show <n>` derives
each verdict. A review block starts with a line naming `plan review` or
`code review` and holds one verdict line (`plan-review: <word>` or
`code-review: <word>`). A panel round holds one block per lens. An archive
record (Archive) is no review record. The helper reads only above the response
heading.

| Verdict input | Plan result | Code result |
|---|---|---|
| `pass`, `ok`, `approved` | `pass` | `pass` |
| `repair`, `changes`, `fixes-required` | `repair` | `fixes-required` |
| `blocked` | `blocked` | `blocked` |

Any other verdict word reads as `blocked`. Most severe block wins: `blocked`,
then `repair`/`fixes-required`, then `pass`. A code pass derives as
`fixes-required` if any line contains `[critical]` or `[high]`, or starts with
`critical:`, `high:`, `severity: critical`, or `severity: high` (any case); a
bare severity word in prose does not count. Per kind, the latest trusted record
wins by `createdAt`, then API order; without one, verdict is none (the body is
never read).

A plan pass derives as `repair` unless every finding record above the response
(fenced lines too) is `[LOW]` with a kind other than `security_risk` and, when
a record exists, the comment's first line names round 3 or later
(`Plan review round <k>`). A finding record is any line starting (through
emphasis, code marks, quote, or list markers) with `[`, `goal_fit`,
`research_gap`, `security_risk`, `critical:`, `high:`, `medium:`, `low:`, or
`severity:` (any case); one without `[CRITICAL]`, `[HIGH]`, `[MEDIUM]`, or
`[LOW]` and a whole-token kind reads as `repair`. A `Note:` line is no record.

### Repairs

Complete each repair before committing a code repair or publishing a plan
repair.

1. For each finding naming a defect class (`class:`), find every instance (in
   the candidate for code; in the plan export and cited sources for plan) and
   repair all instances together, in one commit for code.
2. Record round k repairs in the `Repaired` list of the manager response to
   round k.
3. Before round k+1, give every finding of round k (and every locator moved by
   a split) a `Repaired`, `Rejected`, or `Transferred` line; repair or reject
   any without one. The open findings of a code pass that lands or a plan pass
   that completes need no repair and no rejection, nor does a finding that Code
   pass item 5 leaves open.
4. A code repair adding no decision edits only paths listed in a Files cell and
   no plan section except Verification Results (no step, Research text, or plan
   round; rewording an exact change quoted in Research without changing rules
   leaves Research untouched). Record its commit in `Repaired` (or in
   `Self-review` before round 1, practices Self-review in code review), and
   update changed or Checklist-renewed check results in Verification Results. A
   repair needing an unlisted path is a plan repair: add the path to its step's
   Files cell (no round needed, Phases and review comments). A plan repair
   follows practices Plan repairs, keeps items 1 and 2, and cites the plan
   line. A decision changes a Goal outcome, Research requirement, Step Task or
   Done when, Acceptance row, or Do not touch. For a new decision, add a step
   or extend an unfinished step's Task and Done when; changing done work gets a
   new step.
5. When a tool (lint, type, test, golden) can decide a code finding's defect
   class, add that check in the repair, observe it fail before the fix, and end
   `Repaired` with `check: <the check>` (or `check: none - <reason>` if no tool
   can decide it).

The `plan-manager` skill (phase 6) adds the test rules of a code repair.

### Code-review rounds

Set the reviewed head and base before collecting check results. Run precommit
checks as usual; reuse a result only for the same tree when the check reads
neither index nor commit and inputs did not change. Before round 1, run the
Acceptance rows; before each later round, run lint, non-writing format check,
types, affected tests, and affected Acceptance rows. Rerun required checks when
head changes, and base-dependent checks when only base changes. Record results
and covered commits in Verification Results. Dispatch no reviewer while a
required check fails. Remove created check artifacts from the checkout before
the round.

Commit the candidate on the linked branch before each round: that commit is the
reviewed head. Build every input from recorded commits, never the working tree.
Right before dispatch, with `HEAD` at that commit, both
`git status --porcelain --untracked-files=all` and
`git ls-files --others --exclude-standard` must exit 0 with empty output
(`review-inputs` and `round-comment` refuse untracked/dirty files too).
`round-comment` appends
`Reviewed head: <sha> base tip <sha> plan copy <oid>`: full SHAs of head and
base tip plus the plan-copy blob ID.

Count candidates in the whole round comment: a candidate is
`Reviewed head: <h> base tip <t>`, optionally followed by ` plan copy <p>`,
each value 40 or 64 lowercase hex chars, as a standalone paragraph outside any
fence, quote, or container. A trusted round comment establishes its reviewed
head only when it has exactly one candidate and that candidate is the footer
(after the last reviewer block, followed only by blank lines up to the end or
`#### Manager response to round <j>`). Without `plan copy`, it names no plan
copy. Any other comment establishes no record, so the next round is fresh.

Name one mode per dispatch. Every mode also gets the base-instructions folder,
plan export, issue number, and round number.

| Mode | Reviewers | Input |
|---|---|---|
| `full` | One `code-reviewer` covering every lens | Full diff |
| `panel` | Three `code-reviewer` dispatches in one message: `correctness`, `spec-and-tests`, `text-and-safety` | Full diff and lens focus diff |
| `delta` | One `code-reviewer` | Delta diff, previous round's comment file, plus rejection and repair files if they exist |
| Each mode after no-round plan edits | As its mode | Mode inputs plus `plan.diff` |

The full diff runs from merge base with default branch to reviewed head; the
delta diff from the previous reviewed head. When no-round edits (Phases and
review comments) changed the plan after its last plan pass, every round until
the next plan pass also gets `plan.diff` from `review-inputs` (patch from the
pass's `Reviewed export:` blob to the round's plan copy, with a
`plan diff sections:` line). State whether `plan.diff` is required; an
unreadable required `plan.diff` blocks the round. `spec-and-tests` (or the sole
reviewer in `full`/`delta`) reports as `Spec` any edit that needed a plan round
or weakens the work or proof of a Goal outcome.

Focus diffs map changed paths to lenses:

| Changed path | Focus diff |
|---|---|
| Test path: under `test`, `tests`, `spec`, `__tests__`, or `fixtures`, or containing `.test.` / `.spec.` | `spec-and-tests` |
| Prose path: `.md`, `.txt`, or `.rst` | `text-and-safety` |
| Configuration path: `.json`, `.yml`, `.yaml`, or `.toml` | `correctness` and `spec-and-tests` |
| Every other path | `correctness` |

A path matching multiple rows enters each matching focus diff. A lens with no
matching path gets the full diff as its focus diff.

Round 1 is `panel` at any diff size (or `full` if the runtime cannot run three
reviewers concurrently). Diff size is added plus removed lines
(`git diff --numstat`). Start every panel dispatch with identical shared text
and put the lens line last.

Before panel-round repairs, treat findings from different lenses with
overlapping file/line ranges as candidate duplicates. Merge two reports only
when reproduction proves the same failure and same fix. The merged finding
takes the highest severity and gets one `Repaired` or `Rejected` line (or both
for `Redesigned`) naming every merged locator (round, lens, line), with every
merged locator on at least one line. Separate defects at one location keep
their own lines. Never alter posted lens blocks.

A later code round k is `delta` only when all hold:

- Round k-1 completed (every reviewer returned a verdict block for that head,
  and none returned `blocked`).
- Round k-1's trusted round comment establishes its reviewed head, and its base
  tip equals round k's base tip.
- Every change since that head repairs a finding of round k-1.
- No finding of round k-1 has both `Repaired` and `Rejected` lines.
- The delta diff is at most half the full diff's size.
- No newer plan pass followed round k-1.

Otherwise round k is `panel` if the full diff changes 50+ lines and the runtime
can run three simultaneous reviewers, else `full`. Merging the default branch
into the linked branch always triggers `panel` or `full`.

Before posting a round, redispatch any reviewer that failed or returned no
verdict block. If a code reviewer returns `blocked` for unread hunks
(`code-reviewer` skill, Round modes), redispatch it with the same inputs and
the unread paths it named, counting the block as a failed dispatch (a second
such block from that reviewer on the same head hits review loop item 5). For
`blocked` on another input, resolve that input first (`plan-manager` phase 6).

### Plan pass

Apply to every plan-review pass, with or without a grant. An open finding is
one the manager does not reject with evidence. The helper reads a pass with a
`[blocking]` line as `repair`. Item 1 applies only when, right before the pass
response, round `<k>`'s review evidence is verified and current (below);
otherwise post no pass response and run a fresh round on the current export.

1. A pass with no open finding completes. Notes count toward no verdict. A
   graded note names its finding kind after `Note:`; an out-of-scope delta
   observation names none (leave it).
2. Before completion, grade each graded note with `plan-reviewer`'s Grade
   table. Any note graded `blocking` is an open finding: record its grade and
   evidence in the manager response to that round.
3. No pass completes under this item.
4. Every other pass does not complete; follow review loop item 4.

Apply graded notes of a completing pass without a plan round: put notes that
change no reviewed work into code or Verification Results; edits to Goal,
Research, Steps, Acceptance, or Do not touch follow post-pass edit rules
(Phases and review comments).

A completing pass response holds `Plan pass: item <i>, round <k>`. Evidence of
round `<k>` is verified and current when its trusted round comment holds
`Reviewed export: plan-review round <k> blob <oid>`,
`git --no-replace-objects cat-file -t <oid>` prints `blob`, and a fresh export
has identical bytes or differs only by no-round edits (Phases and review
comments). Until round `<k>`'s pass response is posted (also on recovery),
apply the finding-list edit rules to every plan.

The fresh export matches when
`git --no-replace-objects hash-object --no-filters <fresh file>` prints `<oid>`.
Only when IDs differ, run `git hash-object --no-filters -w <fresh file>`
(getting `<fresh oid>`), then from repo root run
`git --no-replace-objects -c diff.relative=false diff --no-relative --no-ext-diff --no-textconv --exit-code <oid> <fresh oid>`.
It must exit 1 with a complete patch; take edits from that patch. Any other
exit, empty patch, or incomplete comparison is invalid evidence. Kept files,
sidecars, or local copies prove nothing.

Plan review is done (also on adoption or recovery) only when `show <n>` reports
`plan=pass`, round `<k>` is the latest trusted plan review with verified and
current evidence, its trusted pass response holds `Plan pass:`, and for a gated
plan (Disposition gate) its record comment follows that response.

On adoption or recovery, run the filing check of Follow-up issues first; if it
stops, stop. When it passes:

- If only a gated plan's record comment is missing, post it with `record` and
  no new response (after a pending filing, only per Follow-up issues item 3).
- If a current `plan=pass` has verified and current evidence but no pass
  response, resume round `<k>` under Plan pass.
- `repair` or `blocked` keeps its route (review loop item 4).
- If evidence is missing, invalid, or stale, or a new grant needs a plan round
  (Ultra-yolo runs), run a fresh plan-review round on the current export.

### Code pass

Apply to every code-review pass, with or without a grant. Open findings are as
in Plan pass.

1. A pass with no open finding lands.
2. Before a pass lands with open findings, reproduce each on the current head
   before items 4, 5, or 6 decide. Rate reach and impact with `code-reviewer`'s
   Severity and verdict rubric (also for `Unreached:` or `Hypothesis:`
   findings). Search again for callers, fixtures, and documented inputs
   reaching the fault. A `Hypothesis:` finding stays at most `MEDIUM` unless a
   caller, test, fixture, CI log, or Verification Results line proves its
   inferred step. Record each rating and evidence in that round's manager
   response.
3. A pass with an open `Security` finding never lands and never goes to a
   follow-up issue (even in a private repo). Fix it and re-review (review loop
   item 5), or, when a write would make it public, stop before any write and
   report.
4. In any round, a pass with open findings lands when it has no open `Security`
   finding and no item-2 confirmed `HIGH` or `CRITICAL` finding, unless item 5
   takes it. Change no reviewed byte for its open findings; file or reuse the
   code phase's one follow-up issue (Follow-up issues). A confirmed finding on
   an edit that needed a plan-review round follows item 6 at any rating.
5. Once per code loop, a pass not taken by item 3 or 6 with a reproduced open
   finding fixable by a code repair without a new decision (including adding a
   Files path, Repairs item 4) is a repair round: it does not land and files no
   follow-up. Repair each such finding (Repairs) and reject any that does not
   reproduce. Confirmed findings needing a decision stay open under `Open` in
   the manager response (with round and locator) and remain open in later
   passes of the loop even if omitted from their blocks, until item 2 proves
   they no longer reproduce. The repair round is spent once an earlier pass
   response in the loop has a `Repaired` line (`Rejected` does not spend it);
   later passes with open findings go to item 4 or 6. A pass lands only as
   `show <n>` derives it: a posted `[HIGH]` or `[CRITICAL]` reads as
   `fixes-required` even when rejected with evidence, requiring a fresh round
   (`delta` with the rejection file only if Code-review rounds allows).
6. Every other pass does not land (open `Security` or confirmed
   `HIGH`/`CRITICAL`): repair and reject per review loop item 4. For a
   confirmed finding that an edit needed a plan round, run that plan round
   first, then a fresh code round against the new plan pass (do not reapply
   Code pass to the old pass). The next round follows review loop item 5.

A landing pass response holds `Landing: Code pass item <i>, reviewed head <sha>`.
Only items 1 and 4 land.

Code review is done (also on adoption or recovery) only when `show <n>` reports
`code=pass` and that round has:

- a trusted pass response with `Landing:` for the current reviewed head;
- a trusted round comment whose `Reviewed head:` names that head and the
  current base tip (default-branch tip of a new fetch);
- for `Landing: Code pass item 4`, a resolved filing (Follow-up issues);
- for a gated plan (Disposition gate), its record comment after that response
  (and after the receipt for item 4 filed via a pending response).

On adoption or recovery, run the landing currency check (Phases and review
comments), then the filing check of Follow-up issues; if it stops, stop. When
it passes:

- If only a gated plan's record comment is missing, post it with `record`
  before the gate with no new response or filing (after a pending filing, only
  per Follow-up issues item 3).
- A raw `code=pass` without both lines continues the loop: apply Code pass only
  if landing currency passes and the round reviewed the current head on the
  current base tip.
- If the latest plan pass is newer than the latest code round, run a fresh code
  round and apply Code pass to no older round.

Every code round after a newer plan pass is `full` or `panel`, never `delta`.
Run a fresh round on the current head (Code-review rounds) if the round comment
lacks `Reviewed head:`, head or base tip changed (even if updating from default
left head unchanged), or the reviewed head cannot be established. Without a
previous reviewed head, keep the next round number.

### Follow-up issues

Only a Code pass item 4 pass files a follow-up issue listing its open findings;
no other pass files or holds `Follow-up issue:`. Never search issues, read
another issue's body, or edit, close, or retitle an issue; only `follow-up`
reads issues.

The session that posted the passing review block files right after Code pass
decides; a later owner uses Filing recovery.

1. Run the comment check. Post the pass response: exactly
   `#### Manager response to round <k>`, blank line,
   `Landing: Code pass item 4, reviewed head <sha>`, blank line,
   `Follow-up issue: pending`, `Filing lock: rocket`, blank line, then each
   open finding's rating (no other pass or pending line). `<c>` is the number
   after `#issuecomment-` in its URL.
2. Write the issue body to `<file>` (plan `<owner>/<repo>#<n>` plus each open
   finding's round, locator, rating). In the plan repo, run
   `docks-kit plan follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase code --round <k> --title 'Follow-up review findings (#<n>, code pass round <k>)' --body-file <file> --reviewed-blob - --locked`
   using the host and repo Plan target verified. Exit 3: rerun once with
   `--reuse-only`. On confirmation, waiting, or permit text, follow Filing
   recovery. On an argument or option refusal or a failed GitHub request, fix
   the cause and rerun with the same `<c>`. Any other exit 1 names historical
   or conflicting evidence (older pending response, duplicate matching issues):
   stop and report without rerunning.
3. Only the run that created the issue posts the receipt and then (for a gated
   plan) the record; so does, on `reused:`, the same session's one rerun after
   exit 3 for that `<c>`. After any other `reused:` or `resolved:`, or for any
   missing record after a pending filing, post what is missing only when the
   user confirms in session that every earlier session stopped and no other
   session works on it; else stop. Post the receipt in the next tool call after
   the comment check: `Follow-up issue: <url>`, then `For: <c>`, followed by
   the record comment for a gated plan (Disposition gate).

A filing is resolved when its trusted pending response `<c>` has a later
trusted receipt whose second line is `For: <c>` (decimal strings), or a pass
response holds `Follow-up issue: <url>`. An issue URL is canonical
`https://<host>/<owner>/<repo>/issues/<n>` (no user, password, port, query,
fragment, dot segment, or case change). `Follow-up issue:` in a receipt, pass
response, or record refuses unless one space and an issue URL follow, with no
U+2028/U+2029. Between a pass response and its record, a comment starting with
`Follow-up issue:` is a receipt candidate: after a non-filing pass it refuses;
else it must match item 3 exactly, with LF or CRLF and at most one final
newline.

After an item 4 response with a resolved filing, a later item 4 pass files no
issue or receipt: after the pass line and blank line it carries that filing's
`Follow-up issue: <url>` (no pending line). List open findings absent from the
issue under Open findings in the run summary.

Filing check: each reader that names it runs it before its first write. Decide
only from one paginated read on the Plan target verified host:

```sh
gh api graphql --paginate --hostname <host> -f owner=<owner> -f repo=<repo> -F n=<n> -f query='query($owner:String!,$repo:String!,$n:Int!,$endCursor:String){repository(owner:$owner,name:$repo){issue(number:$n){url assignedActors(first:100){totalCount nodes{... on Actor{login}}}timelineItems(itemTypes:[ISSUE_COMMENT,COMMENT_DELETED_EVENT,ASSIGNED_EVENT,UNASSIGNED_EVENT],first:100,after:$endCursor){pageInfo{hasNextPage endCursor}nodes{__typename ... on IssueComment{fullDatabaseId author{login}createdAt lastEditedAt body}... on CommentDeletedEvent{createdAt}... on AssignedEvent{createdAt}... on UnassignedEvent{createdAt}}}}}}'
```

Take verdicts, responses, receipts, and order only from comment bodies and
times. Stop with no write and report the plan when:

- the read fails, misses its last page, or any page's issue `url` mismatches;
- any page's `assignedActors` has `totalCount != 1` or no login, or pages differ;
- an `AssignedEvent` or `UnassignedEvent` is not earlier than the first comment
  of any author holding a review round heading;
- the timeline has a `CommentDeletedEvent`, or any comment has non-null
  `lastEditedAt`;
- historical condition: a passing round (as `show <n>` derives it) of the plan
  phase from round 3, or of the code phase, with a finding line lacks a trusted
  `#### Manager response to round <k>` in its own comment or after the next
  round's blocks;
- a trusted `Landing: Code pass item 4` response has no bound receipt and no
  `Follow-up issue: <url>` line;
- a trusted comment with `Follow-up issue: pending` lacks a bound receipt.

Filing recovery: evaluate every condition above first. For one well-formed
pending response without a receipt, its pending condition and (when applicable)
its `Landing: Code pass item 4` condition count as one recoverable condition;
any other failure stops. When only those fail, recover each oldest-first with
no grant: write `<file>` from its ratings, run `follow-up` with its `--phase`,
`--round`, `--locked`, and either the code title with `--reviewed-blob -` or
`Follow-up review findings (#<n>, plan pass round <k>)` with that plan round's
`Reviewed export:` blob; handle exits per item 2 and finish per item 3 (posting
a code pass's record only after landing currency passes); rerun the filing
check. `follow-up` creates an issue only after a 201 (a new `rocket` reaction
of the acting login on a response carrying `Filing lock: rocket`, which old
helpers refuse like `--locked`). A 201 proves no prior create only while that
original lock stays: never remove it. A missing receipt, empty list, or answer
is no proof. `--reuse-only` and `--confirmed-at` never create and keep a new
reaction. Otherwise it reuses the single issue with
`Pending response: https://<host>/<owner>/<repo>/issues/<n>#issuecomment-<c>`
(without the lock line, also the filing title), or refuses. On confirmation
text, get item 3's confirmation (else stop), then run with `--confirmed-at now`,
then `--confirmed-at <t>` after the named time. Its permit line arrives at
least 10 minutes after both confirmation and attempt right after an empty
match list; only then may the user (as acting login) file manually with the
marker line, and the session reruns `follow-up --reuse-only` (else stop). A
permit line holds only for that run.

On a resolved filing, report its URL. Report a stop only in the in-session
final report.

## Helper commands and output

Run `docks-kit plan <command>`. Every run needs docks-kit 0.39.0+ and Git
2.45+. Before the first write of a run, run `docks-kit --version` and
`git --version` once for all plans; if either is older, stop and name the tool
to upgrade (`docks-kit update` or Git). In a docks-kit checkout, run every
helper command and version check through `./docks-kit` for the whole run;
elsewhere, use installed `docks-kit`.

The header strip is `#<n> · <status> · <title> · <url>`.

| Command | Result on stdout |
|---|---|
| `new --title <t> --goal <g> [--mode <m>] [--label <name>]... [--parent <n>]` | `plan created: #<n> <url>`; `--parent` links as sub-issue of open owned plan `<n>` |
| `show <n> [--body]` | Header strip, `reviews: plan=<verdict> code=<verdict>`, `loops: plan <loop>; code <loop>` (`none` or `[complete, ]round <j> of <ceiling> in loop <s>[, at the ceiling\|, past the ceiling]`), `grant:` (Grant check), `authority:` (Ultra-yolo runs), `child #<c> · <status> · <title>` per child, then advice. `--body` sends only body to stdout and metadata to stderr |
| `export <n>` | Absolute path to `plan-<n>.md` in scratch |
| `edit <n> --file <path>` | Header strip, `changed: <k> line(s)`, `-old`/`+new` lines, then advice |
| `status <n> <status> [--reason <text>]` | `plan #<n> status: <old> -> <new>` |
| `step <n> <id> <status>` | `plan #<n> step <id>: <old> -> <new>` |
| `list [--status <s>] [--stale <days>]` | `<status>\t#<n>\t<title>` per plan. `--stale` reads open plans only and writes nothing; lists plans idle `<days>+` or with unknown activity, adding tab-separated `idle <d>d` (newest trusted comment of sole assignee) / `idle unknown (<failure>)` / `idle none (no trusted comment)`; `blocked <d>d` (newest `plan:blocked` label event) / `blocked unknown (<why>)` / `not blocked`; `reason <kind>: <what>; waits on <who>` / `reason legacy: <text>` (with `(<note>)` if malformed) / `reason absent` (`Blocked:` line); `review <YYYY-MM-DD>` / `review none`; `assignee <logins>` / `assignee none`; `owner <name>` (`Owner:` in Open questions) / `owner none` (each `unreadable` if body fails parse); `body edit <date> not counted` / `body edit none`. One `advice:` line per row follows |
| `stats [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--issue <n>]...` | Read only. `window:`, `coverage:`, `untrusted #<n>: <failure>: <message>` per untrusted plan, `cohort <kind> <version> <round-1 mode> <repo>: ...`, then `loop #<n> <kind>: <outcome>; ...; segments <k> + <k>...` per loop starting in window. `--issue` adds `round #<n> <kind> <k> <mode>: ...` with signals |
| `archive <n> --pr <pr>` | `plan #<n> finished (closed by <pr-url>)` (Archive) |
| `archive <n>` | Parent only: `plan #<n> finished (<f> of <k> children finished)` (Archive) |
| `retire <n> --reason <t>` | `plan #<n> retired`; closes as not planned |
| `reopen <n> --pr <pr>` | Contract v3/v4 only: `plan #<n> reopened: <status>` |
| `follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase code --round <k> --title <t> --body-file <f> --reviewed-blob - --locked [--reuse-only] [--confirmed-at <t>]` | Created URL, `reused: <url>`, or `resolved: <url> by receipt <id>` (Follow-up issues) |
| `follow-ups` | Read only. Per follow-up: `<url>\t<state>\tfrom #<n> <phase> round <k>\t` and `in #<m> names` / `in #<m> closes` per trusted open plan, or `no link found in the scanned scope`. Then `gap: <why>` per gap, or `gaps: none` |
| `dispositions <n> --export <file> --head <sha> --export-blob <oid> --round <K> --list` or `... --results <file>` | Rows to run, or per-row/ID result; exit 0 only when no ID is open (Disposition gate) |
| `land-check <n> --pr <pr> --run <id> --attempt <k> --head <sha> --base <sha> --workflow <path> --checklist <file> --grant <id>:<sha256> --export <file> --export-blob <oid> [--parent-grant <id>:<sha256>] [--round <k> --results <file>]` | `gate <i> <name>: ok ...` per gate, then `land-check: all gates hold; ...` (Merge without the question in `skill://ultra-yolo/references/runs.md`) |
| `land-confirm --pr <pr> --merge <sha> --base <sha> --head <sha>` | `check <i> <name>: ok` per check, then `land-confirm: the landing holds (<path> path)` (Merge without the question in `skill://ultra-yolo/references/runs.md`) |
| `review-inputs <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> [--head <sha> --base <sha> [--prev <sha>] --instructions <folder>]` | Inputs folder, paths, and delta facts (review loop, Code-review rounds) |
| `round-comment <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> --inputs <folder> --block <file>... [--response <file>] [--instructions <folder>]` | `round-comment: posted ... comment <id>` (exit 0), `round-comment: refused: <reason>` (exit 1, nothing posted), or `round-comment: unknown: ...` (exit 3: reconcile with the issue comments before any retry) |
| `record <n> --repo <host>/<owner>/<repo> --phase <plan\|code> --round <k> [--file <record>] [--print]` | Gated-plan pass record comment (Disposition gate): `record: posted ...` (exit 0), `record: refused: <reason>` (exit 1, nothing posted), or `record: unknown: ...` (exit 3: reconcile with the issue comments before any retry) |
| `base-blob <commit> <path>` | Blob ID of regular file at `<path>` in `<commit>` (following in-tree symlinks); exit 1 if absent, exit 2 on failure |
| `checkout-state <checkout>` | One line per tracked/untracked path: blob ID, link target, submodule head, `special`, or `missing` (ignored omitted) |

Render a body only when the user names the plan and asks to see it. After a
write, report the header strip and changed lines, not the full body.

Scratch lives at `git rev-parse --git-path docks-review`. An export's `.origin`
sidecar detects stale exports and grants no permission; re-export after remote
changes. Keep scratch and machine paths out of durable records.

## Normalization, advice, and refusals

Writes normalize the record: missing or unknown Mode becomes `plan-only`.
Escape a literal pipe inside a table cell as `\|`.

Advice prints `advice: <text>` on stdout and exits 0. Resolve each exposed
decision; advice is not approval. GitHub refuses issue or PR bodies above
65,536 characters.

A refusal exits 1 with one stderr line naming cause and recovery; follow it. A
failed GitHub call also exits 1 with `gh <command> <subcommand> failed: ...` or
`gh api graphql returned errors: ...`. After a transient failure (such as
`GraphQL: Something went wrong while executing your query`) of any command
except `follow-up` (Follow-up issues item 2):

1. Run `show <n>` to check whether the change landed on the issue.
2. If not, rerun the same command once (`edit` reuses the same file).
3. If it landed, do not rerun; run `export <n>` before the next body edit.
4. If the second run fails, stop the phase and report the message.
