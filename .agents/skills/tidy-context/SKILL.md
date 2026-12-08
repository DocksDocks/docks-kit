---
name: tidy-context
description: "Use when modifying the docks-kit agent-leftover sweep or checked temporary-path removal: tidy.ts planTidy, applyTidy, agentRoots, checkWorktree, isLocalDockerEndpoint, localDocker, resolveProcessCwds, or isProtectedProcess; kitLock.ts tryAcquireKitLock, which takes the tidy-lock.db apply lock; processes.ts processExited; tidyReport.ts buildTidyReport; scratch.ts createScratchDir, allowedRemovalRoots, or removeTemporaryPath; commands tidy.ts runTidy and scratch.ts (docks-kit tidy --apply, --repo, --report; docks-kit scratch new and remove); or the omp extension hygiene.ts and its core hygiene-core.ts with scratch_new, scratch_remove, tidy_report, detectResources, claimSweep over tidy.stamp.claim, and its Windows EPERM probe. Not for agent cleanup conduct inside a session (use workspace-hygiene) or deployment and linking of the docks-kit-omp plugin (use omp-sync-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - cli/src/engine-native/tidy.ts
    - cli/src/engine-native/tidyReport.ts
    - cli/src/engine-native/kitLock.ts
    - cli/src/engine-native/processes.ts
    - cli/src/engine-native/scratch.ts
    - cli/src/commands/tidy.ts
    - cli/src/commands/scratch.ts
    - SoT/.omp/plugin/extensions/hygiene.ts
    - SoT/.omp/plugin/extensions/hygiene-core.ts
    - cli/test/unit/tidy.test.ts
    - cli/test/unit/kitLock.test.ts
    - cli/test/unit/tidyReport.test.ts
    - cli/test/unit/scratch.test.ts
    - cli/test/unit/ompKitPluginExtension.test.ts
    - cli/test/lib/gitSandbox.ts
  updated: "2026-12-03"
---

# Tidy, Scratch, and Hygiene Context

EngineNative owns the agent-leftover sweep (`docks-kit tidy`), the checked
temporary-path removal (`docks-kit scratch`), and the omp extension that calls
both.

<constraint>
1. Fail closed. A check that cannot prove a candidate safe keeps it, with a reason in `TidyPlan.kept` or `TidyPlan.notes`. An `lstat` error, a missing process list, or a non-local Docker endpoint never counts as "absent" or "idle".
2. Send every tidy Docker call through `tidy.ts localDocker`. Never call `host.docker` directly.
3. Delete leftover files and directories only through `scratch.ts removeTemporaryPath` (scratch entries) and `git worktree remove` without `--force` (worktrees). Never add `rmSync`, `rm -rf`, or `--force` on a worktree removal to tidy.
4. Resources on the workstation are always development, so tidy sweeps them without a question. Never extend the sweep to a remote resource.
</constraint>

## When to Use

| Change | Start at |
|---|---|
| A new leftover class, keep reason, or threshold | `cli/src/engine-native/tidy.ts`: `planTidy`, `checkWorktree` |
| Apply order, signals, Docker or git removal calls | `cli/src/engine-native/tidy.ts`: `applyTidy` |
| The apply lock: when it is taken, what a held lock prints | `cli/src/commands/tidy.ts`: `runTidy`; `cli/src/engine-native/kitLock.ts`: `tryAcquireKitLock` |
| `--report` sections, hints, process filters | `cli/src/engine-native/tidyReport.ts`: `buildTidyReport` |
| Scratch creation, removal roots, path trust | `cli/src/engine-native/scratch.ts`: `createScratchDir`, `removeTemporaryPath` |
| CLI flags, output lines, exit status | `cli/src/commands/tidy.ts`: `runTidy`, `tidyCommand`; `cli/src/commands/scratch.ts`: `scratchCommand` |
| omp tools, reminders, the background sweep | `SoT/.omp/plugin/extensions/hygiene.ts` (the omp handlers and tools) and `hygiene-core.ts` (the rules); see `references/hygiene-extension.md` |

## Core Patterns

- `planTidy` builds a read-only plan: it runs only listing commands. No unit test asserts the kind of each command, so read each `runDocker` and `host.git` call that `planTidy` reaches.
- `scratch.ts` owns the paths under `~/.cache/docks-kit`: the scratch root and the lock files `tidy-lock.db` and `sync-lock.db`. It also owns the folder lock file `<folder>/.docks-kit-sync-lock.db`.
- `kitLock.ts` imports only `node:` modules, so a test child can load it alone.

### Signals

`sync-orchestration-context` § Signals owns the signal rules. In tidy, run each apply step with its output line in one `mutationRegion`, so an interrupt comes only after the line of a finished step. After the actions, also after an interrupt or a failure, one region inside the apply lock writes `tidy.log` and prints every line.

Tests: `cli/test/unit/tidy.test.ts`.

### Lock

`kitLock.ts tryAcquireKitLock` tries `BEGIN IMMEDIATE` once with `busy_timeout = 0`, so the lock is the RESERVED lock of that transaction.

- Do not switch to `BEGIN EXCLUSIVE`: two racers that each hold SHARED while they move up can both fail at `waitMs: 0`.
- Never set WAL on a lock file.
- No staleness rule and no takeover exist. The OS releases the lock when the holder process ends for any reason.

Tests: `cli/test/unit/kitLock.test.ts`.

## Key Decisions

| Decision | Why | Probe |
|---|---|---|
| Plan and apply are separate; the CLI is a dry run without `--apply` | The user and the agent see every action and keep reason first | `bunx vitest run cli/test/unit/tidy.test.ts -t "plans without the lock in a dry run"` |
| `--apply` plans under the lock | A plan made outside the lock can wait behind another apply and then act on stale worktrees and PIDs | `bunx vitest run cli/test/unit/tidy.test.ts -t "plans only under the lock"` |
| The plan verifies the Docker endpoint once and carries it in `TidyPlan.docker` | `DOCKER_HOST` or a context can send a plain `docker` call to a remote host; a compose label does not prove a local daemon | `bunx vitest run cli/test/unit/tidy.test.ts -t "fails each container action when the plan carries no local endpoint"` |
| No process list keeps every candidate that depends on it | An unreadable cwd can belong to a process in an agent directory | `bunx vitest run cli/test/unit/tidy.test.ts -t "process list is unavailable"` |
| Worktree removal never uses `--force` | git refuses a dirty or locked worktree, a second guard after `checkWorktree` | `bunx vitest run cli/test/unit/tidy.test.ts -t "containers first, then the worktree"` |
| Scratch removal reuses `removeTemporaryPath` | One checked deletion path for the CLI, the omp tool, and tidy | `bunx vitest run cli/test/unit/scratch.test.ts -t "removeTemporaryPath"` |
| An SQLite lock with no takeover | A takeover can remove the lock of a live run. The OS releases an SQLite lock when its holder ends, so no staleness rule is necessary | `bunx vitest run cli/test/unit/kitLock.test.ts -t "lets a contender take the lock after the holder process gets SIGKILL"` |

## Gotchas

| Gotcha | Failure scenario | Guard or probe |
|---|---|---|
| `entryActivity` reads only the entry and its immediate children | An agent appends to `scratch/run-x/out/deep/log.txt` for days with no cwd inside; the entry looks idle and is removed | Put a process cwd in the entry, or touch the entry. A deeper scan changes the rule, so update the scratch test first |
| Worktree activity ignores git-ignored files | A stack that writes only to an ignored `dist/` does not refresh activity; a merged clean worktree is removed | `checkWorktree` runs `git status --porcelain -z` without `--ignored` |
| Containers in a removable worktree skip the container idle rule | A running container with an anonymous volume is removed with `docker rm --force --volumes` | Docker documents `--force` as SIGKILL and `--volumes` as anonymous-volume removal: https://docs.docker.com/reference/cli/docker/container/rm |
| `missing` docker is not `containersUnknown` | With no `docker` CLI, worktrees are still removed | `bunx vitest run cli/test/unit/tidy.test.ts -t "keeps the worktree rule when docker is not installed"` |
| Silent skips | A container group outside the territory, a stopped group in a present directory, a scratch entry that is missing at the first read of its check, or an orphan with no cwd gets no `keep` line | Read `planTidy` before you claim "everything is listed" |
| Windows has no process list | Every worktree and scratch entry stays, and the orphan rule is off | `grep -n "process.platform ===" cli/src/engine-native/tidy.ts` |
| A held lock exits 0 | A script reads "another docks-kit tidy run holds" as success | `bunx vitest run cli/test/unit/tidy.test.ts -t "prints the held line and plans nothing while another run holds the lock"` |
| `applyTidy` does not take the lock | A new caller that skips `runTidy` applies a plan with no lock, next to a running sweep | Call `applyTidy` only through `runTidy` |
| A paused or hung holder keeps the lock | A stopped `tidy --apply` (SIGSTOP, a hung `git` or `docker` call) makes every later apply print the held line until it ends | End the holder process. The OS then releases the lock |
| A second acquire in one process gets `held` | A nested call that takes the same lock again (tidy, sync, or a root tier toggle) waits the full bound, then reports the lock as held | Take each lock once per run: `bunx vitest run cli/test/unit/kitLock.test.ts -t "refuses a second acquire in the same process"` |
| Any read of a lock file in the holder process drops the lock | POSIX ends every lock of a process when the process closes any descriptor of the file (https://www.sqlite.org/howtocorrupt.html, section 2.2); another run then takes the lock while the first still holds its transaction | Open a lock file only through `kitLock.ts` |
| `isSameOrInside(parent, child)` order | A swapped call reverses a guard without a type error | `bunx vitest run cli/test/unit/tidy.test.ts -t "refuses a root that contains the home directory"` |
| `isProtectedProcess` matches `/.omp/` or `/tern/` anywhere in `args` | An orphan started with a config path under `~/.omp/` is never stopped | `bunx vitest run cli/test/unit/tidyReport.test.ts -t "lists old orphaned tools"` |
| `removeProjectNetworks` ignores a failed `network rm` | A network that another container uses stays with no `failed` line | By design; do not count it as a failure |
| `hygiene.ts` copies `scratch.ts kitCacheDir` (no test checks this copy) | A change on one side splits `tidy.stamp` from `tidy-lock.db` | Change both copies together |
| Untested paths | The `tidyCommand` resolution of the home and the worktree root, the `session_start` spawn, and the macOS cwd probe (`tidy.ts darwinProcesses`) have no unit test | Add a should-fail case with any change there |
| `runBounded` is not `Effect.forEach` | `Effect.forEach` with `concurrency` interrupts the started siblings when one task fails, so a half-done probe loses its result. `runBounded` drains the started tasks and reports the lowest-index failure | `bunx vitest run cli/test/unit/syncConcurrency.test.ts -t "reports the lowest-index failure"` |

## References

- `references/hygiene-extension.md`: the omp tools, the resource detection, the stash entries, the sweep claim, and payload regeneration.
- `cli/docs/flags.md`: the `scratch` and `tidy` section, with the user-facing flag effects and on-disk paths.
- `SoT/.omp/plugin/skills/workspace-hygiene/SKILL.md`: agent conduct for cleanup at run time.
- `cli/test/lib/gitSandbox.ts`: `createGitSandbox`, the worktree fixture behind the tidy and report tests.
