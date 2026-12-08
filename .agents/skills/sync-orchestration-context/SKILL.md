---
name: sync-orchestration-context
description: "Use when editing docks-kit, cli/src/main.ts, cli/src/argv.ts, cli/src/argvValidate.ts, cli/src/engine.ts, or cli/src/engine-native index.ts, engineCtx.ts, syncDispatch.ts, syncConcurrency.ts, parseArgs.ts, parseHelp.ts, signalGuard.ts, or modes.ts: sync flags, the sync locks (engineSync, folderLockPaths, homeAndFolderLocks, sync-lock.db, DOCKS_KIT_SYNC_LOCK_WAIT_MS), the failure ledger, the typed aborts, or dry-run and idempotency rules. Not for toolchain (use toolchain-context), omp (use omp-sync-context), the lock module itself (use tidy-context), or the golden harness (use engine-native-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - docks-kit
    - cli/src/publicRun.ts
    - cli/src/main.ts
    - cli/src/commands/root.ts
    - cli/src/argv.ts
    - cli/src/argvValidate.ts
    - cli/src/argvSurface.ts
    - cli/src/engine.ts
    - cli/src/engine-native/signalGuard.ts
    - cli/src/kitHome.ts
    - cli/src/payload.ts
    - cli/src/commands/sync.ts
    - cli/src/engine-native/exec.ts
    - cli/src/commands/update.ts
    - cli/src/engine-native/index.ts
    - cli/src/engine-native/engineCtx.ts
    - cli/src/engine-native/syncDispatch.ts
    - cli/src/engine-native/kitLock.ts
    - cli/src/engine-native/syncConcurrency.ts
    - cli/src/engine-native/failures.ts
    - cli/src/engine-native/parseArgs.ts
    - cli/src/engine-native/parseHelp.ts
    - cli/src/engine-native/modes.ts
    - cli/src/engine-native/ompSync.ts
    - cli/src/engine-native/ompPlugins.ts
    - cli/src/engine-native/bun.ts
    - cli/src/engine-native/toolchain.ts
  updated: "2026-12-02"
---

# Sync Engine Orchestration

EngineNative is the only sync engine. The public entry chain is
`./docks-kit` -> `cli/src/main.ts` -> `argv.ts prepareArgv` -> the Effect
command -> `engine.ts engine` -> `index.ts runEngineNative`.
`DOCKS_KIT_ENGINE=native-raw` is a harness-only channel. Do not route public
users through it, and do not add a new fallback behind `DOCKS_KIT_ENGINE`.

<constraint>
Every new sync step honors `ctx.dryRun`. A dry run resolves paths and checks
existence as the real run does. Then it prints the `[dry-run]` line instead of
a write, install, removal, or network call. Record the new step in the dry-run
goldens (`engine-native-context`).
</constraint>

<constraint>
Read SoT content only through `payload.ts` (`payloadText`, `payloadBytes`).
Never read kit files from disk at sync time. `ctx.repoDir` is for display only.
</constraint>

<constraint>
End an intended engine abort with a typed failure in the error channel
(`HelpShown`, `UsageRefused`, or `LockWaitInvalid`), not with a throw.
</constraint>

<constraint>
Report a failed kit-managed harness-CLI operation through
`failures.ts recordFailure`, never a bare `warn`. Exit 1 means that a mutation
did not happen. Exit 2 is only for the typed validation aborts. A skip is not a
failure: probe for a tool before you spawn it, so a host without the tool
records nothing.
</constraint>

<constraint>
Add or change a flag in each layer: `parseArgs.ts parseArgs`,
`parseHelp.ts printUsage`, the option list in `cli/src/commands/*.ts`, and for
sync the engine word that `commands/sync.ts syncCommand` forwards. Then update
the golden matrix.
</constraint>

## When To Use

- Adding a sync flag, a subcommand, or a direct engine mode.
- Debugging why a sync step did or did not run.
- Changing the `docks-kit` launcher, the public argv layer, or the
  `engine.ts` selector.

Use `toolchain-context` for the toolchain modes and the Bun managed install.
Use `omp-sync-context` for the omp pipeline.

## Commands, Modes, and Flags

- A new subcommand needs an entry in `argv.ts COMMANDS` and a line in the root
  overview `root.ts SUMMARY`.
- A new engine mode needs a branch in the mode selection of
  `index.ts runEngineNative`.
- `argv.ts prepareArgv` and `argvValidate.ts validateScannedArgv` reject bad
  public argv with exit 2 before Effect parses it.
- Do not add compatibility behavior, such as a rename hint, for a removed word
  or flag.
- Check a dependency only at the operation that uses the tool. Do not add a
  global dependency preflight.

`references/flag-matrix.md` is the only flag table.

## Signals

Other skills point here. Do not copy these rules.

A SIGINT or SIGTERM interrupts the run. The process service stops each running
child (`cli/src/engine-native/DESIGN.md` § Process service). Run each started
mutation in `signalGuard.ts mutationRegion`: a write or copy with its chmod, a
directory creation with its chmod, a removal, or a `replaceFile` call. The
mutation then settles before the scope releases the locks. The process exits
with the code that `signalGuard.ts recordSignal` recorded for the first signal,
so a later stop or a failed finalizer does not change it.

Tests: `cli/test/unit/syncSignals.test.ts`.

## Sync Lock

A writing sync takes the home lock `sync-lock.db`, then one folder lock for
each omp folder that it writes. `omp-sync-context` § Folder Locks says which
folders and why. `tidy-context` owns the lock module `kitLock.ts`.

- Take the locks in one order: the home lock first, then the folder locks that
  `syncDispatch.ts folderLockPaths` sorts ancestor first. Then no two runs
  wait on each other in a cycle.
- Take each lock once per run (`tidy-context` Gotchas).
- Outside a sync, take the same locks through
  `syncDispatch.ts homeAndFolderLocks`.

Tests: `cli/test/unit/syncLock.test.ts` and
`cli/test/unit/folderLockCreate.test.ts`.

## References

- `references/flag-matrix.md`: the flag table.
