# Plan contract: landing and archive proof

This file is a part of the plan contract. The Contents table of
[`plan-contract.md`](plan-contract.md) lists the sections of each part. The
manager reads this part before the first step that confirms the plan target,
sets up the linked branch, or drafts a gated plan, and again before the landing
pull request when a compaction happened since.

## Contents

- [Landing and archive proof](#landing-and-archive-proof)
  - [Plan target](#plan-target)
  - [Linked branch](#linked-branch)
  - [Work preservation](#work-preservation)
  - [Repository hooks](#repository-hooks)
  - [Worktree hooks](#worktree-hooks)
  - [Disposition gate](#disposition-gate)
  - [Pull requests](#pull-requests)
  - [Checks and merge](#checks-and-merge)
  - [Steps after the landing merge](#steps-after-the-landing-merge)
  - [Archive](#archive)
  - [Teardown](#teardown)

## Landing and archive proof

### Plan target

Name the plan as `<owner>/<repo>#<n>` in every handoff and run summary. Before
the first write of a run that resumes a plan, in any checkout, run `show <n>`
without `--body`. Continue only when its first line ends with
`https://github.com/<owner>/<repo>/issues/<n>` of the plan's repository: the one
that the publication preflight resolved or the handoff names. Use it in every
`--repo`. Otherwise write nothing, stop, and report both repositories.

### Linked branch

Set up the linked branch after the plan is ongoing and before any code change.
A yolo run uses Linked branch timing (Yolo runs) instead.

1. Run `git status --porcelain`. Continue only when it prints nothing. Never
   stash, move, or commit ambient work to make it clean.
2. If the checkout is dirty, run the checkout check of Worktree hooks. When it
   passes, ask through `ask` whether to use a separate clean worktree. On
   approval, run the Worktree steps, and skip items 3 to 5. Otherwise block
   the plan, and report the dirty paths as Worktree hooks says.
3. Find the plan's branch from both sources below. Reuse it.
4. Only when neither source names a branch, run
   `gh issue develop <n> --repo <owner/repo> --base <default> --checkout`.
5. If a call fails, find the plan's branch again. Continue only when the
   Branch check passes. Otherwise block the plan. Never work on an unlinked
   branch or on the default branch.

Worktree steps:

1. Find the plan's branch from both sources below. Only when neither source
   names a branch, run
   `gh issue develop <n> --repo <owner/repo> --base <default>`.
2. Find the plan's branch again and read its name. Run the Branch check for
   it.
3. Run `git fetch origin <branch>`.
4. Run `git worktree add <worktree> <branch>`, where `<worktree>` is the
   literal absolute path
   `<data>/agent-worktrees/<repository-name>/issue-<n>`. `<data>` is the
   output of `printenv XDG_DATA_HOME`, or `.local/share` under the output of
   `printenv HOME` when the first command prints nothing. Write the path out
   in full, without a shell expansion.
5. Run the worktree check of Worktree hooks in that worktree.

The plan's branch is the branch that
`gh issue develop <n> --list --repo <owner/repo>` lists with a URL that starts
with `https://github.com/<owner/repo>/tree/`, or, after GitHub drops that link,
the head of the plan's pull request. When the issue lists more than one, use
the one that this run verified; without one, stop and report them. The plan's
pull request is the open pull request whose URL, from
`gh issue view <n> --repo <owner/repo> --json closedByPullRequestsReferences --jq '.closedByPullRequestsReferences[].url'`,
starts with `https://github.com/<owner/repo>/pull/`, read with
`gh pr view <url> --json state,baseRefName,headRepositoryOwner,headRepository,headRefName`:
base the default branch, head repository `<owner/repo>`, and, while the issue
lists a branch, head that branch. When more than one qualifies, stop and
report them. When a linked open pull request of `<owner/repo>` has another
base, stop, report its branch and base, and create no branch. Carry the pull
request URL, not a bare number, through recovery and landing.

Branch check: read the default branch with
`gh repo view <owner/repo> --json defaultBranchRef --jq .defaultBranchRef.name`.
When a lookup fails, stop. The check passes when all of these hold:

- The branch is the plan's branch and not the default branch.
- Each URL that `git remote get-url --push --all origin` prints names
  `<owner/repo>`.
- `env -u GIT_CONFIG git config --get-all remotes.origin` exits 1 with no
  output. Another exit code is a failed lookup.
- The default branch name holds only `[A-Za-z0-9._/-]`. Check it before any
  REST read that puts it in a path. Otherwise make no such read, and stop with
  `the default branch <name> holds a character outside [A-Za-z0-9._/-]; land this plan by hand`.

Run it here, in Linked branch timing, on an adoption that reuses a branch, and
right before each push. When it fails, push nothing, keep the commits local,
change no status yet, report it, and list the branch under Kept resources as
`not pushed`. Return the failure to the calling rule, which records its step
state, then blocks the plan with that reason or keeps the status (a stall
question or an ended grant).

Push only with
`git push -u origin HEAD --no-follow-tags --recurse-submodules=check` from the
checked branch. Right before each push of reviewed bytes after a code pass
lands, take the closing references of the reviewed export's Goal (Disposition
gate). Push a gated plan only after its gate passes on that head.

### Work preservation

Run this before each block, stall exit, or ended grant after implementation
changed files. Run the Branch check on the current branch; when it fails, commit
nothing and return as that check says. Commit only the plan's own changes (the
Steps Files paths), push them as Linked branch says, and, when the pull request
is open, update its body as Checklist says. A hook refusal follows the Work
preservation paragraph of Repository hooks. Keep a gated head without a gate
pass on that exact head local: list the branch under Kept resources as
`not pushed`, and build no Checklist for that head. Then return to the calling
rule: it records its step state, then blocks, asks, or keeps the status.

### Repository hooks

A repository hook, such as a pre-commit or pre-push hook, is a required check.
Never skip or turn it off: no `--no-verify`, no `-n` on `git commit`, no change
of `core.hooksPath`, no variable such as `HUSKY=0`. When a hook fails on a
commit or a push:

1. When this plan causes the failure, fix it, then run the command again.
2. When files that the plan did not make can cause it, record them and block
   as item 3 says. Never delete, stash, or move them, or run the command from
   another worktree to avoid them (Worktree hooks).
3. Otherwise, read the commit of the default branch of the plan repository:

   ```bash
   gh api graphql -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{target{oid}}}}' \
     -f owner=<owner> -f name=<repo> --jq .data.repository.defaultBranchRef.target.oid
   ```

   Run `git fetch origin <sha>`, then the hook's check on `<sha>` in a clean
   worktree, with `GIT_NO_REPLACE_OBJECTS=1` for the worktree creation and the
   check. When it fails the same way, it is a baseline failure. When the read
   prints no hash or the read or fetch fails, record the baseline as unknown
   and treat it as a baseline failure. Record the hook, the check, and both
   results in Verification Results. Block the plan with that reason, then ask
   the user how to continue.
4. When the check passes on `<sha>`, this plan causes the failure. Fix it as
   item 1 says.

Work preservation: when a hook refuses its commit or push, skip items 2 to 4
and write nothing to the issue for it. Fix a failure that this plan clearly
causes (item 1). Otherwise keep the work in place, report the hook, the
command, and its output, and list the branch under Kept resources as
`not pushed`. Outside a yolo run, when `ask` is available, ask the user how to
continue. Then return to the calling rule; its report names the hook.

When a step after the landing merge meets a failing hook,
leave that step `planned`, keep the plan status, record the hook, the check,
and the result in an issue comment, and report it. Ask again before you run
that step again.

### Worktree hooks

Use a separate worktree for a dirty checkout only when neither the checkout
nor the new worktree runs a hook that can stop a commit, a merge, or a push
(`core.fsmonitor` is none). The hook check is this script, run with `sh` from
the root of a checkout or a worktree:

```sh
hooks=$(git rev-parse --git-path hooks && echo .) || exit 1
hooks=${hooks%?.}
if [ -e "$hooks" ]; then
  find -L "$hooks" -mindepth 1 -maxdepth 1 ! -name '*.sample' -exec test -x {} \; -print || exit 1
fi
git config --get-regexp '^hook\..*\.command$'
[ $? -le 1 ]
```

It passes only when it exits 0 and prints nothing.

1. The checkout check: before `git worktree add`, run it in the checkout.
2. The worktree check: after `git worktree add`, run it in the new worktree
   before any other work there.
3. When a check fails or prints a hook, do not use the worktree. If you
   created it, return to the checkout, then run
   `git worktree remove -- <worktree>` and `git worktree prune`, never with
   `--force`. When git refuses, keep the worktree and list it with the reason
   from git. Block the plan. Name the dirty paths and the hooks or error that
   the check printed. Under Kept resources, list the branch and no removed
   worktree.

### Disposition gate

A closing reference is `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`,
`resolve`, `resolves`, or `resolved`, in any case, with an optional `:`, then
`#<x>` or `OWNER/REPO#<x>`. A plan is gated when its Goal, outside fences, holds
a closing reference to an issue other than the plan. A gated plan proves each
requirement of those issues before the landing push.

The helper refuses, in the export and live body of a gated plan:

- Line breaks: U+2028, U+2029, U+0085, or a CR without LF, also in the deciding
  round comment, the pass response, the receipt, and the record.
- HTML, also inside fences: a line that starts with `<` after container
  prefixes (spaces, tabs, `>`, list markers), and any `<!--` other than the
  contract marker on line 1.
- Markup and fences, outside fences: a setext underline (`- - -` stays a break),
  a fence line or ATX heading not at column 0, an unclosed or malformed fence,
  any other line with three or more backticks or tildes in the Goal, and any
  fence line in the two Research lists.
- Tables: an Acceptance section other than the canonical header, a three-cell
  delimiter row, and three-cell rows that start with `|` and end with `|` plus
  optional spaces or tabs; Steps likewise with its header and eight cells. In
  either: `\|`, or, outside code spans, `<`, `[`, `]`, `!`, `\`, `://`, or a
  word that starts with `www.`.
- IDs: an Acceptance ID other than letters, digits, `_`, and `-` with a letter
  or a digit at each end, and a Done when code span other than one such ID in
  single backticks.

Research holds a `### Finding inventory`: optional prose, each line blank or
starting at column 0 with a letter, a backtick, or `(`, then one unindented
`` - `<id>` <text> `` item per requirement, `<id>` `#<x>-<k>` or
`OWNER/REPO#<x>-<k>`, and no other line. Each closed issue has an ID. Then a
`### Dispositions` list holds only blank lines and exactly one line per
inventory ID:

- `` - `<id>` fixed: <row>, <row> ``: Acceptance rows, each the only row with
  its ID and named in the Done when of a Steps row with Effect `local`.
- `` - `<id>` rejected: <evidence> ``: the record that rejects it.
- `` - `<issue>/<name>` rejected: <evidence> ``: a rejected part of a
  requirement, checked like a rejected ID.

Acceptance holds one gate row, whose Command is one code span of exactly this
text, `<n>` the plan's issue number in digits:

`(: "${R:?reviewed head}" "${S:?export blob}" "${K:?code round}"; D=$(git rev-parse --git-path docks-review) && docks-kit plan dispositions <n> --export "$D/plan-<n>-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-<n>-results.txt")`

In the docks-kit repository, the row calls `./docks-kit`. Set `R` to the
reviewed head, `S` to the `<oid>` of the `Reviewed export:` line, and `K` to the
code round. The helper refuses any other Acceptance row whose Command names
`docks-kit plan dispositions`.

A gated plan without the inventory, the list, or the gate row gets them and a
new plan-review round before the push. Plan review checks that the inventory
holds every requirement of the closed issues.

A gated plan completes plan review only with three records of its passing round:
the `Reviewed export:` line (review loop item 2), the `Plan pass:` line of Plan
pass in the pass response, and the record comment after it. Under Code pass item
4, the record follows the receipt (Follow-up issues) or a pass response with one
`Follow-up issue: <url>` line and no pending line.

The helper reads the export identity from the one
`Reviewed export: plan-review round <k> blob <oid>` line of the deciding
plan-review round comment (review loop item 2). It reads an evidence line only
at column 0, outside a fence, as line 1, after a blank line, or directly after
a column-0 heading; another position or a second line refuses. Put a blank line
before the receipt, and before a response's `Plan pass:`, `Landing:`, or
`Ceiling:` line unless it directly follows the heading.

Keep the exact export bytes, at most 262,144 bytes, as the regular file
`$D/plan-<n>-reviewed.md` of the gate row in the implementing checkout. Before
each gate run, check that `git hash-object --no-filters` of it prints `<oid>`.

Right after each pass response, or after its receipt, post the record comment
with `record`, which builds and checks it. Its body is only these field lines,
each whole, at column 0:

- plan pass: `Plan pass: item <i>, round <k>`;
- landing code pass: `Landing: Code pass item <i>, reviewed head <sha>`,
  `Reviewed plan: blob <oid>` (the latest plan pass when that code round ran),
  and `Reopened: none (<id>)` for exactly the rejected IDs and parts that no
  finding reopened;
- `Follow-up issue: <url>` for Code pass item 4, with the URL of its filing.

The helper reads completion fields only from the one record comment of the
deciding round, before the next review: a comment that does not start with
exactly `#### Manager response to round <n>` (`<n>` a positive decimal with no
leading zero, then LF, CRLF, or the body end) and has a line that starts with
`Plan pass:` or `Landing:`. Two such comments refuse. The completion response,
the one response to that round after its passing review with a `Plan pass:` or
`Landing:` evidence line, holds no such line but the record's. In a deciding
round comment or a completion response, a line outside a fence with `<` after
zero to three spaces, or a fence after one to three spaces, refuses. The
deciding code round comment holds the `Reviewed head:` record (Code-review
rounds) for `--head`.

Phase 5, every Acceptance rerun before a code pass lands, and the tested-locally
Checklist item skip the gate row. Right after the code pass lands, on the
reviewed head and before the landing push, run it with `--list` in place of
`--results "$D/dispositions-<n>-results.txt"`. The helper runs no row. A failed
Git call or any byte on its stderr refuses. It prints the `closes:` line, each
mapped row with its command, and a results header. Run each row with the Bash
tool, as phase 5 runs Acceptance. Write a regular file of at most 65,536 bytes:
that header, then one line `<row> <exit status>` per row, the status a canonical
unpadded decimal from 0 to 255. Run the gate row. Record its result in
Verification Results before you build the Checklist. Exit 0 means every ID is
fixed or rejected as planned. An open ID blocks the landing, whatever the code
pass says. A reopened rejection needs a fix and a new code round.

On both merge paths, also without a push, run the filing check of Follow-up
issues, then rerun the gate row with `--results` and the recorded row statuses
for the current head, export blob, and code round, right before the merge
question and again right before the merge. A passing `--results` does not prove
the filing check. Never reuse a stored result. A refusal blocks the merge;
report it. Without recorded row statuses, run the gate as this section says
first.

After the `Closes #<n>` line of the landing description, a gated
plan adds one `Closes <identity>` line per identity of the `closes:` line. For a
gated plan, right before any merge of the landing pull request, also without the
question, run the linked-issue read; an ungated landing skips it:

`gh api graphql --hostname <verified host> -f query='query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){isMergeQueueEnabled closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}' -f owner=<owner> -f name=<repo> -F pr=<pr>`

Merge only when the read succeeds, `isMergeQueueEnabled` is `false`,
`totalCount` is a number below 100 equal to the node count, and the nodes are
exactly the plan and the `closes:` identities (lowercase `owner/repo` and issue
number). Otherwise leave the pull request open and report it; for other nodes,
correct the description or the linked issues and read again.

### Pull requests

Open the landing pull request, which completes the plan, from the linked branch
after the code pass lands (Code pass). Commit and push only reviewed bytes. Its
description holds the summary, the `## Checklist` section, then
`Closes #<issue>` on its own line, which `archive` needs as proof. Each line
follows the description line grammar of `run-summary.md`. A plan has no partial
pull request: put each part that lands on its own into a child plan.

#### Checklist

Write only top-level task items, `- [ ] <text>` or `- [x] <text>`, in
this order:

1. The items, as written, of a usable pull-request template. Find it with
   `docks-kit agent-docs pr-template detect`, take items only from an entry
   that it reports as usable, and copy them yourself. With several templates,
   use the one for the change and name it in the merge question. Name there
   each `unusable` entry and any detection error, which is not a missing
   template.
2. "`<command>` passes" for each Acceptance row that a repository instruction
   requires.
3. "Tested locally end to end (<ids>)", `<ids>` the ID of each Acceptance row
   that runs a driven surface end to end (Steps, acceptance, and effects). Leave
   it out when no row does.
4. "Code review passed".

Without a usable template, item 1 is "`<check command>` passes", with the check
command of the root instruction file, and "Code review passed". When that file
names none, the first item reads "Checks pass" and stays unticked with the
reason `no check command in the repository instructions`. Skip an item of 2 to 4
that a template or default item already covers.

A template item about local or end-to-end testing is the tested-locally item and
covers item 3. Keep its text and add ` (<ids>)`: the rows of item 3, or, when no
row runs a driven surface, each Acceptance row that proves its text. Add this
suffix to no other item. When no row qualifies, add none, and keep the item
unticked with the reason `the change touches no driven surface`.

Tick an item (`- [x]`) only on evidence for the reviewed head that you push:

- a command item: Verification Results record its pass on that head;
- the tested-locally item: Verification Results record a pass on that head of
  each named row, through a project `verify` skill flow when one covers the
  row, otherwise directly. A template item that names the `verify` skill needs
  every named row run through it;
- the code-review item: `show <n>` reports `code=pass`, the passing round
  reviewed that head, and its trusted pass response holds the `Landing:` line
  for that head, with a resolved filing for `Landing: Code pass item 4`
  (Follow-up issues). A pass that did not land ticks nothing;
- a template item: a Verification Results entry or the landed code pass for
  that head proves its text.

Otherwise end the unticked line with ` - <reason>`:
`<ids> did not pass on <short-sha>` for tested-locally rows without a pass,
`<ids> ran without the verify skill` for a template item that names that skill,
`not checked by the plan` for a template item without proof, and
`not checked on <short-sha>` for evidence of an older head only.

After each push to the linked branch of an open pull request, also by Work
preservation, rebuild every tick from the evidence for the new head. Update the
body right after the push, before any wait for checks, with
`gh pr edit <pr> --repo <owner/repo> --body-file <file>`.

### Checks and merge

Run each `gh api` command of this section with `--hostname <verified host>`,
the host of the verified pull request URL. The commands below leave it out.

Wait up to five minutes for checks to appear, then for every check to finish,
with finite async jobs that poll the current candidate:

- The test merge commit is `.merge_commit_sha` of
  `gh api repos/<owner>/<repo>/pulls/<pr>`. Its `.parents[].sha`
  (`gh api repos/<owner>/<repo>/commits/<sha>`) must be the base tip of the
  `Reviewed head:` line, then the reviewed head. Another second parent: the
  poll is pending. Another first parent: the base moved. Update the branch
  from the default branch, review it in a fresh round on the new base tip, also
  when the head stays the same, and check it again.
- For that commit and the reviewed head, read every page of
  `gh api --paginate repos/<owner>/<repo>/commits/<sha>/check-runs`, whose run
  count must equal `total_count`, and
  `gh api repos/<owner>/<repo>/commits/<sha>/status`, where `total_count` 0
  means no status. Otherwise use only its top-level `state`, never the
  `statuses` rows.
- Each check-run read of this section also reads
  `gh api "repos/<owner>/<repo>/commits/<sha>/check-suites?per_page=1"`. A
  `total_count` of 1,000 or more, or none, is a query failure.

Classify both commits together; the first match wins:

1. failed: a run concluded `failure`, `cancelled`, `timed_out`, or
   `action_required`, or a `state` is `failure` or `error`.
2. pending: a run is not completed or concluded `stale`, or a `state` is
   `pending`.
3. unverified: a completed run has a null or unlisted conclusion.
4. done: a result exists, every run concluded `success`, `neutral`, or
   `skipped`, and every `state` is `success`.
5. `none`: no result.

A null SHA, a short page set, or a failed read is a query failure and proves
nothing. Sleep between polls, and print one line per poll at once. The poll
shows progress only, never merge evidence. Keep the latest classified result
across jobs as the last known state; a query failure or timeout does not
replace it.

One clock runs from the start of the wait for both the five-minute and the
60-minute cutoff, and nothing resets it. Give each job an explicit
whole-second `timeout` that ends before the active cutoff after omp's clamps:
the lower of 3600 and a positive `tools.maxTimeout`, then at least 1. With
less than one second left, start no job. A job that omp ends at its deadline
is a tool timeout, not a progress result.

At the 60-minute cutoff, when the last known state is pending, unverified, or
`none` without the fallback, or no poll was classified, report it, or
`unavailable`. When it is done but the fresh check read below gives no done
until the cutoff, report `fresh check read: <its result or unavailable>` apart
from it. In both cases, ask no merge question, and leave the pull request open.
Every landing path honors this stop before any later gate. Only when no poll was
classified can the repository's own landing procedure complete the wait first,
by establishing the coverage and the result of every applicable check and commit
status, all finished with no failure. A partial read, such as the check runs of
the head alone, is no evidence. A check that stays unverified keeps the stop.
Every merge gate stays.

A `none` state at the five-minute cutoff moves the wait to the 60-minute
cutoff, and polling goes on. Only a run without a yolo or ultra-yolo grant can
take the fallback, and only when a separate proof, each read successful and
empty, shows no configured check source:

- `git ls-tree -r --name-only <ref>` shows no file under `.github/workflows`
  for the default branch and for the reviewed head.
- Each rule of `gh api repos/<owner>/<repo>/rules/branches/<default> --paginate`
  has one of these `type` values: `creation`, `update`, `deletion`,
  `non_fast_forward`, `required_linear_history`, `required_signatures`,
  `pull_request`, `commit_message_pattern`, `commit_author_email_pattern`,
  `committer_email_pattern`, `branch_name_pattern`, `tag_name_pattern`,
  `file_path_restriction`, `max_file_path_length`,
  `file_extension_restriction`, or `max_file_size`.
- `.protection.required_status_checks` of
  `gh api repos/<owner>/<repo>/branches/<default>` holds no context and no
  check.
- A fresh read right before the merge question, never a poll, gives
  `total_count` 0 from `gh api repos/<owner>/<repo>/commits/<sha>/status` and
  from `gh api repos/<owner>/<repo>/commits/<sha>/check-runs`, with its
  check-suite count, for the current test merge commit, the reviewed head, and
  the default-branch tip.

On the fallback, the green local gate is the check result. The merge question
says so, states
`no CI result exists; a check source that has not reported yet is not ruled out`,
and names the base tip of the `Reviewed head:` line, which a new read must
still show as the default-branch tip.

A failed or cancelled check blocks the merge question until its fix passes
code review. The one exception is an infrastructure re-run: the landing
rules of the repository allow a re-run of failed jobs, the head and base still
match the review, and every failed job got no runner or lost its runner, with
no failed step of the candidate. An aggregate check that checks out no code
and decides from its failed dependencies does not count. Re-run those jobs on
the same run, with no fix, review, push, or Checklist rebuild. Record the run,
its attempt before the request, and each failed job with its conclusion,
runner, and started steps. Within the same cutoff, wait for a completed higher
attempt, and record its number and result; an earlier result decides nothing.
Without it at the cutoff, report the last known state of the re-run, or
`unavailable`, ask no merge question, and leave the pull request open. Act on
the result of the higher attempt as this section says. Each re-run counts as a
fix attempt.

When the same check still fails after the third fix attempt on one plan, stop
fixing it: that is a stall. In a yolo run, follow Round ceiling; in an
ultra-yolo run, Stalls (`skill://ultra-yolo/references/runs.md`). Otherwise,
under a grant, apply the Stall rule first.
Without a grant, or when the Stall rule asks, ask with the options
`Continue fixing` (three more fix attempts) and `Leave plan blocked`. On
`Leave plan blocked`, or without an answer, run Work preservation, set the
status to `blocked` with the check name as the reason, run Teardown's exit
without a merge, and report.

Before the merge question, run the landing self-check: read the pushed body
with `gh pr view <pr> --repo <owner/repo> --json body --jq .body`, untick each
ticked item without evidence for the pushed head (Checklist), add its reason,
and update the body with
`gh pr edit <pr> --repo <owner/repo> --body-file <file>`. The merge question
states `<k> of <n> checklist items ticked` and lists each unticked item with
its reason; under a grant in force, also `<d> delegated decisions`, with a
pointer to Delegated decisions in the run summary. An unticked item does not
block the question.

Ask afresh with two options: `Merge now` and `Leave pull request open`.
`Merge now` states the teardown that it confirms: the processes and stacks to
stop, the worktree to remove, `git branch -d <branch>`, the review refs
`refs/docks-review/plan-<n>-*` of the plan (and of its parent when the parent
archives after it), and each remote non-production resource to clean up.
Without `Merge now`, leave the issue and the pull request open, and run
Teardown's exit without a merge.

The tested base is the first parent of the test merge commit whose poll gave
`done` or that the repository's own landing procedure verified, or, on the
fallback, the base tip of the `Reviewed head:` line. It must equal the base
tip of the `Reviewed head:` line of the code round that reviewed that head,
with the reviewed head as the second parent; otherwise handle it as a moved
base. Name the tested base in the merge question.

Right before you ask, and again right before the merge, run the landing currency
check of Phases and review comments; when it fails, merge nothing. Then read the
default branch again as the Branch check does, and
`gh pr view <url> --json headRefOid,baseRefName,baseRefOid` must show the
reviewed head, the default branch, and the tested base. When the default branch,
the base, or its commit changed, do not merge: leave the issue and the pull
request open, report the change, and run Teardown's exit without a merge.

Right before you ask, also make the fresh check read, apart from the poll: the
check runs, with their check-suite count, and the combined status of the
reviewed head and of the test merge commit that gave the tested base,
classified as the poll does. It must give done; a poll that gave done is never
this evidence. On failed, do not ask; take the path of a failed poll. On
any other result or a failed read, do not ask: poll again, or stop at the
cutoff. A verification by the repository's own landing procedure and the
no-CI proof stay as they are.

Merge with
`gh pr merge <pr> --repo <owner/repo> --match-head-commit <reviewed-head-sha>`
and the merge-method flag that the repository allows. Known limit: it binds the
head only and does not see a base move after the last read. A prior plan
approval never authorizes a merge. An ultra-yolo run merges without this
question only as Merge without the question
(`skill://ultra-yolo/references/runs.md`) says.

### Steps after the landing merge

A step that must run after the merge stays `planned` until
the landing pull request merges, not until GitHub closes the plan. After the
merge, ask in session, then run the step. With `step`, mark it `done` when it
ran, or `skipped` when the user declines it.

### Archive

After the landing merge, when every step is terminal, run
`archive <n> --pr <pr>` with the landing pull request. Archive refuses unless
the plan is `ongoing` or `finished`, every child is terminal, the latest trusted
code review is a pass, and the pull request merged into the default branch by
its own merge, with a closing keyword for this issue in its description. When
the keyword is missing, ask the repository owner before you edit the merged pull
request. On approval, add `Closes #<n>` and run archive again; otherwise stop
and report.

`archive --pr` also reads the landing files of `land-check` and `land-confirm`;
on its refusal for them, follow Teardown
(`skill://ultra-yolo/references/runs.md`).

Archive closes a plan that GitHub left open as completed. Do not close the
plan by hand. When archive fails after it closed the plan, run the same command
again. This rule replaces step 3 of the retry steps in Normalization, advice,
and refusals.

A child is terminal when it is `finished`, `retired`, or `duplicate`. Archive
a parent with `archive <n>`, without `--pr`, when every child is terminal, at
least one child is finished, every parent step is terminal, and a `done` row
owns each Goal outcome (Record and mode). When no child finished, retire the
parent.

Archive posts the record `Archived as parent: children #<a>, #<b>` or
`Archived with landing pull request #<p>` as the acting owner.

When `show` advises `run archive <n> again to reopen it safely`, run
that retry. Follow the recovery of a reopen refusal in order. When a
concurrent write leaves two phase labels, run `status`.

### Teardown

From the first step, track each resource that the plan creates: worktrees, local
branches, servers, watchers, test runners, compose stacks, and remote resources
made through SSH or a provider CLI. Stop a process or stack when the step or
check that needed it ends. Never stop or remove a resource that the plan did not
create.

Run each compose command from the directory that started the stack, with the
same `-p` and `-f` options, also on `docker compose ps`. Before
`docker compose down`, record the volume names, anonymous volumes included:

```sh
docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' $(docker compose ps -a -q)
```

Never add `--volumes`. List the recorded volumes under Kept resources.

#### After archive

Run these steps in order after `archive <n> --pr <pr>` succeeds. After a
parent's `archive <n>` succeeds, run only step 7 for the parent, then step 8.

1. Stop each process and compose stack of the plan that still runs.
2. Clean up each remote non-production resource that the merge question named.
   Follow Production resources for every other remote resource.
3. Run the next commands from the main worktree.
4. If the plan made a worktree, run `git worktree remove -- <worktree>`, then
   `git worktree prune`. When git refuses, keep the worktree and list it with
   the reason from git.
5. If the plan used the user's checkout and `git status --porcelain` prints
   nothing, run `git switch <default>` and
   `git pull --ff-only origin <default>`.
6. Run `git branch -d <branch>`. When git refuses, as after a squash or rebase
   merge, keep the branch and list it. Never run `git branch -D`.
7. Run once: for each ref that
   `git for-each-ref --format='%(refname)' 'refs/docks-review/plan-<n>-*'`
   prints, run `git update-ref -d <ref>`.
8. Report Kept resources.

Never add `--force` in these steps.

#### Exit without a merge

When the plan stops without the landing merge (`Leave pull request open`, a
blocked plan, a stalled yolo run, or no answer), stop each local process and
compose stack of the plan. Keep the worktree, the branch, the review refs
`refs/docks-review/plan-<n>-*`, and every remote resource. A parent that is
not archived also keeps its review refs. List them under Kept resources with
the reason.

#### Production resources

Teardown removes local workstation resources without a question. A remote
resource reached through SSH or a provider CLI, such as `wrangler`, `kubectl`,
or a remote Docker host, is production unless its target is non-production. A
command that names no non-production target, such as `wrangler delete` without
`--env`, acts on production. Teardown never stops, removes, undeploys, or
deletes a production resource on its own. A production cleanup needs an
in-session `ask` immediately before it.
When `ask` is unavailable, do not run the cleanup, and list the resource under
Kept resources as `production`.

#### Kept resources

List each resource that teardown keeps, with its reason, or write `none`. Name
a worktree by its branch and directory name, a volume by its name, and a remote
resource by its provider and name, with no absolute machine path. The review
scratch of the main checkout stays.
