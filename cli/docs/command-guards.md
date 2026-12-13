# Command guards

The kit ships one destructive-command policy to omp.
The short rule for agents: **remove only what the task created; a plain `rm`
of a file is fine; a removal that can take a whole folder or the home folder
is not**. Remove a folder with `gio trash -- <path>` on Linux or
`trash <path>` on macOS, and a temporary folder with
`docks-kit scratch remove <path>`. To remove a path from the git index, run
`git rm -- <path>`.

The kit `bash.patterns` holds only deny rules and the `trash *` allow. A deny
stops a command in every session, and nobody can approve it. Under omp's
default `tools.approvalMode: yolo`, omp runs every other command without a
question, in the main session and in subagents. This includes an `rm` that no
deny matches, `git clean`, `git reset --hard`, a force push that no deny
matches, and a git command that skips the hooks of the repository. The
trigger rules below still interrupt some of these.

A prompt rule that you add to `~/.omp/agent/config.yml` survives sync. It
asks a person in the main session, and a subagent rejects it.

The deny list does not gate a shell that the omp `eval` tool starts. The
trigger rules apply to eval too.

## Tiers

| Command | omp `bash.patterns` |
| --- | --- |
| `rm` of `/`, `~`, `$HOME`, or `${HOME}`, quoted or with a trailing `/` | deny |
| `rm` of `/*` | deny with an `r` or `f` option; plain `rm /*` runs |
| `HOME=...`, `export HOME=...`, `env HOME=...` | deny |
| `sudo` before `rm` | deny |
| `git push --force` or `-f` to `origin main` or `origin master` | deny |
| Recursive `rm` (`-r`, `-R`, `--recursive`, and the listed clusters) | deny, also behind a prefix (`env`, `xargs`, `nice`, `find -exec`, `git rm -r`) |
| `rm` with an `r` or `f` option before an absolute path, `--no-preserve-root` | deny |
| Any other `rm`: one file, several files, a glob, `-f` | run |
| `find ... -delete`, `find ... -exec rm` (also `-execdir`, `-ok`, `-okdir`), `xargs rm` | deny |
| A `$` or a backtick anywhere after `git push` in the same command | deny |
| `git clean`, `git reset --hard`, another `git push` | run |
| `git rm -- <path>`, `git worktree remove -- <path>`, `gio trash` | run |
| `docks-kit scratch remove <path>` | run; the command removes only a path inside the scratch root, the system temporary directory, or `/var/tmp` |
| `trash <path>` (macOS) | allow |

A `$` or a backtick hides the ref until the shell expands it, so a matcher
cannot tell `$b` from `+main` or `--force`. When omp refuses a push with
`Blocked by bash pattern`, write the ref literally: `git push -u origin HEAD`
for the current branch, and `git push origin --delete <branch-a> <branch-b>`
for several branches.

These `git push` forms can force, and omp runs them unless a deny matches: a
`+` refspec, a long option that starts with `--f` (also abbreviated, as in
`--for`), `--mirror`, and `-f` or a short-option cluster that holds `f`, such
as `-vf`. The `git-safety.md` trigger rule forbids each of them.

## Commands that skip the repository's hooks

A git command can skip the hooks of the repository, for example with
`--no-verify`, `git commit -n`, `git am -n`, or a `core.hooksPath` change.
No `bash.patterns` rule blocks them. The `git-safety.md` trigger rule forbids
each hook skip.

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
subagents. So the kit puts the command rules into six trigger rules (Time
Traveling Stream Rules, TTSR) in `SoT/.omp/plugin/rules/`. The kit plugin
`docks-kit-omp` ships them, and each rule applies to the bash and eval tools.

| Rule | What it teaches |
| --- | --- |
| `file-removal.md` | Remove only what the task created, and no recursive, directory-mode, home, root, or device removal |
| `git-safety.md` | No hook skip, no force push, a literal push ref, and an ask before a bulk discard |
| `temp-and-background.md` | Servers and watchers as named services, single-run test suites, no global install or scheduled job |
| `worktree-location.md` | A worktree only at `<data>/agent-worktrees/<repository>/<name>`; it fires on each `git worktree add` |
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

## tool-name-guard and named bash calls

The `tool-name-guard` extension of the kit plugin refuses a bash call with a
non-blank `name` when a command word is a checked tool name: an active tool
of the session other than `bash`, `todo`, `yield`, `ask`, `grep`, and
`web_search`, or one of `resolve`, `reject`, `propose`, and `report_issue`,
also when the session does not list it. It reads a named line only as simple
commands of literal words, so it also refuses other shell syntax. It refuses
`$`, a backslash, a backtick, `(`, braces, `#`, the word `case`, `<<`, and
numbered redirection even inside quotes. It refuses `!` outside quotes and in
double quotes. It refuses globs, `~`, and other redirections outside quotes.
Start such a service from a script
file, and name the script in the bash call.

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

## Gaps

- **omp, literal `*`**: omp cannot match a literal `*`, so it cannot tell a
  glob from a file name. The deny list therefore runs `rm ~/*`, `rm $HOME/*`,
  and `rm /*` without an `r` or `f` option, because a deny rule for them would
  also deny `rm ~/notes.txt`. The `file-removal.md` trigger rule interrupts
  these forms and a bare `rm *`, in bash and in eval.
- **omp, whole-line matching**: omp tests deny rules against the whole command
  line too, so a pattern can span commands. For example, `rm x && cd ~`,
  `rm -i a && ls -R /tmp`, and `sudo apt update && rm x` are denied. Run `rm`
  as its own command. In the same way, a `$` or a backtick after `git push`
  denies the whole command, such as `git push origin HEAD && echo $?`. omp
  joins the lines of a command first, so `echo $?` on a later line is denied
  too. Run `git push` as its own command.
- **omp, text arguments**: the critical-shape deny also matches text such as
  `git commit -m "rm -f /tmp/x"`. The `git push` deny matches text that names
  `git push` before a `$`, such as `git commit -m "git push $b fails"`. Write
  such a message with `git commit -F`.
- **omp, prefixed `rm`**: a `* rm ` rule also matches text, so a line such as
  `echo do not rm -rf b` is denied.
- **omp, bulk-removal text**: the `* find *-delete*`, `*-exec rm *`, and
  `*xargs rm` rules also match text, so a line such as
  `echo use find with -delete` is denied. Write such text to a file instead.
- **omp, recursive `rm` clusters**: the cluster rules match only the listed
  clusters: `r` or `R` alone or with `f` and `v`, plus `-ri`, `-ir`, `-Ri`,
  and `-iR`. They miss another cluster, such as `-rI`, though another deny
  rule can still match the whole command. The `file-removal.md` trigger rule
  interrupts every cluster that holds `r`, `R`, or `d`, in bash and in eval.
- **`git push` beyond the listed words**: a configured `+` refspec in
  `remote.<name>.push` makes a plain `git push` force. No rule sees git
  configuration. `git push --delete` and `git push --prune` remove remote
  branches without force. No kit rule asks for them.
- **omp, force push to `main` in another spelling**: the force-push deny
  rules match only `git push --force` or `git push -f`, then
  `origin main` or `origin master`. Every other force push to `main` runs
  without a question, such as `git push origin main --force`,
  `git push -vf origin main`, `git push --force-with-lease origin main`,
  `git push origin +main`, `git push -f origin HEAD:main`, or
  `git push --mirror origin`.
- **omp, force push after a prefix**: the force-push deny rules start with
  `git push`, not `*`. So a force push to `origin main` after a shell keyword,
  a wrapper, or a path runs without a check, such as
  `for r in a; do git push --force origin main; done`,
  `env git push --force origin main`, or `/usr/bin/git push --force origin main`.
- **`git -C`**: no rule matches a git subcommand that does not follow `git`
  directly, such as `git -C . push --force origin main` or
  `git -C . push origin $b`.
- **Programs that remove files**: no deny rule covers a program that removes
  files itself, such as a Python or Node script, or a shell started by omp
  `eval`. In eval, the `file-removal.md` trigger rule interrupts deletion in
  code (`os.remove`, `shutil.rmtree`, `fs.rm`, and the like) and the dangerous
  `rm` forms of `sh(...)`.

### How `gio trash` empties the trash

With at least one path, `gio trash` trashes the paths, and `--empty` has no
effect. Without a path, it empties the trash when `--empty` is set. So
`gio trash -ff --empty` empties the trash, while `gio trash build --empty`
only trashes `build`. omp runs every `gio trash` without a prompt.

## Sync behavior

- The config merge keeps your `bash.patterns` rules. A user deny or prompt
  comes before every kit allow, so no allow can loosen a deny or a prompt.
  The merge order: `ompYaml.ts mergeBashPatterns`.
- A repeat sync changes nothing.
- Every sync removes the retired kit rules from the deployed `bash.patterns`.
  It removes a rule only when its `match` and `approval` equal a retired pair,
  so a different user rule stays.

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
