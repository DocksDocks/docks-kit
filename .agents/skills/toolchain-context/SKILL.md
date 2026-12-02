---
name: toolchain-context
description: "Use when modifying cli/src/commands/toolchain.ts MANAGED; cli/src/engine-native/modes.ts modeToolchain; cli/src/engine-native/toolchain.ts report, installedVersion, belowFloor, latestUpstream, or outdatedReport; cli/src/engine-native/bun.ts bunBootstrap; SoT/toolchain.json tool entries, verified pins, or upstream fields; or the Bun managed install. Not for the omp plugin pass (use omp-sync-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - path: cli/src/commands/toolchain.ts
      lines: "1-72"
    - path: cli/src/engine-native/modes.ts
      lines: "1-64"
    - path: cli/src/engine-native/toolchain.ts
      lines: "1-289"
    - path: cli/src/engine-native/bun.ts
      lines: "1-233"
    - path: cli/src/engine-native/deps.ts
      lines: "1-262"
    - path: cli/src/engine-native/kitDb.ts
      lines: "1-177"
    - path: cli/src/engine-native/ompSync.ts
      lines: "1-147"
    - path: cli/src/engine-native/sharedTypes.d.ts
      lines: "1-12"
    - path: SoT/toolchain.json
      lines: "1-15"
  updated: "2026-12-02"
---

# Toolchain Verified-Version Floors

`SoT/toolchain.json` is data; `toolchain.ts` owns manifest field reads, version
probes and comparison, and the doctor report table. `bun.ts bunBootstrap` owns
the only managed install.

The toolchain passes are Effects (#298): `present`, `installedVersion`,
`report`, `latestUpstream`, `outdatedReport`, and `bunBootstrap`, and also the
dependency methods `probe`, `version`, and `path` of `services.ts
DependencyManager`. Their calls into the process service (`exec.ts
HostProcess`), `kitDb.ts`, and the logger are Effects too (#297), with typed
errors; `home.ts engineHome` stays a plain function that returns the home
folder. A bounded version probe whose stop fails reads as no
version, because `captureWithin` gives `timed-out` (`toolchain check` prints
`unknown`); only a failed interrupt stop of a child is `ProcessStopFailed`
(`cli/src/engine-native/DESIGN.md` § Process service). `kitDb.ts` fails with `KitDbTooNew` or `KitDbFailed`, which `readCache` reads
as a cache miss and `writeCache` ignores. `field`, `isNewer`, and
`belowFloor` stay plain functions.

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
Version probes must be best-effort. A missing command or parse miss must return
an empty or unknown version and let `report` continue; it must not abort
unrelated sync work.
verify: `bunx vitest run cli/test/unit/toolchain.test.ts -t "unreadable version as unknown"`
(a stub `git --version` that exits 9 must report `unknown` and exit 0).
</constraint>

<constraint>
Never add a kit-driven floating install. Every kit-driven package install uses
the exact `verified` pin from `SoT/toolchain.json`. The exemptions and their
reasons live in that file's `$comment` (supply-chain stance). Any new install
surface, a new marketplace or plugin source included, needs a manifest pin first.
verify: `grep -rn '"verified")' cli/src/engine-native` lists every `verified`
read; each install site (`bun.ts`) must
appear there. `deps.ts` also appears: its Bun install hint prints the same pin
and installs nothing.
verify: `bunx vitest run cli/test/unit/deps.test.ts -t "pinned download-then-run Bun hint"`.
</constraint>

## Manifest Split

- `kind: check/managed` describes whether the tool is only reported or
  managed by the kit. `check` rows such as jq and curl are report-only;
  consumers decide whether a missing optional tool prevents an operation.
- `policy: present` installs a missing managed tool and leaves a present tool
  alone.
- `floor` is the minimum acceptable version. `report` marks an older install
  `below-floor`, and `toolchain.ts belowFloor` also gates the
  `toolchain ensure bun` warning. A row's `note` says where its floor comes
  from.
  verify: `bunx vitest run cli/test/unit/toolchain.test.ts -t "below the kit floor"`.
- `verified` is the kit-tested version shown in the doctor table and used for
  exact kit-driven installs.
- `pinnable` marks a managed tool whose bootstrap can install `verified` by
  exact tag.

## Report Flow

1. `field` reads manifest values without making the JSON shape part of callers.
2. `present` probes whether a tool exists.
3. `installedVersion` normalizes each tool's version output.
4. `isNewer` compares dotted versions for floor and verified status.
5. `report` prints the installed version against the manifest `floor` and
   `verified` columns.

verify: `bunx vitest run cli/test/unit/toolchain.test.ts -t "engine toolchain version report"`
(classifies `below-floor`, `above-verified`, and `unknown`).

## Outdated Report

`toolchain outdated [--refresh]` runs `modeToolchain` -> `outdatedReport`.

1. `outdatedReport` selects the manifest tools that have both `verified` and
   `upstream`, in manifest order. The lookups run at the same time
   (`Effect.all`, unbounded concurrency). Each lookup recovers its own lookup
   failure, so a failed lookup does not stop another lookup.
2. `latestUpstream` reads the kit cache (`kitDb.ts readCache`, key
   `upstream:<tool>`, max age `toolchain.ts UPSTREAM_CACHE_MS`) unless
   `--refresh` is set.
3. On a miss it reads the GitHub latest release tag of `upstream.github` with
   `tagPrefix` stripped (a tag without that prefix fails the lookup). GitHub
   is the only upstream source. `GITHUB_TOKEN` or `GH_TOKEN` adds a bearer
   token. The request and the body read run in one `Effect.tryPromise` under
   one 8 s deadline (`AbortSignal.timeout`).
4. Only a successful lookup is cached. A failure prints
   `lookup failed: <reason>` in the row, and the command still exits 0.
5. `isNewer(latest, verified)` sets `newer`; anything else is `current`.

The report never installs anything and never edits a pin. `toolchain check`
stays offline.
verify: `bunx vitest run cli/test/unit/toolchainOutdated.test.ts -t "toolchain outdated"`
(failed lookup still exits 0; a transport failure is retried, not cached; the
`spawned CLI` case runs `toolchain outdated` with every proxy variable set to a
local listener and proves that a fresh cache answers without a connection).

## Managed Install

| Tool | Owner | Notes |
|------|-------|-------|
| `bun` | `bun.ts bunBootstrap, per-engine-run memo` | Resolves an existing Bun or download-then-runs the pinned installer once per EngineNative invocation. The first call keeps the outcome in a run-owned `Deferred` (`Ctx.bunRuntime`). Each later or concurrent call of the same run waits for that outcome without interruption; each engine run has its own. The bootstrap runs as one uninterruptible region: it makes the temporary folder, runs the installer, and deletes the folder. When it cannot make or delete the folder, the run fails with `BunInstallFolderFailed` and the message of the file system error, in place of the installer outcome. Callers: `modes.ts modeToolchain` (`toolchain ensure bun`) and `ompSync.ts ompSync` (Bun bootstrap before the omp file deploys). |

verify: `grep -rn 'bunBootstrap(' cli/src/engine-native` lists the callers;
`bunx vitest run cli/test/unit/bun.test.ts -t "per-run Bun bootstrap"`.

## Gotchas

- `isNewer` is strictly newer; equal versions do not change report status.
- `report` is read-only. It never changes an installed version.
- `outdatedReport` uses the network. Tests inject `fetchImpl` (`FetchLike`)
  and never call the real registry or GitHub.
- Keep `cli/src/commands/toolchain.ts MANAGED` aligned with the `modeToolchain`
  ensure `switch`; both must name the same managed tools.
  The cue pins `MANAGED` to `bun` and proves that `ensure bun` reaches the
  `bun` case.
  verify: `bunx vitest run cli/test/unit/toolchain.test.ts -t "public toolchain ensure"`.
  Unprobed: no test fails on a new `modeToolchain` case that `MANAGED` lacks.
  Compare both lists by hand (verify: `grep -n "MANAGED = " cli/src/commands/toolchain.ts`
  and `grep -nE 'case "|managed tools only' cli/src/engine-native/modes.ts`).
- Installer downloads and pinned packages are supply-chain
  sensitive. Bump `verified` only after testing the release.
- The public CLI reaches Bun bootstrap only after the supported-host check
  (`engine.ts requireSupportedHost`).
  `bunBootstrap` checks curl only when Bun is actually missing.
