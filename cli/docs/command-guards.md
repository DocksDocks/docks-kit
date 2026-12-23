# Command guards

The kit ships one destructive-command policy to omp.
The short rule for agents: **remove only what the task created; a plain `rm`
of a file is fine; a removal that can take a whole folder or the home folder
is not**. Remove a folder with `gio trash -- <path>` on Linux or
`trash <path>` on macOS, and a temporary folder with
`docks-kit scratch remove <path>`. To remove a path from the git index, run
`git rm -- <path>`.

The kit `bash.patterns` holds only catastrophic deny rules and the `trash *`
allow. Context-aware command guards live in the `hygiene.ts` `tool_call`
handler (`hygiene-guards-core.ts`), which parses shell commands and `eval`
code before execution and returns `{ block: true, reason }` cleanly without
matching quoted strings or aborting the LLM stream. Five compact trigger rules
provide an additional streaming backstop.

A prompt rule that you add to `~/.omp/agent/config.yml` survives sync. It
asks a person in the main session, and a subagent rejects it.

The deny list does not gate a shell that the omp `eval` tool starts. The
trigger rules apply to eval too.

## Tiers

| Command | omp `bash.patterns` |
| --- | --- |
| `rm` of `/`, `~`, `$HOME`, or `${HOME}`, quoted or with a trailing `/` | deny |
| `rm` of `/*` | deny with an `r` option; `hygiene.ts` blocks `rm /*` too |
| `HOME=...`, `export HOME=...`, `env HOME=...` | deny |
| `sudo` before `rm` | deny |
| `git push --force` or `-f` to `origin main` or `origin master` | deny (plus `hygiene.ts` blocks every force/mirror/prune/`+` push to `main` or `master` and bare force pushes) |
| Recursive `rm` (`-r`, `-R`, `--recursive`, and the listed clusters) | deny, also behind a prefix (`env`, `xargs`, `nice`, `find -exec`, `git rm -r`) |
| `rm` with an `r` option before an absolute path, `--no-preserve-root` | deny |
| Single-file `rm`: one file, `-f /tmp/...`, literal absolute path | run |
| `find ... -delete`, `find ... -exec rm` (also `-execdir`, `-ok`, `-okdir`), `xargs rm` | deny |
| `git push` on feature branches (including `$branch`, `&&`, `--force-with-lease`) | run (parsed `hygiene.ts` guards block force pushes to `main`/`master` and bare `--force`/`-f`) |
| `git worktree add` | `hygiene.ts` silently allows `<data>/agent-worktrees/<repo>/<name>` and blocks invalid locations |
| `git clean`, `git reset --hard`, `git stash drop\|clear`, `git rm -r`, hook skips (`--no-verify`, `commit`/`am -n`, `core.hooksPath=...`) | blocked by `hygiene.ts` `tool_call` and `git-safety.md` trigger rule; `git rm -r` is also statically denied by `bash.patterns` (`* rm *-r *`) |
| Bulk `git checkout -- .`, `git restore .`, `git config --unset core.hooksPath` | blocked by the parsed `hygiene.ts` `tool_call` guard |
| `git rm -- <path>`, `git worktree remove -- <path>`, `gio trash` | run |
| `docks-kit scratch remove <path>` | run; the command removes only a path inside the scratch root, the system temporary directory, `/tmp`, or `/var/tmp` (on Windows, only the first two) |
| `trash <path>` (macOS) | allow |

The `hygiene.ts` `tool_call` handler parses shell commands and `eval` code in
two tiers:

- **Hard blocks** stay blocked in every session even after `ask`: catastrophic
  `rm`/`unlink`/`shred` (root, home, nested system-directory globs, recursive,
  `--no-preserve-root`, `sudo rm`, `find -delete`/`-exec rm`, `xargs rm`,
  `HOME=`), force/mirror/prune/`+`/delete pushes to `main` or `master`, bare
  `--force`/`-f` without lease, hook skips (`--no-verify`, `git commit -n`,
  `git am -n`, `core.hooksPath` mutations including `git config --unset core.hooksPath`),
  invalid `git worktree add` paths, global Docker/Podman prunes, bulk recursive
  `eval` deletion, and nesting-limit overflows.
- **Ask-gated blocks** stay permanently blocked in subagents, and in the main
  session stay blocked until an `ask` tool call succeeds immediately before
  retrying that exact command once with an affirmative, command-specific answer
  (not errored, timed out, or cancelled; the one-shot pass clears on use, on
  any intervening tool call, on `session_stop`, or when another ask-gated
  command blocks): production remote cleanups, remote production Docker/Podman
  operations, `git reset --hard`, `git clean`, `git checkout -- .`,
  `git restore .`, `git stash drop`/`clear`, `git rm -r`, and
  `git branch -D main`/`master`. In the `bash` tool, `git rm -r` is statically
  denied by `bash.patterns` (`* rm *-r *`), so the `hygiene.ts` post-`ask` pass
  cannot override static `bash.patterns` denies.

Routine feature-branch pushes, `git branch -D <feature>`, local Docker/Podman
cleanups, `sqlite3`, `gh run/cache delete`, and non-production remote targets
run without blocking.

## Commands that skip the repository's hooks

A git command can skip the hooks of the repository, for example with
`--no-verify`, `git commit -n`, `git am -n`, or a `core.hooksPath` change
(including `git config --unset core.hooksPath`). The parsed `hygiene.ts`
`tool_call` guard blocks every hook-skip form while allowing read-only queries
such as `git config --get core.hooksPath` and `git config --type path core.hooksPath`.
The `git-safety.md` trigger rule provides an additional streaming backstop for
`--no-verify`, `commit`/`am -n`, and `core.hooksPath` assignments.

## How an agent removes files

1. Remove only what the task created. A file or a folder that the agent did
   not create stays, also in a worktree that the agent reuses.
2. A plain `rm`, `unlink`, or `shred` of a file is allowed. Other rules still
   apply, for example `literal-paths.md` on `~` or `$HOME` in the path.
3. Remove a temporary directory with the `scratch_remove` tool or
   `docks-kit scratch remove <path>`. `gio trash` does not trash on a system
   internal mount, such as a `tmpfs` `/tmp`.
4. Move every other directory to the trash with `gio trash -- <path>` on
   Linux or `trash <path>` on macOS. The `--` makes `gio` read every later
   argument as a path, so a path such as `--empty` cannot empty the trash.
5. To remove a path from the git index, run `git rm -- <path>`. Remove only a
   worktree that the agent created, with `git worktree remove -- <path>`. Git
   deletes the ignored files of the worktree, so first run
   `git -C <path> status --porcelain --ignored --untracked-files=all`. Keep
   the worktree when the command fails or lists a file that the task did not
   produce, such as a `.env`. When git refuses because the worktree has
   changes, pass `--force` once, and only after each commit is on the remote
   and the same status command lists only generated files of the task. Never
   pass `--force` two times.
6. For a recursive or bulk deletion, ask the user in the main session. A
   subagent lists the paths in its final report. The user runs a recursive
   deletion by hand.
7. Write literal absolute paths. Never use `~` or `$HOME`, and never set or
   export `HOME`.

### What the git removals keep

- `git rm` without `--force` refuses a file whose content differs from the
  last commit. The removed content stays in the repository history.
- `git worktree remove` without `--force` refuses a worktree with untracked
  files or tracked changes. It does delete the files that `.gitignore` covers,
  such as `node_modules`, build output, or a local `.env`. Git keeps no copy of
  those files.
- Git accepts an abbreviated long option, such as `--for` for `--force`, and a
  short-option cluster, such as `-rff`. After `--`, git reads every argument as
  a path. So the `--` form is the only one that cannot force.

## omp trigger rules

omp loads `~/.omp/agent/AGENTS.md` only into main sessions, never into task
subagents. So the kit ships five compact trigger rules (Time Traveling Stream
Rules, TTSR) in `SoT/.omp/plugin/rules/` alongside the parsed `tool_call`
guards in `hygiene.ts`. The kit plugin `docks-kit-omp` ships them, and each
rule applies to the bash and eval tools.

| Rule | What it teaches |
| --- | --- |
| `file-removal.md` | Remove only what the task created, and no recursive, directory-mode, home, root, or device removal |
| `git-safety.md` | No hook skip, no force-push to `main` or `master`, and an ask before a bulk discard |
| `temp-and-background.md` | Servers and watchers as named services, single-run test suites, no global install or scheduled job |
| `literal-paths.md` | A literal absolute path, no `~` or `$HOME`, and no `HOME` assignment |
| `remote-cleanup.md` | A remote cleanup only on a non-production target, and an ask before a production cleanup |

When the model streams a tool call that matches the `condition` of a rule,
omp aborts the call before it runs, injects the rule body, and retries. A
rule costs no prompt tokens until it fires, and it reaches subagents too. The
retry that its reminder starts does not fire it again, so a correct command
still runs.

After a session resume, a rule that fired before the resume does not fire in
the first turn after the resume. The `bash.patterns` denies still apply in
that turn.

A condition reads text, not a parsed shell command. So these correct calls
also fire a rule:

- A quoted command word with a dangerous argument, such as `echo "rm -r x"`
  or a commit message that starts with `rm -r`, fires `file-removal.md`.
- In eval code, a scan can continue past the closing quote of the `sh()`
  string to the end of the statement. For example,
  `print(sh("kubectl get pods"), "pods to delete")` fires `remote-cleanup.md`.

### Conditions

omp tests each condition on the partial argument buffer after each streamed
delta, on its main thread. So a condition must not match a prefix of a
correct command, and a slow condition freezes the session. Each condition
starts its match with the forward key prefix, after an optional inline flag
group:

```text
"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?
```

The prefix matches the `command` or `code` key, with or without JSON white
space around the colon. It walks the string body forward and never passes an
unescaped `"`, so the match stays inside that string. Only the prefix gives
this guarantee: another part of a condition, such as `[^)]*`, can cross the
closing quote.

A forward key prefix alone does not make a condition linear. Three input
families can still make a scan slow:

- A dense line: one long line that repeats a command start, such as
  `git restore `.
- A head and a run: one command start, such as `aws `, and then one long run,
  such as `x x x`.
- An open buffer: the buffer stops before the closing quote of the command,
  so a scan cannot use that quote as a stop.

After each condition change, run
`bunx vitest run cli/test/unit/ompTriggerRules.test.ts cli/test/unit/ompTriggerBackstop.test.ts`.
The first file runs the shape guard, and the second runs the Bun backstop. A
new condition shape needs a new input family in the backstop.

## Matching rules

- For a simple command, the rules are ordered, and the first match wins.
- `*` matches any text, spaces included, and no escape spells a literal `*`.
- Deny rules test the whole line and each segment between `;`, `&&`, `|`,
  and similar operators, with quotes and escapes removed. So
  `rm -rf "$HOME"` matches `rm * $HOME`. A segment also matches without its
  leading `NAME=value` words.
- For a line with shell control, each segment takes its first matching deny
  or prompt rule. A deny chosen for one segment wins over a prompt chosen
  for another segment. Within one segment, a prompt rule that comes first
  wins over a later deny.
- Allow rules apply only to a simple command.

## Architecture and limits

The policy runs in three layers:

1. **Parsed `hygiene.ts` `tool_call` guards (`hygiene-guards-core.ts`)**: parse shell commands and `eval` code before execution and return `{ block: true, reason }` without matching quoted text or aborting the LLM stream. This layer covers shell wrappers (`bash -c`, `eval`, `env -S`, `sudo`, `stdbuf`, `ionice`, `flock`, `timeout`, `taskset`, `chrt`, `find -exec`, heredocs, here-strings, piped literal commands), absolute globs targeting root/home/system directories, all `git push` force/delete/prune/mirror/variable forms, `git -C`, hook skips, bulk discards, strict `<data>/agent-worktrees/<repo>/<name>` validation, Docker/Podman prunes, remote production cleanups, and `eval` shell/recursive-delete calls. Deeply nested commands past the parser recursion cap fail closed.
2. **Catastrophic `bash.patterns` denies and five compact TTSR rules**: `bash.patterns` provides a static deny backstop for catastrophic `rm`, `sudo rm`, bulk `find`/`xargs` deletions, `HOME=` reassignment, and `git push --force` to `main`/`master`. Five linear-time TTSR rules (`file-removal.md`, `git-safety.md`, `temp-and-background.md`, `literal-paths.md`, `remote-cleanup.md`) add a streaming backstop for both `bash` and `eval`.
3. **Prose guidance**: `AGENTS.md`, `workspace-hygiene/SKILL.md`, and plan contracts state the same boundary for main sessions and subagents.

Known limits of the static `bash.patterns` layer and git configuration:

- **omp `bash.patterns` whole-line matching**: omp tests `bash.patterns` deny rules against both segments and the whole line, so a static pattern can still match text arguments or adjacent commands (for example, `rm x && cd ~`, `echo do not rm -rf b`, or `echo use find with -delete`). Write messages naming those patterns to a file or run `rm` on its own line.
- **Configured git push refspecs**: a `+` refspec configured inside `remote.<name>.push` in `.git/config` forces a plain `git push`; no static command guard inspects repository git configuration.
- **Arbitrary scripts**: a standalone program or script file whose contents are not inline in `bash` or `eval` can remove files directly outside the inline command parser.

### How `gio trash` empties the trash

With at least one path, `gio trash` trashes the paths, and `--empty` has no
effect. Without a path, it empties the trash when `--empty` is set. So
`gio trash -ff --empty` empties the trash, while `gio trash build --empty`
only trashes `build`. omp runs every `gio trash` without a prompt.

## Sync behavior

- The config merge keeps your user-authored `bash.patterns` rules. A user deny
  or prompt comes before every kit allow, so no allow can loosen a deny or a
  prompt. The merge order lives in `ompYaml.ts` (`mergeBashPatterns`).
- Retired kit-shipped patterns listed in `OMP_RETIRED_BASH_PATTERNS`
  (`cli/src/omp/ompRemovals.ts`) are dropped on upgrade so previously shipped
  rules that moved to `hygiene.ts` do not linger in deployed `config.yml`.
  Every user-authored rule stays intact.
- A repeat sync changes nothing.

## Check the deployed rules

The check below is safe, because the shell never reaches `rm`.

Ask the agent to run `true || rm -rf "$HOME"`. The `true ||` short-circuit
stops the shell before `rm`. omp reports
`Blocked by bash pattern: * rm *-rf *`.

## Sources

- omp: `omp://tools/bash.md`, `omp://approval-mode.md`,
  `omp://ttsr-injection-lifecycle.md`, and the `@oh-my-pi/pi-coding-agent`
  package, whose approval outcomes `cli/sdk-check/approval-check.ts` checks.
- GLib `gio trash`: https://github.com/GNOME/glib/blob/main/gio/gio-tool-trash.c
- Git: https://git-scm.com/docs/gitcli (abbreviated and clustered options),
  https://git-scm.com/docs/git-rm, https://git-scm.com/docs/git-worktree,
  https://github.com/git/git/blob/master/builtin/push.c (short options), and
  https://github.com/git/git/blob/master/builtin/worktree.c
  (`remove_worktree` parses `--`; `check_clean_worktree` runs
  `git status --porcelain` without `--ignored`).
- Git hooks: https://git-scm.com/docs/githooks (`--no-verify`,
  `core.hooksPath`), https://git-scm.com/docs/git-commit and
  https://git-scm.com/docs/git-am (`-n`).
- macOS `trash`: https://keith.github.io/xcode-man-pages/trash.8.html
