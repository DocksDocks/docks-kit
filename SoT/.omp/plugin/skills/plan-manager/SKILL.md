---
name: plan-manager
description: "Use when a goal may need the six-phase plan flow: decide, draft, research, plan review, implement, code review; an issue-backed canonical plan; or lifecycle handling. Not for workspace setup (use plan-workspace), plan criticism (use plan-reviewer), or code-review agent work."
user-invocable: true
metadata:
  pattern: tool-wrapper
  updated: "2026-12-04"
  content_hash: "277d72852923bc880b517d5a52e99e3c184dfd7419c5bb335b1e982e537db377"
---

# Plan Manager

Own the user goal through six phases. Read
[`references/plan-contract.md`](references/plan-contract.md) before phase 1.
The contract owns the path criteria, record shapes, commands, normalization,
ownership, the review loop, review trust, and landing safeguards. This skill
owns the phase order and what each phase must finish. Do not copy contract rules here.

<constraint>
Before phase 1, read the Safety rules of
[`references/practices.md`](references/practices.md), which owns the named
practices. Apply them to every issue, comment, commit, and pull request write.
</constraint>

<constraint>
Main context owns mode selection, questions, edits, implementation, review
publication, and lifecycle changes. Reviewers stay read-only. Use
`plan-workspace` for repository setup and `plan-reviewer` for plan review.
Deliver the durable solution that the contract defines.
</constraint>

<constraint>
Ask in-session immediately before running a non-local Effect step. Persisted
intent is not permission. If confirmation is unavailable, block the step and
plan with a reason. The settled mode covers routine issue publication and
linked-branch landing work. Every merge needs a fresh `Merge now` answer,
except the merge that the contract's Ultra-yolo runs section allows. A
production cleanup in the contract's Teardown needs its own in-session question.
A grant in the contract's Delegated decisions answers none of these questions.
In a yolo run, the contract's Yolo runs section replaces every question in this
skill except the merge and production cleanup questions. In an ultra-yolo run,
its Ultra-yolo runs section also replaces the merge question while every gate
of that section holds.
</constraint>

## Resolve the helper

The helper is the `docks-kit plan` command of the kit CLI. Run it as
`docks-kit plan <command>` from the target repository root. It needs docks-kit
0.26.0 or later; `docks-kit update` installs it. Only phase 6 (code review)
needs docks-kit 0.33.10 or later, as phase 6 says. Never copy a helper into the
project or recreate it when the command is unavailable.
Use the contract's command and refusal lists for arguments and recovery.

## Six phases

### 1. Decide

Apply the path criteria in the contract (Record and mode). If the request does
not settle the path and the Mode, ask with these options: `Plan and implement now`,
`Plan only, stop at planned`, `Implement directly`. Do not ask only for
permission to begin.

If `ask` is unavailable, implement directly only when the request meets the
direct-implementation criteria, and report that assumption. Otherwise create no
plan issue and report the missing decision.

Done when: the path is direct implementation, or a plan with a settled Mode.

### 2. Draft

Complete the preflight in
[`references/github-issue-publication.md`](references/github-issue-publication.md).
Create the issue with `new` and the settled mode. Report its number. Draft the
outcome, research hypothesis, provisional steps, scope, and acceptance proof. Keep
the plan drafting while those claims remain provisional. When the work needs more
than one landing pull request, draft a parent plan with no linked branch, and
create one child per pull request with `new --parent <n>`, as the contract's
Record and mode says. The parent runs phases 3 and 4 only. Each child runs these
six phases as its own plan, and starts only after the parent passes plan review.

Done when: `show <n>` prints the header strip with status `drafting`, and for a
parent, one `child #<c>` line per child.

### 3. Research

Export the issue and edit the exported file. Follow the practices Research order,
Decisions and corrections, and Engineering standards. Bind research findings to
repository paths and symbols or official URLs. Name the durable fix and the
temporary approach it replaces. Make the Files cells cover the intended scope.

Fill acceptance with runnable proof, then use `edit` to publish the export.
Read all advice and resolve any decision it exposes. A defaulted plan-only
mode never authorizes implementation. Use a fresh export for each later body
edit, and keep its provenance sidecar intact.

Done when: `status <n> planned` succeeds and no advice needs a decision.

### 4. Plan review

Run the contract's review loop with `plan-reviewer`. For each round, export fresh
input and dispatch `plan-reviewer` with the issue number, export path, and round
number. A re-review round after a repair may use the plan `delta` mode, as the
contract's review loop allows. If no wrapper exists, dispatch a fresh read-only
reviewer with the `plan-reviewer` skill. Each reviewer dispatch of a round or a
re-review round follows the practices Delegated work; item 1 uses the session
checkout until the plan worktree exists. Route a user-only decision through Open
questions and `ask`, unless a grant answers it (the contract's Delegated
decisions; its Grant check reads the `grant:` line of `show <n>`).
Never implement a repaired plan that has not passed review.

A plan-only run stops after the pass, at planned. Report the issue and verdict.
Do not create a branch or implement without a new instruction.

Done when: `show <n>` reports `plan=pass`.

### 5. Implement

Confirm the plan target as the contract's Plan target says, then move the plan
to ongoing. Set up the linked branch with the contract's Linked branch steps
before you change code. Set each step in-flight, implement or delegate it, run
its proof, then mark it done. Honor the Effect confirmation gate; before any
block after implementation changed files, run the contract's
Work preservation. Follow the practices Engineering standards, Red baseline, Commits,
Checks that fail outside the goal, and Delegated work. Before you mark
acceptance, run each Acceptance row that runs a driven surface end to end.
Run it through a flow of the project `verify` skill
(`.agents/skills/verify/SKILL.md`) when a flow covers that row, and directly
otherwise, as the practices Research order says. Run all acceptance commands and
record real results in Verification Results through the export/edit flow.
Review plan edits after the pass as the contract's Phases and review comments
says. Once work starts, put new work into a child plan, and act on split
advice, as the contract's Status, ownership, and frozen state says.

Every commit that you make, also each candidate and repair commit, carries a
`Verified:` trailer. The `commit-discipline` skill owns the trailer format. List
the commands that ran on the committed bytes, as `Verified: <command>[; <command>]`.
When no command ran on them, write `Verified: none - <reason>`.

Done when: every step that can run before the merge is done or skipped, and
Verification Results hold real acceptance results.

### 6. Code review

Run the contract's review loop with `code-reviewer`. The contract's Code-review
rounds section picks the mode of each round and names its inputs. Before round
1, run the practices Self-review in code review: it commits its fixes and
posts the `Self-review` comment before you build the round 1 diffs. Before each
round, commit the candidate on the linked branch, as that section says. Then
read the reviewed head and the base tip once, and build the full diff from
those commits in the review scratch directory. It holds every committed change
from the merge base with the default branch to the reviewed head, and no
working-tree change. Build it for every round, because the delta rule compares
the delta diff with it.

One rule keeps every round input fail-closed: git builds each patch, path list,
base-instructions copy, and source snapshot in an isolated review repository,
so no setting of the checkout, of the user, or of the system can change what
the reviewer sees. The first block checks that git is 2.45 or later before any
other git command. Then, in the checkout (its git directory), it finds and makes
the review scratch directory; from there it checks that the docks-kit on `PATH`
has `plan source-snapshot` and `plan quote-path` (docks-kit 0.33.10 or later;
phase 6 needs them). In the checkout (its refs and remote) it then fetches and
resolves the reviewed head and the base tip as full object IDs, with replacement
objects off. The second block reads the checkout's object format and object
folder to set up the isolated repository. From then on, the merge
base, the ancestry check, and every git and `docks-kit plan` read that builds a
review artifact run in the isolated repository, from those object IDs, so no
`info/grafts` file, shallow file, commit-graph file, or replace ref of the
checkout can change the commit graph. Only the final head check before the
dispatch runs in the checkout again. The second block makes a new bare
repository in the review scratch directory, with the object format of the
checkout, whose `objects/info/alternates` names the object folder of the checkout
(`git rev-parse --git-path objects`). That repository reads the same objects,
and it has no refs other than its detached `HEAD` at `$head`, no hooks,
`info/attributes`, working tree, or settings beyond those of `git init` and
`core.commitGraph=false`. Its function `in_review_repo` runs a command in a
private empty folder, with absolute paths, and with an empty environment
(`env -i`) that holds only `PATH` and these variables; the git 2.53
documentation (git(1), git-config(1), gitattributes(5)) describes each one,
and git's release notes name the release that added it:

| Variable | Effect | Added in |
|---|---|---|
| `GIT_DIR=<the isolated repository>` | git reads no config, attribute file, graft, replace ref, or working-tree file of the checkout | always |
| `GIT_CONFIG_NOSYSTEM=1` | no system config | 1.5.5 |
| `GIT_CONFIG_GLOBAL=/dev/null` | no user config | 2.32.0 |
| `XDG_CONFIG_HOME=<an empty private folder>` | no `git/config` or `git/attributes` in the user's XDG folder | 1.7.12 |
| `GIT_ATTR_NOSYSTEM=1` | no system attributes file | 1.7.4 |
| `GIT_ATTR_SOURCE=$head` | the `.gitattributes` files come from the reviewed head only | 2.41.0 |
| `GIT_LITERAL_PATHSPECS=1` | each path argument is the literal path, so a committed name such as `:(exclude)x` is no pathspec magic | 1.8.2 |
| `GIT_NO_REPLACE_OBJECTS=1` | no replacement objects | 1.6.6 |
| `GIT_NO_LAZY_FETCH=1` | a missing object is an error, not a fetch | 2.45.0 |

`env -i` also drops `HOME` and every other git variable of the caller, such as
`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_GRAFT_FILE`, and
`GIT_EXTERNAL_DIFF`. So no diff driver, `binary` setting, `attr.tree`,
attribute file, or working-tree `.gitattributes` of the checkout applies; the
committed `.gitattributes` files of the reviewed head do apply, because they
are part of the reviewed head. Every `docks-kit plan` helper that builds a
review artifact (`base-blob`, `source-snapshot`, `quote-path`) also runs
through `in_review_repo`. Bun reads the `.env` files of the folder that it
starts in, so the private empty folder keeps a `.env` file of the checkout
away from the helpers and from the git commands that they run. A partial clone
needs no refusal of its own: the isolated repository has no promisor remote
and lazy fetches are off, so a missing object stops the round with a git
error. Every patch also runs `git diff --binary --no-ext-diff --no-textconv
--no-relative --no-color --ignore-submodules=none --submodule=short`, and
every path list runs `git diff --name-only --no-renames -z --no-relative
--ignore-submodules=none`, so a moved gitlink shows as
`Subproject commit <full id>` lines. Run the blocks below in one shell, in
order; the third builds the full diff. Each block exits with a non-zero status
when a step of it fails; then stop and build no further input:

```bash
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
version=$(git --version) || version=
case ${version#git version } in
  [3-9].* | [1-9][0-9].* | 2.4[5-9].* | 2.[5-9][0-9].* | 2.[1-9][0-9][0-9].*) ;;
  *)
    echo "code review: the isolated review repository needs git 2.45 or later; this git reports ${version:-no version}" >&2
    false ;;
esac &&
  scratch=$(git rev-parse --path-format=absolute --git-path docks-review) &&
  mkdir -p "$scratch" && chmod 700 "$scratch" &&
  { (cd "$scratch" &&
      probe=$(docks-kit plan quote-path probe) && test "$probe" = probe &&
      { usage=$(docks-kit plan source-snapshot 2>&1); test "$?" = 2; } &&
      case $usage in *'usage: docks-kit plan source-snapshot <commit> <folder>'*) ;; *) false ;; esac) ||
    { echo "code review: this docks-kit has no plan source-snapshot or quote-path; install docks-kit 0.33.10 or later" >&2; false; }; } &&
  { git fetch origin <default> &&
      head=$(git rev-parse HEAD) &&
      tip=$(git rev-parse origin/<default>) &&
      prev="<full object ID of the previous reviewed head, or empty in round 1>" ||
    { echo "code review: the fetch or a read of the checkout failed" >&2; false; }; }
```

```bash
in_review_repo() (
  cd "$review_empty" &&
    exec env -i PATH="$PATH" GIT_DIR="$review_repo" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
      XDG_CONFIG_HOME="$review_empty" GIT_ATTR_NOSYSTEM=1 GIT_ATTR_SOURCE="$head" \
      GIT_LITERAL_PATHSPECS=1 GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 "$@"
)
if ! format=$(git rev-parse --show-object-format) ||
  ! objects=$(git rev-parse --path-format=absolute --git-path objects) ||
  ! review_repo=$(mktemp -d "$scratch/code-review-<n>-round-<k>-repo.XXXXXX") ||
  ! review_empty=$(mktemp -d "$scratch/code-review-<n>-round-<k>-empty.XXXXXX") ||
  ! in_review_repo git init --bare -q --object-format="$format" --template="$review_empty" ||
  ! printf '%s\n' "$objects" > "$review_repo/objects/info/alternates" ||
  ! in_review_repo git config core.commitGraph false ||
  ! in_review_repo git update-ref --no-deref HEAD "$head" ||
  ! base=$(in_review_repo git merge-base "$tip" HEAD); then
  echo "code review: the isolated review repository cannot be set up" >&2
  false
elif ! in_review_repo git merge-base --is-ancestor "$tip" HEAD; then
  echo "code review: the reviewed head does not hold the base tip; update the branch from the default branch" >&2
  false
fi
```

```bash
review_diff="$scratch/code-review-<n>-round-<k>.diff"
in_review_repo git diff --binary --no-ext-diff --no-textconv --no-relative --no-color \
  --ignore-submodules=none --submodule=short "$base" "$head" > "$review_diff" || { echo "code review: the full diff failed" >&2; false; }
```

The inputs hold only when `git rev-parse HEAD` in the checkout still prints
`$head` and `in_review_repo git merge-base --is-ancestor "$tip" HEAD` succeeds; otherwise update the branch
from the default branch, commit, and build them again. Write `$tip` as the base
tip and `$head` as the reviewed head of the round's `Reviewed head:` line. Right
before the dispatch, read
`gh api --hostname <verified host> repos/<owner>/<repo>/commits/<default> --jq .sha`,
with the host of the plan target; when it differs from `$tip`, fetch and build
the inputs again. Every later diff and path list of the round reads `$base`,
`$head`, and `$prev` only, in the isolated repository, never the working
tree. `$prev` is the object ID of the previous round's `Reviewed head:` line.

The reviewer has no shell, so give it the files of the reviewed head as a
source snapshot in a new folder of the review scratch directory. The
`docks-kit plan source-snapshot` command runs in the isolated repository. Run
on its own, it also refuses a git older than 2.45 and a partial clone, so it
never fetches an object; this promise holds for `source-snapshot` and the
isolated round reads, not for `base-blob` run on its own. It reads the raw git
objects of `$head` with one `git ls-tree` and one `git cat-file --batch` stream
(one more stream for each further 64 MiB of blobs, and a stream of its own for
a larger blob), and writes no git state. No attribute, filter, smudge,
replacement object, or lazy fetch applies, so each file under `$src/tree`
holds the committed blob, byte for byte. A blob that one read of a child
process cannot return (256 MiB, less its header line) stops the command with
a message that names its path and size. The command creates `$src` itself and
refuses an existing path, so a failed call publishes no new `MANIFEST`, leaves
an existing destination as it was, and removes nothing that existed before. It refuses a tree path with an
empty, `.`, or `..` part, or one that resolves outside the snapshot, before it
writes. It creates each folder once. A symbolic link becomes a regular file
that holds only the text of its target, so a read never leaves the snapshot. A
gitlink (a submodule commit) gets no file. Every file is read-only, and none is
executable. After the writes, the written tree must hold exactly the folders
and files of the commit, by their stored names, so a volume that folds case or
normalizes names fails the snapshot. The last write is the folder's
`MANIFEST`: one line per tree entry, `<mode> <kind> <path>`, with the git mode
(`100644`, `100755`, `120000`, or `160000`) and the kind `file`, `link`, or
`gitlink`. When a check, a read, or a write fails, the command publishes no
new `MANIFEST`, prints an error, and exits with a non-zero status; then do not
dispatch the round:

```bash
src=$(mktemp -d "$scratch/code-review-<n>-round-<k>-source.XXXXXX")/snapshot &&
  in_review_repo docks-kit plan source-snapshot "$head" "$src" ||
  { echo "source snapshot: a check, a read, or a write failed; ${src:-the folder} has no MANIFEST" >&2; false; }
```

Name `$src/tree` and its `MANIFEST` in every dispatch as the source folder:
the reviewer reads each source file of the reviewed head there, with its read
tools, and never in the worktree. A `link` path holds the target text of the
link, a `gitlink` path has no file, and mode `100755` marks a file that git
runs as a program. The base-instructions folder below stays a separate folder.
In each dispatch, give the reviewer the rule for a path in either `MANIFEST`: a
path without double quotes is the path itself; a path in double quotes is
quoted as `git ls-tree` prints it, so `\"`, `\\`, `\a`, `\b`, `\t`, `\n`, `\v`,
`\f`, and `\r` stand for those characters and `\` with three octal digits
stands for one byte.

Build the base-instructions folder for every round too. It holds the
merge-base copy of each `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` at the
root and in each parent folder of a changed path. The changed paths are the
paths of the full diff and, in a later round, also the paths of the delta diff.
A file that the branch added and a repair then deleted is in the delta diff
only. The `docks-kit plan base-blob` command, run in the isolated repository,
reads each file. A symlink,
also a folder link on the path, gives the text of its target in the merge-base
tree, under the path of the link. A path is absent when it is missing or names a
folder, or when a link on it has a target outside the tree or more than 40
links away. The folder's `MANIFEST` lists each checked path as `copied <path>`
or `absent <path>`, with the path quoted as the source `MANIFEST` quotes it, so
each path is one line: a path with a byte that git quotes (a byte outside
printable ASCII, `"`, or `\`) goes through `docks-kit plan quote-path`, and
any other path is written as it is. When git or a command fails, the block
writes no
`MANIFEST`, prints an error, and exits with a non-zero status. Then do not
dispatch the round; a failed read is not an absent file. Each run of the block
makes a new folder with `mktemp -d` and removes nothing. A failed run leaves a
folder without `MANIFEST`, which Teardown's worktree removal clears, so name
the `$inst` of the run that wrote `MANIFEST` in the dispatch:

```bash
inst=$(mktemp -d "$scratch/code-review-<n>-round-<k>-base-instructions.XXXXXX") && (
  set -o pipefail
  export LC_ALL=C
  changed_paths() {
    in_review_repo git diff --name-only --no-renames -z --no-relative --ignore-submodules=none "$@"
  }
  manifest_path() {
    case $1 in
      *[!\ -~]* | *\"* | *\\*) in_review_repo docks-kit plan quote-path "$1" ;;
      *) printf '%s\n' "$1" ;;
    esac
  }
  { changed_paths "$base" "$head" && { [ -z "$prev" ] || changed_paths "$prev" "$head"; }; } |
  while IFS= read -r -d '' path; do
    dir=$path
    while [ "$dir" != . ]; do
      case $dir in */*) dir=${dir%/*} ;; *) dir=. ;; esac
      for name in AGENTS.md CLAUDE.md REVIEW.md; do
        if [ "$dir" = . ]; then printf '%s\0' "$name"; else printf '%s\0' "$dir/$name"; fi
      done
    done
  done | sort -zu |
  while IFS= read -r -d '' file; do
    oid=$(in_review_repo docks-kit plan base-blob "$base" "$file")
    case $? in
      0) copy="$inst/$file"
        mkdir -p "${copy%/*}" && in_review_repo git cat-file blob "$oid" > "$copy" &&
          quoted=$(manifest_path "$file") || exit 1
        printf 'copied %s\n' "$quoted" ;;
      1) quoted=$(manifest_path "$file") || exit 1
        printf 'absent %s\n' "$quoted" ;;
      *) exit 1 ;;
    esac
  done > "$inst/MANIFEST.part"
) && mv "$inst/MANIFEST.part" "$inst/MANIFEST" ||
  { echo "base instructions: a read failed; ${inst:-the folder} has no MANIFEST" >&2; false; }
```

Name the folder in every dispatch, because the reviewer reads instruction files
only from it. A `panel` round also needs one focus diff per lens. Write each
path of `<paths>` as its own quoted argument; `GIT_LITERAL_PATHSPECS=1` makes
git read it as the literal path. A `delta` round gives its reviewer the delta
diff instead of the full diff. Define `review_patch` once, then run the block of
each patch that the round needs, each on its own: each block checks its own
write, and a failed block stops the round before the dispatch:

```bash
review_patch() {
  in_review_repo git diff --binary --no-ext-diff --no-textconv --no-relative --no-color \
    --ignore-submodules=none --submodule=short "$@"
}
```

```bash
review_patch "$base" "$head" -- <paths> > "$scratch/code-review-<n>-round-<k>-<lens>.diff" || { echo "code review: the <lens> focus diff failed" >&2; false; }
```

```bash
review_patch "$prev" "$head" > "$scratch/code-review-<n>-round-<k>-delta.diff" || { echo "code review: the delta diff failed" >&2; false; }
```

Dispatch the three lens reviewers of a `panel` round in one message, so they
run at the same time. In each dispatch message, name each changed path that is
outside the Steps Files cells. Post one comment per round: the blocks of the
round, the `Reviewed head:` line of the contract's Code-review rounds, then the
manager response to the previous round, as the contract's
review loop says. Write the reviewer's repair record and rejection files from
that response. Record the models of each round in the `Models` list of its
manager response, from the runtime records that the contract names. While any
round runs, do the practices Work during a round. Follow the practices
Delegated work for each dispatch of a round and of its repairs.

After each code pass, apply the contract's Code pass: it decides whether the
pass lands. A pass that lands changes no reviewed byte, and its pass response
follows it as its own comment, as the contract's review loop says. Before the
next round, fix or reject every finding of the round, as the contract's
Repairs says. When a finding returns after a repair, redesign the fix yourself
and ask the user only in the cases that item 5 of the contract's review loop
names.

Make each repair complete, as the contract's Repairs says, before you commit
it. When a repair adds a branch, a list split, a parser rule, or a refusal, add
a test that fails when that branch is removed. When a repair changes a parser
or a matcher, list its input forms, such as delimiters, white space, quotes,
`--`, aliases, and nested fields, and test each form before the commit. Prefer
a property test with generated inputs for those forms, for example with
fast-check, Hypothesis, or proptest. Test round-trip and idempotency first. In
recorded plans, more than half of the later code findings were faults in the
repair of an earlier finding.

When a code reviewer returns `blocked` because it left hunks unread, dispatch it
again as the contract's Code-review rounds says. Resolve unreadable input before
you request a verdict. If you block after implementation, run the contract's
Work preservation before you record the blocker, so repairs are not stranded.
Post the pending manager response first, as the contract's review loop says.
Then run the contract's Teardown for an exit without a merge.

Done when: code review is done as the contract's Code pass says: `show <n>`
reports `code=pass`, the trusted pass response of that round holds the
`Landing:` line for the current reviewed head, and the trusted round comment
holds the `Reviewed head:` line with that head and a base tip. When the
trusted round comment of a passing round holds the `Reviewed head:` line with
the current head and a base tip, but the pass response has no `Landing:` line,
for example after a stop, resume that round: apply Code pass to it, and post
the `Landing:` line only when that pass lands under Code pass; otherwise its
findings follow Repairs and the next round. Dispatch a fresh round on the
current head only when that `Reviewed head:` line is missing or names another
head.

## Landing and reporting

After the code pass lands, follow the contract's Landing and archive proof:
commit and push the reviewed bytes, open or update the pull request, wait for
checks, ask afresh for `Merge now` or `Leave pull request open`, and merge only
on `Merge now`. Write the description from `references/run-summary.md`, as the
practices Run summary says. Build the `## Checklist` section and run the landing
self-check as the contract's Checklist and Checks and merge say. After each push,
rebuild the ticks and update the body before any wait for checks. The merge
question and its `Merge now` option state what the contract's Checks and merge
lists. A v5 plan has no partial merge; each part lands as a child
plan. Only a v4 plan whose work started runs `reopen <n> --pr <pr>` after a
partial merge, as the contract states. After the landing merge, run each step that
runs after the merge. Once every step is terminal, run `archive <n> --pr <pr>`
with the landing pull request. For a child, then set its parent row done; when
`show <parent>` lists no open child, run `archive <parent>`, as the contract's
Archive says. After archive, run the contract's Teardown. Without `Merge now`, run
Teardown's exit without a merge. Report Kept resources in both cases.

Render the body only when the user names the plan and asks to see it. After a
write, report the header strip and changed lines.

Done when: `archive <n> --pr <pr>` prints `plan #<n> finished (closed by <pr-url>)`
(and for the last child, `archive <parent>` prints
`plan #<parent> finished (all <k> children finished)`) and you reported Kept
resources, or the user chose `Leave pull request open` and you reported the
open pull request and Kept resources.

## Recover after compaction

Rebuild the run state as the practices Recover after compaction says.

## BAD / GOOD

```text
BAD: Repair the plan and implement without another review.
GOOD: Export the changed plan and get a fresh pass.

BAD: Merge because checks passed earlier.
GOOD: Verify the reviewed head and obtain a fresh Merge now answer.

BAD: Merge a partial pull request on a v5 plan.
GOOD: Open a child plan with `new --parent <n>`; each child lands with `Closes #<c>`.

BAD: Post the repairs of a round as a separate issue comment.
GOOD: Put them in the manager response after the blocks of the next round comment.

BAD: Run `git branch -D` after `git branch -d` refuses.
GOOD: Keep the branch and list it under Kept resources.
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
