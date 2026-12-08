---
name: toolchain-context
description: "Use when modifying cli/src/commands/toolchain.ts MANAGED; cli/src/engine-native/modes.ts modeToolchain; cli/src/engine-native/toolchain.ts report, installedVersion, belowFloor, latestUpstream, or outdatedReport; cli/src/engine-native/bun.ts bunBootstrap; SoT/toolchain.json tool entries, verified pins, or upstream fields; or the Bun managed install. Not for the omp plugin pass (use omp-sync-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - cli/src/commands/toolchain.ts
    - cli/src/engine-native/modes.ts
    - cli/src/engine-native/toolchain.ts
    - cli/src/engine-native/bun.ts
    - cli/src/engine-native/deps.ts
    - cli/src/engine-native/kitDb.ts
    - cli/src/engine-native/ompSync.ts
    - cli/src/engine-native/sharedTypes.d.ts
    - SoT/toolchain.json
  updated: "2026-12-02"
---

# Toolchain Verified-Version Floors

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
Never add a kit-driven floating install. Every kit-driven package install uses
the exact `verified` pin from `SoT/toolchain.json`. The `$comment` of that file
gives the exemptions and their reasons. A new install surface, a new
marketplace or plugin source included, needs a manifest pin first.
</constraint>

## Gotchas

- Installer downloads and pinned packages are supply-chain sensitive. Bump
  `verified` only after you test the release.
- `report` and `toolchain outdated` never install anything and never edit a
  pin. `toolchain check` stays offline.
- `outdatedReport` uses the network. Tests inject `fetchImpl` and never call
  the real registry or GitHub.
- Keep `cli/src/commands/toolchain.ts MANAGED` aligned with the ensure `switch`
  of `modes.ts modeToolchain`. No test fails on a new case that `MANAGED`
  lacks.
