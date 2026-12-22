# Ultra-yolo procedures

Detailed startup, grant-event, landing, and child-continuation procedures for
`SKILL.md`. Rules named without "the contract's" live in [`runs.md`](runs.md);
"the contract's" names a section of
`skill://plan-manager/references/plan-contract.md` or its parts.

## Contents

- [Startup and grant events](#startup-and-grant-events)
- [Landing without the merge question](#landing-without-the-merge-question)
- [Children and named plans](#children-and-named-plans)

## Startup and grant events

After completing Start step 1 (`gh api --hostname <verified host> -i /zen` as
the very first tool call and copying its `Date` header as `Run start:`), finish
startup in order:

1. Read the references listed in `SKILL.md`. Before any `new` and any Startup
   write, check the docks-kit and Git versions as the contract's Helper
   commands and output says; these checks cover every plan of the run. Then run
   the hash command check of Startup (`runs.md`), and stop before any write
   when it does not print the known result.
2. Apply the yolo Existing plans and incomplete requests rule to find the plans
   that the request names directly.
3. For each of these plans, parents first, run the Startup sequence of
   `runs.md` once, steps 1 to 9: one private copy of an export, one Goal edit
   with the pending record, the prior-event and authority reads, one grant post
   in the format of Delegation line and grant event, the contract's Grant
   check, and the verified record. A plan that those rules skip gets no Goal
   edit and no post; a named child with unfinished Depends still gets its
   startup grant and waits to implement. For each plan that the run creates, a
   child included, run every Startup step, 1 to 9, right after `new`, reusing
   the `Run start:` `Date` header from Start step 1.
4. Read the prior event only from the `authority:` line of `show <n>`; do not
   parse the comments yourself. On any refusal or failed check, report it as
   the helper printed it, post nothing more, and stop for that plan as the
   contract says. Keep the binding of each plan in your session state only.
   Never run yolo adoption step 3 or the posting part of Draft step 4: Startup
   already posted the grant event of this invocation.
5. Make no delegated decision before every startup plan passes the
   Verified-grant check (`runs.md`), which reads `in force (ultra-yolo)`. After
   that, grant-checked decisions that prepare or repair a plan for review are
   allowed. Implementation waits for the plan pass that a new grant needs.
   Before each later delegated write, run the Verified-grant check (`runs.md`).
6. Continue at yolo adoption step 4, where the step 3 event is the startup
   event. For a named parent, replace the child adoption of yolo adoption step
   1 with the child selection of Continuation (`runs.md`): make no Goal edit
   and no post on an existing child that the request reaches only through
   Continuation and that it does not select; a child that the run creates gets
   its Startup post under the parent Grant check.
7. On an adoption or a recovery, run the contract's landing currency check
   before any completion record is restored, posted, or counted, and apply the
   contract's Code pass. They decide whether an adopted `code=pass` counts as
   done, whether a round resumes, and when a fresh round runs on the current
   head.

## Landing without the merge question

Follow yolo Landing steps 1 to 7 (`skill://yolo/references/lifecycle.md#landing`),
then replace steps 8 to 11 with these steps:

1. Before `land-check`, run the full filing check of the contract's Follow-up
   issues, its historical condition included. Print the run summary. Write the
   Checklist items that you rebuild from the template and the plan, one per
   line, to `checklist-<n>.md` in the review scratch directory.
   - `<reviewed-base>` is the base this session recorded for the passing
     code-review round (the merge base of its full diff).
   - `<workflow>` is the full workflow path named by repository instructions
     for the required check.
   - `<run>` is the run ID in the `link` of the one required check from
     `gh pr checks <pr-url> --required --json name,link`.
   - `<k>` is the `attempt` of
     `gh run view <run> --repo <host>/<owner>/<repo> --json attempt`. Pass
     `<k>` above 1 only when repository landing rules allow a re-run of failed
     jobs: `land-check` cannot read repository rules.
   When any of the four is missing or ambiguous, or `<k>` is above 1 and
   landing rules allow no re-run, do not run `land-check`, and never substitute
   the live base: go to step 4 with the action `ask the merge question`.
   Otherwise run the contract's landing currency check after the other checks
   of this step and right before `land-check`; if it fails, do not run
   `land-check`, and run a fresh `full` or `panel` round. Then run:

   ```bash
   docks-kit plan land-check <n> --pr <pr> --run <run> --attempt <k> \
     --head <reviewed-head> --base <reviewed-base> --workflow <workflow> \
     --checklist <file> --grant <id>:<sha256> --export <export> \
     --export-blob <blob>
   ```

   Pass the comment ID and hash of this run's binding, the export and blob of
   the deciding plan-review round, `--parent-grant` with the parent's binding
   for a linked child, and for a gated plan `--round` and `--results` with its
   gate-row values and a results file of the row statuses recorded in
   Verification Results.
2. When `land-check` exits 0 after `land-check: all gates hold`, send the REST
   merge of Merge without the question (`runs.md`) with `sha=<reviewed-head>`
   and `--include`. Read the status line and act per its status table.
3. After a 200, run before any later step (with the `sha` of the merge
   response; it takes no plan number):

   ```bash
   docks-kit plan land-confirm --pr <pr> --merge <merge-commit> --base <reviewed-base> --head <reviewed-head>
   ```

   Continue only on exit 0 after
   `land-confirm: the landing holds (unattended path)`. On any other result,
   follow the `land-confirm` rules of Merge without the question (`runs.md`):
   run it at most twice for one landing, and report a write failure or landing
   deviation in the run summary and final report. A usage refusal (ending with
   the usage line of `land-confirm`) is no run of the landing, and the second
   usage refusal of a landing stops the run.
4. When `land-check` exits 1, act on the action named by its last line, as
   Gates that differ (`runs.md`) says. For the fallback, ask the yolo merge
   question after the ordinary landing gates pass again; its `Merge now` option
   names only the local teardown and `git branch -d <branch>`. After a fresh
   `Merge now`, merge and confirm the landing as Gates that differ says.
5. After the merge, follow yolo Landing step 9 for post-merge steps, archive,
   and the parent row, running the filing check on the parent before the first
   parent write. Run Teardown (`runs.md`): remove only local resources and the
   linked branch, and ask separately before each remote non-production cleanup
   and each production cleanup.
6. Print the final report: the merge commit, `<d> delegated decisions`, each
   resource removed, and actual Kept resources, as
   `skill://plan-manager/references/run-summary.md` says.

## Children and named plans

Before the first child of a parent, and after each archived child, select the
next child as Continuation (`runs.md`) says: a ready child named directly by
the request comes first, in request order, then other ready children in Steps
order. Skip and report before any write any child whose grant this run did not
post or that fails the Verified-grant check; never take a newer comment.

Before the first write on a parent in any child path (split, start, retirement,
or landing), run the filing check of the contract's Follow-up issues on the
parent; when it stops, stop. Archive the parent only when the contract's
Archive conditions hold. Run named plans in the order the request names them.
