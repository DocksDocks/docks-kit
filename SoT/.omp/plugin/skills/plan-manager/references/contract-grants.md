# Plan contract: grants and yolo runs

This file is a part of the plan contract. The Contents table of
[`plan-contract.md`](plan-contract.md) lists the sections of each part. The
manager reads this part before phase 1 in a yolo or ultra-yolo run, when the
Goal holds a delegation line, or when `show <n>` prints a `grant:` line that
does not read `none`, and before it writes a grant line.

## Contents

- [Delegated decisions](#delegated-decisions)
  - [Grant and revocation](#grant-and-revocation)
  - [Authority events](#authority-events)
  - [Grant check](#grant-check)
  - [Answered and kept questions](#answered-and-kept-questions)
  - [Delegated records](#delegated-records)
  - [Stall rule](#stall-rule)
- [Yolo runs](#yolo-runs)
  - [Delegation line](#delegation-line)
  - [Effects before the landing merge](#effects-before-the-landing-merge)
  - [Linked branch timing](#linked-branch-timing)
  - [Round ceiling](#round-ceiling)
  - [Ended grant](#ended-grant)
  - [Merge question](#merge-question)
  - [Published text](#published-text)
- [Ultra-yolo runs](#ultra-yolo-runs)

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
  stall (Stalls in `skill://ultra-yolo/references/runs.md`).
- A viable-approach tradeoff of architecture, schema, API, protocol, layering,
  caching, dependency, or convention: choose the durable option and record a
  full deliberation record.
- A prerequisite refactor needed before the change: include the refactor in the
  plan and record a full deliberation record.
- A companion skill's design, fix-tier, or local reproduction-proof ask: choose
  the durable option and record a full deliberation record.

The grant does not answer these questions; ask each as this contract says:

- The path and the Mode.
- Each non-local Effect step.
- The merge, except as Merge without the question
  (`skill://ultra-yolo/references/runs.md`) allows an ultra-yolo run.
- A production cleanup.
- A destructive action on the user's work.
- Secrets.
- The publication of a sensitive finding.
- A temporary workaround.
- A fact that only the user holds, such as the meaning of an ambiguous request
  or the target account.
- The dirty-checkout question of Linked branch.
- A failed repository hook.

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
decision, and in an ultra-yolo run each stall (Stalls in
`skill://ultra-yolo/references/runs.md`):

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
| New scope or split advice after work starts | A new child plan (Status, ownership, and frozen state), listed in the run summary; a prerequisite refactor needed to land the current goal stays in the plan by appending a planned step or extending an unfinished step (Repairs item 4), subject to post-pass review rules |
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
when it passes, run the Worktree steps of Linked branch instead.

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
(`skill://ultra-yolo/references/runs.md`) fails, stop the run at once and decide
nothing more. Run Work preservation first when implementation changed files.
On an active plan, post one issue comment that names the failure that the
check observed, and the ending event only when one exists. Keep the plan
status unchanged, and report. Do not ask the merge question.

An active plan is a plan on which this run already wrote, such as a plan past
step 4 of Startup (`skill://ultra-yolo/references/runs.md`) or a child that the
run selected. When a check fails before the run writes on a plan, write
nothing on that plan, also no comment: skip it and report it.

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
