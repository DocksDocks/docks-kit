---
name: commit-discipline
description: "Use when splitting work into small reviewable/atomic commits, deciding one commit vs several, writing commit messages (imperative subject, why-not-what body, Conventional Commits prefixes), writing a PR description, self-reviewing or splitting an oversized PR, choosing squash vs merge vs rebase, or running a fixup/autosquash cleanup. Not for dependency-vuln commit splits (use dep-vuln-workflow), fix planning or tier grouping (use fix-workflow), or refactoring cadence/reverts (use refactor)."
metadata:
  updated: "2026-12-22"
---

# Commit & PR Discipline

Commit and pull-request hygiene: how to slice work into commits, what a commit
message owes its future reader, and how to keep a PR reviewable.

<constraint>
One logical change per commit. Never mix a refactor with a behavior change, or a
security patch with hygiene bumps, in one commit. A revert of one must not roll
back the other, and a reviewer must be able to hold the whole diff as one idea.
In the domains of the table below, follow the split rules of the owner skill.
</constraint>

<constraint>
Every commit leaves the tree green: build, tests, and lint pass at that commit.
A red intermediate commit breaks `git bisect` and `git revert`. When two changes
cannot be separate green commits, they are one commit.
</constraint>

<constraint>
Never rewrite history that others can have built on. On an unpushed feature branch (commits never pushed to a remote), clean up commits locally with `GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash --no-update-refs <base>` (requires Git 2.38+; on older Git, pass `-c rebase.updateRefs=false`) or `git commit --amend` without a force-push. On an already-pushed branch, never rewrite history or run `git push --no-follow-tags --recurse-submodules=no --force-with-lease=refs/heads/<branch>:<reviewed-remote-sha> <remote> <local-sha>:refs/heads/<branch>` until you verify `git remote get-url --push --all <remote>` prints **exactly one** URL (refuse if multiple `pushurl` destinations exist or `pushInsteadOf` redirects unexpectedly), obtain explicit user confirmation in the main session for that exact remote, effective push URL, branch, local SHA, and reviewed remote SHA, and re-verify `git remote get-url --push --all <remote>` right before the push so it still prints only that approved URL. Never run that push in a subagent (name the command in your report instead). Never use bare `--force` or `-f`, and never force-push to `main` or `master`.
</constraint>

## When to use / when NOT

| Situation | Skill |
|---|---|
| Split staged work into reviewable commits; message or PR wording; merge strategy | this skill |
| Splitting a dependency bump into security vs hygiene commits | `dep-vuln-workflow` |
| Grouping bug/security fixes into commits by blast-radius tier | `fix-workflow` |
| Commit-per-refactoring cadence, test-revert discipline | `refactor` |
| Reviewing the diff's *content* (bugs, security, slop) | `code-review` |

## Atomic commits — the one-sentence test

A commit is one logical change if you can name it in a single imperative sentence
with no "and": *"Add rate limiting to the login endpoint."* If the honest subject
needs "and" ("add rate limiting AND fix the logger AND format user.ts"), split it.

| Smell in the staged diff | Split into |
|---|---|
| Feature + drive-by rename/format of untouched-logic files | behavior commit, then (or first) a mechanical commit |
| Bug fix + the test that proves it | ONE commit — the test is part of the fix, not a separate change |
| Two unrelated fixes found while reading | one commit each, even at 2 lines |
| Generated files (lockfile, snapshots) + the change that caused them | same commit as their cause — never orphaned |
| Rename/move + edits to the moved file | rename-only commit first (keeps `git log --follow` and blame usable), edits second |

Slice with `git add -p` in an interactive shell (in a non-interactive shell, stage
specific files or apply hunks with `git apply --cached`); verify each slice is green
before committing it. Run `git status --short` and `git diff --cached` before every
commit so you know exactly what is going in.

```text
# BAD — one commit, three unrelated ideas; reverting the fix reverts the rename
fix login rate limit, rename utils, bump eslint

# GOOD — three commits, each independently green and revertable
fix: rate-limit login attempts per IP
refactor: rename utils.ts to http-helpers.ts
chore: bump eslint to 9.x
```

## Commit messages

Subject line: imperative mood ("Add", "Fix", "Remove" — not "Added"/"Adds"), ~50
chars target, 72 hard max, no trailing period. Then a blank line, then a body
wrapped at 72 columns. Git's own tooling assumes this shape (`git log --oneline`,
shortlog, format-patch subjects).

The body answers **why, not what** — the diff already shows what. State the
problem, why this approach over the plausible alternative, and any non-obvious
consequence. A future `git blame` reader has the code but not your context.

```text
# BAD — restates the diff, no why, past tense
Updated the session code. Changed timeout value and fixed some issues.

# GOOD — imperative subject, body carries the why
fix: expire sessions server-side on logout

Client-side token deletion left sessions valid until TTL expiry, so a
stolen token outlived logout. Revoke server-side instead; TTL stays as
defense-in-depth. Alternative (short TTL + refresh) rejected: breaks
long-running uploads.

Closes #482
```

### Conventional Commits — where the repo uses them

Spec: [Conventional Commits 1.0.0](https://www.conventionalcommits.org). Format:
`<type>[optional scope][!]: <description>`, then optional body and footers.

| Type | SemVer effect | Use for |
|---|---|---|
| `feat` | MINOR | new user-facing capability |
| `fix` | PATCH | bug fix |
| `feat!` / `fix!` or `BREAKING CHANGE:` footer | MAJOR | breaking API change — `!` after type/scope, or a `BREAKING CHANGE: <description>` footer (both spec-valid) |
| `build` `chore` `ci` `docs` `style` `refactor` `perf` `test` | none | allowed by the spec, not mandated; this list is what `@commitlint/config-conventional` (Angular convention) recommends; no version effect unless marked breaking |

Footers follow git-trailer form: `Token: value` or `Token #value` (e.g. `Closes #482`).
Multi-word tokens use hyphens (`Reviewed-by:`); `BREAKING-CHANGE` is synonymous
with `BREAKING CHANGE`.

**Adopt the repo's convention, don't impose one.** Detect before writing:
`git log --oneline -20` — if prefixes are in use, match them (types AND scopes in
use); if not, don't introduce them in a one-off commit. Release tooling
(semantic-release, changesets, release-please) parses these prefixes — a mistyped
type or missed `!` mis-versions the next release.

### `Verified:` trailer — record how the commit was verified

Each commit records the checks that verified it, as a git trailer in the last
paragraph of the message:

```text
fix: expire sessions server-side on logout

Client-side token deletion left sessions valid until TTL expiry.

Closes #482

Verified: bun test src/session; bun run lint
```

- Write `Verified: <command>[; <command>]`. Name each check command that you ran on the tree of this commit. Separate two commands with `; `.
- When no check applies, write `Verified: none - <reason>`, for example `Verified: none - comment-only change`. A bare `none` does not count.
- Write the trailer after the checks pass. Do not name a check that you did not run.
- Put the trailer in the last paragraph, alone or with other `Token: value` trailers. Git reads no trailers from a paragraph that also holds a `Closes #482` line, so put that line in a paragraph above. A `Verified:` subject line is not a trailer either. `git interpret-trailers --parse` shows the trailers that git reads.
- A squash merge writes one new message from the pull request, as the repository settings choose. That message can drop the trailers of the branch commits. Put the `Verified:` line in the pull-request description too, and check that the squash message keeps it.

## Fixup / autosquash: clean up before review, not after

Address self-caught mistakes as fixups before pushing, or address review feedback as
fixups while the PR is open. On an unpushed feature branch, fold fixups locally
before the first push. On an already-pushed PR branch, fold fixups only after
explicit user confirmation in the main session (or let squash-merge fold them, see
the merge table):

```bash
git commit --fixup=<sha>                                                   # fix goes into <sha> on autosquash
NEW_SUBJECT='<new subject>' GIT_EDITOR='sh -c '\''awk "NR==3 {\$0=ENVIRON[\"NEW_SUBJECT\"]} {print}" "$1" > "$1.tmp" && mv "$1.tmp" "$1"'\'' _' \
  git commit --fixup=amend:<sha>                                           # ordinary single-line subject only: fix staged changes; re-run checks and update Verified: before finalizing
NEW_SUBJECT='<new subject>' GIT_EDITOR='sh -c '\''awk "NR==3 {\$0=ENVIRON[\"NEW_SUBJECT\"]} {print}" "$1" > "$1.tmp" && mv "$1.tmp" "$1"'\'' _' \
  git commit --fixup=reword:<sha>                                          # ordinary single-line subject only: reword subject, keep body and Verified: trailer
GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash --no-update-refs <base>   # Git 2.38+ non-interactive single-branch autosquash (older Git: git -c rebase.updateRefs=false rebase -i --autosquash <base>)
git remote get-url --push --all <remote>                                   # verify before confirming and re-verify right before pushing: must print only the single approved push URL
git push --no-follow-tags --recurse-submodules=no --force-with-lease=refs/heads/<branch>:<reviewed-remote-sha> <remote> <local-sha>:refs/heads/<branch>  # exact approved remote, effective push URL, local SHA, destination ref, and reviewed remote SHA; main-session confirmation required, never in a subagent
```

- `--autosquash` matches on the `fixup!`/`squash!`/`amend!` subject prefix
  against earlier subjects or the given hash. Create fixups via
  `--fixup=<sha>` (or `amend:`/`reword:`), never by hand-typing the prefix (a
  paraphrased subject will not match).
- Invoke single-branch autosquash non-interactively with
  `GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash --no-update-refs <base>`
  (requires Git 2.38+; on older Git, pass `-c rebase.updateRefs=false` instead
  of `--no-update-refs`). Passing `--no-update-refs` prevents ambient
  `rebase.updateRefs=true` from moving other local branches implicitly. Git
  versions before 2.44 do not reject `--autosquash` without `-i`; they silently
  ignore it (`autosquash = 0`) and leave fixup commits unsquashed, while `-i`
  without `GIT_SEQUENCE_EDITOR=:` hangs waiting for an editor in an agent shell.
- Never pass `-m` or `-F` with `--fixup=amend:<sha>` or `--fixup=reword:<sha>`
  (Git rejects both), and do not use `GIT_EDITOR=:` when replacing the message
  (it keeps the old message unchanged). The line-3 `awk` `GIT_EDITOR` snippet
  applies to ordinary single-line subjects only: Git pre-populates `"$1"` with
  `amend! <target subject>` on line 1, a blank line on line 2, the existing
  subject on line 3, and the original body plus trailers (including `Verified:`)
  from line 4 onward. Because `--fixup=amend:<sha>` changes commit content,
  re-run verification checks on the resulting tree and update the `Verified:`
  trailer with fresh evidence rather than keeping stale verification output. For
  wrapped multi-line subjects, or whenever staged changes require a new body or
  an updated `Verified:` trailer, open `"$1"` in an editor or write the full
  replacement message (subject, blank line, body, and updated `Verified:`
  trailer) after line 1 and a blank line.
- Before opting into `git rebase --update-refs`, inspect the complete local
  branch ref inventory with
  `git for-each-ref --format='%(objectname) %(refname)' refs/heads`
  (independent of `log.excludeDecoration`) and check every ref whose tip falls
  in `<base>..HEAD` (for example against `git rev-list <base>..HEAD`). Opt into
  `--update-refs` only on an unpushed stack or when every affected branch ref
  has explicit main-session confirmation (checked-out worktrees excluded);
  otherwise keep `--no-update-refs` (Git 2.38+; on older Git, use
  `-c rebase.updateRefs=false`). Before asking for confirmation, run
  `git remote get-url --push --all <remote>` and confirm it prints **exactly
  one** URL (refuse if multiple `pushurl` destinations exist or `pushInsteadOf`
  redirects unexpectedly), then include that exact effective push URL in the
  explicit main-session confirmation. Re-verify
  `git remote get-url --push --all <remote>` right before the push and abort if
  its output no longer matches that single approved URL. Push only the
  explicitly approved `<remote>` (at that single effective push URL) and
  `<local-sha>:refs/heads/<branch>` refspec with
  `--no-follow-tags --recurse-submodules=no --force-with-lease=refs/heads/<branch>:<reviewed-remote-sha>`
  so ambient `push.default`, `remote.<r>.push`, `push.followTags`, and submodule
  push settings cannot publish extra refs.
- During review, prefer pushing fixup commits over force-pushing rewrites:
  reviewers see what changed since their last pass, and rewriting mid-review
  destroys their per-commit anchor points. In a subagent, never force-push:
  report the command instead (see `rule://git-safety`).

## PR hygiene
Plan-lifecycle branches land through `plan-manager` or an `ultra-yolo` run, as
the plan contract says. Do not apply the merge, squash, or rebase advice below
to them.

Keep each PR small and focused on one purpose. When a change grows large, split
it into smaller PRs. If a reviewer cannot hold the diff in one sitting, or your
description needs "also", split.

**Description structure** — it's a briefing, not a commit-log paste:

1. **What & why** — the problem, the approach, why this approach (1–3 paragraphs).
2. **Review order** — for multi-file diffs, tell the reviewer where to start
   ("start with the schema change; everything else is fallout").
3. **Linked issues** — `Closes #N` / `Fixes #N` auto-close the issue only on
   merge into the repo's default branch. On any other base, GitHub ignores the
   keyword and creates no link, so it fails silently for stacked PRs.
4. **Verification** — what you ran and what it showed (test output, screenshots
   for UI); a reviewer shouldn't have to re-derive your evidence.
5. **Out of scope** — adjacent work deliberately not done, so review comments
   don't relitigate it.
6. **Checklist** — a `## Checklist` section of top-level task items: template
   items first, then the required checks and code review. Tick an item only on
   evidence for the pushed head; the order, defaults, and rules are in
   [references/pull-request-checklist.md](references/pull-request-checklist.md).

**Self-review before requesting review** — open your own diff in the PR view and
read it as the reviewer: leave inline comments on anything non-obvious you'd
question in someone else's PR, catch debug leftovers/stray files/missing tests,
and check the security/CI signals before a human spends time on it. Self-review is
also the moment you notice the PR is two PRs. Use a draft PR until it's ready —
CI runs, but nobody is summoned.

**When to split a PR:**

| Signal | Split |
|---|---|
| Mechanical noise (rename, format, codegen) buries the behavioral diff | mechanical PR first — near-zero review cost — then the real change |
| Two reviewers needed for two unrelated areas | one PR per area of ownership |
| A risky core change + safe periphery | land periphery first; keep the risky diff small and alone |
| Dependent changes stack up | stacked PRs, each targeting the previous branch; retarget as they merge (list and verify every affected local stack ref first, and use `--update-refs` only when every affected ref is unpushed or explicitly approved in the main session) |

## Squash vs merge vs rebase

The three GitHub merge methods
([pull request merges](https://docs.github.com/en/pull-requests/reference/pull-request-merges)).
Each method, merge commits included, can be allowed or disabled per repo, and a
merge queue or ruleset can fix the method; follow the repo's configured norm.

| Method | History result | Caveats |
|---|---|---|
| Merge commit (default) | all branch commits + a merge commit (`--no-ff`) | history keeps WIP noise unless the branch was curated — pairs with atomic-commit series worth preserving |
| Squash and merge | one commit on the base branch | default message: single-commit PR → that commit's title+body; multi-commit → PR title + list of subjects (repo-configurable). **Continuing work on the squashed branch re-introduces its commits in the next PR and breeds conflicts** — start a fresh branch after squash-merge |
| Rebase and merge | branch commits replayed linearly, no merge commit | **always updates committer info and creates new SHAs**, even where a local rebase onto an ancestor keeps the committer; drops originally-empty commits; results are unsigned (no signature verification); not offered when GitHub can't rebase safely |

Choosing: curated atomic commits deserve merge-commit or rebase (squash flattens
the series you built); a messy WIP branch is exactly what squash is for — put the
craft into the PR title/description, which become the squashed message.

## Gotchas

| Gotcha | Consequence | Right move |
|---|---|---|
| `git commit -am` as reflex | stages everything tracked — unrelated edits ride along | `git add -p`, review `git diff --cached`, then commit |
| Amending or rebasing after pushing to a shared branch | collaborators' pulls diverge; their work needs manual rescue | never rewrite shared history; on your own PR branch, verify `git remote get-url --push --all <remote>` prints exactly one expected URL (refuse if multiple `pushurl` destinations exist or `pushInsteadOf` redirects unexpectedly), rewrite only after explicit main-session confirmation for that exact remote, effective push URL, branch, local SHA, and reviewed remote SHA, re-verify `git remote get-url --push --all <remote>` right before pushing (never in a subagent), and use `git push --no-follow-tags --recurse-submodules=no --force-with-lease=refs/heads/<branch>:<reviewed-remote-sha> <remote> <local-sha>:refs/heads/<branch>` |
| Conventional-commit type chosen by vibe (`chore` for a bug fix) | release tooling mis-versions or drops the change from the changelog | `fix`/`feat` per actual effect; check what the repo's tooling parses |
| PR description = pasted commit list | reviewer gets no narrative, reads the diff cold | write the briefing (what/why, review order, verification) |
| Force-pushing a rewrite mid-review | reviewer's inline comments detach; they re-review from scratch | push fixup commits during review; after explicit confirmation, fold them at merge time |
| Merging with "fixup!" commits still unfolded | noise commits land on the base branch permanently | fold on an unpushed branch or after explicit confirmation with `GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash --no-update-refs <base>` (Git 2.38+; older Git: `-c rebase.updateRefs=false`), or use squash-merge |
| Splitting so far that a commit is not independently green | bisect lands on red commits; revert takes multiple steps | the green-tree constraint bounds the split |

## Verification

Before pushing a commit series, check it stands on its own — no kit tooling
required (use the project's CI/validators too, if present):

```bash
git log --oneline <base>..                                    # each subject: imperative, one idea, no "and"
git rebase --no-update-refs --exec '<project build+test+lint>' <base>  # Git 2.38+ (older Git: -c rebase.updateRefs=false); unpushed branch, or after explicit confirmation for this exact branch; green at every commit
git diff <base>.. --stat                                      # size sanity: is this one reviewable unit?
```

## Report a problem with this skill

When this skill gives a wrong, outdated, or unsafe instruction, or a script that it ships fails, report the problem in the public DocksDocks/docks-kit repository. Use the `report-skill-issue` skill of the docks-kit kit plugin for the report. If that skill is not installed, do not file anything: give the user a draft instead. The draft names this skill and the docks-kit version, quotes the instruction, and states what happened and what you expected. Leave out secrets and private names.
