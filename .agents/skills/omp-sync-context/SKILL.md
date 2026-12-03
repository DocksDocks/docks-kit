---
name: omp-sync-context
description: "Use when changing the omp harness of docks-kit: the omp sync pipeline (ompSync.ts, syncDispatch.ts engineSync), omp paths (ompPaths.ts), deploy, YAML merge, and retired-key prune of config.yml and models.yml (ompFileDeploy.ts, ompYaml.ts, ompRemovals.ts), the plugin pass and the docks marketplace retirement (ompPlugins.ts, ompKitPlugin.ts, ompChild.ts), the kit store kit.db (kitDb.ts), or the root tier toggles docks-kit --fast and --ultrafast (commands/root.ts, ompFastMode.ts). Covers the dry-run boundary, the pi-intercom notice, the omp folder locks and the omp child environment (ompWriteFolders, spawnOmp, toggleTierUnderLocks), and private file modes. Not for cross-cutting sync flags (use sync-orchestration-context) or tool pins (use toolchain-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - path: cli/src/engine-native/ompSync.ts
      lines: "1-147"
    - path: cli/src/engine-native/ompFileDeploy.ts
      lines: "1-126"
    - path: cli/src/engine-native/ompPlugins.ts
      lines: "1-413"
    - path: cli/src/engine-native/ompKitPlugin.ts
      lines: "1-158"
    - path: cli/src/engine-native/ompRemovals.ts
      lines: "1-460"
    - path: cli/src/engine-native/failures.ts
      lines: "1-19"
    - path: cli/src/engine-native/ompPaths.ts
      lines: "1-128"
    - path: cli/src/engine-native/ompYaml.ts
      lines: "1-255"
    - path: cli/src/engine-native/home.ts
      lines: "1-15"
    - path: cli/src/engine-native/kitDb.ts
      lines: "1-177"
    - path: cli/src/commands/root.ts
      lines: "1-150"
    - path: cli/src/engine-native/syncDispatch.ts
      lines: "1-215"
    - path: cli/src/engine-native/atomicWrite.ts
      lines: "1-123"
    - path: cli/src/engine-native/ompFastMode.ts
      lines: "1-63"
    - path: cli/src/engine-native/ompChild.ts
      lines: "1-35"
    - path: cli/src/engine-native/fileText.ts
      lines: "1-65"
  updated: "2026-12-02"
---

# omp Sync Context

EngineNative owns omp configuration deployment, plugin reconciliation, the kit store, and the root tier toggles.
Use this context for omp-specific behavior only.

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
Do not run any `omp` subcommand when `ctx.dryRun` is true.
Do not pass omp's own `--dry-run` option as a preview.
Print the planned action without invoking omp.
</constraint>

<constraint>
Preserve the two deployment roots and all private modes.
Create directories with mode `0700`.
Write files with mode `0600`.
Run `chmod` after each creation or write.
`FileSystem.makeDirectory` and `writeFileString` apply `mode` only when they
create a path.
Run each write or copy with its chmod, each directory creation with its
chmod, each removal, and each `replaceFile` call as one started mutation
(`signalGuard.ts mutationRegion`), so neither an interrupt nor a handled signal
ends the run between the write and its chmod.
</constraint>

The omp passes (`ompFileDeploy.ts`, `ompKitPlugin.ts`, `ompPlugins.ts`,
`ompRemovals.ts`, `ompChild.ts`, `ompPaths.ts`) are Effect code on the
`FileSystem` service, with typed failures. A failed `FileSystem` read, write,
copy, chmod, directory creation, listing, or `lstat` of a pass fails the run
with its `PlatformError`, and a YAML merge or prune fails with
`OmpYamlInvalid`. These failures do not fail the run:

- An existence probe counts every failure as absent.
- A failed read of the marketplace registry: `ENOENT` and `ENOTDIR` mean that
  the registry is missing, and any other error only warns.
- A failed removal of the retired upgrade log, or a failure of its status
  line, only warns (`ompPlugins.ts removeUpgradeLog`).

The kit plugin prune removes a stale file with `unlinkSync` and an empty
folder with `rmdirSync`, each inside `Effect.try`. A failed file removal fails
the run with `PluginFileRemoveFailed`, and a failed folder removal with
`PluginFolderRemoveFailed`; each keeps the Node error and its message.
`FileSystem` has no removal of an empty folder alone, and the
`FileSystem.remove` adapter of Bun 1.4.5 reports `EPERM` as `EFAULT`.

The calls of the passes into `atomicWrite.ts`, the process service
(`exec.ts HostProcess`, through `ompChild.ts spawnOmp`), and the logger (also
through `recordFailure` and `deps.warnMissing`) are Effects (#297), and so are
the dependency probes (#298). An interrupt stops a running `omp` child as
the process service says (`cli/src/engine-native/DESIGN.md` § Process
service: on POSIX the stop waits until its group is gone, and on Windows until
the `omp` child exited, not its descendants); a started write settles first
(`signalGuard.ts mutationRegion`).
Every text read that a comparison or a parser uses goes through
`fileText.ts readTextKeepingBom`, which keeps a leading byte order mark, as
`readFileSync(path, "utf8")` did; `FileSystem.readFileString` drops it.
Every existence probe goes through `fileText.ts pathExists`, which follows a
symlink on every platform (`FileSystem.stat`), so a link to a missing target
is absent, and counts every failure as absent, as the synchronous `node:fs`
probe did. Do not use `FileSystem.exists`: on Windows it sees the link and
not its target.

<constraint>
Resolve every omp path through `ompPaths.ts ompPaths`, which mirrors upstream
`dirs.ts` `DirResolver`. Never join `ctx.home` with `.omp`.
`PI_CONFIG_DIR` is a root dirname under home, not a path.
`OMP_PROFILE` wins over `PI_PROFILE` whenever it is defined, including when it
is empty; an invalid or reserved name degrades to the default profile.
A named profile relocates the config root to `profiles/<name>`.
`PI_CODING_AGENT_DIR` replaces the agent directory for the default profile
only, after `path.resolve` normalization. The default profile ignores a value
that equals `<config root>/profiles/<PI_PROFILE>/agent`, because omp exports
that value in a profile session. While an override is active, XDG is disabled.
The agent directory never moves under XDG; only `dataRoot` does, on Linux and
macOS, and only when the probed final candidate exists, whatever its type.
Deploy `AGENTS.md`, `config.yml`, `models.yml`, and `mcp.json` to `agentDir`, and read
the active `marketplaces.json` from `dataRoot`.
Resolution stays env plus an existence probe of the final candidate
(`fileText.ts pathExists`), so a dry run runs no omp subcommand. The probe
checks existence only, not the type: when a folder above the candidate is a
file, the candidate is absent and `dataRoot` falls back to the config root,
but when the candidate itself is a file, `dataRoot` is that path.
`ompPaths` is an Effect; the path math stays plain.
</constraint>

Plugin identity, the marketplace registry states of the retirement, the probe
guard, and failure reporting are constraints too. Read
`references/plugins-and-marketplace.md` before you change `ompPlugins.ts`.

Verify path resolution:
`bunx vitest run cli/test/unit/ompPaths.test.ts -t "disables XDG while a PI_CODING_AGENT_DIR override is active"`
and `bunx vitest run cli/test/unit/ompPaths.test.ts -t "prefers OMP_PROFILE even when empty, and otherwise falls back to PI_PROFILE"`.

## When To Use

- Change `ompSync`, `ompSummary`, or `ompNextSteps` in `ompSync.ts`.
- Change `mergeOmpConfig`, `mergeOmpModels`, or the shared `mergeYamlDocuments` core in `ompYaml.ts`.
- Change omp path resolution in `ompPaths.ts` — `ompPaths`.
- Change omp deployment file modes, backups, or restart triggers.
- Change the retired-entry prune in `ompRemovals.ts` — `syncOmpRemovals` or `syncOmpModelRemovals`.
- Change omp plugin reconciliation or the retirement of the former `docks` marketplace plugins.
- Change the kit store in `kitDb.ts` — `withKitDb`, `MIGRATIONS`, `readCache`, or `writeCache`.
- Change the root tier toggles in `cli/src/commands/root.ts` — `toggleTierUnderLocks` — or in `ompFastMode.ts`.
- Change the omp pipeline call in `syncDispatch.ts` — `engineSync`.

Use `sync-orchestration-context` for a sync flag.
Use `toolchain-context` for the omp binary floor.

## Deployment Ownership

Treat each Source of Truth file as kit-owned input.
Keep user-only keys through both the `config.yml` and `models.yml` merges.
Replace the other two deployed files as whole files.

| Source | Deployed target | Root rule |
|---|---|---|
| `SoT/.omp/AGENTS.md` | `<agentDir>/AGENTS.md` | Take `agentDir` from `ompPaths`. |
| `SoT/.omp/mcp.json` | `<agentDir>/mcp.json` | Take `agentDir` from `ompPaths`. |
| `SoT/.omp/config.yml` | `<agentDir>/config.yml` | Take `agentDir` from `ompPaths`. |
| `SoT/.omp/models.yml` | `<agentDir>/models.yml` | Take `agentDir` from `ompPaths`. |
| `SoT/.omp/plugin/**` (payload prefix) | `~/.docks-kit/omp-plugin/` | Kit-owned: `ompKitPlugin.ts syncKitPlugin` writes each file only when it differs, sets `package.json` `version` to the kit version, removes files that the payload no longer lists, and keeps no backups. |

omp loads `<agentDir>/AGENTS.md` only into main sessions and advisors, never
into task subagents (`omp://context-files.md`).
Keep `SoT/.omp/AGENTS.md` to main-session rules.
Put a command rule that subagents need into a trigger rule (Time Traveling
Stream Rule, TTSR) in `SoT/.omp/plugin/rules/`.
omp's `omp-plugins` provider loads `rules/*.md` from the linked kit plugin
root.
Each rule has a regex `condition`, the scope `tool:bash, tool:eval`, and
`repeatMode: always`.
Eval is in scope because eval code can run a shell command through `sh()`.
omp aborts a matching tool call before it runs, injects the rule, and retries.
omp tests each condition on the partial argument buffer after each streamed
delta.
So a condition must not match a prefix of a correct command.
End each checked token with a delimiter, never with the end anchor `$`.
The buffer is the argument JSON text, and the intent field `i` can come
before or after `command`.
A provider can put JSON white space around the colon, as in
`{"command": "ls"}`.
Start each condition, after an optional inline flag group, with the forward
key prefix that `cli/docs/command-guards.md` shows:
`"(?:command|code)"\s*:\s*"[^"\\]*?` and an escape loop that takes up to 8
escape pairs per step.
So the key prefix starts at the `command` or `code` key and stays inside that
string.
Only the prefix gives this guarantee: the rest of a condition can cross the
closing quote, as the `Bun.file` condition of `file-removal.md` does on
`{"code":"Bun.file(","i":").delete("}`.
omp's `Matched:` excerpt is a bounded window around the match start: up to
60 characters before it, and a long match is cut at 180 characters from its
start.
So in a long call the trigger can be outside the excerpt.
Make each scan read an escape pair (`\"`, `\\`) as one unit and stop at an
unescaped `"` and at a newline (`\n`).
Never start a condition with an unbounded lookbehind.
omp tests each condition on its main thread.
A leading lookbehind walks back over the whole buffer from each position, so
a 20 KB call froze the session for seconds, and past the JavaScriptCore match
limit the rule did not fire.
Make each scan after a command start one lazy walk that stops at its first
event: `(?=(?<w>[\s\S]*?)(?=EVENT)BOUNDARY)\k<w>`.
The events are the flag of the condition, a terminator, the end of the run,
and the next command start.
An event counts only when no odd run of backslashes comes before it.
The lookahead does not backtrack after it matches, so the walk stays frozen.
The stop at the next command start keeps a line that repeats a command
start linear, because the scan of that later start reads the rest.
Never put a group loop inside a lookaround over text of unbounded length.
JavaScriptCore then keeps each loop step until the match attempt ends, and
the regex drops out of the JIT.
Do not rely on the closing quote to stop a scan.
omp tests each streamed delta, so the buffer often stops before that quote.
Write shell white space as `(?:\s|\\t)`, because a tab is `\t` in the buffer.
Make each scan that looks for an option stop at a ` -- ` word.
Add a wrong row for each new condition or branch, and a correct row for each
lookahead.
The test fails when a condition has no wrong row that fires it, or when a
rule has another repeat mode.
The `bash.patterns` denies in `config.yml` still enforce.

Verify the conditions: `bunx vitest run cli/test/unit/ompTriggerRules.test.ts cli/test/unit/ompTriggerBackstop.test.ts`.
The first file holds the shape guard, which checks only the key prefix and
that no `|` stands outside every group.
The second file runs the Bun backstop (`cli/test/lib/ompTriggerBackstop.ts`), which tests the measured
input families for linear time in JavaScriptCore: a time budget, a fire
check, scaling with the JIT off, and dense and head-and-run lines with the
JIT on, in bash, open bash, and Python.
A condition can still backtrack on a run that no generator holds, so a new
condition needs a new family when its shape is new.
The 64 KB time must stay at most 8 times the 16 KB time plus 15 ms, and at
most 100 ms.
When you rewrite a condition, run the old and the new condition on each
buffer of the test table, and make sure that both give the same result.

Create the `ompPaths` `agentDir` only outside dry-run mode.
Back up a differing deployed file before replacement.
The retired-entry prune shares the backup of the merge that runs before it in
the same sync (see `references/yaml-merge.md`).
Set every backup file to mode `0600`.
Replace a merged or pruned `config.yml` or `models.yml` through
`atomicWrite.ts replaceFile` with mode `0600`. The temporary file and rename
keep a symlinked target as a link. `ompFastMode.ts toggleDeployedOpenAiTier`
writes `config.yml` the same way.

Verify the symlink rule:
`bunx vitest run cli/test/unit/ompRemovals.test.ts -t "merges a symlinked config.yml into the link target and keeps the link"`
and `bunx vitest run cli/test/unit/ompFastMode.test.ts -t "keeps a symlinked config.yml a link"`.

### Folder Locks

Two homes can share an omp folder through `PI_CODING_AGENT_DIR`, a symlink,
`XDG_DATA_HOME`, or a `PI_CONFIG_DIR` with `..`. Their home locks differ.
So a writing sync also takes `<folder>/.docks-kit-sync-lock.db` in each
folder of `ompSync.ts ompWriteFolders`: the `ompPaths` `agentDir` and the
`ompPaths` `dataRoot`.

- `syncDispatch.ts lockedSync` calls `ompWriteFolders` once, after the sync
  lock and before the folder locks, and passes the result into `ompSync`; a
  dry run (`engineSync`) resolves them the same way and takes no lock.
  `ompSync` writes only into these locked folders. A second resolution could
  pick the XDG data folder of the active profile (`$XDG_DATA_HOME/omp`, or
  `$XDG_DATA_HOME/omp/profiles/<name>` for a named profile) that another sync
  created after the locks.
- Every `omp` command of the plugin pass starts through
  `ompChild.ts spawnOmp`. When the locked data root is the config root, the
  child gets no `XDG_DATA_HOME`, so the omp resolver keeps the locked root.
  When the locked data root is the XDG root, the child keeps the environment
  of the sync. This applies on the default profile and on named profiles.
- At the end of a writing run, still under the locks, `ompSync` resolves the
  data root again with `ompPaths` and the environment of the sync. When it
  differs from the locked root, a later omp process would not see the
  plugins. So `ompSync` records `omp data root moved to <root> during the
  sync; run docks-kit sync again` through `failures.ts recordFailure`, and the
  sync exits 1. The next sync locks and fills the new root.
- The data root is locked also when it is missing. The lock step then creates
  it under the locks of its ancestors in the set. With an overridden
  `agentDir`, an empty `<home>/<PI_CONFIG_DIR|.omp>` folder can appear.
- `~/.docks-kit/omp-plugin` and the retired upgrade-log folder that each sync
  removes stay under the home, so the home lock covers them.
- `commands/root.ts toggleTierUnderLocks` checks `<agentDir>/config.yml` before
  any lock (`ompFastMode.ts requireDeployedConfig`). A missing file exits 2,
  and the run creates no omp folder. Otherwise it runs `docks-kit --fast` or
  `--ultrafast` under the home sync lock and always the `agentDir` lock
  (`syncDispatch.ts homeAndFolderLocks`, a scoped Effect), with the wait and
  the held line of a sync. A `TierToggleError` (a refusal that leaves
  `config.yml` unchanged) or `LockWaitInvalid` (before any lock) exits 2;
  `KitLockHeld`, `LockAcquireError`, `ConfigWriteError`, or a failed read
  exits 1.
- The locks cover the folder that the kit deploys into, not the target of a
  symlinked file. A lock in the target folder would put a lock file into a
  folder that the user manages, such as a dotfiles repository. Residual: two
  homes whose `config.yml` (or another deployed file) links to one shared
  file can overwrite the merge of each other.
- A dry run takes no folder lock. `sync-orchestration-context` owns the lock
  order and the folder creation rule.

Verify: `bunx vitest run cli/test/unit/syncLock.test.ts -t "shared omp agent folder"`,
`bunx vitest run cli/test/unit/syncLock.test.ts -t "shared omp data root"`,
`bunx vitest run cli/test/unit/syncLock.test.ts -t "keeps each omp child on the locked config root"`,
and `bunx vitest run cli/test/unit/ompFastMode.test.ts -t "--fast under the folder lock"`.

### Private Mode Pattern

```ts
// BAD — mode does not repair an existing permissive path, and an interrupt
// or a signal can end the run between the write and the chmod.
yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
yield* fs.writeFileString(target, content, { mode: 0o600 })
yield* fs.chmod(target, 0o600)

// GOOD — chmod enforces the private mode, and each pair is one started mutation.
yield* mutationRegion(
  Effect.andThen(fs.makeDirectory(directory, { recursive: true, mode: 0o700 }), fs.chmod(directory, 0o700)),
)
yield* mutationRegion(
  Effect.andThen(fs.writeFileString(target, content, { mode: 0o600 }), fs.chmod(target, 0o600)),
)
```

Verify the private modes and the kit plugin rules:
`bunx vitest run cli/test/unit/ompKitPlugin.test.ts -t "writes the plugin package with the kit version and private modes"`
and `bunx vitest run cli/test/unit/ompKitPlugin.test.ts -t "removes stale files and empty directories from the plugin directory"`.
Verify the mutation region:
`bunx vitest run cli/test/unit/syncLock.test.ts -t "finishes a started deploy write with its chmod"`
and `bunx vitest run cli/test/unit/syncSignals.test.ts -t "between a deploy write and its chmod"`.

## References

- `references/yaml-merge.md` - YAML merge contract and the retired-entry prune.
- `references/plugins-and-marketplace.md` - plugin constraints, the retirement of the former marketplace plugins, inventory contract, dry-run rules, and the pi-intercom notice.
- `references/state-and-launcher.md` - kit.db store (schema, migrations, unused tables, too-new refusal, cache) and the root tier toggles.

## Change Checklist

1. Read every affected function before changing its contract.
2. Preserve both deployment roots.
3. Preserve explicit chmod calls after writes.
4. Preserve recursive mapping merge and wildcard pruning.
5. Verify retired marketplace plugin identity through `id` and `scope`.
6. Verify npm identity through `name`; keep a row without a `version`.
7. Keep every omp subprocess behind the dry-run boundary.
8. Test the pi-intercom notice with a registry row, a row without a version, and no row.
9. Keep sync free of prompts and kit.db writes.
10. Use durable module, function, and semantic anchors in tests or notes.
