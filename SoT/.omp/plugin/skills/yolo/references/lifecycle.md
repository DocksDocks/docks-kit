# Yolo lifecycle procedures

Step-by-step procedures for adoption, drafting, review loops, and landing in a
`yolo` run. All contract section names ("the contract's ...") refer to
`skill://plan-manager/references/plan-contract.md` and its parts
`contract-grants.md` and `contract-landing.md`.

## Contents

- [Existing plans and incomplete requests](#existing-plans-and-incomplete-requests)
- [Draft](#draft)
- [Review loops](#review-loops)
- [Landing](#landing)

## Existing plans and incomplete requests

Before Draft, run `list` and `gh pr list --repo <owner/repo> --state open`.

- When the request names an open plan issue, or an open pull request that
  closes one, adopt that plan. Do not run `new`.
- When the request text is incomplete, act on the one reading that the
  repository state supports, such as the only open plan. Record that reading as
  a request correction. When no reading or more than one reading has support,
  stop before any write and report the readings.
- Otherwise go to Draft.

To adopt a plan:

1. Run `show <n>`, and confirm the plan target as the contract's Plan target
   says. Adopt only an open plan. When the helper reports that another login
   owns the plan, stop and report. Then run the filing check of the contract's
   Follow-up issues; when it stops, stop before any write and report. When the
   plan is a parent (the contract's Record and mode), adopt it with steps 2 to
   4 and skip step 5. After the edits of steps 2 and 4, get a plan pass that
   covers the current parent body through the contract's Plan pass, the only
   route that resumes or dispatches a review. Run Research first only when
   `show <n>` does not read planned or ongoing. After that pass, adopt the
   child that the contract's Yolo runs table names with these steps.
2. Export the plan. Add the yolo delegation line to Goal when Goal has no
   delegation line. When Goal has a live delegation line of another kind, a
   `Delegated:` line or the ultra-yolo line of
   `skill://ultra-yolo/references/runs.md`, replace that line with the yolo
   line, so Goal keeps exactly one delegation line. Set
   `Mode: plan-and-implement`, and publish that edit with `edit` at once.
3. Post only the grant event of this invocation,
   `Delegation grant: yolo: <quote>`, as the contract's Authority events says.
4. Run the Grant check: `show <n>` now reads
   `grant: in force (yolo) by comment <id>`, where `<id>` is the step 3 event.
   Then replace each Goal or Do not touch line that conflicts with this run,
   such as "leave the pull request open". Record a request correction whose
   `Asked:` part quotes the old line, and publish the change with `edit`.
5. Reuse the plan's branch, as the contract's Linked branch defines it, after
   its Branch check passes. When neither source names a branch, use the
   contract's Linked branch steps.
6. Continue at the first Run order phase whose Done when is not met.

## Draft

1. Run the publication preflight
   (`skill://plan-manager/references/github-issue-publication.md`). If it
   fails, stop and create nothing.
2. If the request would make an undisclosed vulnerability, credential location,
   or other sensitive finding public, stop before any write. Report that a yolo
   run never publishes sensitive findings. Suggest `plan-manager`.
3. Write the goal: outcome, scope, and this exact delegation line:

   ```text
   Yolo: the user delegated every decision except the merge to the agent.
   ```

4. Create the issue with
   `new --title <t> --goal <g> --mode plan-and-implement`. Post its grant
   event, `Delegation grant: yolo: <quote>`, as the contract's Authority events
   says.
5. When the request needs more than one landing pull request, that issue is the
   parent, and it gets no linked branch. Create one child per pull request with
   `new --title <t> --goal <g> --mode plan-and-implement --parent <n>`, with
   the delegation line in each goal. Right before you create each child, and
   again right before its grant event, read the parent's `grant:` line in
   `show <parent>`; when it does not read `in force` by the parent grant event
   of step 4, create or post nothing more and stop as the contract's Ended
   grant says. Otherwise post the child's grant event once, with the parent's
   quote and a second line `Parent event: <comment id>` that names that parent
   event, as the contract's Authority events says. Give the parent one Steps
   row per child, as the contract's Record and mode says. Run Research and Plan
   review on the parent. After that pass, start the child that the contract's
   Yolo runs table names: set up its linked branch, and run Research to Land on
   it.
6. Otherwise set up the linked branch now, as the contract's Yolo runs section
   says.

## Review loops

Use the contract's review loop with its Yolo runs ceiling. Dispatch the
`plan-reviewer` and `code-reviewer` wrappers with fresh input in each round. If
a wrapper is missing, dispatch a fresh read-only agent with the matching
instructions. Start the task text of each reviewer dispatch, also each panel
lens and each new dispatch, with the dispatch line of `plan-manager`
(`skill://plan-manager/references/review-dispatch.md`). When a grant is in
force, confirm in each `plan-reviewer` dispatch that the grant covers each
specific delegated architecture, tradeoff, and prerequisite-refactor decision
in the plan so the reviewer checks their deliberation records instead of
returning `blocked` for user input.

Post one comment per round through `docks-kit plan round-comment`, with the
blocks of the round, its footer line, and the manager response to the previous
round in the formats and order that the contract's review loop item 2 and
Code-review rounds give: a plan round's `Reviewed export:` line, which Plan
pass needs, and a code round's `Reviewed head:` line. That comment counts as
one round of the ceiling.

Right before each post, run the publication preflight of
`skill://plan-manager/references/github-issue-publication.md` on the exact block
and response files. When they would make an undisclosed vulnerability, a
credential location, or another sensitive finding public, post nothing and stop
the run: that disclosure needs the user's approval, which a yolo run never asks
for before the merge (the contract's Delegated decisions). Post each record
comment through `docks-kit plan record` after the pass response, or after its
receipt when the pass files a follow-up issue. The preflight does not cover the
record comment: `record` builds it only from field lines of comments that the
run already posted and from the reviewed export.

Run the practices Self-review in code review before code review round 1, and
dispatch round 1 only after its `Self-review` comment, which is not a round of
the ceiling. While any round runs, do the practices Work during a round, and
follow the practices Delegated work for each dispatch and each repair.

Review plan edits after `plan=pass` as the contract's Phases and review
comments says. The helper advises when an edit needs that round.

| Verdict | Yolo action |
|---|---|
| Plan `repair` | Run item 4 of the contract's review loop, with the practices Split by area for a plan that is not a parent and holds more than one independent area. Then repair a fresh export, and review again |
| Plan `blocked` | Decide it as the contract's Delegated decisions says, and review again |
| Plan `pass` | Apply the contract's Plan pass; it decides whether the pass completes and what follows |
| Code `fixes-required` | Fix each reproduced finding, rerun its proof, and review again |
| Code `blocked` for unread hunks | Dispatch that reviewer again with the unread paths before you post the round, as the contract's Code-review rounds says |
| Code `blocked` for another input | Resolve that input, as `plan-manager` phase 6 says, and review again |
| Code `pass` with no open finding | Go to Landing |
| Code `pass` with an open finding | Apply the contract's Code pass items 2 to 6. They decide whether the pass lands with the one follow-up issue, is a repair round, needs fixes first, or needs a plan-review round first. Land only on a derived `pass` |

Make and record each repair as the contract's Repairs says, in both phases.
Repair findings at the root cause across the right layer boundary; do not patch
symptoms or weaken a cache or architectural invariant to pass a round. A code
repair also gets the tests that `plan-manager` phase 6 asks for. Reject a
finding only with evidence, in the `Rejected` list of the manager response.
When a finding returns after a repair, redesign the fix and record it under
`Redesigned`, as item 5 of the contract's review loop says. A tradeoff follows
the contract's Delegated decisions and the effect table of Yolo runs.

When a review loop stalls, follow item 5 of the contract's review loop and the
contract's Round ceiling. Dispatch only when the `loops:` line of `show <n>`
leaves room, as that item says. When the answer is `Leave plan blocked`, or no
answer is possible, run the contract's Teardown for an exit without a merge.

## Landing

Read the target repository's landing rules and workflow triggers before opening
the pull request. If CI runs on `pull_request: ready_for_review`, use the
[Full CI gate](skill://ci-speed/SKILL.md#full-ci-gate) as follows:

- Create new pull requests with `gh pr create --draft` in step 5. For an
  existing ready pull request, reuse a verified passing or active run for the
  same reviewed head and base. If a fresh request is needed, convert it to a
  draft with `gh pr ready <url> --undo` before updating or repairing it.
- After the code pass lands, verify that the remote head and the current base
  still match the reviewed commits; if either changed, update and review again.
  With push access, run `gh pr ready <url>` on the verified draft to request CI
  before waiting, also after a repair. Never rerun an older candidate; the
  current one can take the
  [infrastructure re-run](skill://ci-speed/references/github-actions.md#re-runs-of-failed-jobs).
- Wait for the required run on that candidate and verify its result before
  asking to merge. If the request fails or the required check never appears,
  leave the PR open. A local pass or a diagnostic workflow cannot replace it.

For automatic CI, keep the usual PR creation and wait. For another manual
trigger, follow the repository's documented request procedure instead.

1. Confirm that `git status --porcelain` prints nothing. The reviewed head is
   `HEAD`.
2. Fetch the default branch. If it is not an ancestor of `HEAD`, merge
   `origin/<default>` into the linked branch. Do not rebase. Rerun acceptance,
   and run a code-review round on the result. Commit each repair.
3. Run the Branch check of the contract's Linked branch, then push the linked
   branch with the push command of that section. When a repository hook fails,
   follow the contract's Repository hooks. Never skip the hook.
4. Write the run summary from `skill://plan-manager/references/run-summary.md`,
   as the practices Run summary says.
5. When the contract's Linked branch finds the plan's pull request, update its
   body with `gh pr edit <url> --body-file <file>`, using the URL that the
   lookup verified. Otherwise open the pull request with
   `gh pr create --repo <owner/repo> --base <default> --head <branch> --title <title> --body-file <file>`,
   and carry the URL that it prints.
6. Request manual CI as above, then wait for checks with the 60-minute cutoff
   of the contract's Checks and merge. When the landing rules allow it, do the
   infrastructure re-run above, with no Checklist rebuild and no new request.
   For any other failure, fix it, rerun acceptance, review again, and push.
   Right after the push, build the Checklist again from the evidence for the
   new head, and update the body with
   `gh pr edit <pr> --repo <owner/repo> --body-file <file>`. Request manual CI
   as above before waiting again. When the same check still fails after the
   third fix attempt, that is a stall: follow the contract's Checks and merge.
7. Confirm the reviewed head, the default branch, and the tested base, as the
   contract's Checks and merge says. Write the pull request URL and the check
   result into the summary file, as the practices Run summary says. Run the
   landing self-check in the contract's Checks and merge: untick each item
   without evidence, add its reason, and update the body again.
8. Print the run summary. In the same response, state
   `<k> of <n> checklist items ticked` and `<d> delegated decisions`, point to
   Delegated decisions in the run summary, list each unticked item with its
   reason, and ask one question:
   `Merge pull request #<pr> (head <sha>) into <default> at <tested base>?`,
   with the options `Merge now` and `Leave pull request open`. An unticked item
   does not block the question. The `Merge now` option states the teardown, as
   the contract's Checks and merge says, including `git branch -d <branch>`.
9. On `Merge now`, merge as the contract says. Ask separately before each plan
   step that runs after the merge, and run it. Then archive with
   `archive <n> --pr <pr>`. For a child, before the first write on its parent,
   run the filing check of the contract's Follow-up issues on the parent; when it
   stops, stop. Then set the parent row done, and archive the parent as the
   contract's Archive says. Run the contract's Teardown, and report Kept
   resources. Ask separately before each production cleanup.
10. On any other answer, or when no answer is possible, leave the pull request
    and the issue open. Run Teardown's exit without a merge. Report both links
    and Kept resources.
11. When the message that answers the merge question also starts a new yolo
    run, finish this run first. On `Merge now`, follow step 9. On any other
    answer, follow step 10. Then start the new run.
