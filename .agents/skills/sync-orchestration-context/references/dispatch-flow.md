# Dispatch Flow - docks-kit to EngineNative

## Critical Constraints

- Mutating commands route through `cli/src/engine.ts`, which runs
  `runEngineNative` in-process.
- The harness-only raw channel is `DOCKS_KIT_ENGINE=native-raw`; public users
  should not be routed through it.
- Only the `main.ts` `native-raw` branch passes `{ envGlobals: true }` to
  `runEngineNative`. Only that channel honors the unprefixed env globals that
  `engineCtx.ts makeCtx` reads (`DRY_RUN` and `DOCKS_KIT_VERBOSE`);
  `engine.ts engine` passes `{ envGlobals: false }`.
  (verify: `bunx vitest run cli/test/unit/envGlobals.test.ts -t "ignores env globals unless the raw channel enables them"`)
- `DOCKS_KIT_ENGINE` set to `bash` exits 2 with the removed-engine recovery
  message. It is not a fallback selector.
- SoT comes from the embedded payload (`payload.ts payloadText`/`payloadBytes`).
  No sync step reads kit files from disk.

## Entry Chain

```text
./docks-kit
|-- reject a host outside the support matrix
`-- Bun from source                  never a file in cli/dist/
    |-- find_bun and bootstrap Bun when needed
    |-- bun install --frozen-lockfile when node_modules/effect is absent
    `-- bun cli/src/main.ts "$@"
        |-- DOCKS_KIT_ENGINE=native-raw
        |   `-- runEngineNative(rawArgs, { envGlobals: true })   run with the live layers and
        |                                                         BunServices.layer
        `-- prepareArgv(argv)                        argv.ts; argvValidate.ts rejects with exit 2
            `-- Effect CLI root command                 subcommands: argv.ts COMMANDS
                `-- mutating commands call engine(args)
                    `-- cli/src/engine.ts
                        `-- yield* runEngineNative(args, { envGlobals: false })
```

`runEngineNative` is an Effect that succeeds with the exit code. Its services
come from the layers that `main.ts` provides (`cli/src/services.ts
engineServicesLayer` and `BunServices.layer`); it takes no services
parameter. A failed run (`index.ts EngineFailure`) or a defect, such as a
stream write error, prints the message of the original failure:
`engine.ts engineFailureDetail` gives it to the `CliError.UserError` of the
public seam and to the `docks-kit raw operation '<operation>' failed:` line of
the raw channel.
(verify: `bunx vitest run cli/test/unit/engine.test.ts -t "maps a defect of the run"`)

`kitHome()` (`kitHome.ts resolveKitHome`) identifies a kit root by a
`package.json` whose `name` is `docks-kit`. It checks `DOCKS_KIT_HOME` first.
Next, it takes the nearest such ancestor of the module directory or the cwd,
in that order. Last, it falls back to the executable directory.
`ctx.repoDir` holds the result for display only.
`kitHome()` also selects the update target (`commands/update.ts`) and the
checkout that `commands/sync.ts updateNudge` checks. `updateNudge` starts
`git` through `exec.ts spawnHost`, so a Windows host never runs a `git.exe`
from the current directory.
(verify: `bunx vitest run cli/test/unit/kitHome.test.ts -t "resolveKitHome"` and `bunx vitest run cli/test/unit/syncUpdateNudge.test.ts -t "runs git through spawnHost"`)

## Sync Execution Order

```text
runEngineNative(argv, options?)                   index.ts; an Effect
|-- makeCtx({ logger, deps, platform }, ...)     engineCtx.ts; env globals only when true;
|                                                 kitHome() failure: KitHomeInvalid
|-- mode selection in index.ts runEngineNative, with EngineContext = ctx
|   |-- toolchain -> modeToolchain(args)          modes.ts; no lock
|   `-- sync/default -> engineSync(args)          syncDispatch.ts
|       |-- parseArgs(args)                       flags only, before any lock; any other
|       |                                         word: UsageRefused; -h, --help: HelpShown
|       |-- dry run (--dry-run or DRY_RUN): ompWriteFolders, then runPipeline; no lock
|       `-- Effect.scoped, one scope for every lock
|           |-- sync lock                         ~/.cache/docks-kit/sync-lock.db; invalid
|           |                                     wait: LockWaitInvalid
|           |-- ompWriteFolders()                 resolved once, under the sync lock; ompSync
|           |                                     and its omp children use the result
|           |-- folder locks                      <folder>/.docks-kit-sync-lock.db of the
|           |                                     ompWriteFolders agent and data root
|           |                                     folders; canonical, sorted
|           |                                     ancestor-first; a missing folder is made
|           |                                     under the locks of its ancestors in the
|           |                                     set
|           `-- runPipeline(omp)
|               |-- ompSync(omp)                  ompSync.ts; a failure skips the summary; the
|               |                                 Effect.onError handler of runPipeline
|               |                                 prints the `--- Failures ---` ledger only when entries were recorded and the cause is not interrupt-only;
|               |                                 the failure ends the run
|               |-- "--- Sync complete ---" summary
|               |-- omp next steps
|               `-- "--- Failures ---" ledger when recordFailure ran; returns 1
|           the scope releases each lock: after the run, a failure, or an interrupt;
|           KitLockHeld: held line, returns 1
`-- HelpShown: 0; UsageRefused and LockWaitInvalid: the message, then 2
```

Each call from this Effect code into a module that a later child of plan
#290 moves (`home.ts`, `../kitHome.ts`, the logger, the atomic writer, and
the `exec.ts` spawns) goes through `bridge.ts bridgeSync` or
`bridgePromise`. A bridged step runs without interruption, so an interrupt
of a sync waits until it settles, and the scope keeps the sync lock and the
folder locks until then; a throw or a rejection is `LegacyStepFailed`.
The omp passes themselves are Effect code since #296 and are not bridged:
`ompFileDeploy.ts`, `ompKitPlugin.ts`, `ompPlugins.ts`, `ompRemovals.ts`,
`ompPaths.ts`, and `ompChild.ts`. The YAML merges `ompYaml.ts
mergeOmpConfig` and `mergeOmpModels` are not Effect passes: they are plain
functions that return an `effect/Result` with an `OmpYamlInvalid` failure,
and `ompFileDeploy.ts syncMergedYaml` converts that result with
`Effect.fromResult`. Each started mutation of a pass runs in
`signalGuard.ts mutationRegion`, uninterruptible and inside
`deferSignalExit`. The ledger stays a plain append (`failures.ts
recordFailure`); the plugin pass and `ompSync` call it through `bridgeSync`
until #297, because its warning goes through the logger.
The toolchain passes are Effect code since #298 and are not bridged:
`toolchain.ts`, `deps.ts` (the dependency probes), and `bun.ts` (not bridged).
The Bun bootstrap runs as one uninterruptible region, so an in-process
interrupt of a sync also waits until it ends. That region is a fiber
interruption mask only, not a `mutationRegion`, and it does not defer the
signal handler: a SIGINT or SIGTERM during the bootstrap ends the process as
soon as the handler runs. A synchronous call blocks the handler until it
returns, so a signal during the `rmSync` removal of the installer folder ends
the process only after the removal ends.
(verify: `bunx vitest run cli/test/unit/syncLock.test.ts -t "keeps the sync lock and the omp folder locks until an interrupted Bun bootstrap settles"`
for the Bun bootstrap, and `bunx vitest run cli/test/unit/bridge.test.ts -t "ends an interrupted run only after the bridged Promise settles"`
for a bridged step)

`ompSync` owns its step order. Read the function body, not a copy here
(verify: `sed -n '/^export const ompSync/,/^});/p' cli/src/engine-native/ompSync.ts`).
The order rules that matter:

- `ompSync` starts with `bun.ts bunBootstrap`. The run-owned `Deferred`
  `ctx.bunRuntime` keeps its outcome, so the engine run bootstraps Bun once.
- A writing sync runs under the sync lock and the folder locks, so two syncs
  never run the read-modify-write of one file at the same time. `SKILL.md`
  § Sync Lock owns the lock rules.

## Direct Modes

`.agents/skills/sync-orchestration-context/SKILL.md` § Direct Modes owns the
mode table. `toolchain-context` owns the toolchain operations.

## Idempotency Invariants

| Step | Pre-check |
|------|-----------|
| omp retired marketplace plugin uninstall | A `scope: "user"` row of `docks@docks` or `plan-lifecycle@docks` in the `omp plugin list --json` inventory; a project-scope row only warns, and an unreadable inventory skips the retirement (`ompPlugins.ts retireMarketplacePlugins`). |
| omp docks marketplace remove | No user uninstall failed, and the active registry lists `docks`, or no active registry exists and the legacy registry lists it; an unreadable registry only warns (`ompPlugins.ts docksRegistryState`). |
| omp kit plugin link | The `docks-kit-omp` npm row is missing, or its `path` does not resolve to the kit plugin directory (`ompPlugins.ts syncPlugins`). |
