---
name: ultra-yolo
description: "Use when the user explicitly invokes ultra-yolo with a request and wants the yolo plan lifecycle with reviews until each phase passes and a merge without the merge question when the grant, the reviewed head, the required checks, and every Checklist item hold. Not for runs that keep the merge question (use yolo), user checkpoints (use plan-manager), workspace setup (use plan-workspace), or production deploys, publishing, and releases."
user-invocable: true
disable-model-invocation: true
metadata:
  pattern: pipeline
  updated: "2026-12-02"
  content_hash: "2667e92a745498afdf34969f1b563cd0bd0396bfd3b8aafb4e8cd7c3d994d524"
---

# Ultra-yolo

Run one user request as a yolo run that also lands its pull request. The user
invokes this skill, and that invocation answers every routine lifecycle
question, the merge included, while every merge gate holds. This skill is a
thin layer over the `yolo` skill. It changes only what the contract's
Ultra-yolo runs section replaces.

Read these files from this skill's directory before you start. They are in the
same installed docks-kit kit plugin (`docks-kit-omp`):

- `../yolo/SKILL.md` owns the run. Follow it with the changes below.
- `../plan-manager/references/plan-contract.md` owns the rules. Its Ultra-yolo
  runs section owns each rule that this skill names, and its Yolo runs section
  owns every other rule of the run.
- The other files that the yolo skill lists.

The ultra-yolo grant form needs docks-kit 0.33.0 or later, and
`docks-kit update` installs it. If these files are missing, stop and name the
missing docks-kit kit plugin.

<constraint>
Start only when the user's own message invokes ultra-yolo: `/skill:ultra-yolo`
or a sentence that names the ultra-yolo skill. Otherwise stop: use `yolo` when
the user invoked yolo, or `plan-manager`. Make the run-start read your first
tool call, before any read of a plan, because the helper accepts a grant only
when the prior event is older than that time. Do not call `ask` before the
merge, and ask no stall question.
</constraint>

<constraint>
Merge without the merge question only when every gate of the contract's Merge
without the question holds right before the merge. Use only the synchronous
REST merge with `sha=<reviewed-head>`. Never use `gh pr merge`, `--auto`, or an
admin bypass, because they can merge a head or a base that nobody reviewed.
After a result other than 200, 405, or 409, send no other request about the
merge. Every constraint of the yolo skill except its merge rule stays in force.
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
| Start | The first tool call reads the run start | Delegation line and grant event |
| Existing plans and incomplete requests | Post a grant event on each plan that the request names directly, at the start of the run | Continuation |
| Draft step 3 and adoption step 2 | The ultra-yolo line replaces any live delegation line | Adoption across kinds |
| Draft step 4, adoption step 3, child events | `Ultra-yolo grant:` events with `Prior event:` and `Run start:` lines | Delegation line and grant event, Inherited grants |
| Grant check | Act only while the line reads `in force (ultra-yolo)` | Grant check |
| Review loops | No stall question; block when no untried approach has evidence | Stalls |
| Landing steps 8 to 11 | Merge without the question; the merge question only as the fallback | Merge without the question, Gates that differ |
| Teardown | Local teardown and the linked branch only | Teardown |
| One child per run | Continue with the next open child | Continuation |

## Start

1. Make this call your first tool call, before any read of a plan:

   ```bash
   gh api --hostname <verified host> -i /zen
   ```

   `<verified host>` is the GitHub host of the target repository: the host
   that the request names, or `github.com`. Copy the `Date` header of the
   response exactly, such as `Wed, 02 Dec 2026 10:00:00 GMT`. It is the
   `Run start:` value of every grant event of this run. When the Plan target
   check later finds another host, stop before any write and report, so that
   the user invokes the run again with that host.
2. Run `docks-kit --version`. When it is older than 0.33.0, stop before any
   write and tell the user to run `docks-kit update`.
3. Apply the yolo Existing plans and incomplete requests rule. Then post the
   grant events that the contract's Continuation lists for the plans that the
   request names directly, before any delegated decision. When the request
   names a parent and its existing child, post the parent's event first.

## Grant events

Right before each post, read the latest trusted authority event of the plan:

```bash
gh api --hostname <verified host> --paginate repos/<owner>/<repo>/issues/<n>/comments \
  --jq '.[] | select(.user.login == "<assignee>") | [.id, .created_at, (.body | split("\n")[0])] | @tsv'
```

Take the last line whose first-line text is an authority event, as the
contract's Authority events reads it. Its `id` is the prior event. When no line
is an authority event, the prior event is `none`. Then post the event:

```text
Ultra-yolo grant: <quote>
Prior event: <comment id or none>
Run start: <the Date header of Start step 1>
```

A linked child event adds `Parent event: <comment id>` as its fourth line. A
child that the run creates later reuses the same `Run start:` line, with
`Prior event: none`, because the new issue has no earlier event. Right after
each post, run the Grant check: `show <n>` must read
`grant: in force (ultra-yolo) by comment <id>` for that event. Otherwise stop
as the contract's Ended grant says.

## Review loops

Follow the yolo Review loops with one change. On each stall, apply the
contract's Stalls: steps 1 to 3 of the Stall rule while an untried approach has
evidence, then block without a question. A phase advances only on a recorded
pass.

## Landing

Follow yolo Landing steps 1 to 7. Then replace steps 8 to 11:

1. Print the run summary. Right before the merge, check each gate of the
   contract's Merge without the question, in its order.
2. When every gate holds, send the REST merge of that section with
   `sha=<reviewed-head>` and `--include`. Read the status line, and act as its
   status table says.
3. After a 200, confirm the landing with the three checks of that section
   before any later step. When a check fails, report the landing deviation in
   the run summary and the final report, and run no later step.
4. When a gate fails, act as the contract's Gates that differ says. For the
   fallback merge question, ask the yolo merge question after the ordinary
   landing gates pass again. Its `Merge now` option names only the local
   teardown and `git branch -d <branch>`.
5. After the merge, follow yolo Landing step 9 for the steps after the merge,
   the archive, and the parent row. Run the contract's Teardown for this run:
   remove only the local resources and the linked branch, and ask separately
   before each remote non-production cleanup and each production cleanup.
6. Print the final report: the merge commit, `<d> delegated decisions`, each
   resource that the run removed, and the actual Kept resources, as
   `../plan-manager/references/run-summary.md` says.

## Children and named plans

After you archive a child, continue with the next child that the contract's
Continuation names. Skip and report each other child. Archive the parent only
when the contract's Archive conditions hold. Run named plans in the order that
the request names them.

## Recover after compaction

Follow the practices Recover after compaction. Read the `Run start:` value
from the grant event that this run posted, and read the gates again before
the merge.

## BAD / GOOD

```text
BAD: Merge with `gh pr merge --auto` because the checks passed an hour ago.
GOOD: Check every gate right before the merge, send the REST merge with `sha=<reviewed-head>`, and read its status line.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
