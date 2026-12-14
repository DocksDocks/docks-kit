# Plan contract v5

Run the plan helper as `docks-kit plan` from the target repository root,
through one launcher for the whole run (Helper commands and output).

## Contents

- [Record and mode](#record-and-mode)
- [Steps, acceptance, and effects](#steps-acceptance-and-effects)
- [Status, ownership, and frozen state](#status-ownership-and-frozen-state)
- [Phases and review comments](#phases-and-review-comments)
- [Helper commands and output](#helper-commands-and-output)
- [Normalization, advice, and refusals](#normalization-advice-and-refusals)
- [Landing and archive proof](#landing-and-archive-proof)
- [Delegated decisions](#delegated-decisions)
- [Yolo runs](#yolo-runs)
- [Ultra-yolo runs](#ultra-yolo-runs)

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
100 per parent. The parent holds the Goal, the shared Research and decisions,
the Acceptance for the whole goal, and one Steps row per child, with Files `-`,
Effect `local`, and Done when `child #<c> finished`. A plan is a parent only
when every Steps row has Files `-` and Done when `child #<c> finished`, it has
children, every `<c>` is one of its sub-issues, and each child is named once.
Any other plan with children archives with `--pr`. The parent gets plan review,
but no linked branch and no code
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
child is retired or a duplicate. Then archive the parent. Before the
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
| Acceptance | Commands and expected observable results for the whole goal |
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
names local, development, dev, test, homolog, homologation, staging, or
preview. Every other target is production.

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
   it, and correct a refused response. A failed comment check stops the run
   as that check says. For plan review, it adds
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
   lists of Delegated decisions; an ultra-yolo run follows Stalls. On a stall,
   also under a grant, ask: `Narrow the scope`, `Split the plan`,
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

- An edit to Goal or Do not touch, except one that only sets the Mode line,
  adds the delegation line (Yolo runs) that a yolo invocation decides, or
  removes the line of a child after a newer parent event (Authority events).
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

Each other edit, and each Status change, needs no round; each code-review round
until the next plan pass checks it in its plan diff.

Landing currency check: before the landing pull request, and before every
adoption or recovery path that completes code review, compare the live body
with the kept plan copy whose blob the `Reviewed head:` line of the last posted
code round names (Code-review rounds). Run a fresh `full` or `panel` round when
that line names no plan copy, no kept copy has that blob, or the two differ
outside Verification Results, Open questions, and the Status cells of Steps.
Run the check before any completion record is restored or posted and before an
existing `Landing:` line counts. On a merge path, run it after that path's other
checks; only the gates that read the pull request and CI, and then the final
grant read, follow it. A confirmed code finding on an edit that needed a
plan-review round sends that edit to a plan-review round before landing,
whatever its rating; until that round passes, the pass lands nothing and files
nothing.

Record user-only decisions in Open questions. Do not invent approval.

`round-comment` checks the review grammar of each block and response before it
posts, and `show <n>` derives each verdict. A review block starts with a line
that names `plan review` or `code review` and holds one verdict line,
`plan-review: <word>` or `code-review: <word>`. A panel round holds one block
per lens. An archive record (Archive) is no review record. The helper reads only
above the response heading, so a finding that a response quotes changes no
verdict.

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

Round 1 is a `panel` round, whatever the size of the full diff, or a `full`
round in a runtime that cannot run three reviewers at the same time. The size
of a diff is its added plus removed lines, such as the sums of
`git diff --numstat`. Start every panel dispatch with the same shared text,
and put the lens line last.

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
4. Every other pass does not complete. Repair each reproduced finding as
   Repairs says, reject the others with evidence, and start the next round
   (review loop item 4).

Apply the graded notes of a pass that completes without a plan-review round.
Put a note that changes no reviewed work into the code or into Verification
Results. A note whose fix edits Goal, Research, Steps, Acceptance, or Do not
touch follows the rules for edits after a pass (Phases and review comments).

The pass response of a pass that completes holds the line
`Plan pass: item <i>, round <k>`, with the completing item and the round of
the pass. The review evidence of round `<k>` is verified and current when the
trusted round comment of round `<k>` holds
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

On an adoption or a recovery, run the filing check of Follow-up issues before
any write; when it stops, stop. When it passes:

- When only the record comment of a gated plan is missing, post it with
  `record`, with no new response.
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
   (review loop item 5), or stop as Published text (Yolo runs) says when a
   write would make it public.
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
   findings goes to item 4 or item 6. A pass lands
   only as `show <n>` derives it: a posted `[HIGH]` or `[CRITICAL]` tag reads
   as `fixes-required`, also when the manager rejects that finding with
   evidence; then run a fresh round, a `delta` round with the rejection comment
   file only when Code-review rounds allows one.
6. Every other pass does not land: it holds an open `Security` finding or a
   confirmed `HIGH` or `CRITICAL` finding. Fix each reproduced finding as
   Repairs says and reject the others with evidence. For a confirmed finding
   that an edit needed a plan-review round, run that round before the pass
   lands or files; after it passes, run a fresh code-review round against the
   new plan pass, and do not apply Code pass to this pass again. The next
   round follows review loop item 5.

The pass response of a pass that lands holds the line
`Landing: Code pass item <i>, reviewed head <sha>`, with the landing item and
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
review comments), then the filing check of Follow-up issues before any write;
when it stops, stop. When it passes:

- When only the record comment of a gated plan is missing, post it with
  `record` before the gate, with no new response and no filing.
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
fresh round gets no delta diff, runs as a `full` or `panel` round, and keeps
the next round number.

### Follow-up issues

Only a pass under Code pass item 4 files a follow-up issue, which lists its
open findings. Every other pass files nothing and holds no `Follow-up issue:`
line. Decide only from trusted comments (Comment check), the review blocks,
and the timeline of the plan issue. Never search issues, read the body of
another issue, or edit, close, or retitle an issue.

Only the session that posted the passing review block files, directly after
Code pass decides that the pass files:

1. Run the comment check. Post the pass response. Start it with these lines
   exactly: `#### Manager response to round <k>`, a blank line,
   `Landing: Code pass item 4, reviewed head <sha>`, a blank line,
   `Follow-up issue: pending`, a blank line. Then put the rating of each open
   finding, with no other pass line or pending line. `<c>` is the number after
   `#issuecomment-` in the URL that `gh issue comment` prints.
2. Right before the issue, write its body to `<file>`: the plan issue as
   `<owner>/<repo>#<n>`, and each open finding with its round, its locator,
   and its rating. In the plan repository, run
   `docks-kit plan follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase <phase> --round <k> --title 'Follow-up review findings (#<n>, <phase> pass round <k>)' --body-file <file> --reviewed-blob <oid>`,
   with the repository that Plan target verified, on the host of its issue
   URL, `<phase>` `code`, `<k>` the round of the pass, and `<oid>` `-`. Exit 0
   prints the issue URL. Exit 1: it created nothing. Exit 3: an issue may
   exist. After any exit other than 0, never run it again: stop, report the
   plan and the exit, and leave the pending response for the filing check.
3. In the next tool call, run the comment check and post the receipt: first
   line `Follow-up issue: <url>`, with the URL that `follow-up` printed;
   second line `For: <c>`. For a gated plan, then post the record comment of
   the pass (Disposition gate).

A filing is resolved when its trusted pending response, whose
`fullDatabaseId` is `<c>`, has a later trusted receipt whose second line is
`For: <c>`, compared as decimal strings, or when a pass response itself holds
`Follow-up issue: <url>`. An issue URL is
`https://<host>/<owner>/<repo>/issues/<n>` in canonical form (no user,
password, port, query, fragment, dot segment, or case change). A
`Follow-up issue:` line in a receipt, pass response, or record refuses unless
one space and an issue URL follow, with no U+2028 or U+2029. After a pass
response and before its record, a comment that starts with `Follow-up issue:`
is a receipt candidate: after a pass that files nothing it refuses; otherwise
it must be exactly that line and `For: <c>`, with LF or CRLF breaks and at
most one final line ending.

When an earlier `Landing: Code pass item 4` response has a resolved filing, a
later item 4 pass files no issue and needs no receipt. Its pass response holds,
after the pass line and a blank line, the line `Follow-up issue: <url>` of that
filing, and no pending line. List each open finding that the issue does not
hold under Open findings in the run summary.

Filing check: every later reader runs it before its first write: a resume, an
adoption, recovery after compaction, Startup (Ultra-yolo runs), the landing
replay of dispositions (Disposition gate), and each child path on its parent
(Record and mode). Decide only from one paginated read on the host that Plan
target verified:

```sh
gh api graphql --paginate --hostname <host> -f owner=<owner> -f repo=<repo> -F n=<n> -f query='query($owner: String!, $repo: String!, $n: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { issue(number: $n) { url assignedActors(first: 100) { totalCount nodes { ... on Actor { login } } } timelineItems(itemTypes: [ISSUE_COMMENT, COMMENT_DELETED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT], first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { __typename ... on IssueComment { fullDatabaseId author { login } createdAt lastEditedAt body } ... on CommentDeletedEvent { createdAt } ... on AssignedEvent { createdAt } ... on UnassignedEvent { createdAt } } } } } }'
```

The comment ID is `fullDatabaseId`, not `databaseId`. Take verdicts, responses,
receipts, and their order only from comment bodies and times. Stop the reader
with no post, no edit, and no issue, and report the plan, when:

- the read fails or does not reach its last page, or a page's issue `url` is
  not `https://<host>/<owner>/<repo>/issues/<n>`;
- a page's `assignedActors` has a `totalCount` other than 1 or no login, or
  pages name different actors;
- an `AssignedEvent` or `UnassignedEvent` is later than, or has the same
  `createdAt` as, the first comment of any author that holds a review round
  heading;
- the timeline holds a `CommentDeletedEvent`, or any comment has a
  `lastEditedAt` other than `null`;
- historical condition: a round of the plan phase from round 3, or of the code
  phase in any round, whose round comment reads as a pass (the verdict that
  `show <n>` derives from all its blocks) and holds a finding line has no
  trusted `#### Manager response to round <k>`, in its own comment or after the
  blocks of the next round; the check covers every such round;
- a trusted response with `Landing: Code pass item 4` has no bound receipt and
  no `Follow-up issue: <url>` line;
- a trusted comment with a `Follow-up issue: pending` line has no bound
  receipt.

On a resolved filing, report its URL and create nothing. Report a stop only in
the in-session final report.

## Helper commands and output

Run `docks-kit plan <command>`. Every run needs docks-kit 0.33.34 or later and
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
| `archive <n>` | For a parent: `plan #<n> finished (all <k> children finished)` (Archive) |
| `retire <n> --reason <t>` | `plan #<n> retired`; closes the plan as not planned |
| `reopen <n> --pr <pr>` | Contract v3 and v4 only: `plan #<n> reopened: <status>` |
| `follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase <plan\|code> --round <k> --title <t> --body-file <f> --reviewed-blob <oid\|->` | The URL of the new issue (Follow-up issues) |
| `follow-ups` | Read only. Per follow-up issue: `<url>\t<state>\tfrom #<n> <phase> round <k>\t` and `in #<m> names` or `in #<m> closes` per trusted open plan, or `no link found in the scanned scope`. Then `gap: <why>` per gap, or `gaps: none` |
| `dispositions <n> --export <file> --head <sha> --export-blob <oid> --round <K> --list` or `... --results <file>` | The rows to run, or the result per row and ID; exit 0 only when no ID is open (Disposition gate) |
| `land-check <n> --pr <pr> --run <id> --attempt <k> --head <sha> --base <sha> --workflow <path> --checklist <file> --grant <id>:<sha256> --export <file> --export-blob <oid> [--parent-grant <id>:<sha256>] [--round <k> --results <file>]` | `gate <i> <name>: ok ...` per gate, then `land-check: all gates hold; ...` (Merge without the question) |
| `land-confirm --pr <pr> --merge <sha> --base <sha> --head <sha>` | `check <i> <name>: ok` per check, then `land-confirm: the landing holds (<path> path)` (Merge without the question) |
| `review-inputs <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> [--head <sha> --base <sha> [--prev <sha>] --instructions <folder>]` | The inputs folder of the round, its paths, and the delta facts (review loop, Code-review rounds) |
| `round-comment <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> --inputs <folder> --block <file>... [--response <file>] [--instructions <folder>]` | `round-comment: posted ... comment <id>` (exit 0), `round-comment: refused: <reason>` (exit 1, nothing posted), or `round-comment: unknown: ...` (exit 3: reconcile with the issue comments before any retry) |
| `record <n> --repo <host>/<owner>/<repo> --phase <plan\|code> --round <k> [--file <record>] [--print]` | The record comment of the pass of round `<k>` of a gated plan (Disposition gate): `record: posted ...` (exit 0), `record: refused: <reason>` (exit 1, nothing posted), or `record: unknown: ...` (exit 3: reconcile with the comments before any retry) |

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

## Landing and archive proof

### Plan target

Name the plan as `<owner>/<repo>#<n>` in every handoff and run summary. Before
the first write of a run that resumes a plan, in any checkout, run `show <n>`
without `--body`. Continue only when its first line ends with
`https://github.com/<owner>/<repo>/issues/<n>` of the plan's repository: the one
that the publication preflight resolved or the handoff names. Use it in every
`--repo`. Otherwise write nothing, stop, and report both repositories.

### Linked branch

Set up the linked branch after the plan is ongoing and before any code change.
A yolo run uses Linked branch timing (Yolo runs) instead.

1. Run `git status --porcelain`. Continue only when it prints nothing. Never
   stash, move, or commit ambient work to make it clean.
2. If the checkout is dirty, run the checkout check of Worktree hooks. When it
   passes, ask through `ask` whether to use a separate clean worktree. On
   approval, set it up with Linked branch timing items 1 to 5, and skip items
   3 to 5 here. Otherwise block the plan, and report the dirty paths as
   Worktree hooks says.
3. Find the plan's branch from both sources below. Reuse it.
4. Only when neither source names a branch, run
   `gh issue develop <n> --repo <owner/repo> --base <default> --checkout`.
5. If a call fails, find the plan's branch again. Continue only when the
   Branch check passes. Otherwise block the plan. Never work on an unlinked
   branch or on the default branch.

The plan's branch is the branch that
`gh issue develop <n> --list --repo <owner/repo>` lists with a URL that starts
with `https://github.com/<owner/repo>/tree/`, or, after GitHub drops that link,
the head of the plan's pull request. When the issue lists more than one, use
the one that this run verified; without one, stop and report them. The plan's
pull request is the open pull request whose URL, from
`gh issue view <n> --repo <owner/repo> --json closedByPullRequestsReferences --jq '.closedByPullRequestsReferences[].url'`,
starts with `https://github.com/<owner/repo>/pull/`, read with
`gh pr view <url> --json state,baseRefName,headRepositoryOwner,headRepository,headRefName`:
base the default branch, head repository `<owner/repo>`, and, while the issue
lists a branch, head that branch. When more than one qualifies, stop and
report them. When a linked open pull request of `<owner/repo>` has another
base, stop, report its branch and base, and create no branch. Carry the pull
request URL, not a bare number, through recovery and landing.

Branch check: read the default branch with
`gh repo view <owner/repo> --json defaultBranchRef --jq .defaultBranchRef.name`.
When a lookup fails, stop. The check passes when all of these hold:

- The branch is the plan's branch and not the default branch.
- Each URL that `git remote get-url --push --all origin` prints names
  `<owner/repo>`.
- `env -u GIT_CONFIG git config --get-all remotes.origin` exits 1 with no
  output. Another exit code is a failed lookup.
- The default branch name holds only `[A-Za-z0-9._/-]`. Check it before any
  REST read that puts it in a path. Otherwise make no such read, and stop with
  `the default branch <name> holds a character outside [A-Za-z0-9._/-]; land this plan by hand`.

Run it here, in Linked branch timing, on an adoption that reuses a branch, and
right before each push. When it fails, push nothing, keep the commits local,
change no status yet, report it, and list the branch under Kept resources as
`not pushed`. Return the failure to the calling rule, which records its step
state, then blocks the plan with that reason or keeps the status (a stall
question or an ended grant).

Push only with
`git push -u origin HEAD --no-follow-tags --recurse-submodules=check` from the
checked branch. Right before each push of reviewed bytes after a code pass
lands, take the closing references of the reviewed export's Goal (Disposition
gate). Push a gated plan only after its gate passes on that head.

### Work preservation

Run this before each block, stall exit, or ended grant after implementation
changed files. Run the Branch check on the current branch; when it fails, commit
nothing and return as that check says. Commit only the plan's own changes (the
Steps Files paths), push them as Linked branch says, and, when the pull request
is open, update its body as Checklist says. A hook refusal follows the Work
preservation paragraph of Repository hooks. Keep a gated head without a gate
pass on that exact head local: list the branch under Kept resources as
`not pushed`, and build no Checklist for that head. Then return to the calling
rule: it records its step state, then blocks, asks, or keeps the status.

### Repository hooks

A repository hook, such as a pre-commit or pre-push hook, is a required check.
Never skip or turn it off: no `--no-verify`, no `-n` on `git commit`, no change
of `core.hooksPath`, no variable such as `HUSKY=0`. When a hook fails on a
commit or a push:

1. When this plan causes the failure, fix it, then run the command again.
2. When files that the plan did not make can cause it, record them and block
   as item 3 says. Never delete, stash, or move them, or run the command from
   another worktree to avoid them (Worktree hooks).
3. Otherwise, read the commit of the default branch of the plan repository:

   ```bash
   gh api graphql -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{target{oid}}}}' \
     -f owner=<owner> -f name=<repo> --jq .data.repository.defaultBranchRef.target.oid
   ```

   Run `git fetch origin <sha>`, then the hook's check on `<sha>` in a clean
   worktree, with `GIT_NO_REPLACE_OBJECTS=1` for the worktree creation and the
   check. When it fails the same way, it is a baseline failure. When the read
   prints no hash or the read or fetch fails, record the baseline as unknown
   and treat it as a baseline failure. Record the hook, the check, and both
   results in Verification Results. Block the plan with that reason, then ask
   the user how to continue.
4. When the check passes on `<sha>`, this plan causes the failure. Fix it as
   item 1 says.

Work preservation: when a hook refuses its commit or push, skip items 2 to 4
and write nothing to the issue for it. Fix a failure that this plan clearly
causes (item 1). Otherwise keep the work in place, report the hook, the
command, and its output, and list the branch under Kept resources as
`not pushed`. Outside a yolo run, when `ask` is available, ask the user how to
continue. Then return to the calling rule; its report names the hook.

When a step after the landing merge meets a failing hook,
leave that step `planned`, keep the plan status, record the hook, the check,
and the result in an issue comment, and report it. Ask again before you run
that step again.

### Worktree hooks

Use a separate worktree for a dirty checkout only when neither the checkout
nor the new worktree runs a hook that can stop a commit, a merge, or a push
(`core.fsmonitor` is none). The hook check is this script, run with `sh` from
the root of a checkout or a worktree:

```sh
hooks=$(git rev-parse --git-path hooks && echo .) || exit 1
hooks=${hooks%?.}
if [ -e "$hooks" ]; then
  find -L "$hooks" -mindepth 1 -maxdepth 1 ! -name '*.sample' -exec test -x {} \; -print || exit 1
fi
git config --get-regexp '^hook\..*\.command$'
[ $? -le 1 ]
```

It passes only when it exits 0 and prints nothing.

1. The checkout check: before `git worktree add`, run it in the checkout.
2. The worktree check: after `git worktree add`, run it in the new worktree
   before any other work there.
3. When a check fails or prints a hook, do not use the worktree. If you
   created it, return to the checkout, then run
   `git worktree remove -- <worktree>` and `git worktree prune`, never with
   `--force`. When git refuses, keep the worktree and list it with the reason
   from git. Block the plan. Name the dirty paths and the hooks or error that
   the check printed. Under Kept resources, list the branch and no removed
   worktree.

### Disposition gate

A closing reference is `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`,
`resolve`, `resolves`, or `resolved`, in any case, with an optional `:`, then
`#<x>` or `OWNER/REPO#<x>`. A plan is gated when its Goal, outside fences, holds
a closing reference to an issue other than the plan. A gated plan proves each
requirement of those issues before the landing push.

The helper refuses, in the export and live body of a gated plan:

- Line breaks: U+2028, U+2029, U+0085, or a CR without LF, also in the deciding
  round comment, the pass response, the receipt, and the record.
- HTML, also inside fences: a line that starts with `<` after container
  prefixes (spaces, tabs, `>`, list markers), and any `<!--` other than the
  contract marker on line 1.
- Markup and fences, outside fences: a setext underline (`- - -` stays a break),
  a fence line or ATX heading not at column 0, an unclosed or malformed fence,
  any other line with three or more backticks or tildes in the Goal, and any
  fence line in the two Research lists.
- Tables: an Acceptance section other than the canonical header, a three-cell
  delimiter row, and three-cell rows that start with `|` and end with `|` plus
  optional spaces or tabs; Steps likewise with its header and eight cells. In
  either: `\|`, or, outside code spans, `<`, `[`, `]`, `!`, `\`, `://`, or a
  word that starts with `www.`.
- IDs: an Acceptance ID other than letters, digits, `_`, and `-` with a letter
  or a digit at each end, and a Done when code span other than one such ID in
  single backticks.

Research holds a `### Finding inventory`: optional prose, each line blank or
starting at column 0 with a letter, a backtick, or `(`, then one unindented
`` - `<id>` <text> `` item per requirement, `<id>` `#<x>-<k>` or
`OWNER/REPO#<x>-<k>`, and no other line. Each closed issue has an ID. Then a
`### Dispositions` list holds only blank lines and exactly one line per
inventory ID:

- `` - `<id>` fixed: <row>, <row> ``: Acceptance rows, each the only row with
  its ID and named in the Done when of a Steps row with Effect `local`.
- `` - `<id>` rejected: <evidence> ``: the record that rejects it.
- `` - `<issue>/<name>` rejected: <evidence> ``: a rejected part of a
  requirement, checked like a rejected ID.

Acceptance holds one gate row, whose Command is one code span of exactly this
text, `<n>` the plan's issue number in digits:

`(: "${R:?reviewed head}" "${S:?export blob}" "${K:?code round}"; D=$(git rev-parse --git-path docks-review) && docks-kit plan dispositions <n> --export "$D/plan-<n>-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-<n>-results.txt")`

In the docks-kit repository, the row calls `./docks-kit`. Set `R` to the
reviewed head, `S` to the `<oid>` of the `Reviewed export:` line, and `K` to the
code round. The helper refuses any other Acceptance row whose Command names
`docks-kit plan dispositions`.

A gated plan without the inventory, the list, or the gate row gets them and a
new plan-review round before the push. Plan review checks that the inventory
holds every requirement of the closed issues.

A gated plan completes plan review only with three records of its passing round:
the `Reviewed export:` line (review loop item 2), the `Plan pass:` line of Plan
pass in the pass response, and the record comment after it. Under Code pass item
4, the record follows the receipt (Follow-up issues) or a pass response with one
`Follow-up issue: <url>` line and no pending line.

The helper reads the export identity from the one
`Reviewed export: plan-review round <k> blob <oid>` line of the deciding
plan-review round comment (review loop item 2). It reads an evidence line only
at column 0, outside a fence, as line 1, after a blank line, or directly after
a column-0 heading; another position or a second line refuses. Put a blank line
before the receipt, and before a response's `Plan pass:`, `Landing:`, or
`Ceiling:` line unless it directly follows the heading.

Keep the exact export bytes, at most 262,144 bytes, as the regular file
`$D/plan-<n>-reviewed.md` of the gate row in the implementing checkout. Before
each gate run, check that `git hash-object --no-filters` of it prints `<oid>`.

Right after each pass response, or after its receipt, post the record comment
with `record`, which builds and checks it. Its body is only these field lines,
each whole, at column 0:

- plan pass: `Plan pass: item <i>, round <k>`;
- landing code pass: `Landing: Code pass item <i>, reviewed head <sha>`,
  `Reviewed plan: blob <oid>` (the latest plan pass when that code round ran),
  and `Reopened: none (<id>)` for exactly the rejected IDs and parts that no
  finding reopened;
- `Follow-up issue: <url>` for Code pass item 4, with the URL of its filing.

The helper reads completion fields only from the one record comment of the
deciding round, before the next review: a comment that does not start with
exactly `#### Manager response to round <n>` (`<n>` a positive decimal with no
leading zero, then LF, CRLF, or the body end) and has a line that starts with
`Plan pass:` or `Landing:`. Two such comments refuse. The completion response,
the one response to that round after its passing review with a `Plan pass:` or
`Landing:` evidence line, holds no such line but the record's. In a deciding
round comment or a completion response, a line outside a fence with `<` after
zero to three spaces, or a fence after one to three spaces, refuses. The
deciding code round comment holds the `Reviewed head:` record (Code-review
rounds) for `--head`.

Phase 5, every Acceptance rerun before a code pass lands, and the tested-locally
Checklist item skip the gate row. Right after the code pass lands, on the
reviewed head and before the landing push, run it with `--list` in place of
`--results "$D/dispositions-<n>-results.txt"`. The helper runs no row. A failed
Git call or any byte on its stderr refuses. It prints the `closes:` line, each
mapped row with its command, and a results header. Run each row with the Bash
tool, as phase 5 runs Acceptance. Write a regular file of at most 65,536 bytes:
that header, then one line `<row> <exit status>` per row, the status a canonical
unpadded decimal from 0 to 255. Run the gate row. Record its result in
Verification Results before you build the Checklist. Exit 0 means every ID is
fixed or rejected as planned. An open ID blocks the landing, whatever the code
pass says. A reopened rejection needs a fix and a new code round.

On both merge paths, also without a push, run the filing check of Follow-up
issues, then rerun the gate row with `--results` and the recorded row statuses
for the current head, export blob, and code round, right before the merge
question and again right before the merge. A passing `--results` does not prove
the filing check. Never reuse a stored result. A refusal blocks the merge;
report it. Without recorded row statuses, run the gate as this section says
first.

After the `Closes #<n>` line of the landing description, a gated
plan adds one `Closes <identity>` line per identity of the `closes:` line. For a
gated plan, right before any merge of the landing pull request, also without the
question, run the linked-issue read; an ungated landing skips it:

`gh api graphql --hostname <verified host> -f query='query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){isMergeQueueEnabled closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}' -f owner=<owner> -f name=<repo> -F pr=<pr>`

Merge only when the read succeeds, `isMergeQueueEnabled` is `false`,
`totalCount` is a number below 100 equal to the node count, and the nodes are
exactly the plan and the `closes:` identities (lowercase `owner/repo` and issue
number). Otherwise leave the pull request open and report it; for other nodes,
correct the description or the linked issues and read again.

### Pull requests

Open the landing pull request, which completes the plan, from the linked branch
after the code pass lands (Code pass). Commit and push only reviewed bytes. Its
description holds the summary, the `## Checklist` section, then
`Closes #<issue>` on its own line, which `archive` needs as proof. Each line
follows the description line grammar of `run-summary.md`. A plan has no partial
pull request: put each part that lands on its own into a child plan.

#### Checklist

Write only top-level task items, `- [ ] <text>` or `- [x] <text>`, in
this order:

1. The items, as written, of a usable pull-request template. Find it with
   `docks-kit agent-docs pr-template detect`, take items only from an entry
   that it reports as usable, and copy them yourself. With several templates,
   use the one for the change and name it in the merge question. Name there
   each `unusable` entry and any detection error, which is not a missing
   template.
2. "`<command>` passes" for each Acceptance row that a repository instruction
   requires.
3. "Tested locally end to end (<ids>)", `<ids>` the ID of each Acceptance row
   that runs a driven surface end to end (Steps, acceptance, and effects). Leave
   it out when no row does.
4. "Code review passed".

Without a usable template, item 1 is "`<check command>` passes", with the check
command of the root instruction file, and "Code review passed". When that file
names none, the first item reads "Checks pass" and stays unticked with the
reason `no check command in the repository instructions`. Skip an item of 2 to 4
that a template or default item already covers.

A template item about local or end-to-end testing is the tested-locally item and
covers item 3. Keep its text and add ` (<ids>)`: the rows of item 3, or, when no
row runs a driven surface, each Acceptance row that proves its text. Add this
suffix to no other item. When no row qualifies, add none, and keep the item
unticked with the reason `the change touches no driven surface`.

Tick an item (`- [x]`) only on evidence for the reviewed head that you push:

- a command item: Verification Results record its pass on that head;
- the tested-locally item: Verification Results record a pass on that head of
  each named row, through a project `verify` skill flow when one covers the
  row, otherwise directly. A template item that names the `verify` skill needs
  every named row run through it;
- the code-review item: `show <n>` reports `code=pass`, the passing round
  reviewed that head, and its trusted pass response holds the `Landing:` line
  for that head, with a resolved filing for `Landing: Code pass item 4`
  (Follow-up issues). A pass that did not land ticks nothing;
- a template item: a Verification Results entry or the landed code pass for
  that head proves its text.

Otherwise end the unticked line with ` - <reason>`:
`<ids> did not pass on <short-sha>` for tested-locally rows without a pass,
`<ids> ran without the verify skill` for a template item that names that skill,
`not checked by the plan` for a template item without proof, and
`not checked on <short-sha>` for evidence of an older head only.

After each push to the linked branch of an open pull request, also by Work
preservation, rebuild every tick from the evidence for the new head. Update the
body right after the push, before any wait for checks, with
`gh pr edit <pr> --repo <owner/repo> --body-file <file>`.

### Checks and merge

Run each `gh api` command of this section with `--hostname <verified host>`,
the host of the verified pull request URL. The commands below leave it out.

Wait up to five minutes for checks to appear, then for every check to finish,
with finite async jobs that poll the current candidate:

- The test merge commit is `.merge_commit_sha` of
  `gh api repos/<owner>/<repo>/pulls/<pr>`. Its `.parents[].sha`
  (`gh api repos/<owner>/<repo>/commits/<sha>`) must be the base tip of the
  `Reviewed head:` line, then the reviewed head. Another second parent: the
  poll is pending. Another first parent: the base moved. Update the branch
  from the default branch, review it in a fresh round on the new base tip, also
  when the head stays the same, and check it again.
- For that commit and the reviewed head, read every page of
  `gh api --paginate repos/<owner>/<repo>/commits/<sha>/check-runs`, whose run
  count must equal `total_count`, and
  `gh api repos/<owner>/<repo>/commits/<sha>/status`, where `total_count` 0
  means no status. Otherwise use only its top-level `state`, never the
  `statuses` rows.
- Each check-run read of this section also reads
  `gh api "repos/<owner>/<repo>/commits/<sha>/check-suites?per_page=1"`. A
  `total_count` of 1,000 or more, or none, is a query failure.

Classify both commits together; the first match wins:

1. failed: a run concluded `failure`, `cancelled`, `timed_out`, or
   `action_required`, or a `state` is `failure` or `error`.
2. pending: a run is not completed or concluded `stale`, or a `state` is
   `pending`.
3. unverified: a completed run has a null or unlisted conclusion.
4. done: a result exists, every run concluded `success`, `neutral`, or
   `skipped`, and every `state` is `success`.
5. `none`: no result.

A null SHA, a short page set, or a failed read is a query failure and proves
nothing. Sleep between polls, and print one line per poll at once. The poll
shows progress only, never merge evidence. Keep the latest classified result
across jobs as the last known state; a query failure or timeout does not
replace it.

One clock runs from the start of the wait for both the five-minute and the
60-minute cutoff, and nothing resets it. Give each job an explicit
whole-second `timeout` that ends before the active cutoff after omp's clamps:
the lower of 3600 and a positive `tools.maxTimeout`, then at least 1. With
less than one second left, start no job. A job that omp ends at its deadline
is a tool timeout, not a progress result.

At the 60-minute cutoff, when the last known state is pending, unverified, or
`none` without the fallback, or no poll was classified, report it, or
`unavailable`. When it is done but the fresh check read below gives no done
until the cutoff, report `fresh check read: <its result or unavailable>` apart
from it. In both cases, ask no merge question, and leave the pull request open.
Every landing path honors this stop before any later gate. Only when no poll was
classified can the repository's own landing procedure complete the wait first,
by establishing the coverage and the result of every applicable check and commit
status, all finished with no failure. A partial read, such as the check runs of
the head alone, is no evidence. A check that stays unverified keeps the stop.
Every merge gate stays.

A `none` state at the five-minute cutoff moves the wait to the 60-minute
cutoff, and polling goes on. Only a run without a yolo or ultra-yolo grant can
take the fallback, and only when a separate proof, each read successful and
empty, shows no configured check source:

- `git ls-tree -r --name-only <ref>` shows no file under `.github/workflows`
  for the default branch and for the reviewed head.
- Each rule of `gh api repos/<owner>/<repo>/rules/branches/<default> --paginate`
  has one of these `type` values: `creation`, `update`, `deletion`,
  `non_fast_forward`, `required_linear_history`, `required_signatures`,
  `pull_request`, `commit_message_pattern`, `commit_author_email_pattern`,
  `committer_email_pattern`, `branch_name_pattern`, `tag_name_pattern`,
  `file_path_restriction`, `max_file_path_length`,
  `file_extension_restriction`, or `max_file_size`.
- `.protection.required_status_checks` of
  `gh api repos/<owner>/<repo>/branches/<default>` holds no context and no
  check.
- A fresh read right before the merge question, never a poll, gives
  `total_count` 0 from `gh api repos/<owner>/<repo>/commits/<sha>/status` and
  from `gh api repos/<owner>/<repo>/commits/<sha>/check-runs`, with its
  check-suite count, for the current test merge commit, the reviewed head, and
  the default-branch tip.

On the fallback, the green local gate is the check result. The merge question
says so, states
`no CI result exists; a check source that has not reported yet is not ruled out`,
and names the base tip of the `Reviewed head:` line, which a new read must
still show as the default-branch tip.

A failed or cancelled check blocks the merge question until its fix passes
code review. The one exception is an infrastructure re-run: the landing
rules of the repository allow a re-run of failed jobs, the head and base still
match the review, and every failed job got no runner or lost its runner, with
no failed step of the candidate. An aggregate check that checks out no code
and decides from its failed dependencies does not count. Re-run those jobs on
the same run, with no fix, review, push, or Checklist rebuild. Record the run,
its attempt before the request, and each failed job with its conclusion,
runner, and started steps. Within the same cutoff, wait for a completed higher
attempt, and record its number and result; an earlier result decides nothing.
Without it at the cutoff, report the last known state of the re-run, or
`unavailable`, ask no merge question, and leave the pull request open. Act on
the result of the higher attempt as this section says. Each re-run counts as a
fix attempt.

When the same check still fails after the third fix attempt on one plan, stop
fixing it: that is a stall. In a yolo run, follow Round ceiling; in an
ultra-yolo run, Stalls. Otherwise, under a grant, apply the Stall rule first.
Without a grant, or when the Stall rule asks, ask with the options
`Continue fixing` (three more fix attempts) and `Leave plan blocked`. On
`Leave plan blocked`, or without an answer, run Work preservation, set the
status to `blocked` with the check name as the reason, run Teardown's exit
without a merge, and report.

Before the merge question, run the landing self-check: read the pushed body
with `gh pr view <pr> --repo <owner/repo> --json body --jq .body`, untick each
ticked item without evidence for the pushed head (Checklist), add its reason,
and update the body with
`gh pr edit <pr> --repo <owner/repo> --body-file <file>`. The merge question
states `<k> of <n> checklist items ticked` and lists each unticked item with
its reason; under a grant in force, also `<d> delegated decisions`, with a
pointer to Delegated decisions in the run summary. An unticked item does not
block the question.

Ask afresh with two options: `Merge now` and `Leave pull request open`.
`Merge now` states the teardown that it confirms: the processes and stacks to
stop, the worktree to remove, `git branch -d <branch>`, the review refs
`refs/docks-review/plan-<n>-*` of the plan (and of its parent when the parent
archives after it), and each remote non-production resource to clean up.
Without `Merge now`, leave the issue and the pull request open, and run
Teardown's exit without a merge.

The tested base is the first parent of the test merge commit whose poll gave
`done` or that the repository's own landing procedure verified, or, on the
fallback, the base tip of the `Reviewed head:` line. It must equal the base
tip of the `Reviewed head:` line of the code round that reviewed that head,
with the reviewed head as the second parent; otherwise handle it as a moved
base. Name the tested base in the merge question.

Right before you ask, and again right before the merge, run the landing currency
check of Phases and review comments; when it fails, merge nothing. Then read the
default branch again as the Branch check does, and
`gh pr view <url> --json headRefOid,baseRefName,baseRefOid` must show the
reviewed head, the default branch, and the tested base. When the default branch,
the base, or its commit changed, do not merge: leave the issue and the pull
request open, report the change, and run Teardown's exit without a merge.

Right before you ask, also make the fresh check read, apart from the poll: the
check runs, with their check-suite count, and the combined status of the
reviewed head and of the test merge commit that gave the tested base,
classified as the poll does. It must give done; a poll that gave done is never
this evidence. On failed, do not ask; take the path of a failed poll. On
any other result or a failed read, do not ask: poll again, or stop at the
cutoff. A verification by the repository's own landing procedure and the
no-CI proof stay as they are.

Merge with
`gh pr merge <pr> --repo <owner/repo> --match-head-commit <reviewed-head-sha>`
and the merge-method flag that the repository allows. Known limit: it binds the
head only and does not see a base move after the last read. A prior plan
approval never authorizes a merge. An ultra-yolo run merges without this
question only as Merge without the question says.

### Steps after the landing merge

A step that must run after the merge stays `planned` until
the landing pull request merges, not until GitHub closes the plan. After the
merge, ask in session, then run the step. With `step`, mark it `done` when it
ran, or `skipped` when the user declines it.

### Archive

After the landing merge, when every step is terminal, run
`archive <n> --pr <pr>` with the landing pull request. Archive refuses unless
the plan is `ongoing` or `finished`, every child is terminal, the latest trusted
code review is a pass, and the pull request merged into the default branch by
its own merge, with a closing keyword for this issue in its description. When
the keyword is missing, ask the repository owner before you edit the merged pull
request. On approval, add `Closes #<n>` and run archive again; otherwise stop
and report.

`archive --pr` also reads the landing files of `land-check` and `land-confirm`;
on its refusal for them, follow Teardown of Ultra-yolo runs.

Archive closes a plan that GitHub left open as completed. Do not close the
plan by hand. When archive fails after it closed the plan, run the same command
again. This rule replaces step 3 of the retry steps in Normalization, advice,
and refusals.

A child is terminal when it is `finished`, `retired`, or `duplicate`. Archive
a parent with `archive <n>`, without `--pr`, when every child is terminal, at
least one child is finished, and every parent step is terminal. When no child
finished, retire the parent.

Archive posts the record `Archived as parent: children #<a>, #<b>` or
`Archived with landing pull request #<p>` as the acting owner.

When `show` advises `run archive <n> again to reopen it safely`, run
that retry. Follow the recovery of a reopen refusal in order. When a
concurrent write leaves two phase labels, run `status`.

### Teardown

From the first step, track each resource that the plan creates: worktrees, local
branches, servers, watchers, test runners, compose stacks, and remote resources
made through SSH or a provider CLI. Stop a process or stack when the step or
check that needed it ends. Never stop or remove a resource that the plan did not
create.

Run each compose command from the directory that started the stack, with the
same `-p` and `-f` options, also on `docker compose ps`. Before
`docker compose down`, record the volume names, anonymous volumes included:

```sh
docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' $(docker compose ps -a -q)
```

Never add `--volumes`. List the recorded volumes under Kept resources.

#### After archive

Run these steps in order after `archive <n> --pr <pr>` succeeds. After a
parent's `archive <n>` succeeds, run only step 7 for the parent, then step 8.

1. Stop each process and compose stack of the plan that still runs.
2. Clean up each remote non-production resource that the merge question named.
   Follow Production resources for every other remote resource.
3. Run the next commands from the main worktree.
4. If the plan made a worktree, run `git worktree remove -- <worktree>`, then
   `git worktree prune`. When git refuses, keep the worktree and list it with
   the reason from git.
5. If the plan used the user's checkout and `git status --porcelain` prints
   nothing, run `git switch <default>` and
   `git pull --ff-only origin <default>`.
6. Run `git branch -d <branch>`. When git refuses, as after a squash or rebase
   merge, keep the branch and list it. Never run `git branch -D`.
7. Run once: for each ref that
   `git for-each-ref --format='%(refname)' 'refs/docks-review/plan-<n>-*'`
   prints, run `git update-ref -d <ref>`.
8. Report Kept resources.

Never add `--force` in these steps.

#### Exit without a merge

When the plan stops without the landing merge (`Leave pull request open`, a
blocked plan, a stalled yolo run, or no answer), stop each local process and
compose stack of the plan. Keep the worktree, the branch, the review refs
`refs/docks-review/plan-<n>-*`, and every remote resource. A parent that is
not archived also keeps its review refs. List them under Kept resources with
the reason.

#### Production resources

Teardown removes local workstation resources without a question. A remote
resource reached through SSH or a provider CLI, such as `wrangler`, `kubectl`,
or a remote Docker host, is production unless its target is non-production. A
command that names no non-production target, such as `wrangler delete` without
`--env`, acts on production. Teardown never stops, removes, undeploys, or
deletes a production resource on its own. A production cleanup needs an
in-session `ask` immediately before it.
When `ask` is unavailable, do not run the cleanup, and list the resource under
Kept resources as `production`.

#### Kept resources

List each resource that teardown keeps, with its reason, or write `none`. Name
a worktree by its branch and directory name, a volume by its name, and a remote
resource by its provider and name, with no absolute machine path. The review
scratch of the main checkout stays.

## Delegated decisions

The user can hand the design and tradeoff decisions of a plan to the agent
without a yolo run. The Goal shows that grant with this line:

`Delegated: the user delegated the design and tradeoff decisions to the agent. User: "<quote>"`

The quote is the user's own words, at most one sentence, without secrets,
private names, and machine paths. The yolo and ultra-yolo lines include the
grant, so every rule of this section applies in both runs. In this contract, a
grant is one of these lines while Authority events puts it in force.

### Grant and revocation

Write the line only from a message of the user in the session that hands the
decisions to the agent, such as "decide yourself". Permission to begin, or a
wish for speed, is not a grant. When the message is not clear, write no line.
A new or narrowed line needs a plan-review round after `plan=pass`.

The grant answers in session for the user each question that it covers. A
later user message wins. When it narrows the grant, post a new grant event and
edit the line to its quote. When it revokes the grant, post a revocation event
and remove the line. Ask each question that a user instruction names and the
grant does not answer.

Never narrow a yolo grant in place. Post `Delegation revoked`, then a
`Delegation grant: <quote>` event with the narrower quote, and replace the yolo
line with a `Delegated:` line. The plan then runs as a `plan-manager` plan with
a grant, without the effect table of Yolo runs.

### Authority events

Authority comes only from trusted authority events, never from the Goal line.
An authority event is an issue comment whose first line is one of these:

- `Delegation grant: <quote>`: a `Delegated:` grant.
- `Delegation grant: yolo: <quote>`: a yolo run, quoting the invoking message.
- `Ultra-yolo grant: <quote>`: an ultra-yolo run, quoting the invoking
  message. Its next lines bind it to the plan's latest event (Ultra-yolo
  runs).
- `Delegation revoked`: a revocation, with any quote of the user on the next
  line. It also counts in any letter case and through `*`, `_`, and `` ` ``
  marks.

Write a grant event's first line in exactly one of the three grant forms. Each
quote follows the quote rules of Delegated decisions. Post each event as the
plan's assignee: a grant event when a `Delegated:` grant starts or narrows and
when a yolo or ultra-yolo invocation starts, and a revocation event when the
user revokes the grant. An event is trusted as a review comment is.

The latest trusted authority event decides. A grant is in force only when it
is a grant and the Goal mirrors it with exactly one line outside fenced and
indented code: a `Delegated:` line with its quote, the yolo line, or the
ultra-yolo line. Otherwise the plan has no grant; say so once in the first
report. When a resumed session finds a grant in force, its first report names
it once, as a notice and not a question.

A parent event can only end a child's grant. A child's grant comes only from its
own grant events: the one posted at its creation with the parent's quote, which
the child's plan review covers, or a later one from the user's own message for
that child. A creation event copies a parent grant event and names it on its
second line, `Parent event: <comment id>` (on the fourth line for an ultra-yolo
child). A `<comment id>` is the comment's `fullDatabaseId`. That grant ends when
the named event stops being the parent's latest trusted event. A grant from the
user's message has no `Parent event:` line, and any parent event not older than
it ends it. Before a run under a grant creates a child or posts a child grant
event, it reads the parent's `grant:` line (Grant check). Unless that line reads
`in force` by the copied comment, it creates no child, posts no child grant, and
the grant has ended.

The child keeps no partial grant. When a parent event ended its grant, remove
the child's line with no new event and no plan-review round, and never write
the parent's quote into the child. Only a new grant from the user's own
message for that child delegates again.

### Grant check

Before a yolo or ultra-yolo run posts its grant event, the invoking message is
the authority, and the run makes only the delegated decisions that the Decide
and Draft steps of its skill name. After the event exists, read the `grant:`
line of `show <n>` right before each delegated decision and each write that
relies on the grant: a body edit, a child issue, a child grant event, a step
state change that a delegated decision makes, and each push of a delegated
change. The line reads:

- `grant: in force (delegated) by comment <id>`,
  `grant: in force (yolo) by comment <id>`, or
  `grant: in force (ultra-yolo) by comment <id>`: the grant holds.
- `grant: ended by revocation comment <id>` or
  `grant: ended by parent #<p> comment <id>`: that event ended the grant.
- `grant: none` or `grant: none; <reason>`: no grant is in force.

A run acts under the grant only while the line reads `in force`, a yolo run only
`in force (yolo)`, and an ultra-yolo run only `in force (ultra-yolo)`. Otherwise
the grant has ended: a yolo run stops as Ended grant says, and another run
continues without it and asks each question that it answered. A later run on the
plan is a `plan-manager` run with no grant, unless the user's own message gives
a new grant.

### Answered and kept questions

The grant answers only these questions:

- A decision that the practices send to the user.
- A request flaw: record a request correction and do the durable alternative.
- A plan-review `blocked` verdict whose decision is on this list: decide it,
  record it, and review again.
- A tradeoff of review loop item 5: accept a known limit, or change the Goal
  or the scope.
- Red baseline item 4 of the practices: write the full deliberation record in
  a Verification Results entry, fix the test, and run the baseline again.
- The first stall of a landing check (Stall rule); in an ultra-yolo run, every
  stall (Stalls).

The grant does not answer these questions; ask each as this contract says:

- The path and the Mode.
- Each non-local Effect step.
- The merge, except as Merge without the question allows an ultra-yolo run.
- A production cleanup.
- A destructive action on the user's work.
- Secrets, and the publication of a sensitive finding.
- A temporary workaround.
- A fact that only the user holds, such as the meaning of an ambiguous request
  or the target account.
- The dirty-checkout question of Linked branch.

Ask a question that is on both lists.

In a yolo run, ask no kept question before the merge. Yolo runs settles the
path, the Mode, the effects, and the dirty checkout. A production cleanup keeps
its own question after the merge. For every other kept question, do not take
the action. When the repository cannot settle a fact that only the user holds,
write a `Blocked:` line in Open questions and block the run.

### Delegated records

Record each delegated decision with the full deliberation record of the
practices (`practices.md`, Deliberation record) in Research, under
`Redesigned`, or in a Verification Results entry, and list it under Delegated
decisions in the run summary (`run-summary.md`). Plan reviewers and code
reviewers treat the choice of a recorded decision as settled, and report a false
premise or a broken effect.

### Stall rule

A review loop stalls as review loop item 5 says, and landing as Checks and
merge says. Under a grant, the first stall of a landing check is a delegated
decision, and in an ultra-yolo run each stall (Stalls):

1. Research the class again, and choose an untried approach that has
   evidence. For two failed dispatches, choose another dispatch path with the
   reviewer agent of the phase, such as smaller focus diffs or the other round
   mode; code review keeps `code-reviewer` (Code-review rounds).
2. Record the approach under `Redesigned` with the full deliberation record.
3. Give a landing check three more fix attempts.

When no untried approach has evidence, ask the stall question of Checks and
merge at once, and on the next stall too. Keep the status unchanged while you
ask. Without an answer, block as that section says.

## Yolo runs

A yolo run starts when the user invokes the `yolo` skill with a request. The
invocation is the user's in-session answer for each routine action below, up
to the merge question. Every other rule of this contract applies.

| Contract question | Yolo rule |
|---|---|
| Path and Mode | Plan with `Mode: plan-and-implement` |
| Work that needs more than one landing pull request | A parent and its children (Record and mode). Review the parent first (Plan pass), also an adopted one whose plan review is not done. After its pass, run one child: the first open child in Steps order whose Depends are finished. A later yolo run that names the parent runs the next child |
| New scope or split advice after work starts | A new child plan (Status, ownership, and frozen state), listed in the run summary |
| Repository hook that blocks the plan (Repository hooks, items 2 and 3) | Record the failure. Set the plan `blocked` with the hook and the failing check. Run Teardown's exit without a merge. List the branch under Kept resources, with `not pushed` when the push failed |

### Delegation line

The Goal of a yolo plan contains this exact line:

`Yolo: the user delegated every decision except the merge to the agent.`

Record each decision in Research with its evidence (Delegated records). Open
questions holds only a `Blocked:` line and the `Accepted limit:` lines of user
stall answers (review loop item 5).

### Effects before the landing merge

| Effect | Yolo rule |
|---|---|
| `local` | Run |
| `probe` | Run against a non-production target or a public read-only source |
| `push` | Run only to the plan's linked branch, after the Branch check of Linked branch |
| `deploy` | Run only to a non-production environment |
| `production_access`, `publish`, `release` | Do not run before the landing merge |

A step that the table does not permit stays `planned` until Steps after the
landing merge. Effect advice from the helper is met for each effect that the
table permits.

### Linked branch timing

Set up the linked branch right after `new`, before research; for a child, when
the run starts it. The status stays `drafting`. Run Linked branch item 1. When
the checkout is clean, continue with items 3 to
5. When it is dirty, do not ask: run the checkout check of Worktree hooks, and
when it passes, run these steps instead:

1. Find the plan's branch, as Linked branch defines it. Only when neither
   source names a branch, run
   `gh issue develop <n> --repo <owner/repo> --base <default>`.
2. Find the plan's branch again and read its name. Run the Branch check of
   Linked branch for it.
3. Run `git fetch origin <branch>`.
4. Run `git worktree add <worktree> <branch>`, where `<worktree>` is the
   literal absolute path
   `<data>/agent-worktrees/<repository-name>/issue-<n>`. `<data>` is the
   output of `printenv XDG_DATA_HOME`, or `.local/share` under the output of
   `printenv HOME` when the first command prints nothing. Write the path out
   in full, without a shell expansion.
5. Run the worktree check of Worktree hooks in that worktree.

When a check of Worktree hooks fails or prints a hook, follow its item 3, set
the plan `blocked` with that reason, run Teardown's exit without a merge, and
report. Otherwise do all later work in that worktree.

### Round ceiling

Before a stall question, run Work preservation when implementation changed
files. A review stall follows review loop item 5. On a landing
check stall, apply the Stall rule; when it asks, ask once: `Continue yolo`
(three more fix attempts) or `Leave plan blocked`. On `Leave plan blocked`, or
without an answer, set the status to `blocked` with the stall reason, run
Teardown's exit without a merge, and report.

### Ended grant

When the Grant check finds that the grant has ended, or the Verified-grant check
fails, stop the run at once and decide nothing more. Run Work preservation first
when implementation changed files. On an active plan, post one issue comment
that names the failure that the check observed, and the ending event only when
one exists. Keep the plan status unchanged, and report. Do not ask the merge
question.

An active plan is a plan on which this run already wrote, such as a plan past
Startup step 4 or a child that the run selected. When a check fails before the
run writes on a plan, write nothing on that plan, also no comment: skip it and
report it.

### Merge question

After checks pass, run the landing self-check of Checks and merge, and print the
run summary from `run-summary.md`. Then ask the question of Checks and merge.

### Published text

Before each issue, comment, commit, or pull request write, remove secrets,
tokens, credentials, private hostnames, environment values, and absolute
machine paths. Name a secret by its variable name, not its value. When the
request would make an undisclosed vulnerability, credential location, or other
sensitive finding public, stop before any write and report.

## Ultra-yolo runs

An ultra-yolo run follows the `ultra-yolo` skill's `references/runs.md`: its
Delegation line and grant event, Startup, Verified-grant check, Inherited
grants, Adoption across kinds, Continuation, Stalls, Merge without the
question, Gates that differ, and Teardown. Every other rule of this contract
applies.
