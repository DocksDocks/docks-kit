# Change path

A change is work that fits one pull request and shows no risk signal. It has no
plan issue, no plan review, and no Mode. The pull request is its record. The
contract (Record and mode) names this path, and this file owns it. Apply the
Safety rules of `practices.md` to each commit, comment, and pull request write.

## Risk signals

Each of these signals sends the work to the Plan path:

- a decision that the user owns and has not made;
- a change of a public contract, such as a command, a flag, a file format, or
  an API, or a change across subsystems;
- security-sensitive or destructive work;
- an effect outside the repository other than the push of the branch and the
  pull request, such as a release, a deploy, or a change of a production
  resource;
- more than one pull request, cross-repository work, scheduling, or a cold
  handoff;
- a grant (the contract's Delegated decisions), because a grant lives on a plan
  issue.

When a signal shows during the work, stop and ask the user: `Switch to a plan`
or `Stop`.

A follow-up issue of a review (the contract's Follow-up issues) that shows no
signal runs on this path. The pull request description lists each finding of
the issue with an outcome of step 5: `fixed in <commit>`,
`rejected: <evidence>`, or `open: <reason>`. An `open` finding of the issue
takes the question of step 7, as an `open` finding of the review does. The
pull request closes the issue only when no finding of it is open.

## Flow

1. Create a separate checkout on a new branch from the default branch, as the
   `workspace-hygiene` skill says.
2. Make the change as the practices Engineering standards say. Before an edit
   that changes a form, moves or renames a file, or moves text, list its
   readers as the practices Research order says. Run each check that the
   repository instructions require for the changed paths.
3. Commit as the `commit-discipline` skill says. Push the branch and open a
   draft pull request. Its description holds `## Goal` (the outcome and the
   reason), `## Checks` (each command that ran, and its result), and `## Risk`
   (each signal above, checked against the diff, and each reader of step 2
   with its result). The pull request stays a draft until step 7.
4. Dispatch one `reviewer` agent, the code reviewer that omp bundles, on the
   diff from the merge base to the head, with the pull request description as
   the goal. Tell it to change no file. Start the task text with the dispatch
   line of phase 4 of the `plan-manager` skill. The pull request number stands
   in the plan field: `code`, round 1, `full`, and `first-round`. When the
   reviewer fails or returns no result, dispatch it once more. Without a
   result after that, stop and report: a change without a review result does
   not go on.
5. Reproduce each finding, and give each finding one outcome:
   - `fixed in <commit>`: you confirmed it and fixed it on the branch. Run the
     checks again and push.
   - `rejected: <evidence>`: it does not reproduce.
   - `open: <reason>`: you confirmed it, and its fix needs a decision or shows
     a risk signal.

   After a fix of a confirmed `P0`, `P1`, or security finding, run one more
   review, on the fix diff alone: round 2, `delta`, and `repair-check`.
6. Post one pull request comment with one line per finding: its locator, the
   defect in one sentence of your own, and its outcome. Do not paste the
   reviewer output. Before the post, apply the Safety rules. When the comment
   would disclose a vulnerability, a credential location, or another sensitive
   finding, post nothing and follow the Ask boundaries of
   `github-issue-publication.md`.
7. When a finding is `open`, or the second review confirms a `P0`, `P1`, or
   security finding again, leave the pull request a draft and ask the user:
   `Switch to a plan` or `Stop`. Otherwise run the gates that the repository
   instruction files name for a ready pull request, such as an independent
   review of the final head and base. Then mark it ready and wait for the
   required checks. When the head or the base changes after a gate passed, run
   that gate again on the new pair. The one review of this path replaces none
   of these gates.
8. Merge only with a fresh `Merge now` answer of the user (the Safety rules).
   After the merge, remove the checkout and the branch. Then run the
   `self-improvement` skill when the change had one of its events, such as a
   confirmed finding of step 5.
