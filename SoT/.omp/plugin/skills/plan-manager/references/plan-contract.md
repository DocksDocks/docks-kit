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

A text that names "the contract's <section>" or "(<section>)" means the
section of that name in the file that this table gives.

## Record and mode

A plan is a GitHub issue that records a goal, research, ordered work, and
evidence. Reviews live in comments. Do not track plan bodies in repository
files. Do not open or inventory `docs/plans/finished/`.

Choose the path before any other work:

| Path | Use it when |
|---|---|
| Direct implementation | One clear, reversible, low-risk local change has one bounded acceptance path. It creates no plan issue, reviewer, or automatic commit, and it needs no Mode. |
| Change | One pull request without a risk signal of `change.md` (the `plan-manager` skill), which owns this path. It creates no plan issue and needs no Mode. |
| Plan | The work shows a risk signal of `change.md`, or it needs explicit planning. |

Work that needs more than one landing pull request uses one parent plan and one
child plan per pull request. Independent areas (practices Split by area,
`practices.md`) land in separate pull requests, unless a plan-review round
records that practice's split proposal for areas that cannot split.
`new --parent <n>` creates each child as a sub-issue of parent `<n>`, at most
100 per parent. The parent is an index: it holds the Goal, the shared Research
and decisions, and one Steps row per child, with Files `-`, Effect `local`, and
Done when `child #<c> finished`. The Task of a row names the Goal outcomes that
its child owns. Its Acceptance holds one row: `docks-kit plan archive <n>`
prints `plan #<n> finished`. Each child proves its own outcomes in its own
plan and lands on a tested merge with the default branch of that time (Checks
and merge), so the parent runs no check of its own. A plan is a parent only
when every Steps row has Files `-` and Done when `child #<c> finished`, it has
children, every `<c>` is one of its sub-issues, and each child is named once.
Any other plan with children archives with `--pr`. The parent gets plan review
of its decisions and its split, with the repairs and the rounds of every plan
review, but no linked branch and no code
review. Each child is a full plan with its own review, linked branch, and
`Closes #<c>` landing pull request.

A child that owns every requirement of an issue of the parent's inventory names
that issue in a closing reference of its Goal and states its gate in one short
Acceptance row (Disposition gate). A child that contributes only some findings
of an external issue names it without a closing keyword. Only the landing plan
that owns and proves every requirement of an issue closes it.

Start the first child only after the parent's plan pass, and move the parent to
ongoing then. Set each parent row `in-flight` when its child starts, `done` when
the child is finished, and `skipped`, with the reason in the record, when the
child is retired or a duplicate. Before a row becomes `skipped`, give each Goal
outcome that it owns to a new child or to a child that has not finished, whose
plan then takes the outcome into its Goal, or remove the outcome from the Goal:
the archive of a parent needs only one finished child. A row that is `done`
takes no outcome. Archive the parent only when the Task of a `done` row owns
each Goal outcome. Before the
first parent write of a run on any child path, run the filing check of Follow-up
issues on the parent. When it stops, stop.

Settle Mode with the user before implementation. `plan-and-implement` authorizes
the full lifecycle. `plan-only` stops after plan review. A defaulted Mode never
authorizes implementation. The settled Mode also covers routine issue
publication and landing work, which stay outside the Steps table.

Solve the root cause, move every caller to the new path, and remove obsolete
paths. Use a temporary workaround only with user approval.

The body starts with `<!-- plan-contract: v5 -->` and a blank line, with no
frontmatter, then these seven second-level sections in this order:

| Section | Agent content |
|---|---|
| Goal | Outcome, scope, and `Mode: plan-and-implement` or `Mode: plan-only` |
| Research | Repository facts, official sources, and decisions that support the work |
| Steps | Ordered work with dependencies, effects, state, and completion evidence |
| Acceptance | Commands and expected observable results for the goal; for a parent, the one archive row |
| Do not touch | Explicit exclusions |
| Open questions | Unresolved decisions; put `Blocked: <reason>` first when blocked |
| Verification Results | Commands run, results, and relevant limitations |

Research records the version of each external program that a Step or an
Acceptance command runs, with its source: the `--version` output with the date,
or a repository pin, such as a lockfile or a CI workflow.

Research holds one line
`Threat model: <trusted inputs>; <untrusted inputs that a step reads>`. The
trusted inputs are the comments of the sole assignee and the run's own
checkout. Name each other input as untrusted, such as a comment of another
author, a fork pull request, a registry response, or a release asset, or write
`none`. Reviewers apply these rules in order:

1. A refusal that the plan, this contract, or the code lists and that claims to
   catch an input keeps the normal rating of a finding that it misses.
2. A finding that needs deliberate tampering with a trusted input, such as a
   checkout prepared on purpose, is out of scope. Report no finding.
3. A finding on any other input, also one whose source the plan does not
   establish, keeps its normal rating.

The helper inserts missing sections and normalizes the spelling of headings and
table headers; spend no review effort on it.

## Steps, acceptance, and effects

Use these table headers:

```markdown
| # | Id | Task | Files | Depends | Effect | Status | Done when |
|---|---|---|---|---|---|---|---|
| ID | Command | Expected |
|---|---|---|
```

Each Steps row is one bounded task. `#` is its display number and `Id` its
durable command identifier. `Files` is its scope: comma-separated
repository-relative paths, optionally in backticks. `Depends` is `-` or
comma-separated display numbers or ids. Two steps that list the same path need
a Depends chain, or one of them owns the shared edit. `Done when` names
observable completion, not activity.

Acceptance rows name a command and its expected result, and cover the goal, not
only single steps. Add one row for each check that the repository instructions
require for the paths in Files. Use repository-relative paths and portable
commands.

A test row runs selected tests to prove a named outcome; it is written and
passes as practices Test rows (`practices.md`) says. A text row proves a changed
text by phrases, as practices Text rows says.

When a Files cell changes the code or configuration of a surface that a user or
a program drives, such as a CLI command, a hook, a service, or a UI, at least
one Acceptance row drives that surface end to end as its user does and names
the observable result. A test file that starts the real surface and checks its
output counts; a unit test of internal functions does not. A change to prose, a
skill text, or a reviewer prompt alone has no driven surface.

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

Every non-local step requires an in-session `ask` immediately before it runs. A
yolo run uses the effect table in Yolo runs instead. A persisted Effect records
intent, not permission. If `ask` is unavailable, block the step, run Work
preservation, then block the plan with a reason. An unknown token produces
advice and authorizes no effect. Finish dependencies before you start dependent
work.

A non-production target is one that repository configuration or documentation
names with a non-production name of the
`remote-cleanup` rule
(`rule://remote-cleanup`). Every other target is production.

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
shows `plan:ongoing`. Before that, any open status can move to any open status;
after it, only ongoing and blocked. Blocked requires a single-line reason at the
start of Open questions; leaving blocked removes it. `planned` and `ongoing`
require a Research section that is not empty and not `_Not researched yet._`.

`step` needs an ongoing plan; its done and skipped steps are immutable. A
finished plan permits only done or skipped targets. Use `step`, not `edit`, to
change step state.

After work starts, `edit` freezes each existing step's Id, display number,
Depends, Effect, Status, and presence. New rows are planned and follow all
existing rows.

Scope also freezes when work starts: put new work into a new child plan
(`new --parent <n>`). On a started plan, an `edit` that adds a Steps row, adds a
Files path, or changes a Task or Done when cell prints
`advice: check for new scope; move new work into a child plan (new --parent <n>)`.
A fix under Repairs, or a step for a new decision (Repairs item 4), is a repair:
make it, and state in its `Repaired` line why it is a repair. On the advice
`split into child plans: <reason>`, move the work that has not started into
child plans, and set each moved step `skipped` with its child number in the
record.

A write refuses with `plan #<n> is owned by <login>`, adding no assignee, when
its read shows another assignee. A write on an unassigned plan claims it for
the acting login. Read the issue again before each write.

Do not start a session on a plan that another session works on; no check stops
two sessions of one login.

## Phases and review comments

Run this review loop for plan review and for code review:

1. Build each round's inputs with `docks-kit plan review-inputs`. For plan
   review, it writes the issue body as `export.md` and keeps it as a Git blob
   under the local ref `refs/docks-review/plan-<n>-<phase>-round-<k>` (`<phase>`
   is `plan`). The blob ID `<oid>` is the only identity of the reviewed export.
   For code review, it writes the diffs of Code-review rounds from the commits
   that you give. Give the reviewers these files.
2. Post the round's blocks unchanged in one issue comment with
   `docks-kit plan round-comment`. It runs the comment check, checks the inputs
   and that the issue body still equals the dispatched export, and posts
   nothing when a check fails. On `the inputs changed`, run the round again
   under the same number. Send a refused block back to its reviewer or correct
   it, and correct a refused response. For plan review, it adds
   `Reviewed export: plan-review round <k> blob <oid>` after the blocks and a
   blank line. From round 2, pass the manager response to round k-1 with
   `--response <file>`, unless your trusted response to round k-1 is already
   its own comment after that round. Never store a review in the body.
3. Run `show <n>`. A plan pass ends the loop only when it completes (Plan pass),
   and a code pass only when it lands (Code pass), the record comment of a
   gated plan included. Otherwise continue with item 4.
4. In plan review, when a plan that is not a parent holds more than one
   independent area, apply the practices Split by area first: split from round 3
   when it allows, otherwise record its split proposal in the manager response
   to round k. Reproduce each finding that stays. Fix confirmed defects as
   Repairs says, and reject the others with evidence. In plan review, apply each
   graded note with its repair, or reject it in `Rejected`; a note adds no
   round. Write the manager response to round k, then start the next round.
5. When a finding returns after a repair, research its defect class again, pick
   a different approach, and record it under `Redesigned`. After two different
   approaches, follow the practices Redesign order. A review loop starts at
   round 1, or at the first round of its phase after a trusted `Plan pass:` or
   `Landing:` record; round numbers go on. Its ceiling is 8 plan or 6 code
   rounds, plus 4 once per loop: the extension. A loop stalls when the same
   finding returns after two different approaches, when its repairs changed one
   decision or step 3 times, when the last round of the ceiling ends without a
   pass that ends the loop (item 3), or when dispatch fails twice without a
   relevant change. Ask the user only on a stall, or for a fix that needs a
   tradeoff that the user owns: accepting a known limit, changing the Goal or
   the scope, or a non-local effect. Under a grant, follow the answered and kept
   lists of Delegated decisions; an ultra-yolo run follows Stalls
   (`skill://ultra-yolo/references/runs.md`). On a stall, also under a grant,
   ask: `Narrow the scope`, `Split the plan`,
   `Accept a known limit`, `Continue 4 rounds` (with the extension unused), or
   `Leave plan blocked`. `Continue 4 rounds`, and at the ceiling each answer
   but `Leave plan blocked`, uses the extension; at the ceiling with it used,
   ask nothing and block. Apply the answer, then post the pending response,
   with the line `Ceiling: extended by 4` only when the answer uses the
   extension; without an answer, post it without that line and block with the
   stall reason. `Accept a known limit` adds the Open questions line
   `Accepted limit: <accepted behavior>; scope: <files, step, or decision>; finding: <round and locator>; answer: <YYYY-MM-DD>`;
   the finding keeps its rating, and no `Security` or confirmed `HIGH` or
   `CRITICAL` code finding is accepted. Dispatch only when the
   `loops:` line of `show <n>` reads `none`, `complete`, or an open loop
   without a ceiling mark; otherwise block.

The manager response to round k starts with the exact line
`#### Manager response to round <k>` and holds these lists:

- `Repaired`: per fixed finding, its round and locator, then the commit or plan
  line that fixes it, and under it each class instance fixed (Repairs). For a
  code finding, in every repair round, the line names the rating and kind that
  the manager reproduced (Code pass item 2) for each repaired locator and class
  instance; a shared rating counts only when applied to each locator explicitly.
  The line ends with its `check:` part (Repairs item 5).
- `Rejected`: per rejected finding, its round and locator, then the evidence.
- `Transferred`: when a split moves a finding to a sibling (practices Split by
  area), one line `Transferred: <finding> to #<sibling>` per finding and
  sibling, naming the original round and only the locators that move there.
  Each locator has one owner: the sibling whose line lists it, or this plan. A
  transfer closes no finding: the sibling reproduces it, then
  repairs or rejects it before its work starts. The plan's next round reviews
  the whole export, not a `delta`.
- `Redesigned`: per returned finding (item 5), the new approach, the rejected
  approaches with reasons, and the evidence. The finding gets a `Repaired` line
  for the part that a change fixed and a `Rejected` line for the part that the
  redesign rejects; one rejected whole gets no `Repaired` line. After a
  finding with both lines, the next plan or code round is not a `delta` round.
- `Models`: per dispatch,
  `Reviewer model: <provider/model>, <agent>, lens <lens>` and `Effort: <level>`
  from its runtime record (in omp, the task result `model` field,
  `provider/model:effort`); `<lens>` is the panel lens or the round mode (`full`
  or `delta`). Then `Intended route: <value>` from the agent model settings (in
  omp, `task.agentModelOverrides` and `modelRoles`), and `Fallback: none` when
  the runtime record equals it, else `Fallback: <intended> to <observed>`. Once
  per response, `Manager model: <provider/model>`, as your runtime reports it.
  Write `unknown` for a value that no runtime record shows. Never take a model
  from the reviewer block or from configuration alone.

The response holds no bracketed severity, and no line starts with `critical`,
`high`, `severity`, `plan review`, or `code review`. When a run stops between
rounds, first post the pending response as its own comment: at a block, and
before a question, except as item 5 orders it at a stall. When a loop ends on a
pass, post the response to that round as its own comment right after it: the
pass response. It holds the rating of each open finding (Follow-up issues).

Comment check: the helper counts a record only when its author is the sole
assignee. Right before each issue comment that the run posts with `gh`, read
every assigned actor, users and bots:

```bash
gh api graphql -f query='query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){assignedActors(first:100){nodes{... on Actor{login}}}}}}' \
  -f owner=<owner> -f name=<repo> -F n=<n> --jq '[.data.repository.issue.assignedActors.nodes[].login]'
```

Post only when the list holds exactly the login of `gh api user --jq .login`.
Otherwise, or when the read fails, write nothing to the issue, run Work
preservation when implementation changed files, and stop as the refusal
`plan #<n> is owned by <login>` does.

Reviewers never fetch the issue. Before you dispatch round k+1, write from the
response to round k, with `<phase>` `plan-review` or `code-review`, and give
each file to a delta reviewer:

- `Rejected` as `<phase>-<n>-round-<k>-rejected.md`, first line
  `Rejected review findings, round <k>`.
- `Repaired` and `Redesigned` as `<phase>-<n>-round-<k>-repairs.md`, first line
  `Repaired review findings, round <k>`.

Skip a file whose lists are empty. A plan re-review after a repair can use the
`delta` mode of the `plan-reviewer` skill's `references/delta.md`, with the
inputs that it names; otherwise each plan round reviews the whole export. Every
round runs at the configured effort.

After `plan=pass`, only an edit that changes the goal or the scope needs a
plan-review round (`delta` when offered, with a plan diff from the passed
export), before the first code that depends on it, or before the next
code-review round if sooner:

- An edit to Goal or Do not touch, except one that only adds the delegation
  line (Yolo runs) that a yolo invocation decides, sets the Mode line in a Goal
  that holds one yolo or ultra-yolo delegation line, or removes the line of a
  child after a newer parent event (Authority events).
- A removed, reordered, or renamed step, changed text around the Steps table,
  an added step whose Effect is not `local`, and a changed step, unless its
  Effect stays `local` or the edit only adds a Files path.
- A change to the finding inventory or the Dispositions list.
- In a parent, also an edit to Acceptance or to a Steps row, except added
  `local` child rows.
- In a plan with a finding list or a closing reference in its Goal, also each
  other edit to Steps or Acceptance, except an appended `local` step, and,
  before the landing pull request, a changed Research fact that a later step
  relies on.

Each other edit, and each Status change, needs no round; code rounds check it in
the plan diff (Code-review rounds).

Landing currency check: before the landing pull request, and before every
adoption or recovery path that completes code review, compare the live body
with the kept plan copy whose blob the `Reviewed head:` line of the last posted
code round names (Code-review rounds). Run a fresh `full` or `panel` round when
that line names no plan copy, no kept copy has that blob, or the two differ
outside Verification Results, Open questions, and the Status cells of Steps.
Run the check before any completion record is restored or posted and before an
existing `Landing:` line counts. On a merge path, run it after that path's other
checks; only the gates that read the pull request and CI, and then the final
grant read, follow it.

Do not invent approval.

`round-comment` checks the review grammar of each block and response before it
posts, and `show <n>` derives each verdict. A review block starts with a line
that names `plan review` or `code review` and holds one verdict line,
`plan-review: <word>` or `code-review: <word>`. A panel round holds one block
per lens. An archive record (Archive) is no review record. The helper reads only
above the response heading.

| Verdict input | Plan result | Code result |
|---|---|---|
| `pass`, `ok`, `approved` | `pass` | `pass` |
| `repair`, `changes`, `fixes-required` | `repair` | `fixes-required` |
| `blocked` | `blocked` | `blocked` |

A verdict word outside the table reads as `blocked`. The most severe block wins:
`blocked`, then `repair` or `fixes-required`, then `pass`. A code pass derives
as fixes-required when any line contains `[critical]` or `[high]`, or starts
with `critical:`, `high:`, `severity: critical`, or `severity: high`, in any
case; a bare severity word in prose does not count. Per kind, the latest trusted
record wins by `createdAt`, then API order. Without one, the verdict is none;
the body is never read.

A plan pass derives as `repair` unless every finding record above the response,
fenced lines too, is `[LOW]` with a kind other than `security_risk` and, when a
record exists, the comment's first line names round 3 or later
(`Plan review round <k>`). A finding record is a line that starts, through
emphasis, code marks, and quote and list markers, with `[`, `goal_fit`,
`research_gap`, `security_risk`, `critical:`, `high:`, `medium:`, `low:`, or
`severity:`, in any case; one without `[CRITICAL]`, `[HIGH]`, `[MEDIUM]`, or
`[LOW]` and then a whole-token kind reads as `repair`. A `Note:` line is no
record.

### Repairs

Complete each repair before you commit a code repair or publish a plan repair.

1. For each finding that names a defect class (`class:`), find every instance
   of the class: in the candidate for a code finding, and in the plan export
   and each cited source for a plan finding. Repair all instances together, in
   one commit for code.
2. Record the repairs of round k in the `Repaired` list of the manager response
   to round k.
3. Before round k+1, give each finding of round k, and each locator that a split
   moves, its `Repaired`, `Rejected`, or `Transferred` line. Repair or reject
   each one that has none. The open findings of a code pass that lands or a plan
   pass that completes need no repair and no rejection, nor does a finding
   that Code pass item 5 leaves open.
4. A code repair that adds no decision edits only paths that a Files cell lists,
   and no plan section except Verification Results. It adds no step, no Research
   text, and no plan-review round; a reworded exact change that Research quotes,
   with no rule change, leaves Research as it is. Record its commit in its
   `Repaired` line, or, for a self-review fix before round 1, in the
   `Self-review` comment (practices Self-review in code review). In Verification
   Results, record each check result that it changes and, when the Checklist
   needs evidence for a new reviewed head, the renewed result, also an unchanged
   one. A repair that needs a path that no Files cell lists is a plan repair:
   add the path to the Files cell of its step, an edit that needs no round
   (Phases and review comments). A plan repair follows practices Plan repairs,
   keeps items 1 and 2, and cites the plan line. A decision changes a Goal outcome, a
   requirement that Research lists, the Task or Done when of a step, an
   Acceptance row, or Do not touch. For a new decision, add a step that carries
   it out, or extend the Task and Done when of a step that is not done. A
   decision that changes done work gets a new step.
5. When a tool can decide the defect class of a code finding, such as a lint
   rule, a type, a test, or a golden, add that check in the repair. Run it on
   the code before the fix and see it fail. End the `Repaired` line with
   `check: <the check>`, or with `check: none - <reason>` when no tool can
   decide the class.

The `plan-manager` skill (phase 6) adds the test rules of a code repair.

### Code-review rounds

Set the reviewed head and base before you collect check results. Run the
repository's precommit checks as usual. Reuse a precommit result only for the
same tree, when the check reads neither the index nor the commit and has no
changed inputs. Before round 1, run the Acceptance rows. Before each later
round, run lint, the non-writing format check, types, the affected tests, and
the affected Acceptance rows. When the reviewed head changes, rerun the required
checks; when only the base changes, rerun the base-dependent checks. Record
the results, and the commits that they cover, in Verification Results.
Dispatch no reviewer while a required check fails. Remove the check artifacts
that you created in the checkout before the round.

Before each round, commit the candidate on the linked branch: that commit is
the round's reviewed head. Build every input from the recorded commits, never
from the working tree. Right before the dispatch, with `HEAD` at that commit,
`git status --porcelain --untracked-files=all` and
`git ls-files --others --exclude-standard` must both exit 0 and print nothing;
`review-inputs` and `round-comment` refuse such a file too. `round-comment`
writes the footer
`Reviewed head: <sha> base tip <sha> plan copy <oid>`: the full SHAs of the
head and of the base tip of the inputs, and the blob ID of the plan copy.

First count the candidates in the whole round comment: a candidate is a line
`Reviewed head: <h> base tip <t>`, optionally followed by ` plan copy <p>`,
each value 40 or 64 lowercase hexadecimal characters, as a standalone
paragraph outside any fence, quote, or other container. A trusted round comment
establishes its reviewed head only when it holds exactly one candidate and that
candidate is the footer: after the last reviewer block, followed only by blank
lines up to the end of the comment or the heading
`#### Manager response to round <j>`. A record without `plan copy` names no
plan copy. Any other comment has no record, and the next round is a fresh
round.

Name one mode in each dispatch. Every mode also gets the base-instructions
folder, the plan export, the issue number, and the round number.

| Mode | Reviewers | Input |
|---|---|---|
| `full` | One `code-reviewer` that covers every lens | The full diff |
| `panel` | Three `code-reviewer` dispatches in one message, one per lens: `correctness`, `spec-and-tests`, `text-and-safety` | The full diff and a focus diff for the lens |
| `delta` | One `code-reviewer` | The delta diff, the previous round's comment file, and the rejection comment file and the repair record file of that round if they exist |
| Each mode, after edits that need no round | As its mode | The inputs of its mode and the plan diff (below) |

The full diff runs from the merge base with the default branch to the
reviewed head; the delta diff, from the previous round's reviewed head. When
edits that need no round (Phases and review comments) changed the plan after
its last plan pass, each round until the next plan pass also gets the plan
diff `plan.diff` from `review-inputs`: the patch from the pass's
`Reviewed export:` blob to the round's plan copy, with a `plan diff sections:`
line. State in each dispatch whether the plan diff is required; a required
plan diff that a reviewer cannot read blocks the round. The `spec-and-tests`
lens, or the one reviewer of a `full` or `delta` round, reports as a `Spec`
finding each edit in it that needed a plan-review round or that weakens the
work or the proof of a Goal outcome.

A focus diff holds the changed paths in the scope of its lens:

| Changed path | Focus diff |
|---|---|
| Test path: under a `test`, `tests`, `spec`, `__tests__`, or `fixtures` folder, or with `.test.` or `.spec.` in its name | `spec-and-tests` |
| Prose path: `.md`, `.txt`, or `.rst` | `text-and-safety` |
| Configuration path: `.json`, `.yml`, `.yaml`, or `.toml` | `correctness` and `spec-and-tests` |
| Every other path | `correctness` |

A path that matches more than one row goes into each of their focus diffs. A
lens with no changed path in its scope gets the full diff as its focus diff.

Round 1 is a `panel` round at any diff size, or a `full` round in a runtime
that cannot run three reviewers at once. The size of a diff is its added plus
removed lines (`git diff --numstat`). Start every panel dispatch with the same
shared text, and put the lens line last.

Before the repairs of a panel round, treat findings of different lens blocks
with overlapping file and line ranges as candidate duplicates. Merge two
reports only when the reproduction shows the same failure and the same fix.
The merged finding takes the highest severity and gets one `Repaired` or
`Rejected` line, or both (`Redesigned`). Its lines name each merged locator
that they cover (round, lens, and line), and every merged locator stays on at
least one line. Separate defects at one location keep their own evidence and
lines. Do not change the posted lens blocks.

A later round k is a `delta` round only when all of these hold:

- Round k-1 completed: every reviewer of that round returned a block with a
  verdict line for the round's reviewed head, and no block returned `blocked`.
- The trusted round comment of round k-1 establishes its reviewed head, and
  its base tip is the base tip of round k.
- Every change since that head repairs a finding of round k-1.
- No finding of round k-1 has both a `Repaired` and a `Rejected` line.
- The delta diff is at most half the size of the full diff.

Otherwise round k is a `panel` round when the full diff changes 50 or more
lines and the runtime can run three reviewers at the same time, and a `full`
round otherwise. A merge of the default branch into the linked branch always
gets a `panel` or a `full` round.

Before you post a round, dispatch again each reviewer that failed or returned
no block with a verdict line. When a code reviewer returns `blocked` for
unread hunks of its mode's diff (the `code-reviewer` skill, Round modes),
dispatch it again with the same inputs and the unread paths that its block
names, and count the block as a failed dispatch. A second such block from that
reviewer on the same reviewed head is the second failed dispatch without a
relevant change (review loop item 5). For a `blocked` verdict on another
input, resolve that input before you request a verdict (plan-manager phase
6).

### Plan pass

Apply this rule to every plan-review pass, with or without a grant. An open
finding is a finding of the pass that the manager does not reject with evidence.
The helper reads a pass with a `[blocking]` finding line as `repair`. Item 1
applies only when, right before the pass response, the review evidence of the
round is verified and current (below). Otherwise post no pass response and run a
fresh round on the current export.

1. A pass with no open finding completes. Its notes count toward no verdict. A
   graded note names its finding kind after `Note:`. An observation that a
   delta round leaves outside its scope names none; leave it.
2. Before a pass completes, check each graded note with the Grade table of the
   `plan-reviewer` skill. A note that the table grades `blocking` is an open
   finding: record its grade and evidence in the manager response to that
   round.
3. No pass completes under this item.
4. Every other pass does not complete; follow review loop item 4.

Apply the graded notes of a pass that completes without a plan-review round.
Put a note that changes no reviewed work into the code or into Verification
Results. A note whose fix edits Goal, Research, Steps, Acceptance, or Do not
touch follows the rules for edits after a pass (Phases and review comments).

The pass response of a pass that completes holds the line
`Plan pass: item <i>, round <k>` of the completing item and round. The review
evidence of round `<k>` is verified and current when the trusted round comment
of round `<k>` holds
`Reviewed export: plan-review round <k> blob <oid>`,
`git --no-replace-objects cat-file -t <oid>` prints `blob`, and a fresh export
is the same bytes or differs only by edits that need no round (Phases and
review comments). Until the pass response of round `<k>` is posted, also on a
recovery, apply to every plan the list of a plan with a finding list.

The fresh export is the same bytes when
`git --no-replace-objects hash-object --no-filters <fresh file>` prints
`<oid>`. Only when the IDs differ, run
`git hash-object --no-filters -w <fresh file>`, which prints `<fresh oid>`,
and then, from the repository root,
`git --no-replace-objects -c diff.relative=false diff --no-relative --no-ext-diff --no-textconv --exit-code <oid> <fresh oid>`.
It must exit 1 with a complete patch between the two blobs; take the edits
from that patch. Any other exit, an empty patch, or an incomplete comparison
is invalid evidence. A kept file, a sidecar, or a local copy is no proof of
the reviewed bytes.

Plan review is done, also on an adoption or a recovery, only when `show <n>`
reports `plan=pass`, round `<k>` is the latest trusted plan review, its review
evidence is verified and current, the trusted pass response to round `<k>`
holds its `Plan pass:` line, and, for a gated plan (Disposition gate), its
record comment follows that response.

On an adoption or a recovery, run the filing check of Follow-up issues; when it
stops, stop. When it passes:

- When only the record comment of a gated plan is missing, post it with
  `record`, with no new response; after a pending filing, only as Follow-up
  issues item 3 says.
- When a current `plan=pass` has verified and current evidence but no pass
  response, resume round `<k>`: apply Plan pass to it.
- A `repair` or `blocked` verdict keeps its route (review loop item 4).
- When the evidence is missing, invalid, or stale (no `Reviewed export:` line,
  no stored blob, or another body), or a new grant needs a plan-review round
  (Ultra-yolo runs), run a fresh plan-review round on the current export.

### Code pass

Apply this rule to every code-review pass, with or without a grant. Open
findings are as in Plan pass.

1. A pass with no open finding lands.
2. Before a pass lands with open findings, reproduce each open finding on the
   current head, before item 4, 5, or 6 decides the route. Rate its reach and
   impact with the Severity and verdict rubric of the `code-reviewer` skill,
   also for an `Unreached:` or `Hypothesis:` finding. Search again for callers,
   fixtures, and documented inputs that reach the fault. A `Hypothesis:` finding
   stays at most `MEDIUM` unless a caller, a test, a fixture, a CI log, or a
   Verification Results line shows its inferred step. Record each rating and its
   evidence in the manager response to that round.
3. A pass with an open `Security` finding does not land in any run. A
   `Security` finding never goes to a
   follow-up issue, also in a private repository. Fix it and review again
   (review loop item 5), or, when a write would make it public, stop before
   any write and report.
4. In any round, a pass lands when it holds an open finding but no open
   `Security` finding and no `HIGH` or `CRITICAL` finding that item 2
   confirms, unless it enters item 5. Change no reviewed byte for its open
   findings. It files, or reuses, the one follow-up issue of the code phase
   (Follow-up issues). A pass with a confirmed finding on an edit that needed a
   plan-review round follows item 6 at any rating.
5. Once per code loop, a pass that item 3 or item 6 does not take, with a
   reproduced open finding that a code repair without a new decision fixes,
   also one that adds a Files path (Repairs item 4), is a repair round: it
   does not land and files no follow-up issue. Repair each such finding as
   Repairs says, and reject each one that does not reproduce. A confirmed
   finding whose fix needs a decision stays open: name it under `Open` in the
   manager response, with its round and locator. It is an open finding of
   each later pass of the loop, also when that round's block omits it,
   until item 2 shows that it no longer reproduces. The loop used its
   repair round when the manager response of an earlier pass of the loop has
   a `Repaired` line; a `Rejected` line does not count. A later pass with open
   findings goes to item 4 or item 6. A pass lands only as `show <n>` derives
   it: a posted `[HIGH]` or `[CRITICAL]` tag reads as `fixes-required`, also
   when the manager rejects it with evidence; then run a fresh round, a `delta` round with the rejection comment
   file only when Code-review rounds allows one.
6. Every other pass does not land: it holds an open `Security` finding or a
   confirmed `HIGH` or `CRITICAL` finding. Repair and reject as review loop
   item 4 says. For a confirmed finding
   that an edit needed a plan-review round, run that round before the pass
   lands or files; after it passes, run a fresh code-review round against the
   new plan pass, and do not apply Code pass to this pass again. The next
   round follows review loop item 5.

The pass response of a pass that lands holds the line
`Landing: Code pass item <i>, reviewed head <sha>` of the landing item and
the reviewed head of that round. Only items 1 and 4 land.

Code review is done, also on an adoption or a recovery, only when `show <n>`
reports `code=pass` and that round has:

- a trusted pass response with the `Landing:` line for the current reviewed
  head;
- a trusted round comment whose `Reviewed head:` line names that head and the
  current base tip, the default-branch tip of a new fetch;
- for `Landing: Code pass item 4`, a resolved filing (Follow-up issues);
- for a gated plan (Disposition gate), its record comment after that response
  and, for item 4 filed through a pending response, after the receipt.

On an adoption or a recovery, first run the landing currency check (Phases and
review comments), then the filing check of Follow-up issues; when it stops,
stop. When it passes:

- When only the record comment of a gated plan is missing, post it with
  `record` before the gate, with no new response and no filing; after a
  pending filing, only as Follow-up issues item 3 says.
- A raw `code=pass` without both lines continues the loop: apply Code pass to
  that round only when the landing currency check passes and that round
  reviewed the current head on the current base tip.
- When the latest plan pass is newer than the latest code round of the loop,
  run a fresh code round and apply Code pass to no older round.

Every code round after a plan pass newer than the previous code round is a
`full` or `panel` round, never a `delta`. Run a fresh round on the current
head (Code-review rounds) when the round comment has no `Reviewed head:`
record, when the head or the base tip changed after that round, also when an
update from the default branch left the head unchanged, or when the run cannot
establish which head the round reviewed. Without a previous reviewed head, the
fresh round keeps the next round number.

### Follow-up issues

Only a pass under Code pass item 4 files a follow-up issue, listing its open
findings; any other pass files nothing and holds no `Follow-up issue:` line.
Never search issues, read another issue's body, or edit, close, or retitle an
issue; only `follow-up` reads issues (Filing recovery).

The session that posted the passing review block files right after Code pass
decides; a later session that owns the plan uses Filing recovery.

1. Run the comment check. Post the pass response: exactly
   `#### Manager response to round <k>`, a blank line,
   `Landing: Code pass item 4, reviewed head <sha>`, a blank line,
   `Follow-up issue: pending`, the line `Filing lock: rocket`, a blank line,
   then the rating of each open finding, with no other pass or pending line.
   `<c>` is the number after `#issuecomment-` in its URL.
2. Write the issue body to `<file>`: the plan as `<owner>/<repo>#<n>`, and
   each open finding with its round, locator, and rating. In the plan
   repository, run
   `docks-kit plan follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase code --round <k> --title 'Follow-up review findings (#<n>, code pass round <k>)' --body-file <file> --reviewed-blob - --locked`,
   with the repository that Plan target verified, on the host of its issue
   URL, and `<k>` the round of the pass. Exit 0 prints a URL that this run
   created, `reused: <url>`, or `resolved: <url> by receipt <id>`. Exit 3: run
   it again once. On a confirmation, waiting, or permit text, follow Filing
   recovery; on any other exit 1, fix the named cause and run it again. Keep
   `--pending <c>` on each run.
3. Only the run that created the issue posts the receipt, then, for a gated
   plan, the record; so does, on `reused:`, the same session's one rerun after
   exit 3 for that `<c>`. After any other `reused:` or `resolved:`, and for any
   missing record after a pending filing, post only what is missing, and only
   when the user confirms in session that every earlier session stopped and that
   no other session works on it; else stop. Post the receipt in the next tool
   call after the comment check: `Follow-up issue: <url>`, then `For: <c>`; for
   a gated plan, then the record comment (Disposition gate).

A filing is resolved when its trusted pending response `<c>` has a later
trusted receipt with the second line `For: <c>` (decimal strings), or a pass
response holds `Follow-up issue: <url>`. An issue
URL is `https://<host>/<owner>/<repo>/issues/<n>` in canonical form (no user,
password, port, query, fragment, dot segment, or case change). A
`Follow-up issue:` line in a receipt, pass response, or record refuses unless
one space and an issue URL follow, with no U+2028 or U+2029. Between a pass
response and its record, a comment starting with `Follow-up issue:` is a
receipt candidate: after a pass that files nothing it refuses; else it is
exactly that line and `For: <c>`, with LF or CRLF breaks and at most one final
line ending.

After an item 4 response with a resolved filing, a later item 4 pass files no
issue and no receipt: its pass response holds, after the pass line and a blank
line, that filing's `Follow-up issue: <url>` and no pending line. List each
open finding that the issue lacks under Open findings in the run summary.

Filing check: each reader that names it, also Startup
(`skill://ultra-yolo/references/runs.md`), runs it before its first write.
Decide only from one paginated read on the host that Plan target verified:

```sh
gh api graphql --paginate --hostname <host> -f owner=<owner> -f repo=<repo> -F n=<n> -f query='query($owner:String!,$repo:String!,$n:Int!,$endCursor:String){repository(owner:$owner,name:$repo){issue(number:$n){url assignedActors(first:100){totalCount nodes{... on Actor{login}}}timelineItems(itemTypes:[ISSUE_COMMENT,COMMENT_DELETED_EVENT,ASSIGNED_EVENT,UNASSIGNED_EVENT],first:100,after:$endCursor){pageInfo{hasNextPage endCursor}nodes{__typename ... on IssueComment{fullDatabaseId author{login}createdAt lastEditedAt body}... on CommentDeletedEvent{createdAt}... on AssignedEvent{createdAt}... on UnassignedEvent{createdAt}}}}}}'
```

The comment ID is `fullDatabaseId`, not `databaseId`. Take verdicts,
responses, receipts, and their order only from comment bodies and times. Stop
with no post, edit, or issue, and report the plan, when:

- the read fails or misses its last page, or a page's issue `url` differs
  from `https://<host>/<owner>/<repo>/issues/<n>`;
- a page's `assignedActors` has a `totalCount` other than 1 or no login, or
  pages name different actors;
- an `AssignedEvent` or `UnassignedEvent` is not earlier than the first comment
  of any author that holds a review round heading;
- the timeline holds a `CommentDeletedEvent`, or a comment has a non-null
  `lastEditedAt`;
- historical condition: a passing round (as `show <n>` derives it from all its
  blocks) of the plan phase from round 3, or of the code phase, with a finding
  line has no trusted `#### Manager response to round <k>` in its own comment
  or after the next round's blocks; check every such round;
- a trusted `Landing: Code pass item 4` response has no bound receipt and no
  `Follow-up issue: <url>` line;
- a trusted comment with a `Follow-up issue: pending` line has no bound
  receipt.

Filing recovery: run every condition above first. For one well-formed pending
response without a receipt, its pending condition and, when it applies, its
`Landing: Code pass item 4` condition count as one recoverable condition; any
other failure stops. When only those fail, recover each such response, oldest
first, with no grant: write `<file>` from its ratings and run `follow-up` with
its `--phase`, `--round`, and `--locked`, and either the code title with
`--reviewed-blob -` or `Follow-up review findings (#<n>, plan pass round <k>)`
with the blob of that plan round's `Reviewed export:` line; complete as item 3
says and run the filing check again. `follow-up` creates at most one issue for
one pending response: it creates an issue only after a 201, the first `rocket`
reaction of the acting login on a response with the `Filing lock: rocket` line,
which old helpers refuse like `--locked`. Otherwise it reuses the one issue with
the marker line
`Pending response: https://<host>/<owner>/<repo>/issues/<n>#issuecomment-<c>`
(without the lock line, also the filing title), or refuses. On its confirmation
text, confirm in session that the earlier session stopped and that no other
session works on the plan, by asking the user; else stop and report; then run it
with `--confirmed-at now`, then with `--confirmed-at <t>` after the time that it
names. Its permit line comes at least 10 minutes after both that confirmation
and the attempt, right after an issue list with no match; only then the user, as
the acting login, files the issue by hand with the marker line, and the session
runs `follow-up` again; else stop. A permit line holds only for that run. GitHub
documents no deadline for listing an issue, so a small duplicate risk stays.

On a resolved filing, report its URL. Report a stop only in
the in-session final report.

## Helper commands and output

Run `docks-kit plan <command>`. Every run needs docks-kit 0.39.0 or later and
Git 2.45 or later. Before the first write of a run, run `docks-kit --version`
and `git --version` once for all plans. When either is older, stop and name the
tool to upgrade: docks-kit (`docks-kit update`) or Git. In the docks-kit
repository checkout, run every helper command and these checks through
`./docks-kit` for the whole run; elsewhere, run the installed `docks-kit`.

The header strip is `#<n> · <status> · <title> · <url>`.

| Command | Result on stdout |
|---|---|
| `new --title <t> --goal <g> [--mode <m>] [--label <name>]... [--parent <n>]` | `plan created: #<n> <url>`; with `--parent`, the plan becomes a sub-issue of `<n>`, an open plan that you own |
| `show <n> [--body]` | Header strip, `reviews: plan=<verdict> code=<verdict>`, `loops: plan <loop>; code <loop>` with `<loop>` `none` or `[complete, ]round <j> of <ceiling> in loop <s>[, at the ceiling\|, past the ceiling]`, the `grant:` line (Grant check), the `authority:` line (Ultra-yolo runs), one `child #<c> · <status> · <title>` line per child, then advice. With `--body`, only the body goes to stdout, and the metadata lines go to stderr |
| `export <n>` | Absolute path to `plan-<n>.md` in scratch |
| `edit <n> --file <path>` | Header strip, `changed: <k> line(s)`, `-old` and `+new` lines, then advice |
| `status <n> <status> [--reason <text>]` | `plan #<n> status: <old> -> <new>` |
| `step <n> <id> <status>` | `plan #<n> step <id>: <old> -> <new>` |
| `list [--status <s>] [--stale <days>]` | `<status>\t#<n>\t<title>` per plan. `--stale` reads open plans only and writes nothing; it lists a plan idle `<days>` or more, or with no known activity, and adds the tab-separated cells `idle <d>d` (newest trusted comment of the sole assignee), `idle unknown (<failure>)`, or `idle none (no trusted comment)`; `blocked <d>d` (newest `plan:blocked` label event), `blocked unknown (<why>)`, or `not blocked`; `reason <kind>: <what>; waits on <who>`, `reason legacy: <text>` with a `(<note>)` for a malformed structured line, or `reason absent` (the `Blocked:` line); `review <YYYY-MM-DD>` or `review none`; `assignee <logins>` or `assignee none`; `owner <name>` (an `Owner:` line of Open questions) or `owner none`, each of the three `unreadable` for a body that does not parse; `body edit <date> not counted` or `body edit none`. One `advice:` line per row follows |
| `stats [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--issue <n>]...` | Read only. `window:` and `coverage:` lines, `untrusted #<n>: <failure>: <message>` per plan that fails the timeline trust read, `cohort <kind> <version> <round-1 mode> <repo>: ...` per cohort, then `loop #<n> <kind>: <outcome>; ...; segments <k> + <k>...` per loop whose first round falls in the window. With `--issue`, `round #<n> <kind> <k> <mode>: ...` per round, with its signals |
| `archive <n> --pr <pr>` | `plan #<n> finished (closed by <pr-url>)` (Archive) |
| `archive <n>` | For a parent: `plan #<n> finished (<f> of <k> children finished)` (Archive) |
| `retire <n> --reason <t>` | `plan #<n> retired`; closes the plan as not planned |
| `reopen <n> --pr <pr>` | Contract v3 and v4 only: `plan #<n> reopened: <status>` |
| `follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase code --round <k> --title <t> --body-file <f> --reviewed-blob - --locked [--confirmed-at <t>]` | The created issue URL, `reused: <url>`, or `resolved: <url> by receipt <id>` (Follow-up issues) |
| `follow-ups` | Read only. Per follow-up issue: `<url>\t<state>\tfrom #<n> <phase> round <k>\t` and `in #<m> names` or `in #<m> closes` per trusted open plan, or `no link found in the scanned scope`. Then `gap: <why>` per gap, or `gaps: none` |
| `dispositions <n> --export <file> --head <sha> --export-blob <oid> --round <K> --list` or `... --results <file>` | The rows to run, or the result per row and ID; exit 0 only when no ID is open (Disposition gate) |
| `land-check <n> --pr <pr> --run <id> --attempt <k> --head <sha> --base <sha> --workflow <path> --checklist <file> --grant <id>:<sha256> --export <file> --export-blob <oid> [--parent-grant <id>:<sha256>] [--round <k> --results <file>]` | `gate <i> <name>: ok ...` per gate, then `land-check: all gates hold; ...` (Merge without the question in `skill://ultra-yolo/references/runs.md`) |
| `land-confirm --pr <pr> --merge <sha> --base <sha> --head <sha>` | `check <i> <name>: ok` per check, then `land-confirm: the landing holds (<path> path)` (Merge without the question in `skill://ultra-yolo/references/runs.md`) |
| `review-inputs <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> [--head <sha> --base <sha> [--prev <sha>] --instructions <folder>]` | The inputs folder of the round, its paths, and the delta facts (review loop, Code-review rounds) |
| `round-comment <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> --inputs <folder> --block <file>... [--response <file>] [--instructions <folder>]` | `round-comment: posted ... comment <id>` (exit 0), `round-comment: refused: <reason>` (exit 1, nothing posted), or `round-comment: unknown: ...` (exit 3: reconcile with the issue comments before any retry) |
| `record <n> --repo <host>/<owner>/<repo> --phase <plan\|code> --round <k> [--file <record>] [--print]` | The record comment of the pass of round `<k>` of a gated plan (Disposition gate): `record: posted ...` (exit 0), `record: refused: <reason>` (exit 1, nothing posted), or `record: unknown: ...` (exit 3: reconcile with the comments before any retry) |
| `base-blob <commit> <path>` | The blob ID of the regular file at `<path>` in `<commit>`, through symbolic links inside the tree; exit 1 when no such file exists, exit 2 on a failure |
| `checkout-state <checkout>` | One line per tracked or untracked path of `<checkout>` with its state on disk: blob ID, link target, submodule head, `special`, or `missing`. Ignored files are not listed |

Render a body only when the user names the plan and asks to see it. After a
write, report the header strip and changed lines, not the full body.

Scratch lives at `git rev-parse --git-path docks-review`. The `.origin` sidecar
of an export detects a stale export and grants no permission. Re-export after
remote changes. Keep scratch and machine paths out of durable records.

## Normalization, advice, and refusals

Writes normalize the record: a missing or unknown Mode becomes plan-only.
Write a literal pipe inside a table cell as `\|`.

Advice prints `advice: <text>` on stdout and exits 0. Resolve the decision
that each line exposes; advice is not approval. GitHub refuses an issue or
pull request body above 65,536 characters.

A refusal exits 1 with one stderr line that names the cause and any recovery.
Follow it. A failed GitHub call also exits 1, with a
`gh <command> <subcommand> failed: ...` or `gh api graphql returned errors: ...`
line. After a short-lived failure, such as
`GraphQL: Something went wrong while executing your query`, of any command
but `follow-up` (Follow-up issues item 2):

1. Run `show <n>` and check whether the change is on the issue.
2. If it is not, run the same command once more. For `edit`, use the same file.
3. If it is, do not run the command again. Run `export <n>` before the next
   body edit.
4. If the second run fails, stop the phase and report the message.
