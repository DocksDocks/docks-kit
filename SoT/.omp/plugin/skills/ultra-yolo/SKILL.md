---
name: ultra-yolo
description: "Use when the user explicitly invokes ultra-yolo with a request and wants the yolo plan lifecycle with reviews until each phase passes and a merge without the merge question when the grant, the reviewed head, the required checks, and every Checklist item hold. Not for runs that keep the merge question (use yolo), user checkpoints (use plan-manager), workspace setup (use plan-workspace), or production deploys, publishing, and releases."
disable-model-invocation: true
metadata:
  updated: "2026-12-23"
---

# Ultra-yolo

Run one user request as a yolo run that also lands its pull request while every
merge gate holds. This skill is a thin layer over `yolo`: it changes only what
[`references/runs.md`](references/runs.md) replaces. Your first tool call is
the run-start read of Start step 1; load references only after it. If any kit
plugin file below is missing, stop and name the missing docks-kit kit plugin.

<constraint>
Start only when the user's own message invokes ultra-yolo: `/skill:ultra-yolo`
or a sentence that names the ultra-yolo skill. Otherwise stop: use `yolo` when
the user invoked yolo, or `plan-manager`. Make the run start read your first
tool call, before any reference load and any read of a plan. Ask no stall
question. Before the merge, ask only the fallback merge question of Gates that
differ (`references/runs.md`).
</constraint>

<constraint>
Merge without the merge question only when every gate of Merge without the
question (`references/runs.md`) holds, in its order, with its Verified-grant
check as the last read. For that unattended merge, use only the synchronous
REST merge with `sha=<reviewed-head>`. Never use `gh pr merge`, `--auto`, or
an admin bypass for it. After a result other than 200, 405, or 409, send no
other request about the merge. After a fresh `Merge now` answer to the fallback
question, use the guarded merge of the contract's Checks and merge. Every
constraint of the yolo skill except its merge rule stays in force.
</constraint>

<constraint>
The merge confirms only the local teardown and the linked branch. Each remote
non-production cleanup and each production cleanup needs its own question after
the merge, because the grant does not answer it. Reject a finding only with
evidence against the finding itself, never because fixes failed. Every durable
architecture, layering, caching, and prerequisite-refactor rule of `yolo`
applies in full; never ship a shortcut, shim, unbounded cache, or narrowed fix
to beat a review ceiling or reach an unattended merge; block at the ceiling
instead.
</constraint>

## References

Load these after Start step 1:

| Reference | Load when |
|---|---|
| [`references/runs.md`](references/runs.md) | Right after Start step 1: Ultra-yolo rules (Delegation line and grant event, Startup, Verified-grant check, Inherited grants, Adoption across kinds, Continuation, Stalls, Merge without the question, Gates that differ, Teardown) |
| [`references/procedures.md`](references/procedures.md) | Right after Start step 1: step-by-step startup/grant sequence, `land-check` / `land-confirm` landing procedure, and child selection |
| `skill://yolo/SKILL.md` | Right after Start step 1: base yolo lifecycle (plus its referenced files) |
| `skill://plan-manager/references/plan-contract.md` | Right after Start step 1: core contract, with `skill://plan-manager/references/contract-grants.md` (including Yolo runs) and `skill://plan-manager/references/contract-landing.md` |

## What changes against yolo

| Yolo part | Ultra-yolo change | Rule (`references/runs.md` or contract) |
|---|---|---|
| Start | First tool call reads run start; reference loads follow it | Delegation line and grant event |
| Existing plans and incomplete requests | One startup sequence per directly named plan | Startup, Continuation |
| Adoption steps 2-3, Draft steps 3-4 | Ultra-yolo line replaces any live delegation line; one `Ultra-yolo grant:` post per plan | Startup, Adoption across kinds |
| Child events | `Prior event:` from `authority:` line, plus fourth `Parent event:` line | Delegation line and grant event, Inherited grants |
| Grant check | Startup reads `authority:` (and parent grant for a child), posts, runs Grant check; later writes require Verified-grant check | Startup, the contract's Grant check, Verified-grant check |
| Review loops | No stall question; block at ceiling or when no untried approach has evidence | Stalls |
| Landing steps 8-11 | Unattended merge via `land-check` + REST merge + `land-confirm`; fallback merge question only | Merge without the question, Gates that differ |
| Teardown | Local teardown and linked branch only | Teardown |
| One child per run | Continue with next ready child | Continuation |

## Start

1. Make this call your first tool call, before any reference load and any read
   of a plan:

   ```bash
   gh api --hostname <verified host> -i /zen
   ```

   `<verified host>` is the GitHub host named by the request, or `github.com`.
   Copy the `Date` header exactly as the `Run start:` value of every grant
   event of this run. If Plan target later finds another host, stop before any
   write and report so the user can re-invoke with that host.
2. Load the references above, then execute Startup and grant events in
   [`references/procedures.md`](references/procedures.md#startup-and-grant-events):
   version checks, hash command check, Startup steps 1 to 9 for each named or
   created plan (parents first), Verified-grant check before delegated
   decisions, and landing currency + Code pass checks on adoption/recovery.
   Keep each plan's grant binding in session state only.

## Review loops, Landing, and Children

- **Review loops.** Follow yolo Review loops with the contract's Code pass,
  replacing stall questions with Stalls (`references/runs.md`): run Stall rule
  steps 1 to 3 while an untried approach has evidence and ceiling permits, then
  block without asking. Advance only on a recorded plan pass or landing code
  pass.
- **Landing.** Follow yolo Landing steps 1 to 7, then replace steps 8 to 11
  with Landing without the merge question in
  [`references/procedures.md`](references/procedures.md#landing-without-the-merge-question):
  full Follow-up issues filing check, landing currency check, `land-check`,
  synchronous REST merge (`sha=<reviewed-head>`), `land-confirm`, routing
  `land-check` exit 1 through the action named on its last line (`merge on
  neither path`, `stop: ended grant`, `block the plan`, `back to landing`, or
  `ask the merge question` only on the fallback route, per Gates that differ in
  `references/runs.md`), post-merge archive, local-only Teardown
  (`references/runs.md`), and final report.
- **Children and named plans.** Select ready children and run named plans per
  [`references/procedures.md`](references/procedures.md#children-and-named-plans)
  and Continuation (`references/runs.md`), running the parent filing check
  before the first write on any parent path.

## Recover after compaction

Follow practices Recover after compaction. Keep each plan's binding from
session state; without it, make no further delegated decision on that plan and
never fall back to an older grant. Read `Run start:` from that binding's grant
event, and re-verify gates before merging.

## BAD / GOOD

```text
BAD: Merge with `gh pr merge --auto` because the checks passed an hour ago.
GOOD: Check every gate right before the merge, end with the Verified-grant check, send the REST merge with `sha=<reviewed-head>`, and read its status line.

BAD: Ship a shim or narrowed shortcut on the last round to pass before the review ceiling and reach an unattended merge.
GOOD: Fix the broken boundary at the root cause, or block at the ceiling with the redesign record and no merge.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
