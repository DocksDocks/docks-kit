---
name: ultra-yolo
description: "Use when the user explicitly invokes ultra-yolo with a request and wants the yolo plan lifecycle with reviews until each phase passes and a merge without the merge question when the grant, the reviewed head, the required checks, and every Checklist item hold. Not for runs that keep the merge question (use yolo), user checkpoints (use plan-manager), workspace setup (use plan-workspace), or production deploys, publishing, and releases."
user-invocable: true
disable-model-invocation: true
metadata:
  pattern: pipeline
  updated: "2026-12-08"
  content_hash: "dfac55db71b8f6e377e497a3cdf2fcec996779d4348f60962185daa41ad26e90"
---

# Ultra-yolo

Run one user request as a yolo run that also lands its pull request. The user
invokes this skill, and that invocation answers every routine lifecycle
question, the merge included, while every merge gate holds. This skill is a
thin layer over the `yolo` skill. It changes only what the contract's
Ultra-yolo runs section replaces.

Your first tool call is the run start read of Start step 1. Only after it,
read these files from this skill's directory. They are in the same installed
docks-kit kit plugin (`docks-kit-omp`):

- `../yolo/SKILL.md` owns the run. Follow it with the changes below.
- `../plan-manager/references/plan-contract.md` owns the rules. Its Ultra-yolo
  runs section owns each rule that this skill names, and its Yolo runs section
  owns every other rule of the run.
- The other files that the yolo skill lists.

The ultra-yolo grant form and the body hashes of the `authority:` line need
docks-kit 0.33.15 or later, and the plan-review verdict and the filing check
of the contract's Follow-up issues need 0.33.16 or later, the `land-check`
and `land-confirm` commands need docks-kit 0.33.18 or later, and the
`review-inputs` and `round-comment` commands need 0.33.20 or later, and a code
filing before round 3 needs 0.33.28 or later, and the gate takes the Steps edits
that need no plan-review round from 0.33.29 on, and the `record` command and the
plan diff of `review-inputs` need 0.33.32 or later, and the landing record of
both merge paths, gate 2 on a re-run attempt, and a round after a posted
response need 0.33.34 or later, so this run needs 0.33.34 or
later; `docks-kit update` installs it. If these files are missing, stop and name
the missing docks-kit kit plugin.

<constraint>
Start only when the user's own message invokes ultra-yolo: `/skill:ultra-yolo`
or a sentence that names the ultra-yolo skill. Otherwise stop: use `yolo` when
the user invoked yolo, or `plan-manager`. Make the run start read your first
tool call, before any reference load and any read of a plan, because the
helper accepts a grant only when the prior event is older than that time. Ask
no stall question. Before the merge, ask only the fallback merge question of
the contract's Gates that differ.
</constraint>

<constraint>
Merge without the merge question only when every gate of the contract's Merge
without the question holds, in its order, with the contract's Verified-grant
check as the last read. For that unattended merge, use only the synchronous
REST merge with
`sha=<reviewed-head>`, and never `gh pr merge`, `--auto`, or an admin bypass,
because they can merge a head or a base that nobody reviewed. After a result
other than 200, 405, or 409, send no other request about the merge. After a
fresh `Merge now` answer to the fallback question, use the guarded merge of
the contract's Checks and merge. Every constraint of the yolo skill except its
merge rule stays in force.
</constraint>

<constraint>
The merge confirms only the local teardown and the linked branch. Each remote
non-production cleanup and each production cleanup needs its own question
after the merge, because the grant does not answer it. Reject a finding only
with evidence against the finding itself, never because fixes failed.
</constraint>

## What changes against yolo

| Yolo part | Ultra-yolo change | Contract rule |
|---|---|---|
| Start | The first tool call reads the run start; the reference loads follow it | Delegation line and grant event |
| Existing plans and incomplete requests | One startup sequence for each plan that the request names directly | Startup, Continuation |
| Adoption steps 2 and 3, Draft steps 3 and 4 | The ultra-yolo line replaces any live delegation line; one `Ultra-yolo grant:` post per plan | Startup, Adoption across kinds |
| Child events | `Prior event:` from the `authority:` line, and a fourth `Parent event:` line | Delegation line and grant event, Inherited grants |
| Grant check | At Startup, the step 4 edit writes under the invoking message, except for a child whose post copies its parent's grant: right before its step 4 edit, run the Grant check of that exact parent grant comment, with the ID and the hash of the parent's binding on the `authority:` line of `show <p>`, and stop when it fails. Step 6 is the pre-post authority read of the contract's Startup, and step 8 runs the Grant check on the new post; after Startup, and before the merge, act only while the Verified-grant check passes | Startup, Grant check, Verified-grant check |
| Review loops | No stall question; block when no untried approach has evidence | Stalls |
| Landing steps 8 to 11 | Merge without the question; the merge question only as the fallback | Merge without the question, Gates that differ |
| Teardown | Local teardown and the linked branch only | Teardown |
| One child per run | Continue with the next open child | Continuation |

## Start

1. Make this call your first tool call, before any reference load and any
   read of a plan:

   ```bash
   gh api --hostname <verified host> -i /zen
   ```

   `<verified host>` is the GitHub host of the target repository: the host
   that the request names, or `github.com`. Copy the `Date` header of the
   response exactly, such as `Wed, 02 Dec 2026 10:00:00 GMT`. It is the
   `Run start:` value of every grant event of this run. When the Plan target
   check later finds another host, stop before any write and report, so that
   the user invokes the run again with that host.
2. Read the files above. Run `docks-kit --version` and `git --version` before
   any `new` and any Startup write; these checks cover every plan of the run.
   When docks-kit is older than 0.33.34, stop before any write and tell the
   user to run `docks-kit update`; when Git is older than 2.45, stop before
   any write and tell the user to upgrade Git.
   Then run the hash command check of the contract's Startup, and stop
   before any write when it does not print the known result.
3. Apply the yolo Existing plans and incomplete requests rule to find the
   plans that the request names directly.
4. For each of these plans, parents first, run the contract's Startup
   sequence once: the Continuation posting cases and parent rule, the Plan
   target check, one private copy of an export, checked against its
   sidecar, that holds no `Verified grant:` line, the filing check of the
   contract's Follow-up issues, whose stop stops the run before any write,
   one edit of that copy with the ultra-yolo line, the Mode line, and the
   pending record, the prior event from the `authority:`
   line right before the post, one grant post, the Grant check, and the
   verified record. A plan
   that those rules skip gets no Goal edit and no post; a named child with
   unfinished Depends still gets its startup grant and waits to implement.
   For each plan that the run creates, a child included, run every Startup
   step, 1 to 9, right after `new`.
5. Never run yolo adoption step 3 or the posting part of Draft step 4: the
   Startup sequence already posted the grant event of this invocation.
6. Make no delegated decision before every startup plan passes the
   Verified-grant check, which reads `in force (ultra-yolo)`. After that,
   grant-checked decisions that prepare or repair a plan for review are
   allowed. Implementation waits for the plan pass that a new grant needs.
   Then continue at yolo adoption step 4, where the step 3 event is the
   startup event. For a named parent, replace the child adoption of yolo
   adoption step 1 with the child selection of the contract's Continuation:
   make no Goal edit and no post on an existing child that the request
   reaches only through Continuation and that it does not select; a child
   that the run creates gets its Startup post under the parent Grant check.
   Run the contract's landing currency check first, before any completion record
   is restored, posted, or counted; when it fails, dispatch a fresh `full` or
   `panel` round. A confirmed finding that an edit needed a plan-review round
   lands nothing and files nothing; after that round passes, a fresh code-review
   round runs (Code pass item 6). When the latest plan pass is newer than the
   latest code round of the loop, a recovery or an adoption runs a fresh code
   round and applies Code pass to no older round.
   An adopted `code=pass` counts as done only as the contract's Code pass says:
   with the `Landing:` line for the current reviewed head and the
   round's `Reviewed head:` line with that head and the current base tip.
   When the contract's landing currency check passes and the trusted round
   comment holds the `Reviewed head:` line with the current head and the current
   base tip but the `Landing:` line is missing, resume that round: apply the
   contract's Code pass to it, and post the `Landing:` line only when that pass
   lands under Code pass; otherwise its findings follow Repairs and the next
   round. Dispatch a fresh round on the current head when that `Reviewed head:`
   line is missing or names another head or another base tip, also when an
   update from the default branch left the head unchanged.

## Grant events

Take one export of the plan into a private copy with its sidecar, as the
contract's Startup step 2 says, and write on it only when that copy holds no
`Verified grant:` line: a line of another invocation, verified or pending,
stops Startup for that plan before any write, with the message of the
contract's Startup step 2. Publish the Goal edit and the pending record in
one `edit --file <copy>`, as the contract's Startup step 4 says, and go on
only after it succeeds; on a refusal, report the refusal as the helper
printed it, and stop. You know your own record only by the comment ID of your session
binding. Then, right before each post, a new child's
post included, run `show <n>` and read its `authority:` line. Its
`latest comment <id>` field gives the prior event `<id>`, and
`authority: none` gives `none`. Do not parse the comments yourself: the
helper's parser decides which comment is an authority event. When the prior
event is newer than the run start, another event has superseded this
invocation; when its time equals the run start or cannot be read, the order
is unproven. In each case, post nothing, report that reason, and stop for that
plan as the contract's Startup says. After that time read, run `show <n>`
again right before the post; when its `authority:` line changed, report that
the authority record changed, without a guess at the cause, and stop in the
same way. For a linked child, then run the whole parent check of the
contract's Startup step 6 as the last read before the post: `show <p>` must
read the parent grant in force and name the ID and the hash of the parent's
binding. Post only when that check passes; otherwise post nothing, and stop
for that plan as the contract's Startup says. The post is exactly these three lines:

```text
Ultra-yolo grant: <quote>
Prior event: <the id of the latest comment field, or none>
Run start: <the Date header of Start step 1>
```

A linked child event adds one exact fourth line, `Parent event: <comment id>`,
with digits only. Any other line refuses the grant. A child that the run
creates later reuses the same `Run start:` line. Post with the command of the
contract's Startup step 7, and keep the binding of the plan from its output:
the comment ID and the SHA-256 of the exact posted body, in your session state
only. Right after each post, run the Grant check: `show <n>` must read
`grant: in force (ultra-yolo) by comment <id>` for that event, with that ID and
the hash of the binding on its `authority:` line, and for a linked child also
the parent's binding. Write the verified record as the contract's Startup
step 9 says: only over your own pending line, in a new private copy whose
record is still that line, after a new `show <n>` with the same whole comparison.
Otherwise stop
as the contract's Ended grant says. Before each later delegated write, run the
contract's Verified-grant check.

## Review loops

Follow the yolo Review loops, with the contract's Code pass for each code
pass, and with one change. On each stall, apply the contract's Stalls: steps 1
to 3 of the Stall rule while an untried approach has evidence, then block
without a question. A plan phase advances only on a recorded pass, and a code
phase only on a pass that lands under Code pass.

## Landing

Follow yolo Landing steps 1 to 7. Then replace steps 8 to 11:

1. Before `land-check`, run the full filing check of Follow-up issues, its
   historical condition included. Print the run summary. Write the Checklist
   items that you rebuild from the template and the plan, one per line, to
   `checklist-<n>.md` in the review scratch directory. `<reviewed-base>` is the
   base that this session recorded for the code-review round that passed, the
   merge base of its full diff.
   `<workflow>` is the full workflow path that the repository instructions
   name for the required check. `<run>` is the run ID in the `link` of the one
   required check from `gh pr checks <pr-url> --required --json name,link`,
   and `<k>` the `attempt` of
   `gh run view <run> --repo <host>/<owner>/<repo> --json attempt`. Pass a
   `<k>` above 1 only when the landing rules of the repository allow a re-run
   of failed jobs: `land-check` takes an `--attempt` above 1 only when
   those rules allow it, and it cannot read them.
   When any of the four is missing or ambiguous, or `<k>` is above 1 and the
   landing rules allow no re-run, do not run `land-check`, and
   never use the live base in its place: go to step 4 with the action
   `ask the merge question`. Otherwise run `docks-kit plan land-check <n> --pr <pr> --run <run> --attempt <k> --head <reviewed-head> --base <reviewed-base> --workflow <workflow> --checklist <file> --grant <id>:<sha256> --export <export> --export-blob <blob>`,
   with the comment ID and the hash of this run's binding for the plan, the
   export and blob of the deciding plan-review round, for a linked child
   `--parent-grant` with the parent's binding, and for a gated plan
   `--round` and `--results` with the values of its gate row and a results
   file of the row statuses that Verification Results recorded. At its gate
   6, only a gated plan runs the partial filing check and the replay; both
   shapes run the linked-issue read. Its gate 8, the Verified-grant check, stays
   the last read before the merge. Run the contract's landing currency check
   after the other checks of this step and right before `land-check`; when it
   fails, do not run `land-check`, and run a fresh `full` or `panel` round.
2. When it exits 0 after `land-check: all gates hold`, send the REST merge
   of the contract's Merge without the question with `sha=<reviewed-head>`
   and `--include`. Read the status line, and act as its status table says.
3. After a 200, run `docks-kit plan land-confirm --pr <pr> --merge <merge-commit> --base <reviewed-base> --head <reviewed-head>`
   before any later step, with the `sha` of the merge response. Continue only
   on exit 0 after `land-confirm: the landing holds (unattended path)`. Exit 1
   with `run land-confirm again before archive` is no deviation: the landing
   holds and only the local confirmation failed, so run the same command once
   more. When that run fails the same way, report the write failure, not a
   landing deviation, in the run summary and the final report, and run no
   later step. A run fails the same way when it exits 1 with a line that ends
   `run land-confirm again before archive`, whatever error that line names.
   Any other result is a landing deviation: report it in the run summary and
   the final report, and run no later step. When a new read can cure the
   refusal, such as a check 1 or 2 read before GitHub shows the merge, run the
   same command once more; a run that holds removes the deviation mark that
   `archive --pr` refuses, and only then continue. Run `land-confirm` at most
   twice for one landing, for both rules together: when the second run does not
   hold, report its result and run no later step.
4. When `land-check` exits 1, act on the action that its last line names, as
   the contract's Gates that differ says. For the fallback, ask the yolo merge
   question after the ordinary landing gates pass again. Its `Merge now`
   option names only the local teardown and `git branch -d <branch>`. After a
   fresh `Merge now` and, for a gated plan, its gate 6, merge with the guarded
   merge of the contract's Checks and merge. When `land-check` printed
   `gate 1 branch: ok` for the reviewed head and base and `gh pr merge`
   succeeded, read `gh pr view <pr-url> --json state` at most 10 times, 30 s
   apart, until it reads `MERGED`; when it does not, report its state and run
   no `land-confirm`. Then take the `oid` of
   `gh pr view <pr-url> --json mergeCommit`, and read its parents first with
   `gh api --hostname <host> repos/<owner>/<repo>/commits/<oid>`. When it has
   two parents, run `docks-kit plan land-confirm --pr <pr> --merge <oid> --base <reviewed-base> --head <reviewed-head>`
   and continue only on exit 0 after `land-confirm: the landing holds` with
   either path. Exit 1 with `run land-confirm again before archive` is no
   deviation, as step 3 says: run the same command once more, and when that
   run fails the same way, report the write failure and run no later step.
   Any other result is a landing deviation, and one rerun can clear its mark,
   within the two runs of step 3. A one-parent squash or rebase landing runs no
   `land-confirm`.
5. After the merge, follow yolo Landing step 9 for the steps after the merge,
   the archive, and the parent row, with the filing check on the parent before
   the first parent write. Run the contract's Teardown for this run:
   remove only the local resources and the linked branch, and ask separately
   before each remote non-production cleanup and each production cleanup.
6. Print the final report: the merge commit, `<d> delegated decisions`, each
   resource that the run removed, and the actual Kept resources, as
   `../plan-manager/references/run-summary.md` says.

## Children and named plans

Before the first child of a parent, and after each archived child, select
the next child as the contract's Continuation says: a ready child that the
request names directly comes first, in request order, then the other ready
children in Steps order. A child whose grant this run did not post is skipped
and reported before you write anything on it, and so is a child that fails
the Verified-grant check; never take a newer comment. Before the first write
on a parent in any child path (split, start, retirement, or landing), run the
filing check of the contract's Follow-up issues on the parent; when it stops,
stop.
Archive the parent only when the contract's Archive conditions hold. Run named
plans in the order that the request names them.

## Recover after compaction

Follow the practices Recover after compaction. Keep the binding of each plan
from your session state; without it, make no further delegated decision on
that plan, and never fall back to an older grant. Read the `Run start:` value
from the grant event of that binding, and read the gates again before the
merge.

## BAD / GOOD

```text
BAD: Merge with `gh pr merge --auto` because the checks passed an hour ago.
GOOD: Check every gate right before the merge, end with the Verified-grant check, send the REST merge with `sha=<reviewed-head>`, and read its status line.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
