---
name: sync-orchestration-context
description: "Use when editing docks-kit, cli/src/main.ts, cli/src/argv.ts, cli/src/argvValidate.ts, cli/src/engine.ts, or cli/src/engine-native index.ts, engineCtx.ts, syncDispatch.ts, syncConcurrency.ts, parseArgs.ts, parseHelp.ts, bridge.ts, or modes.ts: sync flags, the sync locks (engineSync, folderLockPaths, homeAndFolderLocks, sync-lock.db, DOCKS_KIT_SYNC_LOCK_WAIT_MS), the failure ledger, the typed aborts, or dry-run and idempotency rules. Not for toolchain (use toolchain-context), omp (use omp-sync-context), the lock module itself (use tidy-context), or the golden harness (use engine-native-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - path: docks-kit
      lines: "1-100"
    - path: cli/src/main.ts
      lines: "1-84"
    - path: cli/src/commands/root.ts
      lines: "1-150"
    - path: cli/src/argv.ts
      lines: "1-59"
    - path: cli/src/argvValidate.ts
      lines: "1-57"
    - path: cli/src/argvSurface.ts
      lines: "1-351"
    - path: cli/src/engine.ts
      lines: "1-92"
    - path: cli/src/engine-native/signalGuard.ts
      lines: "1-113"
    - path: cli/src/kitHome.ts
      lines: "1-99"
    - path: cli/src/payload.ts
      lines: "1-19"
    - path: cli/src/commands/sync.ts
      lines: "1-68"
    - path: cli/src/engine-native/exec.ts
      lines: "1-346"
    - path: cli/src/commands/update.ts
      lines: "1-282"
    - path: cli/src/engine-native/index.ts
      lines: "1-98"
    - path: cli/src/engine-native/engineCtx.ts
      lines: "1-86"
    - path: cli/src/engine-native/syncDispatch.ts
      lines: "1-335"
    - path: cli/src/engine-native/bridge.ts
      lines: "1-54"
    - path: cli/src/engine-native/kitLock.ts
      lines: "1-121"
    - path: cli/src/engine-native/syncConcurrency.ts
      lines: "1-43"
    - path: cli/src/engine-native/failures.ts
      lines: "1-16"
    - path: cli/src/engine-native/parseArgs.ts
      lines: "1-32"
    - path: cli/src/engine-native/parseHelp.ts
      lines: "1-31"
    - path: cli/src/engine-native/modes.ts
      lines: "1-66"
    - path: cli/src/engine-native/ompSync.ts
      lines: "1-151"
    - path: cli/src/engine-native/ompPlugins.ts
      lines: "1-434"
    - path: cli/src/engine-native/bun.ts
      lines: "1-120"
    - path: cli/src/engine-native/toolchain.ts
      lines: "1-237"
  updated: "2026-12-02"
---

# Sync Engine Orchestration

EngineNative is the only supported sync engine. The public entry chain is
`./docks-kit` -> `cli/src/main.ts` -> `cli/src/argv.ts prepareArgv` -> the
Effect command -> `cli/src/engine.ts engine` -> `runEngineNative` in
`cli/src/engine-native/index.ts`. `DOCKS_KIT_ENGINE=bash` exits 2 with a
message that names the `bash-engine-final` tag (`engine.ts bashRemovedMessage`).
(verify: `bunx vitest run cli/test/unit/engine.test.ts -t "rejects a removed Bash engine before running the native engine"`)

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
Every new sync step must honor `ctx.dryRun` and print the same `[dry-run]`
surface the golden suite records. Do the existence checks and path resolution
before the dry-run action point when the real engine does so; do not let dry-run
execute a write, install, removal, or network mutation.
</constraint>

<constraint>
Read SoT content only through `payload.ts` (`payloadText`/`payloadBytes`); never
read kit files from disk at sync time. `ctx.repoDir` is `kitHome.ts kitHome()`
and is display-only (the `Repo:` summary line).
`.agents/skills/sync-orchestration-context/references/dispatch-flow.md` owns the
kit-home resolution order and the other `kitHome()` callers.
</constraint>

<constraint>
End an intended engine abort with a typed failure in the error channel:
`HelpShown` and `UsageRefused` (`parseHelp.ts`) and `LockWaitInvalid`
(`syncDispatch.ts`). `index.ts runEngineNative` turns `HelpShown` into exit 0
and prints the message of `UsageRefused` or `LockWaitInvalid`, then exit 2.
Unknown flags and positional words must abort before any mutation. `sync`
declares no positional argument, so on the public CLI `effect/cli` refuses a
word such as `omp` with `Unexpected positional argument: "omp"` and exit 1; on
the raw channel `parseArgs` fails with `UsageRefused`, and the run prints
`Unknown arg: <word>` and exits 2.
(verify: `bunx vitest run cli/test/unit/removedNames.test.ts -t "refuses each sync target word as an unexpected positional argument"`)
</constraint>

<constraint>
Report a failed kit-managed harness-CLI operation through
`failures.ts recordFailure`, never a bare `warn`. `syncDispatch.ts engineSync,
failure ledger` prints every recorded message under `--- Failures ---` after the
summary and returns 1, so exit 2 stays reserved for the typed validation
aborts and exit 1 means a mutation did not happen. A skip is not a failure: a
missing harness CLI, missing git, an unavailable plugin inventory, and a missing
Bun pin in `SoT/toolchain.json` keep exit 0. Probe before spawning, so a host
without the tool never records one.
(verify: `bunx vitest run cli/test/unit/syncLock.test.ts -t "fails the sync when the XDG candidate appears after the locks"` for exit 1 with the ledger, and `bunx vitest run cli/test/unit/ompPluginInventory.test.ts -t "reads only the inventory and changes no plugin when git is unavailable"` for an empty ledger)
</constraint>

<constraint>
Add or change a flag in every layer that owns the public contract:

- `parseArgs.ts parseArgs` (engine vocabulary) and `parseHelp.ts printUsage`
  (engine sync help).
- The matching `cli/src/commands/*.ts` option list (public CLI), and for sync
  the engine word that `commands/sync.ts syncCommand` forwards.

Then update the golden matrix.
</constraint>

## When To Use

- Adding a sync flag or a direct engine mode.
- Debugging why a sync step did or did not run.
- Updating the `docks-kit` launcher, the public argv layer, or the
  `cli/src/engine.ts` selector behavior.

For the doctor report and Bun managed install, use
`.agents/skills/toolchain-context/SKILL.md`. For omp, use
`.agents/skills/omp-sync-context/SKILL.md`.

## Entry Points

| Invocation | Path | Notes |
|-----------|------|-------|
| `./docks-kit <args>` | Host check, then Bun-from-source | The launcher rejects a host outside the support matrix, finds or installs Bun, runs `bun install --frozen-lockfile` when `node_modules/effect` is absent, and then runs `cli/src/main.ts`. It never runs a file in `cli/dist/`, so a leftover binary cannot mask newer source. |
| `cli/src/main.ts` | Raw-channel branch, then `prepareArgv`, then the Effect CLI root command | `DOCKS_KIT_ENGINE=native-raw` bypasses `prepareArgv` and the Effect CLI: it runs the `runEngineNative` Effect with `{ envGlobals: true }`, the live engine layers, and `BunServices.layer` inside `signalGuard.ts exitOnSignal(RAW_SIGNAL_EXIT_CODES)`, and exits with its code; a SIGINT exits 130 and a SIGTERM 143 at once, except inside a started mutation, which `deferSignalExit` lets settle first. Otherwise `sync` and `toolchain` run through `engine(args)`. Some other commands call engine-native modules directly, for example: the root tier toggles in `commands/root.ts` call `syncDispatch.ts homeAndFolderLocks` and `ompFastMode.ts toggleDeployedOpenAiTier`, and `tidy` and `scratch` call their own modules. `main.ts` adds `argv.ts COMMANDS`, the one subcommand list that the argv surfaces also use, to `commands/root.ts rootCommand` through `Command.withSubcommands`. A new subcommand needs an entry there and a line in the hand-written root overview `root.ts SUMMARY`. A new engine mode also needs a branch in the mode selection of `index.ts runEngineNative`, which picks `modeToolchain` for `toolchain` and `engineSync` otherwise. |
| `cli/src/argv.ts` | `prepareArgv` | Validates and normalizes argv before Effect parses it. See § Public Argv Layer. |
| `cli/src/engine.ts` | `engine` | Exits 2 on an unsupported host or `DOCKS_KIT_ENGINE=bash`, then yields EngineNative in-process with `{ envGlobals: false }`, and maps a failed run or a defect to `engine operation '<args>' failed: <message>` (`engineFailureDetail`). `native-raw` is the harness-private golden channel. |
| `cli/src/engine-native/index.ts` | `runEngineNative(argv, options?)` | An Effect that reads `LoggerService`, `DependencyManagerService`, `PlatformService`, and `FileSystem` from its layers, builds `ctx` through `engineCtx.ts makeCtx`, provides it as `EngineContext`, then dispatches `toolchain` and `sync`. Any other first word also runs sync. It succeeds with the exit code and fails with `EngineFailure`. `options.envGlobals` defaults to false; only the `main.ts` `native-raw` branch passes `{ envGlobals: true }`. |

(verify: `bunx vitest run cli/test/unit/engine.test.ts -t "runs the public engine with env globals disabled"` and `bunx vitest run cli/test/unit/argv.test.ts -t "resolves every registered subcommand"`)

Do not add a new fallback behind `DOCKS_KIT_ENGINE`.

## Public Argv Layer

`cli/src/argv.ts prepareArgv` runs before Effect parses anything. It scans argv
against the surfaces that `argvSurface.ts buildSurfaces` derives from the
command definitions: one surface for each subcommand, and `rootSurface` for
the flags of the root command. `rootSurface` applies only when argv names no
subcommand. `argvValidate.ts validateScannedArgv` then rejects with exit 2. It
checks in this order:

1. An unknown command that also carries a flag that the scan cannot resolve. A
   bare unknown command passes this layer, and Effect rejects it with exit 1.
2. Unknown flags.
3. Values on boolean flags, for example `--dry-run=false`.
4. Repeated flags that are not repeatable.

- Every sync flag is a boolean. `commands/sync.ts syncCommand` declares no
  positional argument and forwards the flags as engine words (`-v` becomes
  `--verbose`).
- A removed flag such as `--prune`, `--agents`, `--omp`, or `--remove-plugins`
  gets the plain `unknown flag <flag> for 'sync'` refusal. The kit keeps no
  rename-hint table.
- The root flags `--fast` and `--ultrafast` are local to the root command, so
  `docks-kit sync --fast` gets `unknown flag --fast for 'sync'` and exit 2.

(verify: `bunx vitest run cli/test/unit/removedNames.test.ts -t "refuses the removed sync flags as unknown flags"`, `bunx vitest run cli/test/unit/argv.test.ts -t "rejects --prune as unknown now that universal skills are gone"`, `bunx vitest run cli/test/unit/argv.test.ts -t "rejects a separate boolean literal after the sync dry-run boolean"`, and `bunx vitest run cli/test/unit/rootFlags.test.ts -t "stays a root flag: sync refuses it as its own unknown flag"`)

## Core Patterns

### Flag Parsing

`parseArgs(args)`, which reads `EngineContext`, owns the engine flag vocabulary.
`.agents/skills/sync-orchestration-context/references/flag-matrix.md` is the
only flag table: each flag's `Ctx` field, consumer, and layer scope. Do not
copy it here.

`parseArgs` accepts only flags. Any other word fails with
`UsageRefused({ message: "Unknown arg: <word>" })`, which exits 2. Do not add
compatibility behavior for a removed word or flag.

### Dispatch Order

`index.ts runEngineNative` builds `ctx` through `engineCtx.ts makeCtx` and
provides it as the `EngineContext` service. `makeCtx` reads the unprefixed
env globals (`DRY_RUN` and `DOCKS_KIT_VERBOSE`; see `CtxOptions`) only when
`options.envGlobals` is true. `runEngineNative` then selects the mode by the
first word: `toolchain` runs `modeToolchain`, and `sync` or any other word
runs `syncDispatch.ts engineSync`. `engineSync` runs `parseArgs` first; then a
dry run resolves the omp folders and runs `runPipeline` with no lock, and a
writing sync runs `lockedSync` in one lock scope (see § Sync Lock):

1. `parseArgs` reads the flags, before any lock: an unknown argument exits 2
   and `-h` or `--help` exits 0. Dependency checks occur only at the
   operation that consumes the tool; there is no global dependency preflight.
2. `lockedSync` takes the sync lock, then resolves the omp folders once,
   between the sync lock and the folder locks (`ompSync.ts ompWriteFolders`),
   then takes their folder locks (see § Sync Lock), and `runPipeline` runs the
   remaining steps.
3. `runPipeline` takes the terminal lease, a scoped resource of
   `logger.ts acquireTerminal`, and runs `ompSync`. A failed pipeline skips
   the summary; the `Effect.onError` handler of `runPipeline`
   prints the `--- Failures ---` ledger only when entries were recorded and the cause is not interrupt-only,
   and the failure ends the run. When a
   cleanup step (the terminal release or the ledger write) then throws, the
   seams print that later error (`engine.ts engineFailureDetail`), as
   `finally` did.
   (verify: `bunx vitest run cli/test/unit/syncPipelineFailure.test.ts`)
4. The `--- Sync complete ---` summary prints, then the omp next-step notes.
5. When any step called `recordFailure`, the `--- Failures ---` ledger lists
   each message, and `engineSync` returns 1.

Each call into a module that a later child of plan #290 moves runs through
`bridge.ts bridgeSync` or `bridgePromise`, so an interrupt waits until that
step settles (`references/dispatch-flow.md`). The omp passes are Effect code
(#296): only their calls into the logger, `atomicWrite.ts`, and `exec.ts` are
bridged. The toolchain passes and the dependency probes are Effect code too
(#298), and the Bun bootstrap runs as one uninterruptible region. The bridge
text of a failure is `bridge.ts failureText`, which never coerces the thrown
value. `kitHome()` (`cli/src/kitHome.ts`, #297) is bridged the same way, and
`makeCtx` maps its `LegacyStepFailed` to `KitHomeInvalid` with the original
message and cause. A failed `FileSystem` operation of a pass fails the run
with its `PlatformError`, a YAML merge or prune with `OmpYamlInvalid`, a
removal of the kit plugin prune with `PluginFileRemoveFailed` or
`PluginFolderRemoveFailed`, and the temporary installer folder of the Bun
bootstrap with `BunInstallFolderFailed`; `engine.ts engineFailureDetail`
prints the message of the Node error or of the YAML failure, as the bridge
did. An existence probe, the marketplace registry read, and the removal of
the retired upgrade log do not fail the run (`omp-sync-context`).

While an engine run is active, a SIGINT or SIGTERM ends the process at once,
as before the Effect seam, because a bridged pass cannot stop its `omp` or
installer child until #297: exit 130 on the public channel (`signalGuard.ts
exitOnSignal(PUBLIC_SIGNAL_EXIT_CODES)` in `engine.ts`, installed only for the
run) and 130 or 143 on the raw channel (`exitOnSignal(RAW_SIGNAL_EXIT_CODES)`
in `main.ts`). The exception is a started mutation of a pass (a write or copy
with its chmod, a directory creation with its chmod, a removal, or a
`replaceFile` call) that runs in `signalGuard.ts mutationRegion`, which is
uninterruptible and inside `deferSignalExit`: a signal during it is recorded
and the process exits with that code once the mutation settled. Only
`mutationRegion` defers a signal. The Bun bootstrap runs under a fiber
interruption mask, not in `mutationRegion`, and that mask does not defer the
signal handler: the handler ends the process as soon as it runs, also during
the installer or the folder creation. A synchronous call blocks the handler
until it returns: a signal during the `rmSync` removal of the installer folder
runs the handler only after the removal ends. The OS releases the locks with
the process.
(verify: `bunx vitest run cli/test/unit/syncSignals.test.ts`)

The omp pipeline reads SoT from the embedded payload.

### Sync Lock

`syncDispatch.ts engineSync` takes `~/.cache/docks-kit/sync-lock.db`
(`scratch.ts syncLockPath`) as a scoped lock over the `kitLock.ts`
primitives `tryAcquireKitLock` and `releaseKitLock` (`tidy-context` owns the
lock module).

- `engineSync` runs `parseArgs` before the lock. An unknown argument exits 2
  and `-h` or `--help` exits 0 before any lock or write, also while another
  sync holds the lock. Sync never opens `kit.db`.
- `modes.ts modeToolchain` takes no lock.
- No lock in a dry run: `ctx.dryRun` is true, from `--dry-run` (`parseArgs`)
  or from the `DRY_RUN=1` env global. `makeCtx` reads the env global only
  when `options.envGlobals` is true, so a public run with a stray `DRY_RUN`
  writes and takes the lock.
- The wait bound is `SYNC_LOCK_WAIT_MS` (120 000 ms).
  `DOCKS_KIT_SYNC_LOCK_WAIT_MS` (a non-negative safe integer, in ms) overrides
  it; unset or empty means the default. Any other value fails with
  `LockWaitInvalid`, so the run prints
  `DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer` and exits 2.
  A digit string above `Number.MAX_SAFE_INTEGER` also exits 2, because
  `Number` would round it or make it Infinity.
- The poll of a sync keeps the contention outcome of the former Promise poll:
  the deadline is on the wall clock (`Clock.currentTimeMillis`), the sync lock
  deadline starts before its lock folder is prepared, and one more try runs
  after the sleep that reaches the deadline. The root tier toggles poll on the
  monotonic clock and start no try after the deadline.
- Held past the bound: `KitLockHeld`, so the run prints
  `another docks-kit sync holds <path>; run sync again after it ends` and
  returns 1 before the pipeline.
- Every lock of a sync is an `Effect.acquireRelease` in one scope, so it goes
  when the scope closes: after the run, a failure, or an interrupt. An
  in-process interrupt during a bridged pass, the Bun bootstrap, or a started
  mutation waits until it settles, and the locks stay held until then. A
  SIGINT or SIGTERM ends the process at once, except inside a started mutation
  in `mutationRegion`, which `deferSignalExit` lets settle first (see
  § Dispatch Order), and the OS releases the locks with it. The interruption
  mask of the Bun bootstrap does not defer the signal handler, but a
  synchronous call, such as the removal of the installer folder, delays the
  handler until that call returns.
  (verify: `bunx vitest run cli/test/unit/syncLock.test.ts -t "keeps the sync lock and the omp folder locks until an interrupted Bun bootstrap settles"`, `bunx vitest run cli/test/unit/bridge.test.ts -t "ends an interrupted run only after the bridged Promise settles"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "finishes a started deploy write with its chmod"`, and `bunx vitest run cli/test/unit/syncLock.test.ts -t "lock wait deadline"`)

(verify: `bunx vitest run cli/test/unit/syncLock.test.ts -t "exits 1 with the held line and leaves HOME unchanged"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "takes no lock in a dry run"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "rejects an unknown argument with exit 2 before it takes the lock"`, `bunx vitest run cli/test/unit/engine-di.test.ts -t "with exit 2 before it takes a lock or writes an omp file"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "exits 2 when the lock wait is not a non-negative safe integer"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "DRY_RUN env global"`, and `bunx vitest run cli/test/unit/syncLock.test.ts -t "prints the help with -h and --help while another sync holds the lock"`)

Folder locks: two homes can share an omp folder (`PI_CODING_AGENT_DIR`,
`PI_CONFIG_DIR`, `XDG_DATA_HOME`, or a symlink). Their home locks differ, so
each writer of such a folder also takes `<folder>/.docks-kit-sync-lock.db`
(`scratch.ts folderSyncLockPath`).

- `engineSync` takes them after `parseArgs` and the sync lock, for the two
  folders of `ompSync.ts ompWriteFolders`: the omp agent folder and the omp
  data root. It resolves them once, under the sync lock, and passes them into
  `ompSync` (see `omp-sync-context`).
- `folderLockPaths` canonicalizes each folder without the need for it to
  exist: the real path (`realpathSync.native`) of its nearest existing
  ancestor (probed with `existsSync`), joined with the rest.
  It removes duplicates, keeps nested folders, and sorts by folder, so an
  ancestor comes before its descendants. Every run takes the locks in that
  order, after the home lock, so no two runs wait on each other in a cycle.
- A folder lock creates its missing folder (`FileSystem.makeDirectory`,
  recursive, mode 0700) just before the lock, so the locks of its ancestors in
  the set are already held. The mode applies only to the folders that the call
  creates: it runs no chmod, and the lock keeps the folder mode. The omp
  pipeline then runs `ensureDirectory` (mode 0700) under the locks.
- `homeAndFolderLocks(home, folders)` is a scoped Effect that composes the
  same sync lock and folder locks outside a sync run, one
  `Effect.acquireRelease` per lock. Each try (`kitLock.ts tryAcquireKitLock`)
  and its release run without interruption; only the sleep between two tries
  can be interrupted. It fails with `LockWaitInvalid`, `KitLockHeld`, or
  `LockAcquireError`, and needs `FileSystem`.
  `docks-kit --fast` and `docks-kit --ultrafast` use it for the omp agent
  folder (see `omp-sync-context`).
- A dry run (`ctx.dryRun`) takes no folder lock and creates no folder. The
  held line and the wait bound are those of the home lock.

(verify: `bunx vitest run cli/test/unit/syncLock.test.ts -t "takes one lock per real folder"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "shared omp agent folder"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "keeps the mode of a held omp agent folder and writes nothing into it"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "missing omp data root"`, `bunx vitest run cli/test/unit/syncLock.test.ts -t "takes no omp folder lock in a dry run"`, and `bunx vitest run cli/test/unit/folderLockCreate.test.ts -t "creates a missing folder and its parents with mode 0700"`)

### Direct Modes

| Invocation | Implementation | Behavior |
|-----------|----------------|----------|
| `toolchain check` | `modeToolchain` -> `report` | Prints the toolchain table. |
| `toolchain ensure bun` | `modeToolchain` -> `bunBootstrap` | Installs the pinned Bun release when Bun is missing. |
| `toolchain outdated [--refresh]` | `modeToolchain` -> `outdatedReport` | Compares each `verified` pin with the newest upstream release; report only. |

## Key Decisions

- Sync has no removal flag. The omp retired-key passes run on every sync
  (see `omp-sync-context`).
- Sync installs and updates no npm plugin. The retirement of the former
  `docks` marketplace plugins and the kit plugin link run in every real sync
  with git (see `omp-sync-context`).
- `ompSync` starts with the memoized Bun bootstrap (`bun.ts bunBootstrap`).

## Gotchas

- `docks-kit sync` always runs the omp pipeline. There is no harness
  selection and no target word.
- A held sync lock delays the checks that run under it, not the argument
  checks. The public CLI rejects a positional word (`docks-kit sync omp`:
  `Unexpected positional argument`, exit 1) and an unknown flag
  (`unknown flag <flag> for 'sync'`, exit 2) before the engine runs. On the
  raw engine channel, `parseArgs` runs before the lock: any argument that is
  not a `sync` flag prints `Unknown arg: <argument>` and exits 2, at once and
  without a `~/.cache/docks-kit/sync-lock.db`.
  (verify: `bunx vitest run cli/test/unit/removedNames.test.ts -t "refuses each sync target word as an unexpected positional argument"` and `bunx vitest run cli/test/unit/syncLock.test.ts -t "rejects an unknown argument with exit 2 before it takes the lock"`)
- Never take the sync lock again inside a run that already holds it. A
  second acquire in one process finds the lock held, waits the full bound, and
  exits 1.

## References

- `.agents/skills/sync-orchestration-context/references/flag-matrix.md` - the
  flag table, truth table, and layer scope.
- `.agents/skills/sync-orchestration-context/references/dispatch-flow.md` -
  entry chain, kit-home resolution, sync order, and idempotency.
