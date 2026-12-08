---
name: host-platform-context
description: "Use when modifying cli/src/engine-native/exec.ts HostProcess, capture, captureWithin, which; os/*.ts HostOs facts (invoke, executableSuffixes, installHint, bunInstaller) or os/targets.ts HOST_TARGETS; deps.ts DEPENDENCIES, findBun, resolveVersion; services.ts makeDependencyManager or the cli/src/services.ts Effect layers; atomicWrite.ts replaceFile or removeStaleTemporaries; processes.ts processExited; or logger.ts terminal lease. Covers Windows cmd-shim encoding, HostArgumentRefused, pathless-spawn refusal, the stop of a child on interrupt, bounded process-group kills, version-probe time limits, symlink-preserving atomic writes and the cleanup of their killed-write leftovers, and the host support matrix. Not for golden harness rules (use engine-native-context) or toolchain pins and the doctor table (use toolchain-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - cli/src/engine-native/exec.ts
    - cli/src/engine-native/deps.ts
    - cli/src/engine-native/os/types.ts
    - cli/src/engine-native/os/index.ts
    - cli/src/engine-native/os/posix.ts
    - cli/src/engine-native/os/linux.ts
    - cli/src/engine-native/os/darwin.ts
    - cli/src/engine-native/os/windows.ts
    - cli/src/engine-native/os/targets.ts
    - cli/src/engine-native/atomicWrite.ts
    - cli/src/engine-native/processes.ts
    - cli/src/engine-native/logger.ts
    - cli/src/engine-native/services.ts
    - cli/src/services.ts
  updated: "2026-12-07"
---

# Host Platform Layer

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
In `cli/src/engine-native`, `cli/src/engine.ts`, `cli/src/kitHome.ts`, and the commands `sync`, `update`, `tidy`, and `scratch`, start every child through `exec.ts HostProcess.run`. Never call `node:child_process` there directly: on Windows a pathless name lets the spawn search the current directory first, and a shim needs the verbatim-arguments flag that `run` sets with its argv. The agent docs, plan, and skill commands keep their own spawns.
</constraint>

<constraint>
`run` has two stop modes, the interrupt stop and the deadline stop. Keep them apart. `cli/src/engine-native/DESIGN.md` § Process service gives the rules per platform.
</constraint>

<constraint>
Rewrite a user file through `atomicWrite.ts replaceFile`. A hand-written tmp and rename replaces a symlink with a regular file and drops the permission bits.
</constraint>

<constraint>
Run an inherited-stdio child (an installer, a `sudo` prompt) as an Effect passed to `ctx.terminalLease.withExclusive`. With no lease, run the child Effect directly. Give such a child `group: "shared"`, so it keeps the terminal of the CLI.
</constraint>

Output channels, change detection, the missing-dependency warn shape, and the list of allowed direct `process.platform` reads: `cli/src/engine-native/DESIGN.md` § Output Policy and § Platform seam.

## Gotchas

| Good | Bad | Why |
|---|---|---|
| `removeStaleTemporaries(dir, owns)` with an `owns` that accepts only the targets the caller writes | A sweep of `*.tmp` by age, or of every dead-PID `*.tmp` in the folder | Another tool can use the same folder and a similar name. Only the writer of a target knows which temporary names are its own. |
| `p` used inside a function body in `os/windows.ts` | a top-level `p(...)` call in any `os/*.ts` module | `exec.ts` imports `./os`. `os/posix.ts` does not import `../exec` for this reason. |
| `stdio: ["ignore","pipe","pipe"]` before `processFailureSummary` | the default stdio | The default discards stderr, so the summary loses the `fatal:` line of git. |

- `deps.ts DependencySpec` has no requirement class. A missing tool gets one `warnMissing` line (`cli/src/engine-native/DESIGN.md` § Missing dependencies). An abort on a missing tool needs its own check at the call site and a test.
- Keep every new install hint download-then-run (root `AGENTS.md`, Rules).
- Test a host module on every runner through `hostOs("<id>")`, not through the current host.
- No unit test spawns a bare name on a POSIX host, where `run` passes the name unchanged.

## References

- `cli/src/engine-native/DESIGN.md` § Output Policy, § Platform seam, § Process service, § Platform Support.
