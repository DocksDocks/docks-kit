# Run summary

Keep the summary short. Use this shape:

```markdown
## Plan run: <owner>/<repo>#<n> <title>

Pull request: <url>. Checks: <state>. Reviewed head: `<sha>`.

### What changed
- <behavior change> (`<path>`)

### Decisions and corrections
- <decision or request correction, with its evidence>

### Delegated decisions
- <question>: <choice>. Rejected: <option, with its reason>. Reversibility: <how to undo it>. Record: <Research decision, `Redesigned` entry, or Verification Results entry>; or none

### Reviews
Plan review passed in round <k>. Code review passed in round <k>.
Open findings: <LOW plan findings of a `Plan pass: item 3` that an earlier contract allowed and the open code findings of a code pass that landed, each listed once, each with its follow-up issue URL, or `not filed (follow-up reuse)` for a finding of a later pass that the reused issue does not hold; or none>.

### Verification
- `<command>`: <result>

### Limits and failures
- <failed or partial check, check not run, skipped platform, or baseline failure, with its cause; or none>

### Kept resources
- <resource that stays, with its reason; or none>

### After merge
- <steps that need their own question, child plans that a later run lands, or none>

## Checklist
- [x] <item with evidence on the reviewed head>
- [ ] <item without evidence> - <reason>

Closes #<n>
Closes <identity>
```

Fill the Checklist from the contract's Pull requests: the template items of
the repository, then the required checks, the tested-locally item with the IDs
of its Acceptance rows, and code review. Use only top-level task items, so that
GitHub shows `k of n tasks`. For a gated plan, add one Closes line per
identity of the closes: line of the contract's Disposition gate.

Every line of the description is one that gate 3 of `land-check` reads (the
contract's Merge without the question): an empty line, a `## ` or `### `
heading whose title starts with a letter or digit, holds none of `*`, `_`, a
backtick, `[`, `]`, `<`, `>`, `\`, `&`, `!`, or `~`, and does not end with `#`,
a top-level task item, a bullet `- ` that starts with a letter, a digit, or one
backtick, a `Closes` line of one issue, or a text line that starts with a letter
or digit and no list number. So write no nested item, numbered list, table,
quote, code fence, or tab. `## Checklist` is the last heading, and after the
first `Closes` line only `Closes` lines and empty lines follow. Write the plan
title in the first heading without those characters, and title no other
heading Checklist in any letter case.

End the description with the closing footer that the contract's Disposition
gate defines for every plan: an ungated plan keeps only the template line
`Closes #<n>`.

Copy each failure and limitation from Verification Results into Limits and
failures. Report a check that partly failed as a failure with its cause, not as
a pass.

In Delegated decisions, list each decision that a grant answered (the
contract's Delegated decisions): the question, the choice, each rejected option
with its reason, the reversibility, and the locator of its deliberation record.
Write `none` when no grant is in force. With a grant, the merge question
states `<d> delegated decisions` and points to this section. In an ultra-yolo
run without the merge question, the final report states it.

In Kept resources, list what stays after `Merge now`: the recorded compose
volumes, the resources that Teardown keeps, and the production resources that
need their own question. Also list what stays after `Leave pull request open`:
the worktree, the branch, and the remote resources. Name each resource without
an absolute machine path. After the merge answer, report the actual Kept
resources in the final report.

In an ultra-yolo run, the merge can follow without a question (the contract's
Ultra-yolo runs). Then the merge confirms only the local teardown and the
linked branch, so list each remote resource under Kept resources until its
own question gets an answer. After the merge, the final report prints the
merge commit, each resource that the run removed, and the actual Kept
resources. When a landing check after the merge fails, the final report and
the summary name the landing deviation. The result of the second `land-confirm`
run decides: when it exits 1 with `run land-confirm again before archive`,
whatever the first run did, they name the write failure instead, in Limits and
failures: `- land-confirm could not write the confirmation: <error>; the
landing holds, and no later step ran`.
