# Ultra-yolo runs

This reference holds the Ultra-yolo runs rules of the plan contract
(`skill://plan-manager/references/contract-grants.md`). Every other contract rule
applies. "The contract's" names a section of the plan contract; a section name
without it names a section of this file.

## Contents

- [Delegation line and grant event](#delegation-line-and-grant-event)
- [Startup](#startup)
- [Verified-grant check](#verified-grant-check)
- [Grant record of an ended run](#grant-record-of-an-ended-run)
- [Inherited grants](#inherited-grants)
- [Adoption across kinds](#adoption-across-kinds)
- [Continuation](#continuation)
- [Stalls](#stalls)
- [Merge without the question](#merge-without-the-question)
- [Gates that differ](#gates-that-differ)
- [Teardown](#teardown)

An ultra-yolo run starts when the user invokes the `ultra-yolo` skill with a
request. It is a yolo run: every rule of the contract's Yolo runs applies,
except the rules that this reference replaces. Its grant also answers the
merge question, but only when every gate of Merge without the question holds.
It does not answer a remote cleanup, a production action, or another kept
question of the contract's Delegated decisions.

The sections below replace these yolo rules: the delegation line and the
`Delegation grant: yolo: <quote>` event, the adoption and Draft posting steps
of the yolo skill, child grant events, one child per run, the stall questions
of the contract's review loop item 5 and Round ceiling, the merge question (now
only a fallback, Gates that differ), and the teardown that `Merge now` confirms
(the contract's Checks and merge).

### Delegation line and grant event

The Goal of an ultra-yolo plan contains this exact line in place of the yolo
line:

`Ultra-yolo: the user delegated every decision to the agent, the merge included.`

The first tool call of the run, before any reference load and any plan read,
reads the `Date` header of a GitHub API response. That header is the run
start:

```sh
gh api --hostname <verified host> -i /zen
```

Right before each grant post, read the `authority:` line of `show <n>`. Its
`latest comment <id>` field names the latest trusted authority event on that
plan issue, and it is the only source of `Prior event:`. Do not parse comments
yourself. The line also gives the SHA-256 of the body of that event; for a
linked child grant in force, it ends with `parent comment <id> sha256 <hash>`
for the parent event. The grant event has exactly these three lines, in this
order:

```text
Ultra-yolo grant: <quote>
Prior event: <the comment id of the latest comment field, or none>
Run start: <the Date header, such as Wed, 02 Dec 2026 10:00:00 GMT>
```

A linked child event adds exactly one fourth line, `Parent event: <comment id>`
with digits only (Inherited grants). The helper refuses the grant when it has
another line, or unless all of these hold:

- `Prior event:` names the latest trusted authority event created before the
  grant, or reads `none` when no such event exists.
- That prior event was created strictly before the run start.
- The grant was created strictly after the run start.

For a refused grant, `show` prints `grant: none; comment <id> ...` with the
reason, and the run stops as the contract's Ended grant says.
`Delegation revoked` ends the grant. Narrow an ultra-yolo grant as the
contract's Grant and revocation says for a yolo grant.

### Startup

After the run start read, load the references. Before any write, check the hash
command of step 7 on a known input:

```sh
bun --no-env-file -e 'const r = await Bun.stdin.json(); console.log(r.id, Bun.CryptoHasher.hash("sha256", r.body, "hex"))' < <(printf '%s' '{"id":1,"body":"abc"}')
```

When it does not print
`1 ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`, stop the
run before any write and report the failed check. Then, for each plan that the
request names directly, parents first, run this sequence once:

1. Apply the posting cases and the parent rule of Continuation, not its child
   selection. A plan that Continuation skips gets no Goal edit and no post.
2. Confirm the plan target, as yolo adoption step 1 says. Copy one
   `export <n>` and its `.origin` sidecar into a new private folder from
   `docks-kit scratch new`. When the sidecar of the copy does not hold the
   SHA-256 of the copied file, stop for the plan before any write. When the
   copy holds a `Verified grant:` line, verified or pending, write nothing on
   the plan, and stop for it with
   `plan #<n> holds a grant record of another invocation; retire it (Grant record of an ended run) and start again`.
3. Run the filing check of the contract's Follow-up issues. When it stops, stop
   before any write.
4. In that copy, write the ultra-yolo line and the Mode line into Goal as yolo
   adoption step 2 says, in place of any live delegation line. Add
   `Verified grant: pending, run start <the Run start: value>` to Verification
   Results. For a linked child whose post copies a parent grant, first run the
   contract's Grant check of that exact parent comment: `show <p>` names its ID
   and the hash of the parent's binding on its `authority:` line. Publish both
   with one `edit --file <copy>`, never of a new export, and continue only when
   it succeeds. When the helper refuses, such as with `stale export` or
   `plan issue changed remotely; re-read and retry`, report the refusal as
   printed, write nothing more, and stop for the plan.
5. The pending line is this run's record until step 9. Know your own verified
   record only by the comment ID of your session binding. Never reuse the
   binding of another invocation.
6. When the `authority:` line names a prior comment, read its time with
   `gh api --hostname <verified host> repos/<owner>/<repo>/issues/comments/<id> --jq .created_at`.
   Then run `show <n>` again, right before the post. For a linked child, the
   last read before the post is `show <p>`: it must read
   `grant: in force (ultra-yolo) by comment <id>` and
   `authority: latest comment <id> sha256 <hash>` with the ID and the hash of
   the parent's binding. Post nothing, report the reason, and stop for that
   plan as the contract's Ended grant says when one of these holds:
   - The prior comment is later than the run start (superseded), equal to it,
     or its read fails (order unproven).
   - The new `authority:` line differs from the first read: report that the
     authority record changed, without a guess at the cause.
   - The `show <p>` read of a linked child does not match.
7. Post the one grant event of this plan:

   ```sh
   bun --no-env-file -e 'const r = await Bun.stdin.json(); console.log(r.id, Bun.CryptoHasher.hash("sha256", r.body, "hex"))' < <(gh api --hostname <verified host> -X POST repos/<owner>/<repo>/issues/<n>/comments -F body=@<event file>)
   ```

   The binding is the comment ID and the SHA-256 that it prints on one line.
   Other output than one ID and 64 lowercase hexadecimal characters gives no
   binding: stop for that plan as the contract's Ended grant says. Keep the
   binding in session state only: in no file, plan body, or comment, and for no
   subagent.
8. Run the contract's Grant check: `show <n>` reads
   `grant: in force (ultra-yolo) by comment <id>` for that event, and its
   `authority:` line names that ID and the hash of the binding, and for a linked
   child also the ID and the hash of the parent's binding.
9. Take a new export into a new private copy, checked as step 2 checks it. When
   its Verification Results hold exactly one `Verified grant:` line, the pending
   line, and a new `show <n>` passes the whole comparison of step 8 again,
   replace that line in the copy with
   `Verified grant: comment <id>, run start <the Run start: value>` for the
   comment of step 8, and publish it with one `edit --file <copy>`. When the
   record check or the comparison fails, stop for that plan as the contract's
   Ended grant says. When the helper refuses that edit, report it as step 4
   says, and stop for the plan with no comment and no other write.

Every plan that the run creates, a named plan or a child, runs steps 1 to 9
right after `new`. Never enter the posting step of yolo adoption or Draft
again. Make no delegated decision before every startup grant reads
`in force (ultra-yolo)`. After that, grant-checked decisions that prepare or
repair a plan for review are allowed. Implementation waits for the plan pass
that a new grant needs. Run one invocation per plan at a time.

### Verified-grant check

Run `show <n> --body` once before each delegated decision and each write that
relies on the grant, on recovery, before each child selection, and as gate 8.
A nonzero exit fails the check. Act only when that read shows all of these:

- The body holds exactly one `Verified grant:` line, and it names the comment
  ID of this run's binding for the plan.
- The metadata hold `grant: in force (ultra-yolo) by comment <that id>` and
  `authority: latest comment <that id> sha256 <the hash of the binding>`.
- For a linked child, that `authority:` line ends with
  `parent comment <id> sha256 <hash>` of the parent binding that the run kept.

The body line alone authorizes nothing. Any other result fails the check, also a
binding that the run no longer holds and a failed read. Then stop for that plan
as the contract's Ended grant says, with the failed check as the reason. Never
fall back to an older grant or take a newer comment.

Startup steps 1 to 9 use the contract's Grant check instead (for a child, of the
parent comment, step 6), and write nothing between the post and step 9.
Everywhere else in an ultra-yolo run, this check replaces the contract's Grant
check.

### Grant record of an ended run

A `Verified grant:` line, verified or pending, grants nothing in another
session: its binding lived only in its run's session. Retire it only on a user
message that the run that wrote it ended. Run the filing check before the
retirement edit; its Filing recovery path needs no grant, and that user message
is the confirmation of the contract's Follow-up issues item 3 only when it also
says that no other session works on the plan. When it passes, in a new export
replace that line with `Retired grant: <the rest of the line>`, and publish it
with one `edit --file`. Then restart from the run start read: the new grant
event gets a new binding, and implementation waits for the plan pass of the
new grant. Without a new grant: post `Delegation revoked` when the user revokes
the grant, remove the ultra-yolo line, and run `plan-manager`.

### Inherited grants

An ultra-yolo child event with `Parent event: <id>` holds only while all of
these hold:

- The latest trusted event of the parent is that ID.
- That event is an ultra-yolo grant with the same quote, and it passes the
  check of Delegation line and grant event.
- The parent plan has no parent.

Otherwise `show` prints `grant: ended by parent #<p> comment <id>` or
`grant: none; <reason>`. A grandchild gets no inherited ultra-yolo grant. An
ultra-yolo child event without `Parent event:` follows the direct-child rule of
the contract's Authority events.

### Adoption across kinds

When the run adopts a plan, replace any live delegation line (`Delegated:`,
yolo, or ultra-yolo) with the ultra-yolo line, and post only an ultra-yolo
grant event. An edit that adds the line where Goal has no delegation line, or
that sets the Mode line, needs no plan-review round. After `plan=pass`, an edit
that replaces a live line of another kind needs the plan-review round (the
contract's Phases and review comments).

### Continuation

Post a grant event, always with its `Prior event:` and `Run start:` lines, only
in these cases:

1. On each existing plan that the request names directly, at the start of the
   run, before any delegated decision.
   - When the request names a parent and its existing child, post the
     parent's event first. The child's event is a linked event with
     `Parent event: <the parent's new grant>`, an exception to the
     creation-only rule of the contract's Authority events.
   - A directly named child whose parent the request does not name gets its
     own event without `Parent event:` (direct-child rule of the contract's
     Authority events).
   - A directly named existing child needs its own plan-review round.
   - A named plan that the run creates gets its event right after `new`.
2. On each child that the run creates, right after `new` and after the
   contract's Grant check of the parent comment: a copy of the parent ultra-yolo
   event, with `Parent event:`.

Post a linked event only when the parent plan has no parent of its own.
Otherwise post nothing on that child, skip it, and report it.

Before the first child of a parent, and after each archived child, select the
next child. A candidate is an open child whose Depends are finished and that
passes the Verified-grant check. A child whose grant this run did not post is no
candidate: write nothing on it, skip it for the rest of the run, and report it.
Skip and report a child that fails the check for the rest of the run, with no
write on it. Select the first candidate that the request names, in request
order; otherwise the first candidate in Steps order. This selection replaces the
child adoption of yolo adoption step 1 and of the contract's Yolo runs table.
Archive the parent only when the contract's Archive allows it; otherwise keep it
open, and report the unfinished children. Run named plans in request order.

### Stalls

Ask no stall question. On each stall (the contract's Stall rule), apply its
steps 1 to 3 while an untried approach has evidence. A review loop keeps its
ceiling (the contract's review loop item 5): nothing extends it. Reject a
finding only with evidence against the finding itself, never because fixes
failed. When a finding returns across rounds because a boundary, layer, or
cache contract is broken, redesign the boundary instead of piling on special
cases or relaxing the requirement. When the last round of a review ceiling
ends without a pass that ends the loop, or when no untried approach has
evidence, run the contract's Work preservation, set the plan `blocked` with
the stall reason, run the contract's Teardown exit without a merge, and report.

### Merge without the question

Before `land-check`, run the landing currency check of the contract's Phases
and review comments, then the full filing check of the contract's Follow-up
issues, its historical condition included, then the landing currency check
again. When a currency check fails, merge nothing, post no completion record,
and run a fresh `full` or `panel` round. Right before the merge, run
`land-check` (the contract's Helper commands and output) with the reviewed head,
the reviewed base (of the passing code-review round), the binding of the run,
the export and the blob of the deciding plan-review round, and, for a gated
plan, the code round and the results file of its gate row (the contract's
Disposition gate). It checks the gates below in order, stops at the first that
fails, and prints the action of Gates that differ. A refused call waives no
gate: for a gated plan, the fallback still needs gate 6. Merge without the
question only when it exits 0 after `land-check: all gates hold`. `land-check`
sends no merge. The gates:

1. The Branch check of the contract's Linked branch passes, and the pull request
   target (`headRefOid`, `baseRefName`, `baseRefOid`) shows the reviewed head,
   the default branch, and the reviewed base.
2. Check evidence has the one shape that `land-check` approves; a missing,
   pending, or failed check counts as missing:
   - The branch rules require exactly one status check, from one ruleset, with
     no required workflow and no classic branch protection check.
   - The test merge commit has no check suite and no commit status. The head
     has fewer than 1000 check suites and no commit status of the check.
   - Each run, attempt, job, check run, status, commit, workflow, contents,
     permission, branch, pull request, and ready-event response names the ID,
     SHA, path, login, branch, or pull request that `land-check` read it for.
     Each check suite that a suite read returns names the requested SHA; an
     empty suite list names none, and its count alone decides. The branch rules
     and the job log hold no such field.
   - `--run` is a `pull_request` run of this pull request alone: its one
     `pull_requests` entry names the pull request, the reviewed head, and the
     repository as its base. Its latest attempt is `<k>` (`--attempt`). Each
     check run of the required check on the head is a job of that run, at most
     one per attempt, or a job of an earlier run of this pull request. The one
     of attempt `<k>` is a successful GitHub Actions job, and every job of
     attempt `<k>` is `success`.
   - An earlier run is a completed `pull_request` run of the same workflow path
     and ID, of this pull request alone, on the reviewed head, that holds the
     check run in its check suite. The run was created before the latest ready
     event, and it created and started its latest attempt before the latest
     ready event. Its result does not count: required status checks evaluate
     only the latest check suite of each workflow. An earlier run that has not
     completed goes back to landing.
   - Each earlier attempt of `--run` has a complete job list. Each of its jobs
     that is not `success` has the `no-runner` record of the ci-speed reference
     `github-actions.md` (`runner_id` 0, `runner_name` "", `runner_group_id`
     0, `runner_group_name` "", `steps` `[]`; missing or null counts as none),
     or is the required-check job of an attempt where such a job failed. The
     `Record the candidate` job never failed.
   - The actor of the latest ready event created the run no earlier than that
     event, has push access, and is the actor and triggering actor of every
     attempt of `--run`. Pass an `--attempt` above 1 only when the landing
     rules of the repository allow a re-run of failed jobs (the contract's
     Checks and merge); otherwise ask the merge question.
   - `--workflow` is the full workflow of the repository instructions, by path
     and ID. At the test merge commit, it runs only on `pull_request` type
     `ready_for_review`, and its one `Record the candidate` step of the
     configured `printf` line logs `Head`, `Base`, and `Test merge` once each:
     the reviewed head and base, and a test merge commit with exactly those
     parents.
   - `mergeStateStatus` is `CLEAN`.
3. Write the rebuilt Checklist items of the landing self-check (the contract's
   Pull requests, Checklist), one per line, to the file of `--checklist`. A new
   read of the pushed body equals the body of gate 1 and holds no tab and no
   bare CR. Each line is empty, a `## ` or `### ` heading without inline markup,
   a task item, a bullet that starts with a letter, a digit, or one backtick, a
   `Closes` line of one issue, or a text line that starts with a letter or a
   digit and no list number. Exactly one line is `## Checklist`, the last
   heading, and no other heading has that text in any case. After the first
   `Closes` line, only `Closes` lines and empty lines follow. The Checklist
   section holds only task items and empty lines, every item ticked, equal to
   the lines of the file, in order.
4. The rules of the default branch hold a `required_status_checks` rule with
   `strict_required_status_checks_policy: true` that names the required check,
   and a new read shows the same single rule of gate 2.
5. The ruleset of that rule reports `enforcement` `active` and
   `current_user_can_bypass` `never`.
6. For a gated plan, the partial filing check passes (a complete read, the one
   owner and the assignment cutoff, no edited or deleted comment, and a bound
   receipt for each pending line), then the gate row with `--results` exits 0,
   and the linked-issue read passes (the contract's Disposition gate). For an
   ungated plan, the linked-issue read passes with no merge queue and exactly
   the plan as its nodes.
7. A new read of the pull request target shows the same head, the default
   branch, and the reviewed base, and the repository default branch is still
   that branch.
8. Last, the Verified-grant check passes for this plan: the body holds the
   record, and the `grant:` and `authority:` lines name that exact comment and
   the hashes of the binding.

For this merge only, ask no question and use only the synchronous REST merge.
Never use `gh pr merge`, `--auto`, or an admin bypass:

```sh
gh api --hostname <verified host> --include -X PUT repos/<owner>/<repo>/pulls/<n>/merge -f sha=<reviewed-head> -f merge_method=merge
```

| Status line | Action |
|---|---|
| 200 | Confirm the landing as below |
| 409 | Go back to landing (Gates that differ) |
| 405 | Ask the merge question (Gates that differ) |
| Any other result, also a 403, 404, 422, 429, or 5xx response and a lost connection | Send no other request about the merge. Report the status line and the error body, or the CLI error, with the pull request state `unknown`, and stop |

After a 200, run `land-confirm` (the contract's Helper commands and output) with
the `sha` of the merge response and the reviewed base and head. When its four
checks hold, it writes the confirmation that `archive --pr` requires; otherwise
it writes a deviation mark, which a later run that holds removes. An exit 1 with
a line that ends `run land-confirm again before archive` is a write failure, not
a deviation: run it once more. A landing gets at most two `land-confirm` runs.
A usage refusal ends with the usage line `usage: docks-kit plan land-confirm ...`.
It comes before any read, so it is no run of the landing and no deviation.
After the first usage refusal of a landing, run `land-confirm` once with the
arguments of that line. The second usage refusal of the same landing, also
after a run between them, stops the landing: report it in the run summary and
the final report, and run no later step.
When the second run does not hold, report its result or the write failure, and
run no later step. The checks:

1. The pull request state is `MERGED`, and its own merge commit is the `sha`
   of the merge response.
2. Its `MergedEvent` names that merge commit, with `mergeRefName` equal to the
   verified default branch.
3. `compare/<merge-commit>...<default>` has the status `identical` or `ahead`.
4. The merge commit has the tested base as first parent and the reviewed head
   as second parent.

When a check fails, report a landing deviation in the run summary and the final
report, and run no later step. A refusal that a new read can cure, such as a
check 1 or 2 read before GitHub shows the merge, or a failed read, allows the
second run. Continue only when it holds.

### Gates that differ

When the run, its attempt, the reviewed base, or the full workflow is missing
or ambiguous, do not run `land-check`: ask the merge question. Otherwise act on
the action that `land-check` prints:

| Action | Main source | Do |
|---|---|---|
| `merge on neither path` | Gate 6 | Act as the contract's Follow-up issues and Disposition gate say |
| `stop: ended grant` | Gate 8 | Stop as the contract's Ended grant says |
| `block the plan` | Gate 1 Branch check | Block as the contract's Linked branch says |
| `back to landing` | Gate 2: an earlier run that has not completed (`... of an earlier run of pull request <pr>: run <run> reads <status>, not completed`) | Wait until that run completes. Then run the landing checks again while the reviewed head and base still match. Request no new checks |
| `back to landing` | Any other cause in gates 1, 2, and 7: head, base, or default not the reviewed one, a draft, a check of attempt `<k>` not done, other test merge parents, or `BEHIND` or `DIRTY` | Update, review again, and request checks |
| `ask the merge question` | Any other result, also a default branch name outside `[A-Za-z0-9._/-]`, more than one linked branch, a refusal, a record write failure, and a 405 of the merge write | Ask it after the ordinary landing gates pass again |

The fallback merge question is an ordinary question. After a fresh `Merge now`
and, for a gated plan, its gate 6, run the guarded merge of the contract's
Checks and merge: read the default branch again, confirm the head, the default
branch, and the tested base (`baseRefOid`), and run `gh pr merge` with
`--match-head-commit`. Read `gh pr view <verified-pr-url> --json state` at most
10 times, 30 s apart, until it reads `MERGED`; otherwise report its state, and
run no `land-confirm`. Read the merge commit from
`gh pr view <verified-pr-url> --json mergeCommit` and its parents from
`gh api --hostname <verified host> repos/<owner>/<repo>/commits/<merge-commit>`.
When `land-check` printed `gate 1 branch: ok` for the reviewed head and base,
and the merge commit has two parents, run `land-confirm` with that merge commit,
the tested base, and the reviewed head, as Merge without the question says, its
usage rule included; a refusal other than a write failure or a usage refusal is
a landing deviation. Any other landing
keeps the known limit of the contract's Checks and merge, and `archive` asks no
confirmation of it.

### Teardown

On both landing paths, the merge confirms only the local teardown and the linked
branch: the processes and stacks to stop, the worktree to remove,
`git branch -d <branch>`, and the review refs `refs/docks-review/plan-<n>-*` of
the plan (and of its parent when the parent archives after it). The fallback
`Merge now` option names only those. After the merge, each remote resource gets
its own question (the contract's Production resources). The final report lists
what the run removed (`skill://plan-manager/references/run-summary.md`).

The landing files of `land-check` and `land-confirm` stay in the review folder
of the common git folder (`git rev-parse --git-common-dir`); worktree removal
keeps them. When `archive --pr` refuses for a deviation mark or a missing
confirmation, run `land-confirm` again only when the landing holds, within the
two runs of a landing; a further run needs the decision of the user. When no
run can hold, stop and report the deviation. Only the user removes the mark.
