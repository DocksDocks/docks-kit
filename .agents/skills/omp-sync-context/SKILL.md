---
name: omp-sync-context
description: "Use when changing the omp harness of docks-kit: the omp sync pipeline (ompSync.ts, syncDispatch.ts engineSync), omp paths (ompPaths.ts), deploy, YAML merge, and retired-key prune of config.yml and models.yml (ompFileDeploy.ts, ompYaml.ts, ompRemovals.ts), the plugin pass and the docks marketplace retirement (ompPlugins.ts, ompKitPlugin.ts, ompChild.ts), the kit store kit.db (kitDb.ts), or the root tier toggles docks-kit --fast and --ultrafast (commands/root.ts, ompFastMode.ts). Covers the dry-run boundary, the pi-intercom notice, the omp folder locks and the omp child environment (ompWriteFolders, spawnOmp, toggleTierUnderLocks), and private file modes. Not for cross-cutting sync flags (use sync-orchestration-context) or tool pins (use toolchain-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - cli/src/engine-native/ompSync.ts
    - cli/src/engine-native/ompFileDeploy.ts
    - cli/src/engine-native/ompPlugins.ts
    - cli/src/engine-native/ompKitPlugin.ts
    - cli/src/engine-native/ompRemovals.ts
    - cli/src/engine-native/failures.ts
    - cli/src/engine-native/ompPaths.ts
    - cli/src/engine-native/ompYaml.ts
    - cli/src/engine-native/home.ts
    - cli/src/engine-native/kitDb.ts
    - cli/src/commands/root.ts
    - cli/src/engine-native/syncDispatch.ts
    - cli/src/engine-native/atomicWrite.ts
    - cli/src/engine-native/ompFastMode.ts
    - cli/src/engine-native/ompChild.ts
    - cli/src/engine-native/fileText.ts
  updated: "2026-12-02"
---

# omp Sync Context

EngineNative owns the omp config deployment, the plugin pass, the kit store,
and the root tier toggles.

<constraint>
Keep the two deployment roots: the `ompPaths` `agentDir` and the kit plugin
folder `~/.docks-kit/omp-plugin/`. Create directories with mode `0700` and
files with mode `0600`. Run `chmod` after each creation or write:
`FileSystem.makeDirectory` and `writeFileString` apply `mode` only when they
create the path. Run each write with its chmod, and each directory creation
with its chmod, as one started mutation (`sync-orchestration-context`
§ Signals).
</constraint>

<constraint>
Resolve every omp path through `ompPaths.ts ompPaths`, which mirrors upstream
`dirs.ts` `DirResolver`. Never join `ctx.home` with `.omp`. Resolve from the
environment and one existence probe, never from an omp subcommand, so a dry
run spawns nothing.
</constraint>

## When To Use

- Change `ompSync.ts` (`ompSync`, `ompSummary`, `ompNextSteps`).
- Change the YAML merges in `ompYaml.ts` or the retired-entry prune in
  `ompRemovals.ts`.
- Change omp path resolution, file modes, backups, or restart triggers.
- Change the plugin pass or the retirement of the former `docks` marketplace
  plugins.
- Change the kit store `kitDb.ts`.
- Change the root tier toggles (`commands/root.ts toggleTierUnderLocks`,
  `ompFastMode.ts`).

Use `sync-orchestration-context` for a sync flag. Use `toolchain-context` for
the omp binary floor.

## Deployment

A failed `FileSystem` operation of a pass fails the run with its
`PlatformError`, and a failed YAML merge or prune fails it with
`OmpYamlInvalid`. Only these failures do not fail the run:

- An existence probe counts every failure as absent.
- A failed read of the marketplace registry warns. `ENOENT` and `ENOTDIR` mean
  that the registry is missing.
- A failed removal of the retired upgrade log warns.

Read a file for a comparison or a parser through
`fileText.ts readTextKeepingBom`: `FileSystem.readFileString` drops a leading
byte order mark. Probe existence through `fileText.ts pathExists`, never
`FileSystem.exists`: on Windows, `exists` sees a symlink and not its target.

The kit plugin prune removes a file and an empty folder with `node:fs` calls
inside `Effect.try`, not with `FileSystem.remove`. `FileSystem` cannot remove
only an empty folder, and its Bun adapter reports `EPERM` as `EFAULT`.

Tests: `cli/test/unit/ompKitPlugin.test.ts`, `cli/test/unit/ompRemovals.test.ts`,
and `cli/test/unit/ompPaths.test.ts`.

### Folder Locks

Two homes can share an omp folder (`PI_CODING_AGENT_DIR`, a symlink,
`XDG_DATA_HOME`, or a `PI_CONFIG_DIR` with `..`), and their home locks differ.
So a writing sync also locks each folder of `ompSync.ts ompWriteFolders`: the
`agentDir` and the `dataRoot`. `sync-orchestration-context` § Sync Lock owns
the lock order.

- Resolve the folders once, under the sync lock, and pass them into `ompSync`.
  `ompSync` writes only into these folders. A second resolution could pick an
  XDG data folder that another sync created after the locks.
- Start every `omp` command through `ompChild.ts spawnOmp`, which keeps the
  child on the locked data root.
- `~/.docks-kit/omp-plugin` and the retired upgrade-log folder are under the
  home, so the home lock covers them.
- The root tier toggles (`commands/root.ts toggleTierUnderLocks`) check
  `<agentDir>/config.yml` before any lock. Then they write under the home lock
  and the `agentDir` lock (`syncDispatch.ts homeAndFolderLocks`).
- The locks cover the folder that the kit deploys into, not the target of a
  symlinked file. A lock in the target folder would put a lock file into a
  folder that the user manages, such as a dotfiles repository. Residual: two
  homes whose `config.yml` links to one shared file can overwrite the merge of
  each other.

Tests: `cli/test/unit/syncLock.test.ts` and `cli/test/unit/ompFastMode.test.ts`.

## Trigger Rules

omp loads `<agentDir>/AGENTS.md` only into main sessions and advisors, never
into task subagents (`omp://context-files.md`). Keep `SoT/.omp/AGENTS.md` to
main-session rules. Put a command rule that subagents need into a trigger rule
(Time Traveling Stream Rule, TTSR) in `SoT/.omp/plugin/rules/`. A trigger rule
only advises: the `bash.patterns` denies in `config.yml` still enforce.

Each rule has a regex `condition`, the scope `tool:bash, tool:eval` (eval code
can run a shell command through `sh()`), and `repeatMode: always`. omp tests
each condition on its main thread, on the partial argument buffer after each
streamed delta. On a match, omp aborts the call, injects the rule, and
retries. Write each condition to these rules:

- Never match a prefix of a correct command. End each checked token with a
  delimiter, never with the end anchor `$`.
- The buffer is the argument JSON text. The intent field `i` can come before
  or after `command`, and JSON white space can surround the colon, as in
  `{"command": "ls"}`.
- Start each condition, after an optional inline flag group, with the key
  prefix that `cli/docs/command-guards.md` shows. Only that prefix stays inside
  the `command` or `code` string. The rest of a condition can cross the closing
  quote.
- Read an escape pair (`\"`, `\\`) as one unit. Stop each scan at an unescaped
  `"` and at a newline (`\n`).
- Do not rely on the closing quote to stop a scan: the buffer often ends
  before it.
- Never start a condition with an unbounded lookbehind. It walks back over the
  whole buffer from each position.
- Make each scan after a command start one lazy walk that stops at its first
  event: `(?=(?<w>[\s\S]*?)(?=EVENT)BOUNDARY)\k<w>`. The events are the flag
  of the condition, a terminator, the end of the run, and the next command
  start. An event counts only when no odd run of backslashes comes before it.
  The lookahead does not backtrack after it matches, and the stop at the next
  command start keeps a line that repeats a command start linear.
- Never put a group loop inside a lookaround over text of unbounded length.
  JavaScriptCore then keeps each loop step until the match attempt ends, and
  the regex drops out of the JIT.
- Write shell white space as `(?:\s|\\t)`: a tab is `\t` in the buffer.
- Stop each scan that looks for an option at a ` -- ` word.

Add a wrong row for each new condition or branch, and a correct row for each
lookahead. A condition with a new shape needs a new input family in the
backtracking backstop (`cli/test/lib/ompTriggerBackstop.ts`). When you rewrite
a condition, run the old and the new condition on each buffer of the test
table, and make sure that both give the same result.

Tests: `cli/test/unit/ompTriggerRules.test.ts` and
`cli/test/unit/ompTriggerBackstop.test.ts`.

## References

- `references/yaml-merge.md`: the YAML merge and the retired-entry prune.
- `references/plugins-and-marketplace.md`: the plugin pass, its failures, and
  the pi-intercom notice. Read it before you change `ompPlugins.ts`.
- `references/state-and-launcher.md`: the kit store `kit.db` and the root tier
  toggles.
