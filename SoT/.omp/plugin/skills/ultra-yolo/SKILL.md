---
name: ultra-yolo
description: "Use when the user explicitly invokes ultra-yolo with a request and wants the yolo plan lifecycle with reviews until each phase passes and a merge without the merge question when the grant, the reviewed head, the required checks, and every Checklist item hold. Not for runs that keep the merge question (use yolo), user checkpoints (use plan-manager), workspace setup (use plan-workspace), or production deploys, publishing, and releases."
user-invocable: true
disable-model-invocation: true
metadata:
  pattern: pipeline
  updated: "2026-12-14"
  content_hash: "c8c8b91dcb20f33db67de7cf103860007d1785e327b275c9304cc75cf13ce345"
---

# Ultra-yolo

Run one user request as a yolo run that also lands its pull request. The user
invokes this skill, and that invocation answers every routine lifecycle
question, the merge included, while every merge gate holds. This skill is a
thin layer over the `yolo` skill. It changes only what its
`references/runs.md` replaces.

Your first tool call is the run start read of Start step 1. Only after it,
read these files from this skill's directory. They are in the same installed
docks-kit kit plugin (`docks-kit-omp`):

- `../yolo/SKILL.md` owns the run. Follow it with the changes below.
- `references/runs.md` owns the ultra-yolo rules that this skill names:
  Delegation line and grant event, Startup, Verified-grant check, Inherited
  grants, Adoption across kinds, Continuation, Stalls, Merge without the
  question, Gates that differ, and Teardown.
- `../plan-manager/references/plan-contract.md`, with its parts
  `../plan-manager/references/contract-grants.md` and
  `../plan-manager/references/contract-landing.md`, owns every other rule of
  the run, the Yolo runs section of `contract-grants.md` included.
- The other files that the yolo skill lists.

If these files are missing, stop and name the missing docks-kit kit plugin.

<constraint>
Start only when the user's own message invokes ultra-yolo: `/skill:ultra-yolo`
or a sentence that names the ultra-yolo skill. Otherwise stop: use `yolo` when
the user invoked yolo, or `plan-manager`. Make the run start read your first
tool call, before any reference load and any read of a plan. Ask
no stall question. Before the merge, ask only the fallback merge question of
Gates that differ (`references/runs.md`).
</constraint>

<constraint>
Merge without the merge question only when every gate of Merge without the
question (`references/runs.md`) holds, in its order, with its Verified-grant
check as the last read. For that unattended merge, use only the synchronous
REST merge with `sha=<reviewed-head>`. Never use `gh pr merge`, `--auto`, or
an admin bypass for it. After a result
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

| Yolo part | Ultra-yolo change | Rule (`references/runs.md`, or the contract where named) |
|---|---|---|
| Start | The first tool call reads the run start; the reference loads follow it | Delegation line and grant event |
| Existing plans and incomplete requests | One startup sequence for each plan that the request names directly | Startup, Continuation |
| Adoption steps 2 and 3, Draft steps 3 and 4 | The ultra-yolo line replaces any live delegation line; one `Ultra-yolo grant:` post per plan | Startup, Adoption across kinds |
| Child events | `Prior event:` from the `authority:` line, and a fourth `Parent event:` line | Delegation line and grant event, Inherited grants |
| Grant check | Before each post, Startup reads the `authority:` line and, for a child, its parent's grant; after the post, it runs the Grant check. After Startup, and before the merge, act only while the Verified-grant check passes | Startup, the contract's Grant check, Verified-grant check |
| Review loops | No stall question; block at the ceiling or when no untried approach has evidence | Stalls |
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
   response exactly. It is the
   `Run start:` value of every grant event of this run. When the Plan target
   check later finds another host, stop before any write and report, so that
   the user invokes the run again with that host.
2. Read the files above. Run `docks-kit --version` and `git --version` before
   any `new` and any Startup write; these checks cover every plan of the run.
   When docks-kit is older than 0.33.34, stop before any write and tell the
   user to run `docks-kit update`; when Git is older than 2.45, stop before
   any write and tell the user to upgrade Git.
   Then run the hash command check of Startup (`references/runs.md`), and
   stop before any write when it does not print the known result.
3. Apply the yolo Existing plans and incomplete requests rule to find the
   plans that the request names directly.
4. For each of these plans, parents first, run the Startup sequence of
   `references/runs.md` once, steps 1 to 9. A plan that those rules skip gets
   no Goal edit and no post; a named child with unfinished Depends still gets
   its startup grant and waits to implement. For each plan that the run
   creates, a child included, run every Startup step, 1 to 9, right after
   `new`.
5. Never run yolo adoption step 3 or the posting part of Draft step 4: the
   Startup sequence already posted the grant event of this invocation.
6. Make no delegated decision before every startup plan passes the
   Verified-grant check, which reads `in force (ultra-yolo)`. After that,
   grant-checked decisions that prepare or repair a plan for review are
   allowed. Implementation waits for the plan pass that a new grant needs.
   Then continue at yolo adoption step 4, where the step 3 event is the
   startup event. For a named parent, replace the child adoption of yolo
   adoption step 1 with the child selection of Continuation
   (`references/runs.md`): make no Goal edit and no post on an existing child
   that the request reaches only through Continuation and that it does not
   select; a child that the run creates gets its Startup post under the parent
   Grant check.
   On an adoption or a recovery, run the contract's landing currency check
   before any completion record is restored, posted, or counted, and apply the
   contract's Code pass. They decide whether an adopted `code=pass` counts as
   done, whether a round resumes, and when a fresh round runs on the current
   head.

## Grant events

Run Startup steps 2 to 9 (`references/runs.md`) for each plan: one private
copy of an export, one Goal edit with the pending record, the prior-event and
authority reads, one grant post in the format of Delegation line and grant
event, the contract's Grant check, and the verified record. The `Run start:`
value is the `Date` header of Start step 1; a child that the run creates later
reuses it. Read the prior event only from the `authority:` line of `show <n>`;
do not parse the comments yourself. On any refusal or failed check, report it
as the helper printed it, post nothing more, and stop for that plan as the
contract says. Keep the binding of each plan in your session state only.
Before each later delegated write, run the Verified-grant check
(`references/runs.md`).

## Review loops

Follow the yolo Review loops, with the contract's Code pass for each code
pass, and with one change. On each stall, apply Stalls
(`references/runs.md`): steps 1 to 3 of the Stall rule while an untried
approach has evidence and the ceiling allows a round, then block without a
question. A plan phase advances only on a recorded pass, and a code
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
   file of the row statuses that Verification Results recorded. Run the
   contract's landing currency check
   after the other checks of this step and right before `land-check`; when it
   fails, do not run `land-check`, and run a fresh `full` or `panel` round.
2. When it exits 0 after `land-check: all gates hold`, send the REST merge of
   Merge without the question (`references/runs.md`) with
   `sha=<reviewed-head>` and `--include`. Read the status line, and act as its
   status table says.
3. After a 200, run `docks-kit plan land-confirm --pr <pr> --merge <merge-commit> --base <reviewed-base> --head <reviewed-head>`
   before any later step, with the `sha` of the merge response. Continue only
   on exit 0 after `land-confirm: the landing holds (unattended path)`. On any
   other result, follow the `land-confirm` rules of Merge without the
   question: run it at most twice for one landing, and report a
   write failure or a landing deviation in the run summary and the final
   report.
4. When `land-check` exits 1, act on the action that its last line names, as
   Gates that differ (`references/runs.md`) says. For the fallback, ask the
   yolo merge question after the ordinary landing gates pass again. Its
   `Merge now` option names only the local teardown and
   `git branch -d <branch>`. After a fresh `Merge now`, merge and confirm the
   landing as Gates that differ says.
5. After the merge, follow yolo Landing step 9 for the steps after the merge,
   the archive, and the parent row, with the filing check on the parent before
   the first parent write. Run Teardown (`references/runs.md`) for this run:
   remove only the local resources and the linked branch, and ask separately
   before each remote non-production cleanup and each production cleanup.
6. Print the final report: the merge commit, `<d> delegated decisions`, each
   resource that the run removed, and the actual Kept resources, as
   `../plan-manager/references/run-summary.md` says.

## Children and named plans

Before the first child of a parent, and after each archived child, select
the next child as Continuation (`references/runs.md`) says: a ready child that
the request names directly comes first, in request order, then the other ready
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
