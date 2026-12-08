# CLI and EngineNative (cli/)

The `docks-kit` CLI: Effect commands in `cli/src/`, the EngineNative sync engine in `cli/src/engine-native/`, the `docks-kit docs` topics in `cli/docs/`, build scripts in `cli/scripts/`, and the unit and golden suites in `cli/test/`. Read this file before you edit a file under `cli/` or `SoT/`. The engine contract is in `cli/src/engine-native/DESIGN.md`.

## Engine and CLI

- Make every sync step safe to run again: a second sync with no SoT change changes nothing.
- Decide for each new harness-CLI call whether its failure is a failure or a skip. Record a failure with `failures.ts recordFailure`, so the sync lists it and exits 1. A skip, such as a missing tool, only warns and exits 0.
- Give each axis module one concern. Keep the earlier exports of the orchestrators (`ompSync.ts`, `index.ts`, `argv.ts`, `parseArgs.ts`). Put a shared shape in `sharedTypes.d.ts`, never in a second local copy.
- Check Effect call shapes against the installed declarations under `node_modules/effect/dist/`, never from memory. `effect/cli`, `effect/Terminal`, `BunRuntime`, and `BunServices` are `@stability unstable`, so a minor Effect release can break them.
- Add a kit store change as a new entry at the end of `kitDb.ts MIGRATIONS`. Never edit an earlier migration.
- `package.json` `files` publishes `cli/src` and `cli/docs`: each file there ships in the npm package.

## Tests

- `test:changed` and `test:since` do not follow subprocess inputs, YAML, SoT data, or shell scripts. Run the unfiltered suite before you land.
- The spawning suites run a prebuilt bundle of `cli/src/main.ts`. Set `DOCKS_KIT_TEST_CLI_ENTRY=<repo>/cli/src/main.ts` to run them against the source and get a real stack trace.

## SoT

- omp loads `SoT/.omp/AGENTS.md` into main sessions only, never into task subagents. Put a command rule that subagents need into a kit plugin trigger rule (`SoT/.omp/plugin/rules/`).
- Ship in `SoT/.omp/config.yml` only keys whose value differs from the omp default.
- Under omp's default approval mode, a command that no deny rule matches runs, and a subagent rejects every prompt. So only a `bash.patterns` deny rule stops a command in every session. Retire a kit rule through `ompRemovals.ts OMP_RETIRED_BASH_RULES`, because the merge keeps a deployed rule that the SoT stops shipping.
- The `models.yml` merge keeps the user's keys. Never replace a whole deployed file.
- Change a compaction setting together with its derivation in `cli/docs/omp-context.md`.
- For a new trigger rule, add its wrong forms and its correct forms to `cli/test/lib/ompTriggerCases.ts`. The tests check that each wrong form fires; only you can check that the correct forms stay quiet.
- Sync never installs or upgrades the omp CLI. `omp update` or the external manager of the install owns it.

<!-- machine-readable drift aid — `audit` reads `sources:` to scope its content check -->
## tree (metadata)
- sources: `cli/src/engine-native/` (ompSync, ompRemovals, kitDb, failures, sharedTypes.d), `cli/src/engine.ts`, `cli/test/lib/cliEntry.ts`, `cli/test/lib/ompTriggerCases.ts`, `cli/src/engine-native/DESIGN.md`, `package.json`, `SoT/.omp/`, `cli/docs/`
