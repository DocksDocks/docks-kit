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

## Flow

1. Create a separate checkout on a new branch from the default branch, as the
   `workspace-hygiene` skill says.
2. Make the change as the practices Engineering standards say. Run each check
   that the repository instructions require for the changed paths.
3. Commit as the `commit-discipline` skill says. Push the branch and open a
   draft pull request. Its description holds `## Goal` (the outcome and the
   reason), `## Checks` (each command that ran, and its result), and `## Risk`
   (each signal above, checked against the diff).
4. Dispatch one `reviewer` agent, the code reviewer that omp bundles, on the
   diff from the merge base to the head, with the pull request description as
   the goal. Tell it to change no file. Start the task text with the dispatch line of
   phase 4 of the `plan-manager` skill. The pull request number stands in the
   plan field: `code`, round 1, `full`, and `first-round`.
5. Reproduce each finding. Fix a confirmed finding on the branch, and run the
   checks again. Reject each other finding with evidence. Run one more review,
   on the fix diff alone, only after a confirmed `P0`, `P1`, or security
   finding: round 2, `delta`, and `repair-check`. When that review confirms
   such a finding again, ask the user.
6. Post one pull request comment: the findings of each review unchanged, then
   one line per finding, `fixed in <commit>` or `rejected: <evidence>`.
7. Mark the pull request ready, and wait for the required checks. Merge only
   with a fresh `Merge now` answer of the user, unless a repository instruction
   file names another rule.
8. After the merge, remove the checkout and the branch.
