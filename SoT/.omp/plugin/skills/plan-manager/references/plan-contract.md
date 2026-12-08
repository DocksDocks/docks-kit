# Plan contract v5
This is the canonical contract inside the installed docks-kit kit plugin (`docks-kit-omp`).
Agents use its lifecycle skills and this reference. The helper normalizes
records and protects ownership, concurrent edits, step state, and archive proof.
Run its helper as `docks-kit plan` from the target repository root, through
one launcher for the whole run (Helper commands and output).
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

A plan is a GitHub issue that records a goal, research, ordered work, and evidence.
The issue number identifies it. GitHub owns title, assignees, labels, timestamps,
and completion. Reviews live in comments. Do not track plan bodies in repository
files. Frozen `docs/plans/finished/` history is not lifecycle input. Do not open
or inventory it.

Choose the path before any other work:

| Path | Use it when |
|---|---|
| Direct implementation | One clear, reversible, low-risk local change has one bounded acceptance path. It creates no plan issue, reviewer, or automatic commit, and it needs no Mode. |
| Plan | The work needs explicit planning, multiple commits, cross-repository work, scheduling, cold handoff, unresolved decisions, public-contract or cross-subsystem changes, security-sensitive or destructive work, or a non-local effect. |

Work that needs more than one landing pull request uses one parent plan and one
child plan per pull request. Independent areas of a plan, as the practices Split
by area defines them (`practices.md`), land in separate pull requests. The only
exception is a split proposal that the practice records, in any plan-review
round, for areas that cannot split: there, the areas stay in one plan.
`new --parent <n>` creates each child as a GitHub sub-issue of parent `<n>`; a
parent holds at most 100 children
(<https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues>).
The parent holds the Goal, the shared Research and decisions, the Acceptance for
the whole goal, and one Steps row per child, with Files `-`, Effect `local`, and
Done when `child #<c> finished`. A plan has the parent row shape when every
Steps row has Files `-` and a Done when cell of exactly `child #<c> finished`.
It is a parent only when it also has children, every `<c>` is one of its
sub-issues, and each child is named once. Any other plan with children archives
with `--pr`. The parent gets plan
review, but no linked branch and no code review. Each child is a full plan with
its own review, linked branch, and `Closes #<c>` landing pull request. A child that owns every requirement of an issue of the parent's inventory names that issue in a closing reference of its Goal and states its gate in one short Acceptance row (Disposition gate). A child that contributes only some findings of an external issue names that issue without a closing keyword; only the landing plan that owns and proves every requirement of that issue closes it. Start the first child only after
the parent's plan pass, and move the parent to ongoing then. Set each parent row
in-flight when its child starts, done when the child is finished, and
`skipped`, with the reason in the record, when the child is retired or a
duplicate. Then archive the parent (Archive). Before the first parent write in
a run on any child path (a split, whose `new --parent` creates and links a
sibling and whose separate `edit` appends its Steps row, a start, a
retirement, or a landing), run the filing check of Follow-up issues on the
parent; when it stops, stop.

Settle Mode with the user before implementation. A yolo invocation settles the
path and the Mode; see Yolo runs. `plan-and-implement` authorizes the full
lifecycle. `plan-only` stops after plan review. A defaulted Mode never
authorizes implementation. The settled Mode also covers routine issue
publication and landing work, which stay outside the Steps table.

Durable solution: solve the root cause, move every caller to the new path, and
remove obsolete paths. Use a temporary workaround only with user approval.
The body starts with `<!-- plan-contract: v5 -->`, then a blank line. It has no
frontmatter. Write these seven second-level sections in this order:

| Section | Agent content |
|---|---|
| Goal | Outcome, scope, and `Mode: plan-and-implement` or `Mode: plan-only` |
| Research | Repository facts, official sources, and decisions that support the work |
| Steps | Ordered work with dependencies, effects, state, and completion evidence |
| Acceptance | Commands and expected observable results for the whole goal |
| Do not touch | Explicit exclusions |
| Open questions | Unresolved decisions; put `Blocked: <reason>` first when blocked |
| Verification Results | Commands run, results, and relevant limitations |

Research also records tool facts. For each external program that a Step or an
Acceptance command runs, record its version and the source of that version:
its `--version` output with the date, or a repository pin, such as a lockfile,
`.tool-versions`, `mise.toml`, a CI workflow, or a Dockerfile. Reviewers do not
run commands, so this record lets them check a flag or a behavior against the
documentation of that version.

Research also holds one threat-model line:
`Threat model: <trusted inputs>; <untrusted inputs that a step reads>`.
The trusted inputs are the comments of the sole assignee and the run's own
checkout. Name each other input as untrusted, such as a comment of another
author, a pull request from a fork, a registry response, or a release asset,
or write `none`. The reviewer skills apply these rules in order. A refusal
that the plan, this contract, or the code lists and that claims to catch an
input keeps the normal rating of a finding that it misses. Otherwise, a
finding that needs deliberate tampering with a trusted input, such as the
trusted run posting malformed data or a checkout prepared on purpose, is out
of scope: the reviewers report no finding for it. A finding on any other
input, also on an input whose source the plan does not establish, keeps its
normal rating.

The helper reads v3, v4, and v5 records. It ignores the old Review section and drops
it on write. It inserts missing sections empty. Section headings and table
headers match without case sensitivity after trimming. The helper writes the
canonical spelling. Do not spend review effort on spelling that it normalizes.

## Steps, acceptance, and effects

Use these table headers:

```markdown
| # | Id | Task | Files | Depends | Effect | Status | Done when |
|---|---|---|---|---|---|---|---|
| ID | Command | Expected |
|---|---|---|
```

Each Steps row describes one bounded task. `#` is its display number. `Id` is
its durable command identifier. `Files` defines scope as comma-separated
repository-relative paths; a path can be in backticks. `Depends` is `-` or
comma-separated display numbers or ids. The helper resolves ids to display
numbers on write. Two steps that list the same path need a Depends chain
between them, or one of them must own the shared edit. `Done when` names
observable completion, not activity. Acceptance rows identify a command and its
expected result. They cover the goal, not just individual steps. Acceptance also
holds one row for each check that the repository instructions require for the
paths in Files. Use repository-relative paths and portable commands.

A test row, an Acceptance row that runs selected tests to prove a named outcome,
names each test by its file and its full name. It passes only when a fresh run
of the project's own locked runner exits 0 with a configuration that lets a
run-level error fail it, its report file holds exactly one report that shows no
failed test or suite, and each named test appears once and passed. It does not
assert the total count of tests, so a test that a repair adds does not change
the row. A gate that the repository instructions require for every change is not
a test row. The practices Test rows (`practices.md`) gives the rule and a Vitest
example.

A text row, an Acceptance row that proves a changed text such as a skill or a
changelog, checks the presence or the absence of the phrases that a behavior
depends on. It pins no whole paragraph by a digest, because each word that a
repair changes would then need a new pin, a plan edit, and a plan-review
round. The practices Text rows gives the rule and an example.

When a step's Files cell changes the code or configuration of a surface that a
user or another program drives, such as a CLI command, a hook, a service, or a
UI, at least one Acceptance row runs that surface end to end. The row drives
the surface the way its user does and names the observable result. A test file
that starts the real surface and checks its output counts. A unit-test command
that only calls internal functions does not. A change to prose, a skill text, or
a reviewer prompt alone has no driven surface.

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

Every non-local step requires an in-session `ask` immediately before it runs.
A yolo run uses the effect table in Yolo runs instead.
Persisted Effect values record intent, not permission. If `ask` is unavailable,
block the step, run Work preservation (Landing and archive proof), then block
the plan with a reason. Unknown tokens produce advice; they do not authorize an
effect. Finish dependencies before starting dependent work.

A non-production target is one that repository configuration or documentation
names local, development, dev, test, homolog, homologation, staging, or
preview. Every other target is production.

## Status, ownership, and frozen state

`new` creates missing `plan`, `plan:drafting`, `plan:planned`, `plan:ongoing`, and
`plan:blocked` with `gh label create` (without `--force`). Each plan carries
`plan`. Open status comes from phase labels; closed status ignores them.

| GitHub state | Derived status |
|---|---|
| Open, one phase label | `drafting`, `planned`, `ongoing`, or `blocked` |
| Open, no phase label | `unlabelled` |
| Open, multiple phase labels | `unreadable` |
| Closed, `COMPLETED` | `finished` |
| Closed, `NOT_PLANNED` | `retired` |
| Closed, `DUPLICATE` | `duplicate` |

Work has started when status is neither drafting nor planned, or label history
shows that `plan:ongoing` was ever applied. Before work starts, any open status
may move to any open status. After it starts, only ongoing and blocked are legal
targets. Status writes repair phase labels. Blocked requires a single-line
reason at the start of Open questions. Leaving blocked removes that line.

`planned` and `ongoing` require a filled Research section. The trimmed section
must not be empty and must not equal `_Not researched yet._`.

An open plan must be ongoing for `step`. Its done and skipped steps are immutable.
Other open step transitions are free. A finished plan permits only done or skipped
targets for terminal repair. To move a step of a finished plan to another status, reopen the issue first. Other closed plans do not permit step transitions.

After work starts, `edit` freezes each existing step's Id, display number,
Depends, Effect, Status, and presence. Task, Files, and Done when remain editable.
New rows must be planned and follow all existing rows. A closed plan cannot gain
rows. Use `step`, not `edit`, to change step state.

Scope also freezes when work starts. Put new work into a new child plan
(`new --parent <n>`), not into the started plan. On a started v5 plan, each
`edit` that adds a Steps row, adds a path to the Files cell of a row, or changes
the Task or Done when cell of a row prints
`advice: check for new scope; move new work into a child plan (new --parent <n>)`.
The helper cannot tell new scope from a repair, so it does not block. A fix
under Repairs, or a step for a new decision (Repairs item 4), is a repair: make
it, and say in its Repaired line why it is a repair. A code repair that adds
no decision edits no Steps row (Repairs item 4), so it gets no such advice. On
the advice `split into child plans: <reason>` (Normalization, advice, and
refusals), move the work that has not started into child plans, and set each
moved step `skipped`, with its child number in the record. A started plan that
adds children keeps its own landing pull request, and archives with `--pr`.

Mutations refuse foreign assignees. An unassigned plan is claimed by the acting
login inside the same write. Each write that claims a plan refuses with
`plan #<n> is owned by <login>`, and adds no assignee, when its read before the
write shows another assignee. Read the issue again before each write. The helper
compares remote state before writing and checks the body after an edit.

One session works on a plan at a time. The assignee check binds a plan to a
login, not to a session, and GitHub makes no issue title unique, so no check
can stop two sessions of one login. Do not start a session on a plan that
another session works on. The kept review exports (review loop items 1 and 2)
and Follow-up issues rely on this rule.

## Phases and review comments

The six phases are decide, draft, research, plan review, implement, and code review.
`plan-workspace` maintains workspace routing. Main-context `plan-manager` owns the
lifecycle. The explicit-only `yolo` skill runs the same lifecycle under Yolo
runs. Internal `plan-reviewer` reviews goal fit, research gaps, and security
risk. The two read-only wrappers are `plan-reviewer` and `code-reviewer`.

Run this review loop for plan review and for code review:

1. Give each round fresh input with `docks-kit plan review-inputs` (Helper
   commands and output): the issue number, the round number, and an inputs
   folder named by the SHA-256 of its input record. For plan review, it writes
   the issue body there as `export.md` and stores its bytes in the plan
   repository: `git hash-object --no-filters -w` prints `<oid>`, the Git blob
   ID of those bytes and the only identity of the reviewed export. Git runs on
   every supported host, and a blob ID names the bytes themselves. It keeps the
   blob with the local ref `refs/docks-review/plan-<n>-<phase>-round-<k>`,
   where `<phase>` is `plan`, so that garbage collection keeps it; no rule
   reads the ref, the landing flow pushes only the linked branch, so the ref
   never leaves the checkout, and Teardown removes it. Give the reviewer the
   kept file. Code review also gets the fresh diffs that Code-review rounds
   names, which the same command writes from the commits that the manager
   gives.
2. Post the blocks that the round returned unchanged in one issue comment with
   `docks-kit plan round-comment`. It puts the lens blocks of a panel round in
   the lens order of Code-review rounds. It first checks the inputs folder
   again, and in the last read that authorizes the post, after every comment
   page, that the issue body still equals the dispatched export. When a check
   fails, it posts nothing. Only a correctable input failure, the refusal
   `the inputs changed`, runs the round again under the same number, from
   inputs built again; a refused block or response goes back to its reviewer
   or gets corrected. Any failed Comment check stops the run as that check
   says: no sole assignee, an `is owned by` refusal, an authorizing read that
   fails or disagrees with a page before it, or checks after that read that
   pass the publication window of `round-comment`.
   Then it puts the line `Reviewed export: plan-review round <k> blob <oid>`
   after the blocks, with a blank line before it. A receipt that directly
   follows a block is no receipt: `land-check` stops at gate 6 with
   `merge on neither path`, and a fresh plan-review round runs on the
   current export. From round 2, it puts the manager response to the previous
   round, from the file that the manager gives, after the blocks and that line.
   When the last read already holds your trusted response to round k-1 as its
   own comment, after that round, such as a pending or a pass response, the
   round takes no `--response`, and `round-comment` refuses one, so that no
   round gets two responses; without either, it refuses the round.
   Never store a review in the body. It runs the comment check below right
   before the post and reports the post as refused, posted, or unknown; after
   unknown, reconcile with the issue comments before any retry.
3. Run `show <n>` and read the verdict. A plan pass ends the loop only when it
   completes, as Plan pass says, the record comment of a gated plan included;
   a code pass ends the loop only when it lands, as Code pass says, the record
   comment of a gated plan included; otherwise continue with item 4.
4. Otherwise, in plan review, first apply the practices Split by area
   (`practices.md`) when a plan that is not a parent holds more than one
   independent area: split it from round 3 when that practice allows, and
   otherwise record its split proposal in the manager response to round k.
   Then reproduce each finding that stays in the plan. Fix confirmed defects as
   Repairs says, and reject the others with evidence. In plan review, apply each
   graded note of the round with its repair, or reject it with evidence in the
   `Rejected` list; a note adds no round. Write the manager response to round k.
   Then start the next round.
5. When a finding returns after a repair, do not repeat its approach. Research
   the defect class again, pick a different approach, and record it under
   `Redesigned`. When the same finding returns after two different approaches,
   the next approach follows the practices Redesign order (`practices.md`). The
   ceiling of a phase is 10 rounds, plus 10 for each
   extension. A phase stalls when the same finding returns after two
   different approaches, the last round of the phase's ceiling ends without a
   pass that ends the loop (item 3), or dispatch fails twice without a
   relevant change. A code pass at the last round that does not land under
   Code pass is such a round too. Without a grant
   (Delegated decisions), ask the user to continue or block only for a fix
   that needs a tradeoff the user owns (accepting a known limit, changing the
   Goal or the scope, or a non-local effect), or on a stall. A continue answer
   on a stall extends the ceiling. If no answer is available, record the
   reason and block. Under a grant, decide each tradeoff that the answered
   list of Delegated decisions holds, and ask each question of its kept list,
   as that section says. On a stall under a grant, apply the Stall rule of
   Delegated decisions. After a stall, dispatch the next round only when the
   answer or the Stall rule extended the ceiling; otherwise stop as that
   answer or rule says.

Each round adds one issue comment. The manager response to round k starts with
the heading line `#### Manager response to round <k>`, exactly so, and holds
these lists:

- `Repaired`: one line per fixed finding. Name the finding by its round and
  locator, then the commit or plan line that fixes it. Under the line, list each
  class instance that the repair fixed (Repairs). Each `Repaired` line of a code
  finding also names the rating and kind that the manager reproduced for it
  (Code pass item 2), in every repair round, and the posted response is the
  only record of that rating. Every repaired locator, each class instance
  listed under a `Repaired` line included, carries the rating and kind that the
  manager reproduced for it; a shared rating counts only when the record
  applies it to each locator explicitly.
- `Rejected`: one line per rejected finding. Name the finding by its round and
  locator, then the evidence that rejects it.
- `Transferred`: only when a split moves a finding to a sibling (practices Split
  by area), one line per moved finding and receiving sibling,
  `Transferred: <finding> to #<sibling>`, with the finding named by its original
  round and only the locators that move to that sibling. Each locator of the
  finding has one owner: the one sibling whose line lists it, or this plan when
  it stays. A locator that stays gets its `Repaired` line, its `Rejected` line,
  or both when a redesign fixes one part and rejects another (`Redesigned`). A
  transfer closes no finding: the sibling reproduces it, then repairs or rejects
  it, before its work starts. The next round of the plan then reviews the whole
  export, not a `delta`.
- `Redesigned`: one entry per finding that returned after a repair (item 5): the
  new approach, the approaches that you rejected with their reasons, and the
  evidence. The finding also gets its `Repaired` line for the part that a change
  fixed, and its `Rejected` line for the part that the redesign rejects with
  evidence (practices Redesign order). A finding that the redesign rejects whole
  keeps its `Redesigned` entry and its `Rejected` line, and gets no `Repaired`
  line. A finding with both a `Repaired` and a `Rejected` line keeps both, and
  the next round of the plan or the code is then not a `delta` round.
- `Models`: the models of round k. For each dispatch of the round, write
  `Reviewer model: <provider/model>, <agent>, lens <lens>` and
  `Effort: <level>` from the runtime record of that dispatch. In omp, that
  record is the `model` field of the task result, `provider/model:effort`.
  `<lens>` is the lens of a panel dispatch, or the round mode (`full` or
  `delta`). Then write `Intended route: <value>` from the agent model
  settings, in omp `task.agentModelOverrides` and `modelRoles`. Write
  `Fallback: none` when the runtime record equals the intended route, and
  `Fallback: <intended> to <observed>` otherwise. Write
  `Manager model: <provider/model>` once per response, from your own session
  record: the model that your runtime reports to you. Write `unknown` for a
  value that no runtime record shows. Never take a model from the reviewer
  block or from configuration alone, because a runtime can fall back to
  another model when the configured one fails.

Write no bracketed severity in the response. No line of the response starts
with `critical`, `high`, `severity`, `plan review`, or `code review`, so that no
response line reads as a severity or as a review kind. When a run stops between
rounds, at a block or before the question of item 5 or of the Round ceiling,
first post the pending response as its own comment. When a loop ends on a
pass, post the manager response to that round as its own comment right after
the pass: the pass response. When a plan pass or a code pass ends its loop
with open findings, its pass response holds the rating of each open finding.
Only a pass that files (Plan pass item 3, Code pass item 4) also holds the
line `Follow-up issue: pending`, and a receipt comment records the follow-up
issue URL (Follow-up issues). A v4 plan can keep
the separate repair and rejection comments of contract v4.

Comment check: the helper counts a review or another record only when its
author is the sole assignee of the issue. So right before each issue comment
that the run posts with `gh`, such as a round comment, a pending response, a
pass response, a `Self-review` comment, or a merge record, compare
`gh api user --jq .login` with every assigned actor, users and bots, of the
issue:

```bash
gh api graphql -f query='query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){assignedActors(first:100){nodes{... on Actor{login}}}}}}' \
  -f owner=<owner> -f name=<repo> -F n=<n> --jq '[.data.repository.issue.assignedActors.nodes[].login]'
```

`-f` passes the owner and the repository as strings, also a name such as `123`
or `true`; `-F` passes the issue number as a number.
Post only when that list holds exactly the acting login. Otherwise, or when
the read fails, post nothing and write nothing else to the issue. Run Work
preservation when implementation changed files, and stop as the refusal
`plan #<n> is owned by <login>` does.

Reviewers never fetch the issue. `docks-kit plan review-inputs` writes the
review blocks of the trusted round comment of round k-1, without the manager
response, as `previous.md` in the inputs folder of round k; `<phase>` below is
`plan-review` or `code-review`. From the
manager response to round k, write its `Rejected` list as the rejection file
`<phase>-<n>-round-<k>-rejected.md`, with the first line
`Rejected review findings, round <k>`, and its `Repaired` and `Redesigned` lists as the repair
record file `<phase>-<n>-round-<k>-repairs.md`, with the first line
`Repaired review findings, round <k>`. Skip a file whose list is empty. Write
these files before you dispatch round k+1, and give a delta reviewer each one
that exists.

A plan re-review after a repair may use the plan `delta` mode when the
`plan-reviewer` skill offers it in its `references/delta.md`. Give that round
the inputs that the file names. Otherwise each plan round reviews the whole
export. Every review round, plan or code and full or delta, runs at the
configured effort. In the plugin's benchmark, a plan or code delta round one
effort level lower did not stay within the escaped-defect bound on 20 delta
cases: the upper ends of its 90% intervals were 6.06 (plan) and 7.14 (code)
more escaped known defects per 50 known, against a bound of 2.

A plan pass covers the body that the reviewer read. After `plan=pass`, collect
the edits that change Goal, Steps, Acceptance, or Do not touch, except the edits
that need no round below. Review them together in one plan-review round, in the
`delta` mode when the plan reviewer offers it, with a plan diff from the export
that the pass reviewed. Run that round before the first code that depends on an
edit, or before the next code-review round when that comes first. Collect each
new or changed Research fact that a later step relies on, and review those edits
in one plan-review round before the landing pull request, unless a round of this
rule covers them. A change to the finding inventory or the Dispositions list
needs the round of the first rule, because the gate replays both lists. The
parent edit exemption below does not cover such a change. In
recorded plans, one round for each edit after a pass was a
main cause of extra rounds, and most of those rounds found nothing. A code
repair that adds no decision makes no such edit (Repairs item 4), so it needs no
plan-review round. These edits need no round, and each code-review round until
the next plan pass checks them in its plan diff (Code-review rounds):

- An edit that only adds a path to the Files cell of a step, or appends a step
  with Effect `local`, in any Status, whose Task stays inside the Goal.
- A Research edit that no later step relies on, such as a corrected locator, and
  that keeps the finding inventory and the Dispositions list.
- An edit of a parent that leaves its Goal, Acceptance, and Do not touch
  unchanged, apart from the Mode-line and delegation-line edits that this list
  exempts, and adds only `local` child rows, so a parent skips its re-review
  when its diff since the pass is empty or is such an edit.

- An edit that only sets the Mode line or adds the delegation line (Yolo runs)
  that a yolo invocation decides.
- An edit to Verification Results or Open questions, and a `step` state change.
- An edit that only removes the line of a child after a newer parent event
  (Authority events), because it only removes authority.

Landing currency check: before the landing pull request, and before every
adoption or recovery path that completes code review, compare the live body with
the kept plan copy whose blob the `Reviewed head:` line of the last posted code
round names (Code-review rounds); when that line names no plan copy, no kept
copy has that blob, or the two differ outside Verification Results, Open
questions, and the Status cells of Steps, run a fresh code-review round. Run it
before any completion record is restored or posted and before an existing
`Landing:` line counts. On each merge path, run it after the other checks of
that path: the gates that read the pull request and CI may follow it, and the
final grant read comes last. That
round is a `full` or `panel` round, never a `delta` round. A confirmed finding
of a code-review round that an edit needed a plan-review round sends that edit
to a plan-review round before landing, whatever its rating. Until that round
passes, the pass lands nothing and files nothing under Code pass item 4.

Record user-only decisions in Open questions. Do not invent approval. A grant
answers some of them (Delegated decisions).

The helper finds review records in comments with these rules. The reviewer
agents define the exact block they return, and that block follows these rules.

- The first non-blank line names the kind: `plan review` or `code review`, in
  any case, after optional `#` heading markers. Any suffix, such as `round 2`
  or `round 2, lens correctness`, is allowed. An archive record (Archive) is
  not a review record.
- A comment holds one or more review blocks. A block starts at the first line,
  or at a later Markdown heading line (one to six `#` and a space or a tab,
  indented by at most three spaces) that names the comment's kind. A heading
  after `>` or a list marker is prose and starts no block, but an indented
  heading on a continuation line of a list item does: quote an earlier round in
  a first-column fence. A panel round comment holds one block per lens.
- A verdict line holds `plan-review:` or `code-review:`, then a verdict word.
  A space can replace the hyphen. After quote and list markers, the line
  starts with the label, with only `*`, `_`, or backtick runs between its parts
  and no white space, then white space and the verdict word: the whole token up
  to white space, without closing punctuation at its end (so `pass.2` is one
  token), that is a word (letters and digits joined by hyphens)
  with optional `*` or `_` runs outside and one optional backtick pair right
  around it, so a code span keeps its content. The runs of the label and of the
  word must pair up in order, as in `**Code-review:** pass` or
  `**Code-review: pass**`. Any other line, such as `Code-review:_pass`,
  `Code-review: pa_ss`, or `Code-review: pass2`, reads as an unknown word.
- On each line, the helper ignores Markdown emphasis (`*`, `_`), code marks,
  blockquote markers, and list markers when it reads a kind or a severity. A
  block heading must match as a raw heading line first; only its title is then
  read through emphasis and code marks.
- The helper reads blocks, verdicts, and severities only above the first line
  `#### Manager response to round <k>` that starts at the first column outside
  a fenced code block whose opening fence starts at the first column, in every
  contract version. So a finding that the response quotes cannot change the
  verdict, and a heading that a block quotes in a quote, a list item, an
  indent, or such a fence cannot cut off a later block. A fence that opens after
  spaces is text, so a first-column heading inside it does cut off the rest.

| Verdict input | Plan result | Code result |
|---|---|---|
| `pass`, `ok`, `approved` | `pass` | `pass` |
| `repair`, `changes`, `fixes-required` | `repair` | `fixes-required` |
| `blocked` | `blocked` | `blocked` |

The verdict of a block is its first verdict line of the comment's kind. A line
inside a fenced code block whose opening fence starts at the first column is no
block heading and no verdict line, but a fenced verdict line of the comment's
kind that is stricter than the comment's verdict keeps the stricter verdict, as
a fenced `[high]` does. When every live verdict line is masked, the strictest
masked verdict line counts, unless it is `pass`. A fence inside a quote or a
list item, or an indented fence, is text: put a verdict example in a fence at
the first column. Raw HTML changes where a fence opens and closes and can hold
a line that looks like the response heading, so review text above the manager
response that holds a line that can open raw HTML (`<` and a letter, `/`, `!`,
or `?`, after at most three spaces) reads as `blocked` when it also holds a
first-column fence line or when the comment has a manager response; post it
again without the HTML. A later
verdict line in the same block is prose, such as a quoted verdict of an earlier
round. A verdict line of the other kind does not count. A block without a
verdict line is part of the block before it, and the verdict lines of the other
blocks still count when the first block has none. A comment with no verdict
line of its kind is not a review record. A verdict word outside the table, such
as `pass2`, reads as `blocked`, so no block can make the comment unreadable and
keep an older pass. A
block heading has one to six `#`
and then a space or a tab. The most severe block verdict wins: `blocked`, then
`repair` or `fixes-required`, then `pass`.

A code pass derives as fixes-required when any line contains `[critical]` or
`[high]`, or starts with `critical:`, `high:`, `severity: critical`, or
`severity: high`, in any case. A bare severity word inside finding prose does
not count. Trust requires exactly one issue assignee and a comment author login
equal to that assignee. The latest trusted eligible comment per kind wins,
ordered by `createdAt`; API order breaks ties. Missing trusted reviews derive as
none. There is no body verdict fallback.

A plan pass derives as `repair` unless each finding record above the manager
response, fenced lines too, starts with `[LOW]` and a kind other than
`security_risk`, and, when the comment holds a finding record, its first line
names round 3 or later as `Plan review round <k>`, with a whole round number.
The helper reads each line through emphasis, code marks, and quote and list
markers in any nesting order, and reads the rating and the kind only from the
start of the line. A kind is a whole token: white space, `:`, or the line end
follows it. A finding record is a line that starts with `[`, with `goal_fit`,
`research_gap`, or `security_risk`, or with `critical:`, `high:`, `medium:`,
`low:`, or `severity:`, in any case. A record that does not start with
`[CRITICAL]`, `[HIGH]`, `[MEDIUM]`, or `[LOW]` and then a kind reads as
`repair`. So a wrong pass costs a round and never ends plan review early.
`show <n>` reports the verdict that the helper derives, so a reviewer `pass` can
read as `plan=repair`; Plan pass decides whether a plan pass completes. A
`[blocking]` finding line is a finding record, so it reads as `repair` in every
round; a note line that starts with `Note:` is no record.

### Repairs

Complete each repair before you commit a code repair or publish a plan repair.
In recorded plans, a missed instance of a fixed class, a finding with neither a
repair nor a rejection, and a decision without a step each caused extra rounds.

1. For each finding that names a defect class (`class:`), search for every
   instance of that class: in the candidate for a code finding, and in the plan
   export and each source that the finding cites for a plan finding. Repair all
   instances together, in one commit for code.
2. Record the repairs of round k in the `Repaired` list of the manager response
   to round k (Phases and review comments): each finding that you fixed, with
   the plan line or the commit that fixes it, and under it each class instance
   that you repaired. The delta reviewer of the next round checks the repair
   record file that you write from that list.
3. Before round k+1, account for every finding of round k, and for each locator
   of a finding that a split moves: fixed in the `Repaired` list, rejected in
   the `Rejected` list, or moved to one sibling in the `Transferred` list. A
   finding or locator that a redesign fixes in part and rejects in part keeps
   both its `Repaired` and its `Rejected` line (`Redesigned`). Each moved
   locator has one owner: the one sibling whose `Transferred` line lists it.
   Repair or reject each finding or locator that has none of these. A code pass
   that lands, or a plan pass that completes, needs no repair and no rejection
   for its open findings; Code pass and Plan pass say what its pass response
   records.
4. A code repair that adds no decision edits only paths that a Files cell
   lists, and it changes no plan section except Verification Results. Record
   it in the `Repaired` list of the manager response (item 2) with its
   commit. That record applies to a repair of a numbered review round. A fix
   that the self-review before round 1 makes keeps its record, with its
   commit, in the `Self-review` comment (practices Self-review in code
   review), because no round has a manager response yet. Record in
   Verification Results each check result that it changes, and, when the
   reviewed head changes and the Checklist needs evidence for the new head,
   the renewed result, also when it did not change. It adds no
   step, no Research text, and no plan-review round. A code repair that
   rewords an exact change that Research quotes, but changes no rule, leaves
   Research as it is. A repair that needs a path that no Files cell lists is a
   plan repair: add the path to the Files cell of its step; that edit needs no
   plan-review round, and the next code-review round checks it, as Phases and
   review comments says. A plan repair keeps items 1 and 2: it edits the plan
   and cites the plan line. A decision changes what the plan requires: a Goal
   outcome, a requirement that Research lists, the Task or Done when of a step,
   an Acceptance row, or Do not touch. When an edit adds a decision, add the
   step that carries it out, or extend the Task and Done when of a step that is
   not done yet. The helper keeps a done step done, so a decision that changes
   done work gets a new step.

The `plan-manager` skill (phase 6) adds the test rules of a code repair.

### Code-review rounds

Before each code-review round, commit the candidate on the linked branch. That
commit is the round's reviewed head, and the round's inputs are its bytes:
every input, the full, focus, and delta patches and the path lists of the
base-instructions folder, comes from the recorded commits, never from the
working tree. Before the dispatch, and again right before the round comment is
posted, with `HEAD` at that commit, `git status --porcelain --untracked-files=all`
and `git ls-files --others --exclude-standard` must both exit 0 and print
nothing; they are only stop checks, and their output feeds no input. Right
before the post, the inputs built again from the commits, the
base-instructions folder included, must equal the files that the reviewers
got; otherwise stop, and post no round comment. Name it in the round comment: put one
line `Reviewed head: <sha> base tip <sha> plan copy <oid>`, with the full SHAs
of the head and of the base tip from which the round's inputs were built and the
blob ID of the plan copy that `round-comment` checked against the issue body,
after the last block and before the manager response. The helper reads that line
as text of the last block, so it changes no block and no verdict. Read the
record of a trusted round comment by one rule, for the delta rule, for an
adoption, and for a recovery. First count the candidates in the whole comment: a
candidate is a line that is exactly `Reviewed head: <h> base tip <t>`,
optionally followed by ` plan copy <p>`, where `<h>`, `<t>`, and `<p>` are each
40 or 64 lowercase hexadecimal characters, as a standalone paragraph outside any
Markdown container. A record without `plan copy` names no plan copy. A blank
line or the start of the comment comes before a candidate, and a blank line or
the end of the comment comes after it. A candidate is not in a code fence, does
not start with `>`, and does not continue a quote paragraph, as a line right
below a `>` line with no blank line between does. A comment with exactly one
candidate has a record only when that candidate is the footer: it sits at the
end of the review text, after the last reviewer block, with only blank lines
between it and the end of the comment or, when the comment has the heading line
`#### Manager response to round <j>`, between it and that heading, which is the
boundary. Write the record that way, with blank lines around it. A comment with
no candidate, with two or more candidates, or with one candidate that is not the
footer has no record: no trusted round comment establishes the reviewed head of
its round, and the next round is a fresh round. A comment holds, names, or
establishes a `Reviewed head:` line only as this rule reads it. Name one mode in
each dispatch:

| Mode | Reviewers | Input |
|---|---|---|
| `full` | One `code-reviewer` that covers every lens | The full diff, the base-instructions folder, the plan export, the issue number, and the round number |
| `panel` | Three `code-reviewer` dispatches in one message, one per lens: `correctness`, `spec-and-tests`, `text-and-safety` | The full diff, a focus diff for the lens, the base-instructions folder, the plan export, the issue number, and the round number |
| `delta` | One `code-reviewer` | The delta diff, the previous round's comment file, the rejection comment file and the repair record file of that round if they exist, the base-instructions folder, the plan export, the issue number, and the round number |
| Each mode, after edits that need no round | As its mode | The inputs of its mode and the plan diff (below) |

The full diff holds the candidate since the merge base with the default branch.
When the plan changed after its last plan pass by edits that need no round
(Phases and review comments), each code-review round until the next plan pass
also gets the plan diff `plan.diff` that `review-inputs` writes: the patch from
the blob of the pass's `Reviewed export:` line to the blob of the round's plan
copy, written as the currency check of Plan pass writes its patch, with a
`plan diff sections:` line that names the changed sections, the text before the
first heading included, and whether only Verification Results, Open questions,
and Status cells changed (`exempt only`).
`round-comment` builds it again and posts nothing when the latest plan pass or
the patch differs from the inputs. State in each dispatch whether the plan diff is required; a
required plan diff that a reviewer cannot read blocks the round. The
`spec-and-tests` lens of a `panel` round, or the one reviewer of a `full` or
`delta` round, checks each edit in it against the edits that need no round and
reports every other edit as a `Spec` finding.

A focus diff holds the changed paths in the scope of its lens:

| Changed path | Focus diff |
|---|---|
| Test path: under a `test`, `tests`, `spec`, `__tests__`, or `fixtures` folder, or with `.test.` or `.spec.` in its name | `spec-and-tests` |
| Prose path: `.md`, `.txt`, or `.rst` | `text-and-safety` |
| Configuration path: `.json`, `.yml`, `.yaml`, or `.toml` | `correctness` and `spec-and-tests` |
| Every other path | `correctness` |

A path that matches more than one row goes into each of their focus diffs. When
no changed path falls in the scope of a lens, that lens gets the full diff as
its focus diff. The delta diff runs from the previous round's reviewed head to
the current reviewed head. The base-instructions folder holds the merge-base
copy of each `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` at the root and in each
parent folder of a changed path of the full diff, and a `MANIFEST` of the
checked paths. The `plan-manager` skill (phase 6) builds it. The
`code-reviewer` skill defines what each lens and the delta round check.

Round 1 is a `panel` round, whatever the size of the full diff. It is a `full`
round only in a runtime that cannot run three reviewers at the same time. In
the plugin's benchmark, a panel found more defects than one reviewer in about
the same round time, for about twice the tokens. In plan #367, the panel of
round 1 found 18 findings, and each later delta round found 2 to 7, at about
the same repair cost per round. Count the size of a diff as added plus removed
lines, for example the sums of `git diff --numstat`.

Start every panel dispatch with the same shared text: the paths, the issue
number, the round number, and the plan export. Put the lens line last, so the
runtime can reuse the prompt prefix.

Before the repairs of a panel round, treat findings of different lens blocks
whose file and line ranges overlap as candidate duplicates. Merge two reports
only when the reproduction shows the same defect: the same failure and the
same fix. The merged finding takes the highest severity of its reports and
gets one `Repaired` or `Rejected` line, or both when a redesign fixes one part
and rejects another (`Redesigned`). Each of its lines names each merged locator
that it covers (round, lens, and line), and every merged locator stays on at
least one line. Separate defects at one location keep their own evidence and
their own `Repaired` or `Rejected` lines. The posted lens blocks stay
unchanged.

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

When a reviewer fails or returns no block with a verdict line, dispatch it
again before you post the round.

When a code reviewer returns `blocked` because it left hunks of the diff of its
mode unread (the `code-reviewer` skill, Round modes), dispatch it again before
you post the round, with the same inputs and the unread paths that its block
names. Count each such block as a failed dispatch. A second such block from
that reviewer on the same reviewed head is the second failed dispatch without a
relevant change: follow step 5 of the review loop. A `blocked` verdict for
another input keeps the route of plan-manager phase 6: resolve that input
before you request a verdict.

Dispatch every lens and every delta round as the `code-reviewer` agent. A
per-agent model setting, such as omp `task.agentModelOverrides.code-reviewer`,
then applies to each of them.

### Plan pass

Apply this rule to every plan-review pass, with or without a grant. An open
finding is a finding of the pass that the manager does not reject with
evidence. The helper reads a pass with a `[blocking]` finding line as `repair`,
as the verdict rules in Phases and review comments say. Item 1 applies only
when, right before the pass response, the review evidence of the round is
verified and current (below): a fresh export has the reviewed bytes or differs
only by edits that need no round. Item 3 applies only when, right before the
pass response, a fresh export has the reviewed bytes: `git --no-replace-objects
hash-object --no-filters <fresh file>` prints the `<oid>` of the round's
`Reviewed export:` line, and `follow-up` checks the same bytes again before it
creates the issue. Otherwise post no pass response and file nothing, and run a
fresh round on the current export.

1. A pass with no open finding completes. Its notes count toward no verdict. A
   graded note names its finding kind after `Note:`; an observation that a delta
   round leaves outside its scope names none, and the manager leaves it.
2. Before a pass completes, check each graded note with the Grade table of the
   `plan-reviewer` skill. A note that the table grades `blocking` is an open
   finding; record its grade and its evidence in the manager response to that
   round.
3. A `Plan pass: item 3` record, which an earlier contract wrote for a pass
   whose open findings all stayed `LOW` from round 3, stays valid on an adoption
   or a recovery, with its filing as Follow-up issues says. No new pass
   completes under item 3.
4. Every other pass does not complete. Repair each reproduced finding as
   Repairs says, reject the others with evidence, and start the next round as
   review loop item 4 says.

Apply the graded notes of a pass that completes without a plan-review round. A
note that changes no reviewed work goes into the code or into Verification
Results; a note whose fix edits Goal, Research, Steps, Acceptance, or Do not
touch follows the rules for edits after a pass in Phases and review comments.

The pass response of a pass that completes holds the line
`Plan pass: item <i>, round <k>`, where `<i>` is the item that completes it
and `<k>` is the round of the pass. The review evidence of round `<k>` is
verified and current when the trusted round comment of round `<k>` holds
`Reviewed export: plan-review round <k> blob <oid>`,
`git --no-replace-objects cat-file -t <oid>` prints `blob`, and a fresh export
is the same bytes or differs only by the edits that need no round (Phases and
review comments). The fresh export is the same bytes when
`git --no-replace-objects hash-object --no-filters <fresh file>` prints
`<oid>`; a blob ID is the only identity of the reviewed bytes, and the check
needs no diff and no SHA-256 tool. Only when the IDs differ, store the fresh
export with `git hash-object --no-filters -w <fresh file>`, which prints
`<fresh oid>`, and run, from the repository root,
`git --no-replace-objects -c diff.relative=false diff --no-relative --no-ext-diff --no-textconv --exit-code <oid> <fresh oid>`.
It must exit 1 with a complete patch between the two blobs, and the edits come
from that patch. Any other exit, an empty patch, or a comparison that did not
run to its end is invalid evidence. A kept file, a sidecar, or a local copy is
no proof of the reviewed bytes. Plan review is done, also on
an adoption or a recovery, only when `show <n>` reports `plan=pass`, round
`<k>` is the latest trusted plan review, its review evidence is verified and
current, the trusted pass response to round `<k>` holds its `Plan pass:`
line, for `Plan pass: item 3`, its filing is resolved (Follow-up issues), and,
for a gated plan (Disposition gate), its record comment follows that response
and, for item 3 filed through a pending response, the receipt of its filing;
a legacy pass response that holds its `Follow-up issue: <url>` line needs only
the record comment after it. On an adoption or a recovery, run
the filing check of Follow-up issues before any write; when it stops, stop.
When that check passes, the review evidence of round `<k>` is verified and
current, and a gated plan holds the pass response, and for a
pending-response filing its receipt, but not its record comment, post the
record comment with `record`; post no new
response and file nothing again. A current `plan=pass` whose evidence is
verified and current but whose pass response is missing resumes round `<k>`
only when that check passes: apply Plan pass to it. A `repair` or `blocked`
verdict keeps its route (review loop item 4). Dispatch a fresh plan-review
round on the current export when that evidence is missing, invalid, or stale
(no `Reviewed export:` line, no stored blob, or another body), or when a new
grant needs a plan-review round (Ultra-yolo runs). A
`security_risk` finding never goes to a follow-up issue, because the helper
reads a pass that holds one as `repair`.

### Code pass

Apply this rule to every code-review pass, with or without a grant. An open
finding is a finding of the pass that the manager does not reject with
evidence.

1. A pass with no open finding lands.
2. Before a pass lands with open findings, reproduce each open finding. Check
   its reach and its impact with the Severity and verdict rubric of the
   `code-reviewer` skill, also for a finding that the reviewer marked
   `Unreached:` or `Hypothesis:`. Search again for callers, fixtures, and
   documented inputs that reach the fault, such as a documented command that
   can pass an empty value. A `Hypothesis:` finding stays at most `MEDIUM`
   unless a caller, a test, a fixture, a CI log, or a Verification Results line
   shows its inferred step. Apply this check on the current head to each open
   finding of the pass, before item 4, 5, or 6 decides the route. Record the
   rating and its evidence for each open finding in the manager response to
   that round.
3. A pass with an open `Security` finding does not land in any run, also at
   the last round of the ceiling. A `Security` finding never goes to a
   follow-up issue, also in a private repository, because a private
   repository can become public. Fix the finding and review again, or stop as
   Published text in Yolo runs says when a write would make the finding
   public. The review after the repair follows the ceiling and the stall rule
   of review loop item 5.
4. In any round, a pass lands when it holds an open finding, no open
   `Security` finding, and no confirmed `HIGH` or `CRITICAL` finding after the
   check of item 2, unless it enters item 5. Change no reviewed byte for its
   open findings. It files the one follow-up issue of the code phase, which
   lists each open finding of the pass once, as Follow-up issues says. When an
   earlier round of the phase filed that issue, the pass reuses it as Follow-up
   issues says, and each open finding that the issue does not hold goes under
   Open findings in the run summary. A pass with a confirmed finding that an
   edit needed a plan-review round does not land under this item and files
   nothing: it follows item 6.
5. The first pass of the code loop that holds a finding that the manager
   reproduced as `MEDIUM` `Bug` in product code, a path that is neither a test
   path nor a prose path of the focus table in Code-review rounds, enters item
   5: it lands nothing and files nothing. It is a repair round: repair or
   reject each open finding of that pass as Repairs says, and post its manager
   response with the next round, as for any repair round. A pass is that first
   pass when no earlier pass of the code loop has, in its posted manager
   response, a `Repaired` line of a finding that the manager reproduced as
   `MEDIUM` `Bug` in product code; a `Rejected` line does not count, and the
   run reads this from the posted responses and keeps no record of it. For
   the current pass, as for an earlier one, a finding counts only when a
   locator of it in product code was itself rated `MEDIUM` `Bug` on
   reproduction; the rating of a group, or of a locator outside product code,
   does not count. An earlier `Repaired` line that names no reproduced rating,
   such as one written before this contract version, counts as no item 5 pass,
   so the current pass may enter item 5; the tag of a reviewer never stands in
   for the rating of the manager. A later pass with such findings goes to item
   4 or item 6. A pass lands
   only as `show <n>` derives it: a posted `[HIGH]` or `[CRITICAL]` tag reads as
   `fixes-required`, also when the manager rejects that finding with evidence,
   and no adjudication overrides the tag. After such a rejection, run a fresh
   round, a `delta` round with the rejection comment file only when Code-review
   rounds allows one. A confirmed `HIGH` or `CRITICAL` finding or an open
   `Security` finding follows item 6.
6. Every other pass does not land: it holds an open `Security` finding or a
   confirmed `HIGH` or `CRITICAL` finding. Fix each reproduced finding as
   Repairs says and reject the others with evidence. For a confirmed finding
   that an edit needed a plan-review round, run that round before the pass lands
   or files; after it passes, run a fresh code-review round against the new plan
   pass instead of applying Code pass to this pass again. The next round follows
   the ceiling and the stall rule of review loop item 5, like every round.

The pass response of a pass that lands holds the line
`Landing: Code pass item <i>, reviewed head <sha>`, where `<i>` is the item
that lands it and `<sha>` is the reviewed head of that round. Only items 1 and
4 land. A `Landing: Code pass item 5` line, which an earlier contract wrote at
the last round of the ceiling, lands nothing: on an adoption or a recovery,
gated or ungated, that round needs a fresh round on the current head, as
Code-review rounds says. `show <n>`
reports only the verdict of the reviewers, so `code=pass` alone does not end
code review. On an adoption or a recovery, run the landing currency check of
Phases and review comments before any record below is posted, restored, or
counted; when it fails, run a fresh `full` or `panel` round. Code review is
done, also on an adoption or a recovery, only when
`show <n>` reports `code=pass`, the trusted pass response of that round holds
the `Landing:` line for the current reviewed head, the trusted round comment
of that round holds the `Reviewed head:` line with that head and the current
base tip, the default-branch tip of a new fetch, for
`Landing: Code pass item 4`, its filing is resolved (Follow-up issues), and,
for a gated plan (Disposition gate), its record comment follows that response
and, for item 4 filed through a pending response, the receipt of its filing;
a legacy pass response that holds its `Follow-up issue: <url>` line needs only
the record comment after it. On an adoption or a recovery, run
the filing check of Follow-up issues before any write; when it stops, stop.
When that check passes, that round reviewed the current head on the current
base tip, and a gated plan holds the pass response, and for a
pending-response filing its receipt, but not its record comment, post the
record comment with `record` before the
gate; post no new response and file nothing again. A raw `code=pass` without both lines continues the
loop once that check passes. Apply Code pass to that round only when the landing
currency check of Phases and review comments passes and that round reviewed the
current head on the current base tip. When the latest plan pass is newer than
the latest code round of the loop, a recovery or an adoption runs a fresh code
round and applies Code pass to no older round. That round, like every code round
after a plan pass newer than the previous code round, is a `full` or `panel`
round, never a `delta`. The `Reviewed head:` line of the
trusted
round comment shows which head and base tip a round reviewed; a round comment
without that line cannot establish them. When the round comment has no such
line, when the head or the base tip changed after that round, also when an
update from the default branch left the head unchanged, or when the run cannot
establish which head the round reviewed, dispatch a fresh round on the current
head as Code-review rounds says. When no trusted round comment establishes the
previous reviewed head, that fresh round has no previous head: it gets no delta
diff, runs as a `full` or `panel` round, and keeps the next round number.

A replay of the recorded loops in #305 bounds the effect of items 4 and 5: at
most 35% to 47% fewer code rounds.

### Follow-up issues

Only a plan pass that completes under Plan pass item 3 (`Plan pass: item 3`)
or a code pass that lands under Code pass item 4 (`Landing: Code pass item 4`)
files a follow-up issue: one issue that lists its open findings. Every other
pass files nothing and holds no `Follow-up issue:` line. The run decides only
from its own trusted comments, the review blocks, and the timeline of the plan
issue; a trusted comment's author is the sole assignee as the comment check
says. It never searches issues, never reads the body of another issue, and
never edits, closes, or retitles an issue. The one-session rule (Status,
ownership, and frozen state) keeps a second session from filing for the same
pass.

A filing runs only in the session that posted the passing review block of the
round, directly after Plan pass or Code pass decides that the pass files:

1. Run the comment check, then post the pass response, which starts with this
   pending header, each line exactly as shown: `#### Manager response to round <k>`,
   a blank line, the pass line (`Plan pass: item 3, round <k>` or
   `Landing: Code pass item 4, reviewed head <sha>`), a blank line,
   `Follow-up issue: pending`, and a blank line. The rating of each open
   finding follows the header, with no other pass line or pending line;
   item 2 gives the start that `follow-up` accepts. `gh issue comment` prints
   its URL; `<c>` is the number after `#issuecomment-`.
2. Right before the issue, write its body to `<file>` and run, in the plan
   repository:
   `docks-kit plan follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase <phase> --round <k> --title 'Follow-up review findings (#<n>, <phase> pass round <k>)' --body-file <file> --reviewed-blob <oid>`,
   where `<host>/<owner>/<repo>` is the plan repository that Plan target
   verified, on the host of its issue URL, `<phase>` is `plan` or `code`, `<k>`
   is the round of the pass, and `<oid>` is the blob ID of the round's
   `Reviewed export:` line for a plan pass and `-` for a code pass. The body
   links the plan issue as `<owner>/<repo>#<n>` and lists each open finding
   with its round, its locator, and its rating. The command resolves the token
   of `<host>` once with `gh auth token` and gives it to its reads and its
   create as their only credential, in their environment only. Its
   paginated read on `<host>` returns on every page the acting login, the
   repository, the issue URL, the plan body, and every assigned actor with
   their count, compared on every page, and the pages return every comment; it
   refuses a page that names another repository or issue URL, or whose login,
   body, or actors differ from the first page. A final read right after it
   returns the same facts and comment `<c>` by its node ID, and only that read
   authorizes the issue: it refuses facts that changed and a comment `<c>` that
   is gone or changed. It creates the issue in
   `<host>/<owner>/<repo>` only when the body holds the plan marker, the login
   is the sole assigned actor, comment `<c>` is an unedited comment of that
   login that starts with the pending header of item 1 for `<phase>` and `<k>`
   (line 3 is `Plan pass: item 3, round <k>` for `plan` or
   `Landing: Code pass item 4, reviewed head <sha>` with a `<sha>` of 40 or 64
   lowercase hex digits for `code`; line 6 is blank or the end of the comment),
   split at CRLF, LF, or a bare CR, no later line of it, after trimming, is
   `Follow-up issue: pending` or a pass line of either phase (a code pass line
   with such a head), and, for a plan pass, the body bytes, which are
   the bytes that `export` writes, have the blob ID `<oid>`. It prints the
   issue URL and exits 0; from docks-kit 0.33.17, output that is not an issue
   URL (below) exits 3. Exit 1 means that it created nothing; exit 3 means
   that it started the create and its result is unknown, so an issue may
   exist. After any exit other than 0, never run it again: stop, report the
   plan and the exit, and leave the pending response for the filing check,
   which stops every later reader.
3. In the next tool call, run the comment check and post the receipt: a
   comment whose first line is `Follow-up issue: <url>`, with the URL that
   `follow-up` printed, and whose second line is `For: <c>`. Before docks-kit
   0.33.17, first check that the printed URL is an issue URL (below); when it
   is not, post nothing, stop as after exit 3, and never run it again. For a gated plan,
   post the record comment of the pass after this receipt (Disposition gate).

A filing is resolved when its trusted pending response, whose `fullDatabaseId`
is `<c>`, has a later trusted receipt whose second line is `For: <c>`, compared
as decimal strings; any other receipt is not its receipt. A pass response that
itself holds `Follow-up issue: <url>`, as earlier docks-kit versions wrote it,
is resolved too. An issue URL is `https://<host>/<owner>/<repo>/issues/<n>`
exactly as the URL Standard parser writes it back: no user, password, port,
query, or fragment, and no dot segment or case change. The output of
`follow-up`, a receipt, the inline URL of an earlier response, and a record
each hold one, checked with no network request. In a receipt, the inline
evidence of an earlier response, or a record, a line that starts with
`Follow-up issue:` is such a field whatever follows; one without exactly one
space and then an issue URL, or with U+2028 or U+2029 in it, refuses. After
any pass response and before its record, a comment whose body starts with
`Follow-up issue:` is a receipt candidate. After a pass that files nothing it
refuses; otherwise it refuses unless its line breaks are LF or CRLF and, without
at most one final line ending, it is exactly two lines: that line and `For: <c>`.

A plan files at most one follow-up issue for each phase. Before item 1, read
the trusted comments: when an earlier round of the same phase has a pass
response with `Plan pass: item 3` or `Landing: Code pass item 4` whose
filing is resolved, a later pass of that phase under the same item files no
issue. Its pass response holds, after the pass line and a blank line, one
line `Follow-up issue: <url>` with the URL of that filing, the form that
earlier docks-kit versions wrote, and no `Follow-up issue: pending` line; it
needs no receipt, and for a gated plan its record comment names the same URL
(Disposition gate). List each open finding of the later pass that the issue
does not hold under Open findings in the run summary.

Filing check: every later reader runs it before its first write, and it
decides for them whether a filing may have started. The later readers are a
resume, an adoption, Startup of Ultra-yolo runs before its Goal write and
grant post, the landing replay of a plan's dispositions, recovery after
compaction, and every child path that writes on its parent: a split (practices
Split by area), whose `new --parent` creates and links a sibling and whose
separate `edit` appends its Steps row, a
child start (the parent row `in-flight`), a child retirement (the row
`skipped`), and a child landing (the row done, a Verification Results line, or
the parent archive). A child path runs the check on the parent before its
first parent write, also when the run reached the parent only through the
child. The
check decides only from the records of one paginated read of the plan
issue's URL, assigned actors, and timeline on the host `<host>` that Plan
target verified, with `--hostname` for the host, `-f` for the owner and the
repository, and `-F` for the issue number:

```sh
gh api graphql --paginate --hostname <host> -f owner=<owner> -f repo=<repo> -F n=<n> -f query='query($owner: String!, $repo: String!, $n: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { issue(number: $n) { url assignedActors(first: 100) { totalCount nodes { ... on Actor { login } } } timelineItems(itemTypes: [ISSUE_COMMENT, COMMENT_DELETED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT], first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { __typename ... on IssueComment { fullDatabaseId author { login } createdAt lastEditedAt body } ... on CommentDeletedEvent { createdAt } ... on AssignedEvent { createdAt } ... on UnassignedEvent { createdAt } } } } } }'
```

The issue's `assignedActors`, users and bots as the comment check reads them,
decide which comments are trusted: a trusted comment's author is the sole
assigned actor. Each comment record gives its ID (`fullDatabaseId`, a
decimal string, which can exceed the 32-bit `databaseId`), its author, its
creation time, its edit state, and its body. The round verdicts, the
responses, the receipts, and their order come from those bodies and times,
with no other read. The check stops the reader, with no post, no edit, and no
issue, and reports the plan so that the user can check whether an issue
exists, when:

- the read fails or does not reach its last page; a page whose issue `url` is
  not `https://<host>/<owner>/<repo>/issues/<n>`; ownership cannot be
  established: a page whose `assignedActors` has a `totalCount` other than 1
  or no login, or pages that name different actors; the timeline holds an
  `AssignedEvent` or `UnassignedEvent` later than the first review round
  comment of the plan (the first comment of any author that holds a review
  round heading), or with the same `createdAt` in any list order, because then
  an earlier owner can have filed; the
  timeline holds any `CommentDeletedEvent`, which does not name the deleted
  comment; or a comment of any author, a former assignee included, was edited
  (its `lastEditedAt` is not `null`), because an edit can hide a review round
  or a response;
- a round of the plan phase from round 3 or later, or of the code phase in any
  round, whose round comment reads as a
  pass, by the verdict that `show <n>` derives from all its blocks, and holds a
  finding line has no trusted manager response to that round
  (`#### Manager response to round <k>`, in its own comment or after the
  blocks of the next round). The check covers every such round, not only the
  latest: under docks-kit 0.33.15 or earlier, a filing created its issue
  before its pass response;
- a trusted manager response with `Plan pass: item 3` or
  `Landing: Code pass item 4` has no receipt bound to it and holds no
  `Follow-up issue: <url>` line;
- a trusted comment that holds a `Follow-up issue: pending` line anywhere,
  which may be a pending response in any form, has no receipt bound to it.

Plan pass and Code pass count a `Plan pass: item 3` or
`Landing: Code pass item 4` as complete only with a resolved filing. On a
resolved filing, report its URL and create nothing. Report a stop in the
in-session final report only.

## Helper commands and output

Run `docks-kit plan <command>`. The command needs docks-kit 0.26.0 or later, and
`docks-kit update` installs it. The ultra-yolo grant form of Ultra-yolo runs
and the body hashes of the `authority:` line need docks-kit 0.33.15 or later.
The plan-review verdict of `show`, `follow-up`, and the records that Follow-up issues
checks need docks-kit 0.33.16 or later. The dispositions command needs docks-kit
0.33.17 or later and Git 2.45 or later, the first Git that can turn off lazy
fetches. The `land-check` and `land-confirm` commands need docks-kit 0.33.18 or
later; the gate 6 replay of `land-check` on a gated plan also needs Git 2.45.
The record of both merge paths, the confirmation that `archive --pr` checks,
and gate 2 on a re-run attempt need docks-kit 0.33.34 or later, and so does a
round of 2 or more after a posted response to the round before it. The landing
files of `land-check`, `land-confirm`, and `archive --pr` sit in the common git
folder, which Git 2.31 or later finds (`git rev-parse --path-format`):
`land-confirm` and `archive --pr` refuse an older Git.
The `review-inputs` and `round-comment` commands need docks-kit 0.33.20 or
later and Git 2.45 or later, because they read Git objects with lazy fetches
turned off. A code filing before round 3, in `follow-up` and in `dispositions`,
needs docks-kit 0.33.28 or later. The `record` command and the plan diff of
`review-inputs` need docks-kit 0.33.32 or later; `review-inputs` names an edit of
the text before the first heading from docks-kit 0.33.33 on. `edit` and
`review-inputs --kind plan` refuse a gated body that the disposition gate
refuses, and `new`, `edit`, `status`, and `step` refuse a body above 65,536
characters, from docks-kit 0.33.35 on.
By run type: every run needs docks-kit 0.33.34 and Git 2.45, because each review
round runs `review-inputs` and `round-comment`, each record comes from `record`,
a code pass can file in any
round, and the gate takes the Steps edits that need no plan-review round. A run
checks its minimums before its first write: it runs `docks-kit --version` and
`git --version`, and when either is older, it stops and names the tool to
upgrade, docks-kit (`docks-kit update`) or Git. These checks cover every plan of
the run; a yolo or ultra-yolo run runs them before any `new` and any Startup
write. In the checkout of the docks-kit repository itself, every helper command
and these checks run through the checkout launcher `./docks-kit`, as the gate
row does, for the whole run; any other repository runs the installed
`docks-kit` for the whole run. `<n>` is an issue number, optionally prefixed
with `#`. The header strip
is `#<n> · <status> · <title> · <url>`.

| Command | Result on stdout |
|---|---|
| `new --title <t> --goal <g> [--mode <m>] [--label <name>]... [--parent <n>]` | `plan created: #<n> <url>`; assigns @me and labels plan plus drafting; with `--parent`, adds the plan as a sub-issue of `<n>`, an open plan that you own |
| `show <n> [--body]` | Header strip, then `reviews: plan=<verdict> code=<verdict>`, then one `grant:` line (Delegated decisions, Grant check), then one `authority:` line, `authority: latest comment <id> sha256 <hex>` or `authority: none`, whose `latest comment` field names the latest trusted authority event on the plan issue itself, with the SHA-256 of its body as UTF-8 in lowercase hexadecimal, and is the only source of `Prior event:` (Ultra-yolo runs); only when a linked child grant is in force, the line ends with ` parent comment <id> sha256 <hex>` for the parent event that the child event names; a parent event that ends a child grant shows only in the `grant:` line, then one `child #<c> · <status> · <title>` line per child, then advice; with `--body`, the helper reads the plan issue twice more after its parent and comment reads, and only when those reads show the same body, owners, parent link, and trusted authority events, it sends only these metadata lines to stderr, with no advice, and the body of the first read to stdout; otherwise it exits 1 with `plan #<n> changed while show read it (<what>)` and prints nothing on stdout; the result uses the values that each request returns, and the rechecks only add refusals |
| `export <n>` | Absolute path to `plan-<n>.md` in the scratch directory |
| `edit <n> --file <path>` | Header strip, `changed: <k> line(s)`, `-old` and `+new` lines, then advice |
| `status <n> <status> [--reason <text>]` | `plan #<n> status: <old> -> <new>` |
| `step <n> <id> <status>` | `plan #<n> step <id>: <old> -> <new>` |
| `list [--status <s>]` | `<status>\t#<n>\t<title>`; open first, then closed, each in ascending number order; prints advice when it reaches 500 plans |
| `archive <n> --pr <pr>` | `plan #<n> finished (closed by <pr-url>)`; waits up to about 60 s for GitHub to close an open plan, closes it as completed when GitHub does not, removes stale phase labels, and posts the archive record; before any write, refuses a pull request with a deviation mark of `land-confirm`, and a merge commit of other than one parent whose current land-check record has no matching confirmation, each with the `land-confirm` run that recovers it (Archive) |
| `archive <n>` | For a parent: `plan #<n> finished (all <k> children finished)`; claims an unassigned parent before its close, and posts the archive record |
| `retire <n> --reason <t>` | `plan #<n> retired`; closes as not planned and removes phase labels |
| `reopen <n> --pr <pr>` | Contract v3 and v4 only: `plan #<n> reopened: <status>`; `plan #<n> is open: <status>` when the plan is already open again; `pull request #<pr> does not close plan #<n>; nothing to reopen` when that pull request does not close the plan |
| `follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase <plan\|code> --round <k> --title <t> --body-file <f> --reviewed-blob <oid\|->` | The URL of the new issue; one token of `<host>` for every call, one paginated read whose every page shows the same acting login, repository, issue URL, body, and assigned actors with their count, a final authorization read of those facts and comment `<c>`, then `gh issue create` in `<host>/<owner>/<repo>`, only as Follow-up issues item 2 says; a refusal exits 1 and creates nothing; a create that started and failed exits 3 with `the create result is unknown; do not retry` |
| `dispositions <n> --export <file> --head <sha> --export-blob <oid> --round <K> --list` or `... --results <file>` | With `--list`: `closes: <identities>`, `row <id>: <command>` per mapped row, the run instruction, and the results header. With `--results`: `row <id>: pass` or `row <id>: fail (status <s>)`, then `<id> fixed: <rows>`, `<id> open: <rows>`, or `<id> rejected: <evidence>` per ID and rejected part; exit 0 only when none is open (Disposition gate). It runs no row; a failed input check refuses |
| `land-check <n> --pr <pr> --run <id> --attempt <k> --head <sha> --base <sha> --workflow <path> --checklist <file> --grant <id>:<sha256> --export <file> --export-blob <oid> [--parent-grant <id>:<sha256>] [--round <k> --results <file>]` | `gate <i> <name>: ok ...` per gate of Merge without the question, in order, in one call; the reviewed export decides gatedness, and gate 6 runs the partial filing check and the replay of the gate row only for a gated plan, and the linked-issue read for both. Before `land-check`, run the full filing check of Follow-up issues, its historical condition included. For `land-confirm`, once gate 1 reads the pull request open it removes the landing files of that pull request, and it records the host, repository, default branch, head, base, and the path `question` once gate 1 holds, and the path `unattended` after gate 8; a stop with another action than `ask the merge question` removes the record, and a gate 1 stop before the open read, as on a merged pull request, leaves every landing file. Then `land-check: all gates hold; ...` (exit 0). On stderr: `land-check: gate <i> <name> failed: <reason>; <action>` with the action of Gates that differ, or `land-check: refused: <reason>; ask the merge question` (exit 1). It sends no merge |
| `land-confirm --pr <pr> --merge <sha> --base <sha> --head <sha>` | `check <i> <name>: ok` per landing check after a merge, against the record that `land-check` wrote for that pull request, head, and base, then, after it removes the deviation mark of an earlier run and writes the confirmation `land-<pr>.confirmed` that `archive --pr` requires, `land-confirm: the landing holds (<path> path)` (exit 0) with the path of the record. On stderr, every refusal ends with `report a landing deviation and run no later step` (exit 1); a missing record or a failed check writes the deviation mark `land-<pr>.deviation` first, and a malformed flag, a Git older than 2.31, or a landing folder that cannot be found writes none; a run whose four checks hold clears that mark. A landing that holds but whose confirmation cannot be written ends with `run land-confirm again before archive` (exit 1): no deviation and no mark, and one more run can write it; when that run fails the same way, report the write failure and run no later step, as a landing gets at most two runs. The landing files sit in `docks-review` of the common git folder; it needs Git 2.31 or later |
| `review-inputs <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> [--head <sha> --base <sha> [--prev <sha>] --instructions <folder>]` | Writes the inputs of a round for the `--repo` target into a folder named by the SHA-256 of its record, and prints its paths and the delta facts: plan, the export, its blob and local ref, and the plan diff from round k-1; code, with no fetch, the full, focus, and delta patches of the given commits, the plan copy, the plan diff from the blob of the latest plan pass with its changed sections, written only when the plan copy differs from that export (`plan diff: none (...)` otherwise), and the SHA-256 of each base-instructions file; both, `previous.md`. Git reads fetch no missing object. A code round refuses when the latest plan pass has no stored export or a malformed `Reviewed export:` line. A refusal creates no review inputs, and an identical rerun leaves the folder unchanged |
| `round-comment <n> --repo <host>/<owner>/<repo> --kind <plan\|code> --round <k> --inputs <folder> --block <file>... [--response <file>] [--instructions <folder>]` | Checks the inputs, the commits, the rebuilt base-instructions folder, the blocks, and the response; with the host credential pinned, reads the plan and its comments page by page and then once more, and from that last read checks the sole assignee, that the body equals the dispatched export, and, from round 2, that the response to round k-1 comes either from `--response` or from a trusted comment of its own, never both (review loop item 2); joins their exact bytes with the evidence line; reads the comment with the grammar of Disposition gate; runs the comment check; posts. Prints `round-comment: refused: <reason>` (exit 1, nothing posted), `round-comment: posted ... comment <id>` (exit 0), or `round-comment: unknown: ...` (exit 3: reconcile with the issue comments before any retry) |
| `record <n> --repo <host>/<owner>/<repo> --phase <plan\|code> --round <k> [--file <record>] [--print]` | Builds the record comment of the pass of round `<k>` of a gated plan from the plan, its comments, and the reviewed export of the latest plan pass in the object store, with the readers of Disposition gate, and checks it as the gate reads it. Refuses a `--file` record or a record comment of the window that differs, naming the first differing line. Prints the record (`--print`), `record: posted the record of <phase> round <k> of plan #<n> as comment <id>` (exit 0, posted once as `round-comment` posts, or found in the window), `record: refused: <reason>` (exit 1, nothing posted), or `record: unknown: ...` (exit 3: reconcile with the comments before any retry) |

With `show --body`, only the body goes to stdout; all metadata lines go to stderr.
Render a body for the user only when they name the plan and ask to see it.
After a write, report the header strip and changed lines, not the full body.

Scratch lives at `git rev-parse --git-path docks-review`, with directory mode
0700. Export writes the body and a `.origin` sidecar containing its sha256 hex
plus newline, with sidecar mode 0600. The digest detects staleness; it grants no
permission. Edit validates provenance, normalizes the file, applies the freeze,
writes the remote body, and then refreshes the sidecar. A failed remote write
leaves the sidecar unchanged, so the same file stays valid for a retry.
Re-export after remote changes.
Keep scratch and machine paths out of durable records. No queue file is tool input.

## Normalization, advice, and refusals

Writes set the v5 marker until work starts. After that, a v5 plan keeps v5, and
a v3 or v4 plan gets v4. Writes also set canonical heading and token case, lowercase ids with
hyphens changed to underscores, and trimmed trailing whitespace. U+2014 becomes
` - ` with doubled spaces collapsed. Missing or unknown Mode becomes plan-only.
Unknown Effect and Status tokens remain in the record and produce advice. A
literal pipe inside a table cell is written `\|`. A row that does not parse to
eight cells is kept verbatim by `status`, and it blocks `edit` and `step`, so a
rewrite never drops the row. Once work has started, `edit` also refuses while
the current record holds such a row. A duplicate or unknown `##` heading blocks every body write; a retired `## Review` heading is dropped on the next write. An explicit `--mode` on `new` outranks any Mode line inside `--goal`; otherwise the last unfenced, unindented Mode line in Goal is the decision.

Advice prints `advice: <text>` on stdout and exits 0. It covers absolute machine
paths, a Research section that is empty or holds only `_Not researched yet._`
after drafting,
defaulted Mode, unknown Effect or Status, an unfinished dependency when a step
moves to in-flight or done, two steps that share a Files path with no Depends
chain, an `edit` that changes Goal, Research, Steps, Acceptance, or Do not touch
after a trusted plan pass (in a Goal that holds the yolo delegation line, the
Mode line and that line do not count), and every non-local Effect of a step
that is not `done` or `skipped` as an in-session permission reminder. A machine path
points into a user or root home, a mount, a named temporary or runtime
directory, a Windows drive, or a network share. Its advice is
`body contains an absolute machine path: <path>`, once per distinct path.
URL routes and portable system paths, such as `/usr/bin/env` or a bare `/tmp`,
get no advice. `show` also advises when a plan is closed as completed while a
step is not terminal, and names the closer. On a plan that is closed as
completed, it also advises:

- on every plan, once per linked child that is not terminal:
  `plan is closed as completed while child #<c> is <status>; run archive <n> again to reopen it safely`;
- on a plan whose latest trusted archive record (Archive) says
  `Archived as parent`, once per Steps
  row whose Done when is `child #<c> finished` while `<c>` is not a linked
  sub-issue:
  `plan names child #<c>, which is not linked; relink it or edit the row; run archive <n> again to reopen it safely`;
- on such a plan, when no named child is linked and finished:
  `plan is closed as completed but no child finished; run archive <n> again to reopen it safely`.

For an issue that GitHub left
closed with reason `REOPENED`, `show` advises
`GitHub left this issue closed with reason REOPENED and refuses every state change; ask GitHub Support to repair it, and record step results in an issue comment until then`.
The status of that issue stays `unreadable`. `list` advises when it reaches 500
plans. The scope advice of a started v5 plan is in Status, ownership, and
frozen state. `show` and `edit` advise `split into child plans: <reason>` when
the body passes 50,000 bytes, the Steps table passes 20 rows, or the issue holds
more than 60 comments. GitHub refuses an issue or pull request body above
65,536 characters. When a parent event ended a child's grant and the child's Goal
still holds a delegation line, `show` advises
`parent #<p> comment <id> ended the grant; remove the delegation line from Goal, with no new event`
(Authority events). Advice is not approval.

Refusals exit 1. These stderr strings are exact, with angle brackets replaced:

```text
plan #<n> is owned by <login>
plan issue changed remotely; re-read and retry
plan issue body differs after edit
missing export provenance: <path>.origin does not exist; run `docks-kit plan export <n>` and re-apply the edit
unreadable export provenance: <path>.origin
stale export: <path> was exported from a superseded body; run `docks-kit plan export <n>` and re-apply the edit
step state is frozen once work starts: <detail>
the disposition gate refuses this body: <reason>
the plan body holds <count> characters; GitHub takes at most 65536 in an issue body
plan #<n> is closed; status applies to open plans
illegal plan status transition: <from> -> <to>
status <status> requires a filled Research section
illegal step status transition: <from> -> <to>
plan #<n> is finished; reopen it before moving step <id> to <status>
plan status is <status>; expected ongoing
archive requires an issue and --pr
archive requires ongoing or finished status, found <status>
archive refused: non-terminal step <id>
archive refused: no Steps rows parsed
archive refused: no child of plan #<n> finished; retire the parent
archive refused: child #<c> is <status>
archive refused: plan #<n> has its own landing work; archive it with --pr
duplicate step id after normalization: <id>
Steps row <n> has <count> cells; expected 8. Escape a literal pipe as \| so the row is preserved.
duplicate section heading: <name>
unknown section heading: <title>; use only <the seven sections> or write it below an existing section as ### or plain text
archive requires Code-review: pass
pull request #<pr> merged into <base>; archive requires a merge into <nameWithOwner>:<branch>
pull request #<pr> has no closing keyword for plan #<n> in its description; ask the owner before you add `Closes #<n>` to the merged pull request, then run archive again
retire requires a single-line --reason
cannot retire a <status> plan
blocked status requires --reason as single-line text
reserved label namespace: <label>
parent #<n> is not an open plan
plan #<n> uses child plans; a partial pull request is not allowed (open a child plan with new --parent <n>)
pull request #<pr> is not merged
GitHub has not closed plan #<n> for pull request #<pr> yet; run reopen again once it has
plan #<n> was closed by <closer> after pull request #<pr> merged; reopen it by hand only if that close was a mistake
plan #<n> was closed by <closer> before pull request #<pr> merged; reopen it by hand only if that close was a mistake
plan #<n> changed during the settle wait; run reopen again
plan #<n> changed during the settle wait; run archive again
GitHub left plan #<n> closed with reason REOPENED and refuses every state change; ask GitHub Support to repair it
plan #<n> lacks the plan label; add it with `gh issue edit <n> --add-label plan`
plan #<n> closed again after the reopen; no comment was posted; run reopen again
plan #<n> closed again after the reopen; no comment was posted; run archive again
plan #<n> reopened, but it reads phase labels <labels> and owners <logins>; no comment was posted; <recovery>
plan #<n> reopened, but its claim did not land; no comment was posted; <recovery>
the reopen request of plan #<n> failed (<error>); it reads closed with phase labels <labels> and owners <logins>; no comment was posted; <recovery>
plan #<n> reopened, but its request failed (<error>); it reads open with phase labels <labels> and owners <logins>; no comment was posted; <recovery>
plan #<n> is open again, but its reopen comment did not post (<error>); <recovery>
plan #<n> closed again after the reopen, but its reopen comment did not post (<error>); <recovery>
pull request #<pr> did not land by its own merge: its merge commit is missing, is its head commit, or belongs to another pull request
archive refused: land-confirm reported a landing deviation for pull request #<pr>; when the landing holds, run land-confirm --pr <pr> --merge <merge-commit> --base <base> --head <head> again, whose pass clears the mark, then run archive again
archive refused: the land-check record of pull request #<pr> has no matching land-confirm confirmation; run land-confirm --pr <pr> --merge <merge-commit> --base <base> --head <head>, then run archive again
archive refused: cannot read the landing record: <error>; repair the docks-review folder of the common git folder, then run archive again
```

GitHub call failures exit 1 and print one of these messages on stderr. `edit`,
`status`, and `step` print their stdout result only after the write succeeds.

```text
gh <command> <subcommand> failed: <gh stderr, or exit <code>>
gh api graphql returned errors: <message>
```

A failure can be short-lived, such as
`GraphQL: Something went wrong while executing your query`. After such a
failure of any command other than `follow-up`, which is never run again
(Follow-up issues item 2):

1. Run `show <n>` and check whether the change is on the issue.
2. If it is not, run the same command once more. For `edit`, use the same file.
3. If it is, do not run the command again. Run `export <n>` before the next body
   edit.
4. If the second run fails, stop the phase and report the message.

## Landing and archive proof

### Plan target

The helper reads the repository of the current checkout, so an issue number
alone can name another issue in another checkout. Name the plan by its issue
reference (`<owner>/<repo>#<n>`) in every handoff and run summary. Before the
first write of a run that resumes a plan, also a run in another checkout, run
`show <n>` without `--body`, whose first output line ends with the issue URL
`https://github.com/<owner>/<repo>/issues/<n>` (`--body` writes that line to
stderr). Continue only when that URL names the repository of the plan: the
one that the publication preflight resolved, or the one that the handoff
names. Use that repository in every `--repo`. Otherwise write nothing and
stop, and report both repositories.

### Linked branch

Set up the linked branch after the plan is ongoing and before any code change.
A yolo run uses the timing and worktree rules in Yolo runs instead.

1. Run `git status --porcelain`. Continue only when it prints nothing. Never
   stash, move, or commit ambient work to make it clean.
2. If the checkout is dirty, run the checkout check of Worktree hooks. When it
   passes, ask through `ask` whether to use a separate clean worktree. On
   approval, set it up with Linked branch timing items 1 to 5, and skip items
   3 to 5 here. Otherwise block the plan. Report the dirty paths as Worktree
   hooks says.
3. Find the plan's branch from both sources that the next paragraph names.
   Reuse it.
4. Only when neither source names a branch, run
   `gh issue develop <n> --repo <owner/repo> --base <default> --checkout`.
5. If a call fails, find the plan's branch again. Continue only when the
   Branch check passes. Otherwise block the plan. Never work on an unlinked
   branch or on the default branch.

The plan's branch is a branch of `<owner/repo>` that one of two sources names:
the branch that `gh issue develop <n> --list --repo <owner/repo>` lists, whose
URL must start with `https://github.com/<owner/repo>/tree/`; or, after the pull
request opens and GitHub drops that link, the head of the plan's pull request.
When the issue lists more than one such branch, use the branch that this run
already verified; without one, stop and report the branches.
The plan's pull request is the open pull request whose URL, from
`gh issue view <n> --repo <owner/repo> --json closedByPullRequestsReferences --jq '.closedByPullRequestsReferences[].url'`,
starts with `https://github.com/<owner/repo>/pull/`. Read it with
`gh pr view <url> --json state,baseRefName,headRepositoryOwner,headRepository,headRefName`.
Its base must be the default branch, and its head repository must be
`<owner/repo>`. When the issue still lists a branch, the head must be that
branch. When more than one open pull request qualifies, stop and report them.
When a linked open pull request of `<owner/repo>` has another base, stop and
report its branch and base; never create a branch then. Carry that pull
request URL, not a bare number, through recovery and landing. A branch or a
pull request of another repository is not the plan's.

Branch check: read the default branch with
`gh repo view <owner/repo> --json defaultBranchRef --jq .defaultBranchRef.name`.
When a lookup fails, stop. The check passes when all of these hold:

- The branch is the plan's branch.
- The branch differs from the default branch.
- Each URL that `git remote get-url --push --all origin` prints names
  `<owner/repo>`, because a push goes to every push URL of the remote.
- `env -u GIT_CONFIG git config --get-all remotes.origin` exits 1 with no
  output, because a remote group named `origin` takes precedence over the
  remote in a push. `GIT_CONFIG` changes only what `git config` reads, so
  unset it to read the configuration that the push uses. Another exit code is
  a failed lookup.
- The default branch name holds only characters of `[A-Za-z0-9._/-]`. Check
  it right after the read and before any REST read that puts the name in a
  path, such as `commits/<default>`, `branches/<default>`,
  `rules/branches/<default>`, or `compare/<sha>...<default>`. A name with any
  other character, such as `#`, `?`, `%`, a space, or a byte outside ASCII,
  fails the check: make no such read, and stop with
  `the default branch <name> holds a character outside [A-Za-z0-9._/-]; land this plan by hand`.

Run it for every branch that a run selects: here, in Linked branch timing,
when a run adopts a plan and reuses its branch, and right before each push,
for the current branch. When it fails, push nothing, keep the commits local,
and change no status yet. Report the failure, and list the branch under Kept
resources as `not pushed`. Then return the failure to the calling rule. That
rule records its step state, then blocks the plan with that reason, or keeps
the status (a stall question or an ended grant).

Push only with
`git push -u origin HEAD --no-follow-tags --recurse-submodules=check` from the
checked branch. The explicit `HEAD` refspec sends the current branch to the
branch of the same name on `origin`, so `remote.origin.push` and `push.default`
cannot choose another destination. `--no-follow-tags` keeps `push.followTags`
from sending a tag, which can start a release workflow, and
`--recurse-submodules=check` keeps `push.recurseSubmodules` from pushing a
submodule to another repository or skipping the branch.

Right before each push of reviewed bytes after a code pass lands, take the
closing references of the reviewed export's Goal (Disposition gate). For a
gated plan, push only after its gate passes on that head.

### Work preservation

Run this before each block, stall exit, or ended grant after implementation
changed files. First run the Branch check of Linked branch on the current
branch; when it fails, commit nothing and return as that check says. Commit
the plan's own changes, the paths of the Steps Files cells, never ambient
work, and push them as Linked branch says. When the pull request is open,
update its body as Checklist says. A hook that refuses the commit or the push
follows the Work preservation paragraph of Repository hooks. A gated plan
pushes a head, also the head that this rule would publish, only after its gate
passed on that exact head. Otherwise the commit stays local: list the branch
under Kept resources as `not pushed`, and build no Checklist for that head.
Then continue with the rule that called this one: it records its step state,
then blocks, asks, or keeps the status.

### Repository hooks

A repository hook, such as a pre-commit or pre-push hook, is a required check.
Never skip or turn it off. Do not pass `--no-verify`. Do not pass `-n` to
`git commit`. Do not change `core.hooksPath`. Do not set a variable that turns
hooks off, such as `HUSKY=0`. When a hook fails on a commit or a push:

1. When this plan causes the failure, fix it. Then run the command again.
2. Files that the plan did not make, such as untracked or modified files in
   the checkout, can make a hook fail. Record those files, and block as item 3
   says. Never delete, stash, or move those files. Do not run the command from
   another worktree to avoid them. A new worktree can run other hooks than the
   checkout (Worktree hooks).
3. Otherwise, read the commit of the default branch of the plan repository:

   ```bash
   gh api graphql -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{target{oid}}}}' \
     -f owner=<owner> -f name=<repo> --jq .data.repository.defaultBranchRef.target.oid
   ```

   Run `git fetch origin <sha>`, then run the hook's check on `<sha>` in a
   clean worktree. Set `GIT_NO_REPLACE_OBJECTS=1` for the worktree creation
   and for the check, so a local `refs/replace/` entry cannot change the tree.
   The hash names the commit of the plan repository, so a branch name, a
   mirror, a tag, or another fetch cannot change what the check runs on. When
   it fails the same way there, it is a baseline failure. When
   the read prints no hash, or the read or the fetch fails, the baseline is
   unknown; record that, and continue as for a baseline failure. Record the
   hook, the check, and both results in Verification Results. Block the plan
   with that reason. Then ask the user how to continue. A yolo run uses the
   hook row in Yolo runs instead of the question.
4. When the check passes on `<sha>`, this plan causes the failure. Fix it as
   item 1 says.

Work preservation (above) needs a commit and a push of the plan's own changes,
or for a gated plan a local commit as its gated-push rule says,
before a block, a stall exit, or an ended grant. The run is already leaving,
so when a hook refuses that commit or push, do not diagnose it with items 2
to 4, and write nothing to the issue for it. Fix a failure that this plan
clearly causes, as item 1 says. Otherwise keep the work where it is. Put the
hook, the command, and its output in the report to the user, and list the
branch under Kept resources as `not pushed`. Outside a yolo run, when `ask`
is available, ask the user how to continue before you return. Then return to
the rule that called Work preservation; it continues as it says, and its
report names the hook.

A step after the landing merge, such as a release, can also meet a failing
hook. Then leave that step `planned`, and keep the plan status. Record the
hook, the check, and the result in an issue comment. Report the failure to the
user. Ask again before you run that step again.

### Worktree hooks

A new worktree can run other hooks than the checkout, or none. For example,
Husky keeps its hook wrappers in an ignored directory, and its dispatcher skips
a hook script that is missing. A check of hook files cannot show that two
worktrees run the same hooks for every hook manager. So a plan uses a separate
worktree for a dirty checkout only when neither the checkout nor the new
worktree runs a hook.

This section is about hooks that can stop a commit, a merge, or a push. The
`core.fsmonitor` helper is not such a hook. Git uses it only to limit the
files that it checks, and git checks all files when the helper fails.

The hook check is this script. Run it with `sh` from the root of a checkout or
of a worktree:

```sh
hooks=$(git rev-parse --git-path hooks && echo .) || exit 1
hooks=${hooks%?.}
if [ -e "$hooks" ]; then
  find -L "$hooks" -mindepth 1 -maxdepth 1 ! -name '*.sample' -exec test -x {} \; -print || exit 1
fi
git config --get-regexp '^hook\..*\.command$'
[ $? -le 1 ]
```

Each line that it prints is a hook that git runs: an executable entry of the
hooks directory, or a hook from configuration. An executable directory at a
hook name also counts, because git tries to run it. The `echo .` keeps a hooks
path that ends in a newline. The check passes only when the script exits 0
and prints nothing.

1. The checkout check: before `git worktree add`, run the check in the
   checkout.
2. The worktree check: after `git worktree add`, run the check in the new
   worktree before any other work there. Configuration that depends on the
   branch, and a relative hooks path, can give the worktree a hook that the
   checkout lacks.
3. When a check fails or prints a hook, do not use the worktree. If you
   created it, go back to the checkout first. Then run
   `git worktree remove -- <worktree>` and `git worktree prune`. Never add
   `--force`. When git refuses, keep the worktree, and list it with the reason
   from git. Block the plan. Name the dirty paths, and the hooks or the error
   that the check printed. Under Kept resources, list the branch, and list no
   removed worktree. The user can commit or move their own changes, and run the
   plan again.

### Disposition gate

A closing reference is `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`,
`resolve`, `resolves`, or `resolved`, in any case, with an optional `:`, then
`#<x>` or `OWNER/REPO#<x>`, the form that `archive` reads. A plan is gated when
its Goal, outside fences, holds a closing reference to an issue other than
the plan. In the Goal of a gated plan, each line that holds a run of three or
more backticks or tildes opens a fence at column 0 or closes the open fence at
column 0 with only spaces and tabs after the run; the helper refuses any other
such line (after `>` or a list marker, indented, inside a line, or in an
unclosed fence) and any fence line in the two Research lists. Before it reads
any section of the export or of the live issue body, it refuses a text that
holds U+2028, U+2029, U+0085, or a carriage return that no line feed follows
anywhere, and it finds sections at LF or CRLF only, with each heading at
column 0; it refuses any line that starts with `<` after a leading run of
container prefixes (spaces, tabs, `>`, and list markers, a list marker only
when a space, a tab, or the line end follows it) and any `<!--`, except a
supported contract marker, `<!-- plan-contract: v5 -->` or
`<!-- plan-contract: v4 -->`, as line 1. A fence opens and closes only at column
0, and a closing run of its character is at least as long with only spaces and
tabs after it; any other line that starts with three or more backticks or
tildes after container prefixes refuses, and so does an unclosed fence; the
section reader and the Goal mask read the same fences. Outside them, it
refuses an ATX heading line that is not at column 0, also after container
prefixes, and a setext underline: a line of only `=` after container prefixes,
or a contiguous run of only `-` after a non-blank line (`- - -` stays a
thematic break), so only column-0 headings end a section or a Research
list. In the export and in the live body, it refuses an Acceptance section
that is not one canonical table: exactly the canonical header, a delimiter row
of three cells, then rows, each a line that starts with `|` and ends with `|`
and only spaces or tabs, with three cells, and no other line. The Steps
section is one such table too, with the canonical Steps header, a delimiter
row of eight cells, and rows of eight cells. Neither table holds a backslash
right before a pipe, so no row command holds a pipe, or `<`, `[`, `]`, `!`, `\`,
`://`, or a word that starts with `www.` outside a code span, so no inline
markup or autolink hides or fakes a code span; a cell is trimmed only of spaces
and tabs, as GitHub trims it. An Acceptance ID is a plain ID of letters,
digits, `_`, and `-` that starts and ends with a letter or a digit, with no
backticks, and each code span of a Done when holds exactly one such ID between
single backticks. The gate reads plan text by this closed grammar only; it does
not model every GitHub rendering rule, so plan text written to render otherwise
in a form that these refusals do not name is outside its proof, and so is a
trusted comment written to read otherwise than the records that this contract
writes, in a form that its listed refusals do not name.
It trims only blank lines at the end of a section. It also refuses those line breaks in the deciding
round comment, the pass response, the receipt, and the record. A gated plan proves each requirement of those issues before the
landing push. Research holds a `### Finding inventory`: optional prose, whose
lines are blank or start at column 0 with a letter, a backtick, or `(`, then
one unindented `` - `<id>` <text> `` item per requirement: its ID in
backticks, `#<x>-<k>` or `OWNER/REPO#<x>-<k>`, then a space and the finding
text. No line other than blank lines and those items follows; each
closed issue has an ID. Then a `### Dispositions` list, with no line other
than blank lines and its items, holds exactly one line
per inventory ID: `` - `<id>` fixed: <row>, <row> `` names Acceptance rows,
each the only row with its ID and named in the Done when of a Steps row with
Effect `local`; `` - `<id>` rejected: <evidence> `` names the record that
rejects it. A part of a requirement that the plan rejects gets its own line
`` - `<issue>/<name>` rejected: <evidence> ``, such as `#352/sandbox`, and is
checked like a rejected ID. Acceptance holds one gate row, whose Command is
one code span of exactly this text, with `<n>` the plan's issue number in
digits:

`(: "${R:?reviewed head}" "${S:?export blob}" "${K:?code round}"; D=$(git rev-parse --git-path docks-review) && docks-kit plan dispositions <n> --export "$D/plan-<n>-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-<n>-results.txt")`

This form calls the installed `docks-kit`. In the checkout of the docks-kit
repository itself, the gate row calls `./docks-kit` in its place, and every
other character stays the same; the helper accepts that form only in a
checkout whose root holds a `package.json` named `docks-kit` and the launcher
file `docks-kit`. Set `R` to the reviewed head, `S` to the Git blob ID of the
reviewed export (the `<oid>` of its `Reviewed export:` line), and `K` to the
code round. The helper refuses
any other Acceptance row whose Command cell names
`docks-kit plan dispositions`, in a code span or in plain text, so no other
spelling can stand in for the gate row.

A gated plan without the inventory, the list, or the gate row gets them and
a new plan-review round before the push. Plan review checks that the
inventory holds every requirement of the closed issues.

A gated plan completes plan review only with three records of its passing
round: the `Reviewed export:` line of review loop item 2 in the round comment,
the line `Plan pass: item <i>, round <k>` in the pass response to that round,
and the record comment after that response. `<i>` is the Plan pass item
that completed the pass, 1 or 3; the helper accepts no other item. A pass
that files a follow-up issue through a pending response (Plan pass item 3,
Code pass item 4) keeps this order: the pass response that starts with the
pending header of Follow-up issues item 1, whose pass line counts, then
`plan follow-up`, then the receipt `For: <c>` of that response, then the
record comment. A legacy pass response that holds its `Follow-up issue: <url>`
line, as earlier docks-kit versions wrote it, needs no receipt: its record
comment follows it. Plan pass item 3 counts only from round 3; Code pass item 4
counts in any round. For them the helper refuses unless that receipt, with a
response that passes the check of `plan follow-up` (the pending header, then
no other pass or pending line), or, in a response without a
`Follow-up issue: pending` line, one `Follow-up issue: <url>` evidence line,
comes before the record, and the record names that same URL. A pass of
another item holds no line with `Follow-up issue:` anywhere in its response
or its record.
For a gated plan, a plan pass ends
the review loop (item 3) only once all three records exist.

The helper reads the identity of the reviewed export from the one
`Reviewed export: plan-review round <k> blob <oid>` line of the deciding
plan-review round comment, which must be its last non-blank line before the
manager response to the previous round when the comment holds one, and
otherwise its last non-blank line. Only an evidence line counts: a line at column 0, outside a fence, that
is the first line, follows a blank line, or directly follows a heading line
at column 0 of one to six `#` and then a space, a tab, or the line end.
A blank line is empty or holds only spaces and tabs; a no-break space is text.
Another position or a second such line refuses. Put a blank line before the
receipt. In a response, put its `Plan pass:` or `Landing:` line right after
the response heading or after a blank line. Keep the exact bytes of
that export at the path that the gate row opens, `plan-<n>-reviewed.md` in the
folder that `git rev-parse --git-path docks-review` names in the checkout that
implements the plan, and before each gate run check that
`git hash-object --no-filters` of that file prints `<oid>`, the Git blob ID
of the reviewed export, as Plan pass computes it. That file is a regular file
of at most 262,144 bytes. Right after each pass
response, or after its receipt when the pass files through a pending response, post its record comment with `record`, which builds it from the plan and its comments and checks it as the disposition gate reads it: a comment whose whole body is field lines,
each a whole line at column 0 in its exact form with plain values, and
nothing else. For a plan pass it holds `Plan pass: item <i>, round <k>`; for
the code pass that lands, `Landing: Code pass item <i>, reviewed head <sha>`,
`Reviewed plan: blob <oid>` (the blob ID of the latest plan pass when that
code round ran), and `Reopened: none (<id>)` for exactly the rejected IDs and
parts that no finding reopened; and `Follow-up issue: <url>` when the pass
made one. The helper reads completion fields only from the one record comment
of the deciding round, before the next review. A comment of that window whose
body does not start with exactly `#### Manager response to round <n>`, `<n>` a
positive decimal with no leading zero, then LF, CRLF, or the body end, is a
record candidate when a line in it starts with
`Plan pass:` or `Landing:`, of either phase; a line starts at the body start or
after LF, CR, U+2028, U+2029, or U+0085. Two candidates refuse; the one record
refuses a line break other than LF or CRLF, a non-blank line that is not a field
in its exact form, and a missing decision field of its phase. The completion response, the one response to that round after
its passing review that holds a `Plan pass:` or `Landing:` evidence line,
must hold the record's line and no other such line; pending responses without
one are skipped. A deciding round comment, plan or code, or a completion
response refuses when a line outside a fence starts with `<` after at most
three spaces (an HTML block or an autolink) or opens a fence after one to
three spaces, because
such text can hide an example. The deciding code round comment must hold the
`Reviewed head:` record of Code-review rounds, read by its one rule, with the
head `--head`. It checks each value against the
round, the head, and the blob ID that it computes from the export bytes, and refuses two records and
two lines of one field; only `Reopened:` repeats, once per rejected ID or
part. The helper also refuses while the issue holds an edit of reviewed work
   that no plan review has passed, except a Steps edit that only adds Files
   paths or appends `local` steps, and a Research edit that keeps the finding
   inventory and the Dispositions list.

The gate row is no pre-code-review Acceptance: phase 5, every rerun of
Acceptance before a code pass lands, and the tested-locally Checklist item
skip it. Right after the code pass lands, on the reviewed head and before
the landing push, run the gate row with `--list` in place of
`--results "$D/dispositions-<n>-results.txt"`.
The helper runs no row: it checks the records, the head, and a clean
checkout (the gate supports no submodule, so a checkout whose reviewed commit
tree holds a gitlink refuses; it also refuses while `GIT_DIR`, `GIT_WORK_TREE`,
`GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_CONFIG`, `GIT_CONFIG_GLOBAL`,
`GIT_CONFIG_SYSTEM`, `GIT_CONFIG_COUNT`, or `GIT_CONFIG_PARAMETERS` is set, and
while the Git configuration holds the `core.worktree`, the
`core.sparseCheckout`, or the `core.splitIndex` key, a blank value included).
The clean checkout is a read-only proof: the index file, read by the helper
before Git opens it, holds no split-index link and no intent-to-add entry; the
index holds exactly the entries of the tree of the reviewed head, stage 0
only; each name of each reviewed path is an entry of its folder with the same
bytes, and each reviewed path holds its reviewed bytes, read and hashed by the
helper itself, with the reviewed type and, on hosts other than Windows, the
executable bit; and every non-ignored file that Git lists is a reviewed path.
Sockets and named pipes, which Git does not list, are outside that check. No Git
call of the gate fetches a missing object (the helper refuses Git older than
2.45 before its first other Git call), writes an index or an object, or
runs a filter, a hook, or a monitor; a difference, a failed call, or any byte
on the stderr of a Git call refuses, and HEAD is read after the proof. The
proof covers the states that these refusals name; a checkout prepared on
purpose to make Git report other bytes than the work tree holds is outside it.
It then prints the closure set, each mapped row with its command, and
a results header that names the head, the blob ID, and the code round. Run
each listed row with the Bash tool, as phase 5 runs Acceptance, write a file
that starts with that header and then holds one line `<row> <exit status>`
per row, `<exit status>` a canonical unpadded decimal from 0 to 255; a blank
line holds only spaces and tabs. The file is a regular file of at most 65,536
bytes. Then run the gate row. It refuses a file whose header names other
values. Record its result in Verification Results before you build the
Checklist. Exit 0 means every ID is fixed or rejected as planned. An open ID
blocks the landing, whatever the
code pass says. A reopened rejection needs a fix and a new code round. Both
merge paths, also when no push is needed, as on a resume of an open pull
request, run the filing check of Follow-up issues and then
rerun the gate row with `--results` and the row statuses that
Verification Results recorded, for the current head, export blob, and code
round: right before the merge question and again right before the merge. On
Merge without the question, gate 6 is that last run, in this order: the
partial filing check, the replay of the gate row with `--results`, and the
linked-issue read of this section, before the fresh pull request target read
(gate 7) and the final authority read (gate 8). Before `land-check`, run the
full filing check of Follow-up issues, its historical condition included. A
successful `--results` is no evidence that
the filing check passed. A stored result is never reused; a refusal blocks the merge, and the run
reports it. Without recorded row statuses, run the gate as this section says
first.

The landing description of every plan ends with one closing footer:
`Closes #<n>` on its own line. For a gated plan, the footer goes on after
it. Write one `Closes <identity>` line per identity of the `closes:` line,
after `Closes #<n>`. For a gated plan, right before any merge of the
landing pull request, also a merge without the question, read on the verified
host whether the verified pull request uses a merge queue and which issues it
links; an ungated landing skips this read:

`gh api graphql --hostname <verified host> -f query='query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){isMergeQueueEnabled closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}' -f owner=<owner> -f name=<repo> -F pr=<pr>`

Merge only when the read succeeds, `isMergeQueueEnabled` is `false`,
`totalCount` is a readable number below 100 and equal to the number of
returned nodes, and then the nodes are exactly the plan and the identities of
the `closes:` line. The identity of a node and of the plan is the
lowercase `owner/repo` of its repository and its issue number, as the
`closes:` line writes it. A failed read, a merge queue, or a `totalCount`
that is missing or differs from the node count leaves the pull request
open, and the run reports it; other nodes need a corrected description or
linked issues and a new read. The gate proves only these linked issues: a
commit message can close an issue that the pull request does not link, and
the gate does not check commit messages.

### Pull requests

Open every plan pull request from the linked branch, after the code pass
lands (Code pass).
Commit and push only reviewed bytes. The landing pull request completes the
plan. Its description holds the summary, then the `## Checklist` section
(Checklist below), then `Closes #<issue>` on its own line. Each line of the
description follows the line grammar of gate 3 of Merge without the question,
which `references/run-summary.md` restates for the writer. `archive` needs
this keyword as proof.

A v5 plan has no partial pull request. Put each part of the work that lands on
its own into a child plan (Record and mode). `reopen` refuses a v5 plan.

Only a v4 plan whose work started keeps the partial-pull-request flow. A
partial pull request lands part of the work. Put `Refs #<issue>` in the
description. GitHub still links it to the issue through the branch, so its
merge into the default branch closes the issue. For a partial pull request:

1. Before the merge question, run
   `gh pr view <pr> --repo <owner/repo> --json closingIssuesReferences`. If the
   plan issue is listed, say in the merge question that the merge closes the
   issue and that you will reopen it.
2. After the merge, run `reopen <n> --pr <pr>`. The helper waits until GitHub
   records the close by that pull request, then waits 10 s more. One write
   reopens the plan, claims an unassigned plan, and restores `plan:ongoing` when
   the plan has no phase label; a second write posts the comment
   `Reopened: partial pull request #<pr> closed this plan through its linked branch. Work continues.`.
   When the second write fails, the helper names the comment to post. It
   prints the status. Never
   reopen the issue by hand right after the merge.
3. Run `show <n>` again. Continue only when the status is `ongoing`.

GitHub closes the issue on that merge only while the repository setting "Auto-close
issues with merged linked pull requests" is on
(<https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/managing-auto-closing-issues>).
When the setting is off, `reopen` reports that GitHub has not closed the plan
yet. Run `reopen` once more. When it reports the same again and `show <n>`
reads `ongoing`, the plan is still open, so continue without a reopen.

GitHub can leave an issue closed with reason `REOPENED`. It then refuses every
state change on the issue, also in the web page (DocksDocks/docks#90). Do not
retry the reopen. Record the remaining step results in one issue comment,
report the plan as stuck, and ask the repository owner to contact GitHub
Support. After GitHub repairs the issue, continue normally.

#### Checklist

The `## Checklist` section shows which required checks passed on the reviewed
head. GitHub shows the progress of its task items, for example `2 of 3 tasks`.
Write each item as a top-level task item: `- [ ] <text>` or `- [x] <text>`.
Do not nest items. GitHub does not document how it counts nested items.

Add the items in this order:

1. The task items of a usable pull-request template of the repository, with
   their text as written. GitHub reads a template from the root, from `docs/`,
   or from `.github/`: a file named `pull_request_template`, with an extension
   such as `.md` or `.txt`, in any letter case, or a `PULL_REQUEST_TEMPLATE/`
   folder that holds several templates
   (<https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/about-issue-and-pull-request-templates>).
   Find it with `docks-kit agent-docs pr-template detect`;
   the `references/pull-request-template.md` of the installed
   `plan-workspace` skill
   describes the lines. Take items only from an entry that the command
   reports as usable. Name each `unusable` entry, such as a broken symlink or
   an empty template folder, in the merge question. A detection error is not
   a missing template: report it in the merge question.
   `gh pr create --body-file` uses the file as given and copies no template,
   so copy the items yourself. When there are several templates, use the one
   that applies to the change, and name it in the merge question.
2. One item for each Acceptance row that a repository instruction requires,
   as "`<command>` passes".
3. "Tested locally end to end (<ids>)" when an Acceptance row runs a driven
   surface end to end (Steps, acceptance, and effects). `<ids>` lists the ID of
   each such row, for example "Tested locally end to end (C3, C4, C6)". When no
   Acceptance row runs a driven surface, leave this item out.
4. "Code review passed".

When the repository has no usable pull-request template, use these default
items in place of the template items: "`<check command>` passes", with the check
command from the root instruction file (for example `bun run check`), and "Code
review passed". When the root instruction file names no check command, the
first item reads "Checks pass" and stays unticked, with the reason
`no check command in the repository instructions`. Skip an item of 2 to 4 when
a template item or a default item already covers it, so that no check and no
review shows twice.

A template item that covers local or end-to-end testing, such as "Tested
locally end to end", covers item 3. It is the tested-locally item. Keep its
text as written, and add ` (<ids>)` after it. `<ids>` lists the rows of item
3. When no Acceptance row runs a driven surface, `<ids>` lists each Acceptance
row that proves the text of the item, such as a run of a project `verify`
skill flow. Add this suffix to no other template item. When no Acceptance row
runs a driven surface and no row proves the item, add no suffix, and keep the
item unticked with the reason `the change touches no driven surface`.

Tick an item (`- [x]`) only when its evidence is for the reviewed head that you
push now:

- a command item: Verification Results record a pass of that command on that
  head;
- the tested-locally item: Verification Results record a pass, on that head,
  of each Acceptance row that it names. Run a row through a flow of the
  project `verify` skill when a flow covers that row, and directly otherwise,
  as the practices Research order says. A template item that names the
  `verify` skill also needs each named row to run through a flow of that
  skill;
- the code-review item: `show <n>` reports `code=pass`, the passing round
  reviewed that head, and its trusted pass response holds the `Landing:` line
  of Code pass for that head, with a resolved filing for
  `Landing: Code pass item 4` (Follow-up issues). A pass that did not land
  ticks nothing;
- a template item: a Verification Results entry or the landed code pass for
  that head proves what its text says.

Otherwise keep the item unticked, and end its line with ` - <reason>`, for
example ``- [ ] Tested locally end to end - the change touches no driven surface``.
When a named row has no pass on that head, keep the tested-locally item
unticked. Give it the reason `<ids> did not pass on <short-sha>`, where `<ids>`
lists those rows. When a named row ran without the `verify` skill, keep a
template item that names that skill unticked. Give it the reason
`<ids> ran without the verify skill`, where `<ids>` lists those rows.
A template item without proof gets the reason `not checked by the plan`.
After each push to the linked branch while the pull request is open, also the
push of Work preservation, build every tick again from the evidence for the
new head. Evidence for an older head ticks nothing: the
item stays unticked, with the reason `not checked on <short-sha>`, until it
passes on the new head. Update the body right after the push, before any wait
for checks, with `gh pr edit <pr> --repo <owner/repo> --body-file <file>`.

### Checks and merge

Wait up to five minutes for checks to appear. Then wait for every check to
finish, with finite async jobs. Each `gh api` command of the poll, of the
fresh read before the merge question, and of the fallback proof below runs as
`gh api --hostname <verified host> ...`, with the host of the verified pull
request URL; the commands below leave that flag out only to stay short. A job
polls the current candidate. Its test
merge commit is `.merge_commit_sha` of
`gh api repos/<owner>/<repo>/pulls/<pr>`, whose `.parents[].sha`
(`gh api repos/<owner>/<repo>/commits/<sha>`) must show the base tip of the
`Reviewed head:` line, then the reviewed head. When its second parent is not
the reviewed head, the poll is pending; when its first parent is not that base
tip, the base moved: update the branch from the default branch, review it in a
fresh round on the new base tip, also when the update leaves the head
unchanged, and check it again. The job reads every page of
`gh api --paginate repos/<owner>/<repo>/commits/<sha>/check-runs` for the test
merge commit and for the reviewed head, whose run count must equal
`total_count`. The check-runs list covers only the 1,000 most recent check
suites of a commit, so every check-run read of Checks and merge, the poll, the
fresh read before the merge question, and the no-CI proof, also reads
`gh api "repos/<owner>/<repo>/commits/<sha>/check-suites?per_page=1"` for the
same commit: a `total_count` of 1,000 or more, a missing count, or a failed
read is a query failure. It reads `gh api repos/<owner>/<repo>/commits/<sha>/status` for
the test merge commit and for the reviewed head, where `total_count` 0 means no
status, not a pending one. For a commit with a nonzero `total_count`, the poll
uses the top-level `state` of that response, which covers every status
context, and never the rows of `statuses`, which GitHub pages. It classifies
the results of both commits together, in this order:
failed when a run concluded `failure`, `cancelled`, `timed_out`, or
`action_required`, or a top-level `state` is `failure` or `error`; otherwise
pending when a run is not completed or concluded `stale`, or a top-level
`state` is `pending`; otherwise unverified when a completed run has a null
conclusion or a conclusion that this list does not name; done when at least
one result exists, every run concluded `success`, `neutral`, or `skipped`, and
every top-level `state` is `success`; `none` when neither commit has a
result. An unverified result is never done. A null SHA, a short page set, or a
failed read is a query failure, which proves nothing. It sleeps between polls
and prints one
line for each poll at once. The poll shows progress only and is never merge
evidence. omp keeps
the output that a job already printed when the job times out. Keep the latest
classified result (`none`, pending, unverified, done, or failed) across jobs
as the last known state. A later query failure or timeout does not replace it.

One clock runs from the start of the wait, and nothing resets it: the
five-minute wait for checks to appear and the 60-minute cutoff below both count
from that start. Give each job an explicit `timeout` in whole seconds that
fits in the time left before the active cutoff. The fit uses omp's effective
timeout after both clamps: first the lower of 3600 seconds and a positive
`tools.maxTimeout`, then the minimum of one second. With less than one second
left, start no job, because a `timeout` of `0` disables the deadline. A job
that omp ends at its deadline is a tool timeout, not a progress result.

At the 60-minute cutoff, when the last classified poll is pending, unverified,
or `none` and
the fallback does not apply, or when no
poll was classified because every query failed or timed out, report the last
known state, or `unavailable` when no poll was classified. When the last
classified poll is done but the fresh read before the merge question gives no
done, or fails, until the cutoff, report `fresh check read: <its result or
unavailable>` apart from the last progress result. Then ask no merge
question, and leave the pull request open. Every landing path, also a yolo or
an ultra-yolo run, honors this stop before any later gate. Only when no poll
was classified, never after a pending or unverified result, can the
repository's own landing
procedure complete the wait first: when it establishes the coverage and the
result of every applicable check and commit status, all finished with no
failure. A partial read, such as the check runs of the head alone, is no
evidence, a check that stays unverified keeps the stop, and every merge gate
stays as it is. A `none` state at the five-minute appearance cutoff moves the
wait to the 60-minute finish cutoff of the same clock, and polling goes on,
unless the run has no yolo or ultra-yolo grant and a separate proof, each read
successful and empty, shows no configured check source: no file under
`.github/workflows` in `git ls-tree -r --name-only <ref>` for the default
branch and the reviewed head; every rule in
`gh api repos/<owner>/<repo>/rules/branches/<default> --paginate` has a `type`
from this list of rules that need no remote result: `creation`, `update`,
`deletion`, `non_fast_forward`, `required_linear_history`,
`required_signatures`, `pull_request`, `commit_message_pattern`,
`commit_author_email_pattern`, `committer_email_pattern`,
`branch_name_pattern`, `tag_name_pattern`, `file_path_restriction`,
`max_file_path_length`, `file_extension_restriction`, and `max_file_size`; a
rule of any other type, for example `required_status_checks`, `workflows`,
`code_scanning`, `code_quality`, `merge_queue`, or `required_deployments`, or a
rule without a readable `type` makes the fallback unavailable; no
context and no check in `.protection.required_status_checks` of
`gh api repos/<owner>/<repo>/branches/<default>`; and, in a fresh successful
read right before the merge question, `total_count` 0 from
`gh api repos/<owner>/<repo>/commits/<sha>/status` for each of the current
test merge commit (`merge_commit_sha`), the reviewed head, and the
default-branch tip, and `total_count` 0 from
`gh api repos/<owner>/<repo>/commits/<sha>/check-runs`, with its check-suite
count, for each of them; the
last classified poll is no evidence for it. Any commit status or check run
there makes the fallback unavailable. GitHub lists no external status
producer, so the merge question then states `no CI result exists; a check
source that has not reported yet is not ruled out`, and names the base tip of
the `Reviewed head:` line, which a new read must still show as the
default-branch tip. A yolo or ultra-yolo run never uses the fallback. Only that
proof allows the
rule for a repository without configured checks below. The poll shows progress
only also here.

A failed or cancelled check blocks the merge question until its fix passes code
review. After you push the fix, update the body as Checklist says before you
wait for checks again. If that proof shows no configured check source, use the
green local gate as the check result and say so in the merge question.

An infrastructure re-run is the one exception to that fix path. It applies
only when the landing rules of the repository allow a re-run of failed jobs,
every failed job of the run failed outside the candidate (it got no runner or
lost its runner, and no step of the candidate failed; an aggregate check that
checks out no code and decides only from its failed dependencies does not
count), and the head and base still match the review. Re-run those jobs on the
same run. An infrastructure re-run needs no fix, no code review, no push, and
no Checklist rebuild. Record the run, its attempt before the request, and each
failed job with its conclusion, its runner, and its started steps. Then wait,
within the same 60-minute cutoff of this section, until the run reports a
completed attempt higher than the recorded one, and record that attempt number
with its result. A check result that a poll reads before then belongs to the
old attempt and decides nothing. At the cutoff without such an attempt, report
the last known state of the re-run, or `unavailable`, ask no merge question,
and leave the pull request open. Act on the result of the higher attempt, and
verify the checks before the merge question as this section says. Each
infrastructure re-run counts as a fix attempt of that check. Any other failure
keeps the fix path.

When the same check still fails after the third fix attempt on one plan, stop
fixing it. That is a stall. In a yolo run, follow Round ceiling; in an
ultra-yolo run, follow Stalls in Ultra-yolo runs. Otherwise,
under a grant, apply the Stall rule of Delegated decisions first. Without a
grant, or when the Stall rule asks, ask with the options `Continue fixing` and
`Leave plan blocked`. `Continue fixing` gives the check three more fix
attempts. On `Leave plan blocked`, or without an answer, run
Work preservation, set the status to `blocked` with the check name as the
reason, run Teardown's exit without a merge, and report.

Before the merge question, run the landing self-check. Read the pushed body
with `gh pr view <pr> --repo <owner/repo> --json body --jq .body`. For each
ticked item, find its evidence for the pushed head, as Checklist says. Untick
each item without that evidence, add its reason, and update the body with
`gh pr edit <pr> --repo <owner/repo> --body-file <file>`. The merge question
states `<k> of <n> checklist items ticked` and lists each unticked item with
its reason. When a grant is in force, the merge question also states
`<d> delegated decisions` and points to Delegated decisions in the run
summary. An unticked item does not block the merge question; the user
decides.

Ask afresh with two options: `Merge now` and `Leave pull request open`. The
`Merge now` option states the teardown that follows the merge: the processes
and stacks to stop, the worktree to remove, the local branch to delete with
`git branch -d <branch>`, the review refs `refs/docks-review/plan-<n>-*` of the
plan to delete (and those of its parent when the parent archives after it), and
each remote non-production resource to clean up.
A `Merge now` answer confirms that teardown, including the branch delete.
Without `Merge now`, leave the issue and the pull request open, and run
Teardown's exit without a merge. The tested base is the first parent of the
test merge commit whose poll gave `done` or that the repository's own landing
procedure verified; it must equal the base tip of the `Reviewed head:` line of
the code round that reviewed that head, and its second parent must be the
reviewed head; otherwise update the branch from the default branch, review it
in a fresh round on the new base tip, also when the update leaves the head
unchanged, and check it
again. On the fallback, that base tip is the tested base. Name the tested base
in the merge question. Right before the reads below, both before you ask and
before the merge, run the landing currency check of Phases and review comments;
when it fails, merge nothing and run a fresh `full` or `panel` round. The read
right before you ask
and the read right before
the merge, `gh pr view <url> --json headRefOid,baseRefName,baseRefOid` after a
new read of the default branch as the Branch check does, must show the
reviewed head, the default branch, and the tested base. Right before you ask,
also read the checks again, apart from the poll, on the verified host: the
check runs, with their check-suite count, and the combined status of the
reviewed head and of the test merge
commit that gave the tested base, each read with
`gh api --hostname <verified host>`, read and classified together as the poll
classifies them, must give done in that read. A poll that returned done is
never this evidence. When that read gives failed, do not ask: the failure
takes the path of a failed poll, its fix through code review or an
infrastructure re-run, as this section says. On a pending, unverified, or
`none` result, or a failed read, do not ask: wait and poll again, or stop as
the poll rules and the cutoff say. A merge that the
repository's own landing procedure verified, and the no-CI proof, stay as
they are. When the default
branch, the base, or its commit changed, do not merge: the answer
no longer holds, and the checks do not prove the new base. Leave the issue
and the pull request open, report the change, and run Teardown's exit without
a merge. Merge with
`gh pr merge <pr> --repo <owner/repo> --match-head-commit <reviewed-head-sha>`
and the merge-method flag that the repository allows. Known limit:
`gh pr merge` binds the head only, so a base move in the seconds after the last
read is not seen. On the fallback of an ultra-yolo run that lands with a
two-parent merge commit, `land-confirm` after the merge sees that move (Gates
that differ); a squash or rebase landing keeps this limit. A prior plan approval
never authorizes a merge. An ultra-yolo run merges without this question only
as Merge without the question in Ultra-yolo runs says.

### Steps after the landing merge

A step that must run after the merge, such as `deploy`, stays `planned` until
the landing pull request merges. It does not wait for GitHub to close the
plan, because GitHub can leave the plan open after that merge (Archive). After
the merge, ask in session, and run the step. Mark it `done` when it ran, or
`skipped` when the user declines it. Use `step` for both. An open plan is
`ongoing`, so `step` accepts either target. A finished plan accepts only these
two targets.

### Archive

Run `archive <n> --pr <pr>` after the landing merge, when every step is
terminal. `<pr>` is the landing pull request. Archive requires terminal steps
and a trusted latest Code-review pass. It also requires proof from that pull
request. The pull request merged into the default branch of this repository
through its own merge: its merge commit is not its head commit, and GitHub
associates that commit with the pull request, so an indirect merge is no proof.
Its description carries a GitHub closing keyword for this issue. A title
or sidebar link is not proof. A merge into another branch is not proof. Archive
checks the merge, then the base branch, then the description, and names the
failed check.
For a description without the keyword, ask the repository owner before you edit
the merged pull request. If the owner approves, add `Closes #<n>` to its
description, then run archive again. Otherwise, stop and report.

Archive `--pr` also reads the landing files of `land-check` and
`land-confirm` (Merge without the question), right after the own-merge check
and before its first read of the plan, which can reopen it; it needs Git 2.31
or later to find them. It refuses a pull request for which `land-confirm`
left a deviation mark, on any merge commit, with
`archive refused: land-confirm reported a landing deviation for pull request #<pr>; when the landing holds, run land-confirm --pr <pr> --merge <merge-commit> --base <base> --head <head> again, whose pass clears the mark, then run archive again`.
Run `land-confirm` again only when the landing holds: a run whose four checks
hold removes the mark and writes the confirmation. These runs count toward the
two runs of a landing; after the second failed run, a further run needs the
decision of the user. When no run can hold,
stop and report the deviation; only the user removes the mark.
For a record of either path and a two-parent merge commit, the pull request's
own, whose second parent is the head of the record, and for a merge commit of
more than two parents, it requires the confirmation of that record and that
commit, and refuses with
`archive refused: the land-check record of pull request #<pr> has no matching land-confirm confirmation; run land-confirm --pr <pr> --merge <merge-commit> --base <base> --head <head>, then run archive again`
when there is no matching `land-confirm` confirmation. A record whose head is
not the second parent of the two-parent merge commit, the record of an earlier
head that no later `land-check` replaced, counts as no record. A one-parent
squash or rebase landing, which `land-confirm` cannot prove, a six-line record
of docks-kit 0.33.33, and a landing without a record archive as before. A
landing file that cannot be read, or a record of another form, pull request,
or path, refuses with
`archive refused: cannot read the landing record: <error>; repair the docks-review folder of the common git folder, then run archive again`.

The plan must be `ongoing` or `finished`. GitHub can leave the plan open after
the landing merge, for example when the repository turns off its auto-close
setting (Pull requests). For an open plan, archive first waits up to about
60 s for GitHub's close. When GitHub does not close the plan, archive closes it
as completed, with the comment
`Closed by archive: pull request #<p> merged into <branch> and closes this plan, but GitHub left the plan open.`
and its archive record (below). Then archive removes
the phase labels. Do not close the plan by hand. A plan that someone already
closed as completed archives with the same proof. When archive fails after it
closed the plan, run the same command again. This rule replaces step 3 of the
retry steps in Normalization, advice, and refusals.

A child is terminal when it is closed as completed (`finished`), as not planned
(`retired`), or as a duplicate. Archive, with or without `--pr`, refuses a plan
that has a child that is not terminal, such as an open child, with
`archive refused: child #<c> is <status>`. Archive a parent with `archive <n>`,
without `--pr`, when every child is terminal, at least one child is finished,
and every parent step is terminal. When no child finished, archive refuses with
`archive refused: no child of plan #<n> finished; retire the parent`. The parent
must be `ongoing` or `finished`. It needs no pull request and no code review.
It closes an open parent as completed, removes the phase labels, and prints
`plan #<n> finished (all <k> children finished)`, where `<k>` counts every
child. On a plan without children, `archive` without `--pr` refuses. On a plan
with children that is not a parent (Record and mode), it refuses with
`archive refused: plan #<n> has its own landing work; archive it with --pr`.

Archive posts an archive record as the acting owner. A parent archive posts
`Archived as parent: children #<a>, #<b>`, in child order, as the comment of its
close, or alone when the parent was already closed. An `archive --pr` posts
`Archived with landing pull request #<p>`. When archive closed the plan itself,
the record is the last line of its close comment, after a blank line; when
GitHub already closed the plan, archive posts the record as a comment alone.
`archive <n>` claims an unassigned parent before its close, so its record is
trusted for the check after the close. That claim refuses a foreign assignee
with `plan #<n> is owned by <login>` before it writes. An `archive --pr` plan always has one
assignee, because it needs a trusted code-review pass. Archive skips a record,
or the `--pr` close comment, only when an identical trusted one comes after the
latest trusted `Reopened: ...` comment. The record is trusted as
a review comment is (Phases and review comments), the latest trusted record
wins, and a later trusted `Reopened: ...` comment ends it. Parent recovery below applies
only when the latest trusted record says `Archived as parent`. A plan with a
landing record or no record gets only the open-child rule.

After its own close, archive compares the plan with its read before the close.
Open work is a child that is not terminal. On a parent archive record, open
work is also a child added since that read, a child of that read that is no
longer linked, and child rows that named a finished child before the close and
name none after it. A state that existed before the close does not count. On open work,
archive waits for the close to settle, reads the plan again, and reopens it
through the same path as `reopen`, with the comment
`Reopened: child #<c> changed while plan #<n> closed; work continues.` Then it
refuses with `archive refused: child #<c> is <status>`, where `<status>` is
`unlinked` for a child that is not linked. A close with reason `REOPENED`
stops it as it stops `reopen` (Pull requests). When the plan changed during
the wait, archive refuses with
`plan #<n> changed during the settle wait; run archive again`. When the read
of the children after the close fails, archive exits 1 with the GitHub call
failure.

A retry of `archive <n>` or `archive <n> --pr` on a plan that is closed as
completed does the same safe reopen for the open work that `show` advises on:
a child that is not terminal on every plan, and on a parent archive record also
a named child that is not linked or no finished named child. The `--pr` retry checks this
right after the not-merged, own-merge, and landing-confirmation refusals, before its other refusals. Run the retry
when `show` advises it (Normalization, advice, and refusals). Each safe reopen,
by `reopen` or by `archive`, reads the plan right before its write and refuses
a change since the settle read: the close, the body, the labels, or the owners.
It adds `plan:ongoing` only when the plan has no phase label, and it never
replaces the label set. After the reopen, it reads the plan again, before the
comment. When that read shows a closed plan, someone closed it after the
write, and it refuses with
`plan #<n> closed again after the reopen; no comment was posted; run reopen again`
or the same text with `run archive again`, after the command that ran. The
rerun reads the new close and decides again: `reopen` reopens after a new close
by the same pull request and refuses a close by another closer, and `archive`
reopens a plan closed as completed with open work and refuses a retired plan.
The comment is posted only when that read shows an open plan with the `plan`
label, exactly the expected phase label (the one phase label before the
reopen, or `plan:ongoing`), and the acting login as its single owner.
Otherwise the helper refuses with
`plan #<n> reopened, but it reads phase labels <labels> and owners <logins>; no comment was posted; <recovery>`
and prints no status. The recovery names, in order, the repairs that block the
comment: another owner to settle by hand, the `plan` label to add, and
`status <n> <status>` (with `--reason <reason>` for `blocked`) to set the
phase label and the claim; then the comment to post as the owner. When the
comment posts, the helper prints the status of that read, such as
`reopened: blocked`.
Known limit: a phase label that someone else adds around the write can leave
two phase labels. The refusal reports it, and `status` repairs it. The write
removes no label, so no label is lost.

### Teardown

Teardown removes the resources that the plan created.

From the first step, track each resource that the plan creates or starts:
worktrees, local branches, servers, watchers, test runners, compose stacks, and
remote resources made through SSH or a provider CLI. Stop a process or stack
when the step or check that needed it ends. Never stop or remove a resource
that the plan did not create.

Run each compose command from the directory that started the stack, with the
same `-p` and `-f` options. First record the volume names from the container
mounts of the stack. Add the same options to `docker compose ps`, for example:

```sh
docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' $(docker compose ps -a -q)
```

This record includes anonymous volumes, which carry no project label. Then run
`docker compose down`. Never add `--volumes`. List the recorded volumes under
Kept resources.

A partial pull request merge (v4) does not end the plan. Do not run teardown
then.

#### After archive

Run these steps in order after `archive <n> --pr <pr>` succeeds. After a
parent's `archive <n>` succeeds, run only step 7 for the parent, then step 8.

1. Stop each process and compose stack that the plan started and that still
   runs.
2. Clean up each remote non-production resource that the merge question named.
   Follow Production resources for every other remote resource.
3. Run the next commands from the main worktree, not from the plan's worktree.
   A removal from inside the worktree leaves the shell in a deleted directory.
4. If the plan made a worktree, run `git worktree remove -- <worktree>`, then
   `git worktree prune`. Never add `--force`. When git refuses because of
   untracked or modified files or a lock, keep the worktree. List it with the
   reason from git.
5. If the plan used the user's checkout and `git status --porcelain` prints
   nothing, run `git switch <default>` and `git pull --ff-only origin <default>`.
6. Run `git branch -d <branch>`. When git refuses, keep the branch and list it.
   Git refuses after a squash or rebase merge once the remote branch is gone.
   Never run `git branch -D` or add `--force`, even when the git hint suggests it.
7. Remove the plan's review refs: the gates that read the reviewed blobs ran
   before the archive. For each ref that
   `git for-each-ref --format='%(refname)' 'refs/docks-review/plan-<n>-*'`
   prints, run `git update-ref -d <ref>`. The refs are shared by every
   worktree of the repository, so run this once.
8. Report Kept resources.

#### Exit without a merge

The plan can stop without the landing merge: on `Leave pull request open`, on a
blocked plan, on a stalled yolo run, or without an answer. Then stop each local
process and compose stack that the plan started, as above. Keep the worktree,
the branch, the review refs `refs/docks-review/plan-<n>-*`, and every remote
resource. A parent that is not archived keeps its review refs as well. Report
them under Kept resources with the reason, such as `pull request open` or
`plan blocked`.

#### Production resources

Local resources on the workstation are development resources: worktrees, local
branches, scratch files, local processes, and local compose stacks. Teardown
removes them without a question. A remote resource that an agent reaches
through SSH or a provider CLI is production, unless its target is
non-production. Examples are `wrangler`, `kubectl`, and a remote Docker host.
Steps, acceptance, and effects defines a non-production target. A command that
names no non-production target acts on production, such as `wrangler delete`
without `--env`.

Teardown never stops, removes, undeploys, or deletes a production resource on
its own. A production cleanup needs an in-session `ask` immediately before it.
Keep such cleanups rare. A yolo invocation does not answer that question. When
`ask` is unavailable, as in a subagent, do not run the cleanup. List the
resource under Kept resources with the reason `production`.

#### Kept resources

List each resource that teardown keeps, with its reason, or write `none`. Name
a worktree by its branch and directory name, a volume by its name, and a remote
resource by its provider and name. Do not write absolute machine paths.
`git worktree remove` also removes the review scratch of a linked worktree. The
scratch directory of the main checkout stays.

## Delegated decisions

The user can hand the design and tradeoff decisions of a plan to the agent
without a yolo run. The Goal shows that grant with this line:

`Delegated: the user delegated the design and tradeoff decisions to the agent. User: "<quote>"`

The quote is the user's own words, at most one sentence. Remove secrets,
private names, and machine paths from it. The yolo line (Yolo runs) and the
ultra-yolo line (Ultra-yolo runs) include the grant: every rule of this
section applies in a yolo run and in an ultra-yolo run. In this contract, a
grant is one of these lines while Authority events puts it in force.

### Grant and revocation

Write the line only from the user's own message in the session. That message
hands the decisions to the agent, for example "decide yourself" or "go for the
best durable solution when you have a question". Permission to begin, or a
wish for speed, is not a grant. When the message is not clear, write no line,
and the questions stay. A new or narrowed line is not one of the edits that
need no plan-review round (Phases and review comments): review it after
`plan=pass` with the decisions that it brings. Only the removal of a child's
line after a newer parent event is exempt (Authority events).

The grant counts as the user's in-session answer to each question that it
answers. A later user message wins over the grant. When it narrows the grant,
post a new grant event (Authority events) and edit the line to its quote. When
it revokes the grant, post a revocation event and remove the line. When a user
instruction names a question that the grant does not answer, ask that question.

A yolo grant is not narrowed in place: the yolo line is fixed, and yolo always
means every decision except the merge. To narrow it, post `Delegation revoked`,
then a `Delegation grant: <quote>` event with the narrower quote, and change
the Goal line from the yolo line to a `Delegated:` line. The plan then runs as
a `plan-manager` plan with a grant, without the effect table of Yolo runs.

### Authority events

Authority comes only from trusted authority events, never from the Goal line.
An authority event is an issue comment whose first line is one of these:

- `Delegation grant: <quote>`: a `Delegated:` grant.
- `Delegation grant: yolo: <quote>`: a yolo run. The quote is from the message
  that invokes yolo.
- `Ultra-yolo grant: <quote>`: an ultra-yolo run. The quote is from the
  message that invokes ultra-yolo. Its next lines bind it to the plan's latest
  event, as Ultra-yolo runs says.
- `Delegation revoked`: a revocation. When the user's message has words to
  quote, the quote is on the next line.

A grant event's first line must be exactly one of the three grant forms, so a
quoted, indented, or decorated grant line is not an event. A revocation is read
leniently, because a user may type it by hand: its first non-blank line counts
after the removal of spaces at its ends and of emphasis and code marks (`*`,
`_`, and `` ` ``), in any letter case, so `**Delegation revoked**` is a
revocation. Each misreading ends a grant and never starts one.

Each quote follows the quote rules above. Post each event as the plan's
assignee: a grant event when a `Delegated:` grant starts or narrows and when a
yolo or ultra-yolo invocation starts, and a revocation event when the user
revokes the grant.
An event is trusted as a review comment is (Phases and review comments): trust
requires exactly one issue assignee and a comment author login equal to that
assignee.

The latest trusted authority event of a plan decides, ordered by `createdAt`.
A grant is in force only when that event is a grant. The Goal line only
mirrors it: a `Delegated:` line holds the quote of a
`Delegation grant: <quote>` event, the fixed yolo line goes with a
`Delegation grant: yolo: <quote>` event, and the fixed ultra-yolo line goes
with an `Ultra-yolo grant: <quote>` event. The Goal holds exactly one such line
outside fenced and indented code, and quotes compare after trimming and without
one pair of surrounding double quotes. When the line and the deciding event
disagree, or no trusted event exists, treat the plan as having no grant, and
say so once in the first report. So a restored line without a newer grant
event has no authority. When a resumed session finds a grant in force, its
first report names the grant once, as a notice and not a question, so that the
user can revoke it.

A parent event can only end the grant of a child, never grant it. A child's
grant comes only from its own grant events: the event posted at its creation,
with the parent's quote at that time, which the child's plan review covers, or
a later event from the user's own message for that child.

A child grant event posted at the child's creation copies a parent grant
event, and its second line names it: `Parent event: <comment id>`. An
ultra-yolo child event names it on its fourth line, and Ultra-yolo runs adds
its own rules for that event. A
`<comment id>` is the number after `#issuecomment-` in the comment URL, the
comment's GraphQL `fullDatabaseId`. Such a grant holds only while the parent's
latest trusted event is the named parent event; any other parent event ends
it, whatever the order of the timestamps. Before a run that acts under a grant
creates a child or posts a child grant event, it reads the parent's `grant:`
line (Grant check), and goes on only when that line reads `in force` by the
comment that it copies. Otherwise it creates no child and posts no child
grant, and the grant has ended as Grant check says. A grant from the user's
own message for that child has no `Parent event:` line, and any parent event
that is not older than it ends it.

A child's line must match the child's own latest grant event, and holds only
while that grant holds. The child keeps no partial grant after a parent
revocation or narrowing. When a session works on a child whose grant a parent
event ended, it removes the child's line, with no new event, and never writes
the parent's quote into the child. That removal only removes authority, so it
takes effect at once and needs no plan-review round. To delegate again on that
child, the user's own message gives a new grant for it: a new child grant event
and a new line, which need the child's plan-review round, as any new grant
does.

### Grant check

Before a yolo or ultra-yolo run posts its grant event, the user's invoking
message in this session is the authority, and the run makes only the delegated
decisions that the Decide and Draft steps of its skill name. From the moment
the grant event exists, a run that acts under a grant runs `show <n>` and
reads its `grant:` line right before each delegated decision and right
before each write that relies on the grant: a body edit, the creation of a
child issue, a child grant
event, a step state change that a delegated decision makes, and each push of a
delegated change. `show <n>` applies the rules of Authority events in that
line, to the plan's events and, for a child, to its parent's events. The line
is one of these:

- `grant: in force (delegated) by comment <id>`,
  `grant: in force (yolo) by comment <id>`, or
  `grant: in force (ultra-yolo) by comment <id>`: the grant holds.
- `grant: ended by revocation comment <id>` or
  `grant: ended by parent #<p> comment <id>`: that event ended the grant.
- `grant: none` or `grant: none; <reason>`: no grant is in force. The reason
  names a delegation line without a trusted event, a line that does not match
  comment `<id>`, an ultra-yolo grant that fails its prior-event check or its
  inheritance rule (Ultra-yolo runs), or a parent that the helper cannot read
  or check.

A run acts under the grant only while the line reads `in force`, a yolo
run only while it reads `in force (yolo)`, and an ultra-yolo run only while it
reads `in force (ultra-yolo)`. Otherwise the grant has ended, as
after a newer revocation on the plan, a newer narrowing of a yolo grant (Grant
and revocation), or a parent event that ends a child grant (Authority events).
Then a yolo run stops as Ended grant in Yolo runs says. Another run continues
with no grant, and asks each question that
the grant answered. A narrowed `Delegated:` grant on the plan itself continues
as the narrower grant. A later run on a plan whose grant has ended is a
`plan-manager` run with no grant, unless the user's own message gives a new
grant.

### Answered and kept questions

The grant answers only these questions:

- A decision that the practices send to the user.
- A request flaw: record a request correction and do the durable alternative.
- A plan-review `blocked` verdict whose decision is on this list: decide it,
  record the decision, and review again.
- A tradeoff of review loop item 5: accept a known limit, or change the Goal
  or the scope.
- Red baseline item 4 of the practices: write the full deliberation record in
  a Verification Results entry, fix the test, and run the baseline again.
- The first stall (Stall rule). In an ultra-yolo run, every stall (Ultra-yolo
  runs, Stalls).

The grant does not answer these questions. Ask each one as this contract says:

- The path and the Mode.
- Each non-local Effect step.
- The merge. Only an ultra-yolo run merges without this question, when every
  gate of Merge without the question in Ultra-yolo runs holds.
- A production cleanup.
- A destructive action on the user's work.
- Secrets, and the publication of a sensitive finding.
- A temporary workaround.
- A fact that only the user holds, such as the meaning of an ambiguous request
  or the target account.
- The dirty-checkout question of Linked branch.

When a question matches both lists, the kept list wins; ask it.

In a yolo run, ask none of the kept questions before the merge. Yolo runs
settles the path, the Mode, the effects, and the dirty checkout. A production
cleanup keeps its own question after the merge. For every other kept question,
do not take the action. When the repository cannot settle a fact that only the
user holds, write a `Blocked:` line in Open questions and block the run.

### Delegated records

Record each delegated decision with the full deliberation record of the
practices (`practices.md`, Deliberation record), in Research, under
`Redesigned`, or in a Verification Results entry. List it under Delegated
decisions in the run summary (`run-summary.md`).
Plan reviewers and code reviewers treat the choice
of a recorded decision as settled, and report a false premise or a broken
effect.

### Stall rule

A review phase stalls as review loop item 5 says. Landing stalls when the same
pull-request check still fails after the third fix attempt, as Checks and merge
says. Under a grant, the first stall of a phase, or of a landing check, is a
delegated decision:

1. Research the class again. Choose an approach that has not run and that has
   evidence. For a finding that returned after two different approaches, choose
   in the order of the practices Redesign order (`practices.md`). For two failed
   dispatches, the new approach is a different
   dispatch path that keeps the reviewer agent of the phase, such as a fresh
   dispatch with smaller focus diffs or the other round mode. Code review
   keeps the `code-reviewer` agent, as Code-review rounds says. A fresh
   read-only agent with the reviewer skill applies only where no wrapper
   exists, as plan-manager phase 4 and the yolo Review loops allow.
2. Record the approach under `Redesigned` with the full deliberation record.
3. Extend the ceiling of the phase by 10 rounds (review loop item 5), or give
   the check three more fix attempts.

When no untried approach has evidence, do not extend: ask the stall question
at once. The next stall also asks the stall question. In a yolo run, the stall
question is the question of Round ceiling. Outside a yolo run, it is the
continue-or-block question of review loop item 5, or the `Continue fixing`
question of Checks and merge. Keep the status unchanged while you ask, because
the helper does not move a blocked plan back to `drafting` or `planned`.
Without an answer, block as the section of that question says. An ultra-yolo
run asks no stall question: Stalls in Ultra-yolo runs replaces it.

## Yolo runs

The user starts a yolo run by invoking the `yolo` skill with a request. The
invocation settles the path as a plan and the Mode as `plan-and-implement`. It
is the user's in-session answer for every routine action below, until the merge
question. Its delegation line includes the grant of Delegated decisions, so
every rule of that section applies. This section holds only what a yolo run
adds. All other contract rules stay in force.

| Contract question | Yolo rule |
|---|---|
| Path and Mode | Plan with `Mode: plan-and-implement` |
| Request that names an existing plan, or an incomplete request | The yolo skill's Existing plans and incomplete requests rule |
| Work that needs more than one landing pull request | A parent and its children (Record and mode). The run creates no linked branch for the parent and reviews it first, also an adopted parent whose plan review is not done (Plan pass). After that pass, it runs one child: the first open child in Steps order whose Depends are finished. A later yolo run that names the parent runs the next child |
| New scope or split advice after work starts | Move the work into a new child plan, as Status, ownership, and frozen state says, and list the child in the run summary |
| Non-local Effect step before the landing merge | The effect table below |
| Linked-branch timing | Right after `new`, while the plan is drafting; a parent gets no linked branch, and a child gets its branch when the run starts it |
| Dirty checkout at linked-branch setup | A separate clean worktree, without a question, when the checks of Worktree hooks pass; otherwise block (Linked branch timing) |
| Review-loop continuation | The round ceiling below |
| Code-review `blocked` verdict for unread hunks | Dispatch that reviewer again, as Code-review rounds says; a second such block on the same head stalls the phase (round ceiling below) |
| Public disclosure of a sensitive finding | Stop before any write |
| Production cleanup in Teardown | Its own question, like a step after the landing merge |
| Repository hook that blocks the plan (Repository hooks, items 2 and 3) | Record the failure. Set the plan `blocked` with the hook and the failing check. Run Teardown's exit without a merge. List the branch under Kept resources, with `not pushed` when the push failed |

### Delegation line

The Goal of a yolo plan contains this exact line:

`Yolo: the user delegated every decision except the merge to the agent.`

The line includes the grant of Delegated decisions. The manager records each
decision in Research with its evidence. Open questions holds only a `Blocked:`
line.

### Effects before the landing merge

| Effect | Yolo rule |
|---|---|
| `local` | Run |
| `probe` | Run against a non-production target or a public read-only source |
| `push` | Run only to the plan's linked branch, after the Branch check of Linked branch |
| `deploy` | Run only to a non-production environment |
| `production_access`, `publish`, `release` | Do not run before the landing merge |

Steps, acceptance, and effects defines a non-production target. A step that the
table does not permit stays `planned`. After the landing merge, it follows
Steps after the landing merge. Effect advice from the helper is met for each
effect that the table permits.

### Linked branch timing

Set up the linked branch right after `new`, before research; for a child, when
the run starts it, before its research. The status stays
`drafting`. Run Linked branch item 1. When the checkout is clean, continue with
items 3 to 5. When it is dirty, do not ask. Run the checkout check of Worktree
hooks. When it passes, use these commands instead:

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

When a check of Worktree hooks fails or prints a hook, follow its item 3. Set
the plan `blocked` with that reason, run Teardown's exit without a merge, and
report. Otherwise do all later work in that worktree. Keep its path out of
durable records.

### Round ceiling

Each review phase gets its ceiling (review loop item 5) without a question.
Code pass in Phases and review comments decides which code-review pass lands,
also at the last round of the ceiling. Reject a finding only with evidence,
posted as the review loop says.

A phase stalls as review loop item 5 says: the last round of the phase's
ceiling ends without a pass that ends the loop, also on a code pass that does
not land under Code pass, the same finding returns after two different
approaches, or dispatch fails twice without a relevant change. Landing stalls
when the same pull-request check still fails after the third fix attempt, as
Checks and merge says.

On a stall, apply the Stall rule of Delegated decisions first. When it asks,
run Work preservation first, when implementation changed files. Then ask once,
with the options `Continue yolo` and `Leave plan blocked`. Keep the status
unchanged while you ask, because the helper does not move a blocked plan back
to `drafting` or `planned`. `Continue yolo` extends the ceiling of the phase,
or gives a failing check three more fix attempts. On `Leave plan blocked`, or
without an answer, set the status to `blocked` with the stall reason, run
Teardown's exit without a merge, and report.

### Ended grant

When the Grant check of Delegated decisions finds that the grant has ended, or
the Verified-grant check of Ultra-yolo runs fails, the run stops at once and
decides nothing more. Run Work preservation first, when implementation changed
files, as a stall does; a gated head without a gate pass stays local as Work
preservation says. Post one issue comment that names the failure that the
check observed, for example a pending, missing, or second `Verified grant:`
line, or a `grant:` line that names another comment, and that names the ending
event only when one exists. Keep the plan status unchanged, and report. Do not
ask the merge question.

Only an active plan gets that comment: a plan on which this run already wrote,
such as a plan past Startup step 4 or a child that the run selected. A check
that fails before the run writes on a plan gets no comment, and the run writes
nothing on that plan: a Startup that finds a `Verified grant:` line of another
invocation, and a child that fails the child selection of Continuation, are
skipped and reported only.

### Merge question

After checks pass, run the landing self-check in Checks and merge, and print the
run summary from [`run-summary.md`](run-summary.md). Then ask the question in
Checks and merge, with the checklist line. Each step after the landing merge
needs its own question.

### Published text

Before each issue, comment, commit, or pull request write, remove secrets,
tokens, credentials, private hostnames, environment values, and absolute machine
paths. Name a secret by its variable name, not its value. When the request would
make an undisclosed vulnerability, credential location, or other sensitive
finding public, stop before any write and report.

## Ultra-yolo runs

The user starts an ultra-yolo run by invoking the `ultra-yolo` skill with a
request. An ultra-yolo run is a yolo run: every rule of Yolo runs applies to
it, except the rules that this section replaces. Its grant also answers the
merge question, but only when every gate of Merge without the question holds.
It does not answer a remote cleanup, a production action, or another kept
question of Delegated decisions.

| Yolo rule | Ultra-yolo rule |
|---|---|
| Delegation line and `Delegation grant: yolo: <quote>` event | Delegation line and grant event below |
| Adoption and Draft posting steps of the yolo skill | Startup below: one sequence and one post per plan |
| Child grant events | Inherited grants below: one level only |
| Adoption step of the yolo skill | Adoption across kinds below |
| One child per run | Continuation below |
| Stall question of Round ceiling | Stalls below: no question |
| Merge question | Merge without the question below; the merge question only as its fallback (Gates that differ) |
| Teardown that `Merge now` confirms | Teardown below: local teardown and the linked branch only |

### Delegation line and grant event

The Goal of an ultra-yolo plan contains this exact line in place of the yolo
line:

`Ultra-yolo: the user delegated every decision to the agent, the merge included.`

The first tool call of the run, before any reference load and any read of a
plan, reads the `Date` header of a GitHub API response. That header is the
run start. It comes from GitHub's clock, in GitHub's whole-second precision:

```sh
gh api --hostname <verified host> -i /zen
```

Right before each grant post, a new child's post included, the run reads the
`authority:` line of `show <n>`. Its `latest comment <id>` field names the
latest trusted authority event on that plan issue itself, as the helper's own
parser finds it, so the run never parses comments itself, and that field is
the only source of `Prior event:`. The line also gives the SHA-256 of the body
of that event, and only for a linked child grant in force it ends with
`parent comment <id> sha256 <hash>` for the parent event. The grant event has exactly
these three lines, in this order:

```text
Ultra-yolo grant: <quote>
Prior event: <the comment id of the latest comment field, or none>
Run start: <the Date header, such as Wed, 02 Dec 2026 10:00:00 GMT>
```

A linked child event adds exactly one fourth line, `Parent event: <comment id>`
with digits only (Inherited grants). Any other line refuses the grant. The
helper accepts the grant only when all of these hold:

- The `Prior event:` line names the latest trusted authority event that was
  created before the grant, or reads `none` when no such event exists.
- The `createdAt` of that prior event is strictly earlier than the run start.
- The `createdAt` of the grant is strictly later than the run start.

An equal second cannot prove the order, so it refuses the grant. A missing or
malformed line also refuses it. For a refused grant, `show` prints
`grant: none; comment <id> ...` with the reason, and the run stops as Ended
grant says. `Delegation revoked` ends the grant. An ultra-yolo grant is not
narrowed in place: narrow it as Grant and revocation says for a yolo grant.
Yolo and `Delegated:` events do not change.

Known limit, accepted under the grant: a revocation that the user posts
between the invoking message and the moment GitHub makes the run start
response comes before the run start, so the grant does not see it. A user
event after the grant is newer, and it wins.

### Startup

After the run start read, the run loads its references. Before any write, it
checks the hash command of step 7 on a known input:

```sh
bun --no-env-file -e 'const r = await Bun.stdin.json(); console.log(r.id, Bun.CryptoHasher.hash("sha256", r.body, "hex"))' < <(printf '%s' '{"id":1,"body":"abc"}')
```

The command must print `1 ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`.
Any other output, or a failed command, stops the run before any write, and
the run reports the failed check. Bun is the runtime that docks-kit needs,
and the command uses no other program, so it gives the same result on Linux,
macOS, and Windows (Git Bash). Then, for each plan
that the request names directly, parents first, it runs this sequence once:

1. Apply the posting cases and the parent rule of Continuation, not its child
   selection. A plan that Continuation skips gets no Goal edit and no post.
2. Confirm the plan target, as yolo adoption step 1 says. Then take one
   export with `export <n>`, copy the export and its `.origin` sidecar into a
   new private folder from `docks-kit scratch new`, and check that the
   sidecar of the copy holds the SHA-256 of the copied file. A copy whose
   sidecar does not match stops Startup for the plan before any write. When
   the copy holds any `Verified grant:`
   line, verified or pending, Startup writes nothing on the plan and stops for
   it with
   `plan #<n> holds a grant record of another invocation; end that run, remove the record, and start again`.
   Startup writes only on a plan with no such line, and only from that copy.
3. Run the filing check of Follow-up issues. When it stops, stop before any
   write: no Goal edit and no post.
4. In that copy, write the ultra-yolo line and the Mode line into Goal as
   yolo adoption step 2 says, so that the line replaces any live delegation
   line, and add the line
   `Verified grant: pending, run start <the Run start: value>` to Verification
   Results. Publish both with one `edit --file <copy>`, never of a new
   export: the helper reads the sidecar next to the copy and refuses the edit
   when the live body differs from it. Startup goes on only after that edit
   succeeds. On a refusal, such as `stale export` or
   `plan issue changed remotely; re-read and retry`, it writes nothing more,
   reports the refusal as the helper printed it, and stops for the plan; it
   names a record of another invocation only when a copy showed one.
5. The pending line of step 4 is this run's record until step 9. A run knows
   its own verified record only by the comment ID of its session binding, and
   it never reuses the binding of another invocation.
6. Read the prior event from the `authority:` line.
   When it names a comment, read the time of that comment with
   `gh api --hostname <verified host> repos/<owner>/<repo>/issues/comments/<id> --jq .created_at`.
   When that time is later than the run start, an event has superseded this
   invocation; when it equals the run start (GitHub gives whole seconds) or
   the read fails, the order is unproven. In each case, post nothing, report
   that reason, and stop for that plan as Ended grant says. Then run
   `show <n>` again, right before the post: when its `authority:` line
   differs from the line that the run read first, report that the authority
   record changed, without a guess at the cause, post nothing, and stop for
   that plan as Ended grant says. For a linked
   child, the last read before the post is `show <p>` of the parent: it must
   read `grant: in force (ultra-yolo) by comment <id>` and
   `authority: latest comment <id> sha256 <hash>` with the comment ID and the
   hash of the parent's binding; otherwise post nothing, and stop for that plan
   as Ended grant says.
7. Post the one grant event of this plan, and keep its binding:

   ```sh
   bun --no-env-file -e 'const r = await Bun.stdin.json(); console.log(r.id, Bun.CryptoHasher.hash("sha256", r.body, "hex"))' < <(gh api --hostname <verified host> -X POST repos/<owner>/<repo>/issues/<n>/comments -F body=@<event file>)
   ```

   The binding of the plan is the comment ID and the SHA-256 of the exact
   posted body that this command prints from the post response, on one line.
   Output that is not one ID and one hash of 64 lowercase hexadecimal
   characters gives no binding, and the run stops for that plan as Ended grant
   says. The run keeps the binding in
   its session state only: it writes it in no file, no plan body, and no
   comment, and gives it to no subagent.
8. Run the Grant check: `show <n>` reads `grant: in force (ultra-yolo) by
   comment <id>` for that event, and its `authority:` line names that ID and
   the hash of the binding, and for a linked child also the ID and the hash of
   the parent's binding.
9. Take a new export into a new private copy, checked as step 2 checks it.
   Only when its Verification Results hold exactly one
   `Verified grant:` line, the pending line that step 4 wrote, and a new
   `show <n>` passes the whole comparison of step 8 again, the ID and the
   hash of a linked parent included, write the verified record. Replace that line with
   `Verified grant: comment <id>, run start <the Run start: value>` for the
   comment that step 8 verified, in that copy, and publish it with one
   `edit --file <copy>`. When the record check or the comparison fails,
   stop for that plan as Ended grant says: its comment is the only write
   after a failed check. When the helper refuses that edit, report the
   refusal as step 4 says and stop for the plan with no comment and no other
   write.

Every plan that the run creates, a named plan or a child, runs steps 1 to 9
right after `new`; the post of a created child is the copy of Continuation
case 2. The run never enters the posting step of yolo adoption or Draft again.
It makes no delegated decision before every startup grant reads
`in force (ultra-yolo)`. After that, grant-checked decisions that prepare or
repair a plan for review are allowed, and implementation waits for the plan
pass that a new grant needs.

Known limit, accepted under the grant: each Verified-grant check starts with
the first request of its `show <n> --body` and decides on the values that
each of its requests returns. The helper reads the plan issue, its comment
pages, and a parent plan in separate requests, and its rechecks only add
refusals. It cannot prove that a change was not reversed before its field
was read, so a change during the check, such as a revocation that is deleted
before the parent read, may go unseen by that check; the window between the
helper's last read and its write is the same limit. One invocation per plan
runs at a time, and a grant ends by a `Delegation revoked` comment, which the
next check reads. GitHub takes no precondition on the current body of an issue
update, so no Startup can claim a plan exclusively.

### Verified-grant check

Before each delegated decision and each write that relies on the grant, on
recovery, before each child selection, and as gate 8, run
`show <n> --body` once. After its parent and comment reads, the helper reads
the plan issue twice more and exits nonzero, printing nothing on stdout, when
one of those reads shows another body, other owners, another parent link, or
other trusted authority events (IDs and bodies); any such exit fails the
check. These rechecks only add refusals; the check decides on the values that
its requests return, as the Known limit of Startup says. Its metadata lines and the
Verification Results of its body are the last authority read: it decides the
grant, and it hashes the body of the plan's latest trusted authority event
and, for an in-force linked child, of the parent event that it names; an
earlier event that the decision checks, such as the prior event of an
ultra-yolo grant, is validated without a printed hash.
Act only when that body holds exactly one `Verified grant:` line, that line
names the comment ID of this run's binding for the plan, and the metadata of
the same read hold `grant: in force (ultra-yolo) by comment <that id>` and
`authority: latest comment <that id> sha256 <the hash of the binding>`.
For a linked child, that `authority:` line also ends with
`parent comment <id> sha256 <hash>`, with the comment ID and the hash of the
binding that the run kept for the parent.
The body line only lets a recovery find the comment, and alone it authorizes
nothing. A comment ID or a hash on the `authority:` line that differs from
the binding, a missing hash, a missing parent comment of a linked child, a
binding that the run no longer holds, a failed read, a pending line, no
line, more than one line, or another comment fails the check: the run stops for
that plan as Ended grant says, with the failed check as its reason, and never
falls back to an older grant or takes the newer
comment. Startup steps 1 to 9 need no record of the plan's own: before the
post, the step 4 edit writes under the invoking message, as Grant check says,
and for a child whose post copies a parent grant, that edit
follows a Grant check of that exact parent comment, whose `show <p>` names
the ID and the hash of the parent's binding on its `authority:` line; between the post and
step 9 the run writes nothing else; step 8 checks the comment that step 7
posted; step 9 writes the record right after `show <n>` again reads
`in force (ultra-yolo) by comment <that id>` with the whole comparison of
step 8. Everywhere else in an ultra-yolo run this check replaces the Grant
check.

### Inherited grants

An ultra-yolo child event with `Parent event: <id>` holds only while all of
these hold:

- The latest trusted event of the parent is that ID.
- That event is an ultra-yolo grant with the same quote, and it passes the
  check of Delegation line and grant event.
- The parent plan has no parent.

When the parent's latest event is another event, `show` prints
`grant: ended by parent #<p> comment <id>`. Otherwise it prints
`grant: none; <reason>`, for example
`grant: none; parent #<p> comment <id> is not an ultra-yolo grant`. So
ultra-yolo inheritance is one level deep: a grandchild gets no inherited
ultra-yolo grant, and no chain keeps merge authority after an upstream
revocation. An ultra-yolo child event without `Parent event:` follows the
direct-child rule of Authority events. Yolo and `Delegated:` inheritance do
not change.

### Adoption across kinds

When the run adopts a plan, it replaces any live delegation line
(`Delegated:`, yolo, or ultra-yolo) with the ultra-yolo line, and it posts
only an ultra-yolo grant event. An edit that adds the line where Goal has no
delegation line, or that sets the Mode line, needs no plan-review round. After
`plan=pass`, an edit that replaces a live line of another kind needs the
plan-review round, as a replaced `Delegated:` line does, and the helper
advises it (Phases and review comments).

### Continuation

The run posts a grant event, always with its `Prior event:` and `Run start:`
lines, only in these cases:

1. On each existing plan that the request names directly. Post all of these
   events at the start of the run, before any delegated decision, so that
   every later user event on any of these plans is newer than its grant and
   wins.
   - When the request names a parent and its existing child, post the
     parent's event first. The child's event is a linked event with
     `Parent event: <the parent's new grant>`. This startup event is an
     exception to the creation-only rule of Authority events. The helper ends
     it as soon as the parent's latest event changes, so a parent revocation
     during startup ends the child grant.
   - A directly named child whose parent the request does not name gets its
     own event without `Parent event:`. The direct-child rule of Authority
     events checks it against the parent's latest event.
   - A directly named existing child needs its own plan-review round, as any
     new grant does.
   - A named plan that the run creates gets its event right after `new`.
2. On each child that the run creates: a copy of the parent ultra-yolo event,
   with `Parent event:`.

Post a linked event, at startup or at creation, only when the parent plan has
no parent of its own. Otherwise post nothing on that child, skip it, and
report it. Post no grant on an existing child that the request reaches only
through its parent.

Before the first child of a parent, and after each archived child, the run
selects the next child. A candidate is an open child whose Depends are
finished and that passes the Verified-grant check. A child whose grant this
run did not post, such as each child that the request does not name and that
the run did not create, reached only through Continuation, is no candidate:
before the run writes any line on it, it skips that child for the rest of the
run and reports it. A missing line on any other child fails the check. A child
whose check fails is skipped for the rest of the run and reported, with no
write and no issue comment on it, as Ended grant says. The run selects the first candidate that the
request names directly, in the order that the request names them; when the
request names no candidate, it selects the first candidate in Steps order.
This selection replaces the child adoption of yolo adoption step 1 and of the
Yolo runs table. Selection decides only which child the run implements next;
Startup posts on each directly named child that its posting case allows, and
one with unfinished Depends waits. A child that the run creates gets its
Startup post right after `new`, after the Grant check of the parent comment.
The run makes no Goal edit and no post on an existing child that the request
reaches only through Continuation and that it does not select: it skips and
reports each such child, and the user can name it in a new invocation. The run
archives the parent only when the conditions of Archive hold.
Otherwise it keeps the parent open and reports the unfinished children. Named
plans run in the order that the request names them.

### Stalls

An ultra-yolo run asks no stall question. On each stall of any kind (the last
round of a ceiling, a returning finding, a dispatch failure, or a check that
stays red), apply steps 1 to 3 of the Stall rule while an untried approach has
evidence. Reject a finding only with evidence against the finding itself,
never because fixes failed. A plan phase advances only on a recorded pass, and
a code phase only on a pass that lands under Code pass. When no
untried approach has evidence, run Work preservation, set the plan `blocked`
with the stall reason, run Teardown's exit without a merge, and report. Ask no
question.

### Merge without the question

Run the landing currency check of Phases and review comments right before
`land-check`, after the filing check below; the gates of `land-check` and its
final grant read follow it, and when it fails, merge nothing and run a fresh
`full` or `panel` round. Before `land-check`, run the full filing check of
Follow-up
issues, its
historical condition included. Right before the merge, run `land-check` (Helper
commands and output) with the reviewed head and the reviewed base, the base of
the code-review round that passed, the binding of the run, and the export and
blob of the deciding plan-review round, and, for a gated plan, the code round
and the results file of its gate row (Disposition gate). It checks the gates
below in this order in one call; at gate 6 only a gated plan runs the partial
filing check (a complete read, the one owner and the assignment cutoff, no
edited or deleted comment, and a bound receipt for each pending line) and the
replay, and both shapes run the linked-issue read. It stops at the
first gate that fails and prints the action that Gates that differ gives. A
refused call waives no gate: for a gated plan, the fallback question and the
merge still need gate 6 as the Disposition gate says. Try the merge without the
merge question only when it exits 0 after `land-check: all gates hold`. It sends
no merge: the REST merge below stays a separate, explicit request. The gates:

1. The Branch check of Linked branch passes, and
   `gh pr view <verified-pr-url> --json headRefOid,baseRefName,baseRefOid`
   shows the reviewed head, the default branch, and the reviewed base, which
   gate 2 proves to be the tested base.
2. Positive check evidence exists in the one shape that `land-check`
   approves: the branch rules require exactly one status check, from one
   ruleset, with no required workflow and no check of classic branch
   protection. The test merge commit has no check suite and no commit
   status, so GitHub evaluates the head. The head has fewer than 1000 check
   suites, no commit status of the check, and at most one check run of it
   per attempt of the run that `land-check` gets with `--run`: the check run
   of attempt `<k>`, the attempt of `--attempt` and the latest attempt of
   that `pull_request` run of this pull request, is a successful GitHub
   Actions job of it, and every other one is a job of an earlier attempt
   of the same run. Every job of attempt `<k>` is `success`. Each earlier
   attempt has a complete job list, in which each job that is not
   `success` has the `no-runner` record of the ci-speed reference
   `github-actions.md` (`runner_id` 0, `runner_name` "", `runner_group_id`
   0, `runner_group_name` "", and `steps` `[]`, a missing field or null
   counting as none), or is the job of the required check in an attempt
   where such a job failed; the job with the `Record the candidate` step
   never failed. The run was created no earlier than the latest ready
   event, by the actor of that event, who has push access and started
   every attempt as its actor and triggering actor. `land-check` takes an
   `--attempt` above 1 only when the landing rules of the repository allow a
   re-run of failed jobs (Checks and merge); `land-check` cannot read that
   policy, so the manager checks it, and otherwise asks the merge question. Its path
   and workflow ID are those of the full workflow that the repository
   instructions name (`--workflow`). That file, at the test merge commit,
   runs only on `pull_request` type `ready_for_review` and has the one
   `Record the candidate` step of the configured `printf` line. That step's
   `Head`, `Base`, and `Test merge` lines appear once in the job log; they
   name the reviewed head and base, and the test merge commit exists with
   exactly those parents. The trust in those lines rests on the code review
   of the exact head and base, workflows included; `land-check` does not
   authenticate workflow output further. The pull request reads
   `mergeStateStatus` `CLEAN`. Any other shape, and evidence that cannot be
   established exactly, asks the merge question. A missing, pending, or
   failed check counts as missing.
3. The landing self-check rebuilds the required Checklist from the
   repository template and the plan (Pull requests, Checklist), compares it
   with the pushed body, and finds every item ticked. A missing or unreadable
   section or item counts as unticked. Write the rebuilt items, one per line,
   to the file of `--checklist`. A new read of the pushed body, equal to the
   body of gate 1, holds no tab and no bare CR, and each of its lines is
   empty, a `## ` or `### ` heading without inline markup, a task item, a
   bullet that starts with a letter, a digit, or one backtick, a `Closes` line
   of one issue, or a text line that starts with a letter or digit and no list
   number. Exactly one line is `## Checklist`, the last heading of the body,
   and no other heading has that text in any case. After the first `Closes`
   line, only `Closes` lines and empty lines follow. Its section, up to those
   lines or the end, holds only task items and empty lines, and the items
   equal the lines of the file, in order.
4. The rules of the default branch,
   `gh api --hostname <verified host> repos/<owner>/<repo>/rules/branches/<default> --paginate`,
   hold a `required_status_checks` rule with
   `strict_required_status_checks_policy: true` that names the required check.
   A new read of the rules shows the same single rule of gate 2.
5. The ruleset of that rule,
   `gh api --hostname <verified host> repos/<owner>/<repo>/rulesets/<ruleset_id>`,
   reports `enforcement` `active` and `current_user_can_bypass` `never`. So
   the rule applies to the merge credential, and the merge write refuses a
   changed head or a base that the head does not contain.
6. For a gated plan, the partial filing check passes, then the
   gate row run with `--results` exits 0 and the linked-issue read passes
   (Disposition gate). For an ungated plan, the linked-issue read of the
   Disposition gate passes with no merge queue and exactly the plan as its
   nodes.
7. After every other gate but the last, a new read of the pull request target with
   `gh pr view <verified-pr-url> --json headRefOid,baseRefName,baseRefOid`
   shows the same head, the default branch, and the reviewed base, and
   `gh repo view` shows that the repository default branch is still that
   branch.
8. Last, right before the merge write, the Verified-grant check passes for
   this plan. Its `show <n> --body`, with the re-read of the plan issue that
   the helper makes, is the last authority read before the merge write: its
   body holds the record, and its `grant:` and `authority:` lines must name
   that exact comment and the hashes of the binding.

The no-question rule and the REST-only rule apply to this unattended merge
only.

The merge write is the synchronous REST merge. For this merge, never use
`gh pr merge`, `--auto`, or an admin bypass:

```sh
gh api --hostname <verified host> --include -X PUT repos/<owner>/<repo>/pulls/<n>/merge -f sha=<reviewed-head> -f merge_method=merge
```

Read the status line of the response:

| Status | Action |
|---|---|
| 200 | The merge succeeded. Confirm the landing as below |
| 409 | The head SHA no longer matches. Go back to landing (Gates that differ) |
| 405 | GitHub cannot do the merge, for example because of a merge queue, linear history, or another branch rule. Ask the merge question (Gates that differ) |
| Any other result | Do not classify it further, and send no other request about the merge. Stop and report the status line and the error body, or the CLI error when no HTTP response came, with the pull request state `unknown`. The user checks the pull request |

Any other result includes a 403, 404, 422, 429, or 5xx response, and a lost
connection. After a 200, run `land-confirm` (Helper commands and output) with
the `sha` of the merge response and the reviewed base and head. It reads the
record that `land-check` wrote, names the merge path of that record in its
last line, and, after the four checks below, writes the confirmation that
`archive --pr` requires; a missing record or a failed check writes a deviation
mark instead, and a malformed flag, a Git older than 2.31, or a landing folder
that cannot be found writes none. A later
run whose four checks hold removes that mark. A landing that holds but whose
confirmation cannot be written exits 1 with
`run land-confirm again before archive`: that is no deviation and writes no
mark. Run the same `land-confirm` once more; when that run fails the same way,
report the write failure, not a landing deviation, and run no later step. A run
fails the same way when it exits 1 with a line that ends
`run land-confirm again before archive`, whatever error that line names. A
landing gets at most two `land-confirm` runs in total, for this rule and the
read rule below together; when the second run does not hold, report its result
and run no later step. `land-confirm` confirms the landing before any later
step:

1. `gh pr view <verified-pr-url> --json state,mergeCommit` shows the state
   `MERGED`, and the pull request's own merge commit equals the `sha` of the
   merge response, so the landing is this pull request's own.
2. The `MergedEvent` of the pull request names the returned merge commit, and
   its `mergeRefName` equals the verified default branch:

   ```sh
   gh api graphql --hostname <verified host> -f owner=<owner> -f repo=<repo> -F number=<n> -f query='query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { timelineItems(itemTypes: MERGED_EVENT, first: 1) { nodes { ... on MergedEvent { mergeRefName commit { oid } } } } } } }'
   ```

   `-f` passes the owner and the repository as strings, also a name such as
   `123` or `true`; `-F` passes the pull request number as a number.

3. Through the API of the verified host, the merge commit is on the default
   branch: `compare/<merge-commit>...<default>` has the status `identical` or
   `ahead`.
4. `commits/<merge-commit>` shows `.parents[0].sha` equal to the tested base
   and `.parents[1].sha` equal to the reviewed head.

When one of these checks fails, report a landing deviation in the run
summary and the final report, and run no later step. A refusal that a new
read can cure, such as a check 1 or 2 read before GitHub shows the merge or a
read that failed, allows one more `land-confirm` run, the second of its two
runs; continue only when it
holds.

Known limits, accepted under the grant:

- The only base move that the strict rule lets through is a move to a commit
  that the reviewed head already contains, so the merged tree is the reviewed
  and tested tree.
- A retarget of the pull request in the seconds after the last target read,
  or a revocation in the seconds after the last Verified-grant check, is not
  seen. No
  GitHub merge operation checks issue comments or binds the base ref. The
  checks after the merge report a merge into another branch as a landing
  deviation.

### Gates that differ

`land-check` prints the action of this table; each result has one action.
When the run, its attempt, the reviewed base, or the full workflow is missing
or ambiguous, do not run `land-check`: ask the merge question.

| Gate result | Action |
|---|---|
| Gate 6: the reviewed export, its blob, its plan-review receipt, or its `--round` and `--results` do not hold, the live plan read fails or its Goal differs, the body of gate 8 differs from gate 6's, or, for a gated plan, the partial filing check, the replay, or the linked-issue read fails | `merge on neither path`: act as Follow-up issues and the Disposition gate say |
| Gate 8: the Verified-grant check fails for the binding of `--grant` (and `--parent-grant`), or its read fails | `stop: ended grant`: stop as Ended grant says: name the failed check, and an ending event only when one exists |
| Gate 1: the Branch check fails, also on a failed lookup, except the results that this table lists under `ask the merge question` | `block the plan`: as Linked branch says |
| The head or the base is not the reviewed one (gates 1, 2, 7), the repository default changed (gate 7), the pull request is a draft, the required check of attempt `<k>` is missing, pending, or failed (no check run of the head is a job of attempt `<k>`, or the run of `--run` has not finished), the test merge commit has other parents, or `mergeStateStatus` reads `BEHIND` or `DIRTY` (gate 2) | `back to landing`: update, review again, and request checks, as a yolo run does |
| Any other result: a read that fails, a shape other than the approved one, evidence that cannot be established exactly, another workflow, an earlier failed job without the no-runner record, or a failed job that records the candidate, in an earlier attempt of the run, a default branch name outside `[A-Za-z0-9._/-]`, another `mergeStateStatus`, more than one linked branch, an unticked, missing, or unreadable Checklist item, a bare CR, a tab, a body line outside the grammar of gate 3, or a second Checklist heading, a body or a rule that changed since its earlier read, a rule that is not strict, a ruleset that is not active or that the merge credential can bypass, a refusal or a record write failure, or a 405 response of the merge write | `ask the merge question`: ask it after the ordinary landing gates pass again |

The fallback merge question is an ordinary question. After a fresh `Merge now`
answer and, for a gated plan, its gate 6, merge with the guarded merge of
Checks and merge: read the default branch again, confirm the head, the default
branch, and the tested base (`baseRefOid`), and run `gh pr merge` with
`--match-head-commit`. When `land-check` printed `gate 1 branch: ok` for the
reviewed head and base and `gh pr merge` succeeded, its record proves this
landing too. Read `gh pr view <verified-pr-url> --json state` at most 10
times, 30 s apart, until it reads `MERGED`, which a merge queue reaches
later; when it does not read `MERGED` by then, report its state and run no `land-confirm`. Then
take the merge commit that
`gh pr view <verified-pr-url> --json mergeCommit` reads, and read its
parents first, with
`gh api --hostname <verified host> repos/<owner>/<repo>/commits/<merge-commit>`.
Only for a landing whose own merge commit has two parents, as the method
`merge` makes, run `land-confirm` with that merge commit, the tested base, and
the reviewed head; exit 1 with `run land-confirm again before archive`
follows the write-failure rule and the two-run total of Merge without the
question, any other refusal is a landing deviation, and either printed
path confirms the landing, as the record reads `unattended` after a 405. A
squash or rebase landing keeps the known limit of Checks and merge, and so
does a landing without that line: `land-confirm` cannot prove a one-parent
merge commit, and `archive` asks no confirmation of it. The narrower Teardown
below applies.

### Teardown

On both landing paths, the merge without the question and the fallback merge
question, the merge confirms only the local teardown and the linked branch:
the processes and stacks to stop, the worktree to remove,
`git branch -d <branch>`, and the review refs `refs/docks-review/plan-<n>-*`
of the plan (and of its parent when the parent archives after it). The
fallback `Merge now` option names only those.
After the merge, each remote non-production resource and each production
resource gets its own question, as Production resources says. The final
report lists what the run removed (`run-summary.md`). The teardown of a yolo
run does not change.

The landing record, the confirmation, and a deviation mark of `land-check`
and `land-confirm` stay in the review folder of the common git folder
(`git rev-parse --git-common-dir`), which every worktree of the repository
shares and the worktree removal keeps, for `archive` and for a `land-confirm`
from any checkout.
