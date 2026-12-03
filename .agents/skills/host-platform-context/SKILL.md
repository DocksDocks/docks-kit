---
name: host-platform-context
description: "Use when modifying cli/src/engine-native/exec.ts HostProcess, capture, captureWithin, which; os/*.ts HostOs facts (invoke, executableSuffixes, installHint, bunInstaller) or os/targets.ts HOST_TARGETS; deps.ts DEPENDENCIES, findBun, resolveVersion; services.ts makeDependencyManager or the cli/src/services.ts Effect layers; atomicWrite.ts replaceFile, replaceTextIfChanged, or removeStaleTemporaries; processes.ts processExited; or logger.ts terminal lease. Covers Windows cmd-shim encoding, HostArgumentRefused, pathless-spawn refusal, the stop of a child on interrupt, bounded process-group kills, version-probe time limits, symlink-preserving atomic writes and the cleanup of their killed-write leftovers, and the host support matrix. Not for golden harness rules (use engine-native-context) or toolchain pins and the doctor table (use toolchain-context)."
user-invocable: false
metadata:
  pattern: tool-wrapper
  source_files:
    - path: cli/src/engine-native/exec.ts
      lines: "1-726"
    - path: cli/src/engine-native/deps.ts
      lines: "1-262"
    - path: cli/src/engine-native/os/types.ts
      lines: "1-40"
    - path: cli/src/engine-native/os/index.ts
      lines: "1-41"
    - path: cli/src/engine-native/os/posix.ts
      lines: "1-38"
    - path: cli/src/engine-native/os/linux.ts
      lines: "1-12"
    - path: cli/src/engine-native/os/darwin.ts
      lines: "1-12"
    - path: cli/src/engine-native/os/windows.ts
      lines: "1-134"
    - path: cli/src/engine-native/os/targets.ts
      lines: "1-64"
    - path: cli/src/engine-native/atomicWrite.ts
      lines: "1-216"
    - path: cli/src/engine-native/processes.ts
      lines: "1-20"
    - path: cli/src/engine-native/logger.ts
      lines: "1-480"
    - path: cli/src/engine-native/services.ts
      lines: "1-101"
    - path: cli/src/services.ts
      lines: "1-42"
  updated: "2026-12-03"
---

# Host Platform Layer

Pointers here name concepts, not coordinates — if a path or symbol moved, trust the stated purpose and re-locate it (grep the symbol) before acting.

<constraint>
In `cli/src/engine-native`, `cli/src/engine.ts`, `cli/src/kitHome.ts`, and the commands `sync`, `update`, `tidy`, and `scratch`, start every child with the process service `exec.ts HostProcess.run` (an Effect; the live layer is `HostProcess.layer`, and tests give a recording `HostProcess.of`). Never call `node:child_process` there directly for a tool resolved by name. The agent docs, plan, and skill commands keep their own spawns (`cli/src/agentDocs/services.ts`, `cli/src/plan/services.ts`, `cli/src/skills/kitGate.ts`). On a host with executable suffixes (Windows), `run` does not use plain `which`: it runs the PATH search of `which` with a filter (`exec.ts hostExecutable`) and gives an absolute, verified file. A relative PATH entry resolves against the current directory. For a bare name, a hit whose folder is the current directory, also through a link or another path to it, or whose folder has no real path that the host can give, is skipped, and the search goes on to the next PATH entry; a name with no allowed hit is refused. When the host cannot give the real path of the current directory, every bare name is refused before the PATH search; an absolute path to an existing executable file still runs, and a relative path with only backslash separators goes through the PATH search (for example `.\tool.exe`). Such an absolute path skips only the current-directory check; the other checks of `run` still apply, such as the refusal of a `%` in the path of a command shim. Plain `which` keeps the first hit (verify: `bunx vitest run cli/test/unit/exec.test.ts -t "HostProcess host resolution"`). On a POSIX host, `run` passes the name unchanged, and the spawn looks it up on `PATH`. Unprobed: no unit test spawns a pathless name on a POSIX host (verify: `grep -n "resolvesSuffixes ?" cli/src/engine-native/exec.ts`). `run` also shapes a Windows shim invocation together with its argv.
</constraint>

<constraint>
An argument that the host cannot put on a command line fails `run` with the typed error `HostArgumentRefused`, and `run` spawns nothing; the service never exits the process. Each caller handles it: `refusalAsResult` folds it into a failed result for a caller that records or warns, and `docks-kit update` and the update nudge of `docks-kit sync` print the text of the encoder and exit 2 (verify: `bunx vitest run cli/test/unit/update.test.ts -t "prints the encoder's text and exits 2 for a refused argument"`; verify: `bunx vitest run cli/test/unit/syncUpdateNudge.test.ts -t "prints the encoder's text and exits 2 for a refused argument"`).
</constraint>

<constraint>
`run` stops a child in two different ways. Keep them apart:

- Interrupt stop (also past the output budget): the stop waits before the scope above the child (a held lock, for example) closes. A POSIX `"own"` child (the default `group`) gets `SIGTERM` on its group, then `SIGKILL` on the group after `PROCESS_STOP_GRACE_MS`, and the stop checks the group until it is gone, with no deadline; a member that the CLI cannot signal (`EPERM`) keeps it waiting. A POSIX `"shared"` child gets `SIGTERM` alone, and the stop waits for its exit. On Windows the stop kills the direct child through its handle and waits for its exit when it is a `writer` (the default), not for its descendants; a read-only child (`writer: false`) is not waited for (verify: `bunx vitest run cli/test/unit/exec.test.ts -t "HostProcess stop on interrupt"`; verify on Windows: `bunx vitest run cli/test/unit/windowsStop.test.ts`).
- Deadline stop (`timeoutMs`): a POSIX `"own"` child gets `SIGKILL` on its group once, with no grace period and no wait, and the result is the partial output with `timedOut`. A POSIX `"shared"` child gets `SIGTERM` alone, and the result comes after its exit, with its exit code. On Windows the stop kills the direct child and waits for its exit only when `waitAtDeadline` is true (default: `writer`); the nudge `git fetch` sets it to false.

A failed stop fails `run` with `ProcessStopFailed`. `captureWithin` gives `timed-out` for a failed bounded stop instead, so `toolchain check` prints `unknown`.
</constraint>

<constraint>
Rewrite a user file through `atomicWrite.ts replaceFile`. It keeps a symlinked target as a link and keeps permission bits; a hand-written tmp+rename does neither.
</constraint>

<constraint>
Run an inherited-stdio child (installer, sudo prompt) as an Effect passed to `ctx.terminalLease.withExclusive`, and yield the Effect that it returns; with no lease, run the child Effect directly. Do not nest `withExclusive`: a nested call fails with `LeaseReentered`.
</constraint>

## When to Use

- Adding or changing a child-process call, a PATH probe, or a version probe.
- Adding a host fact, a supported host, or an install hint.
- Writing a deployed user file.
- Adding terminal output that must coexist with progress or prompts.

Output channels, change detection, the missing-dependency warn shape, and the list of allowed direct `process.platform` reads: `cli/src/engine-native/DESIGN.md` § Output Policy and § Platform seam (not repeated here).

## Core Patterns

| Need | Use | Anchor |
|---|---|---|
| Child | `(yield* HostProcess).run(cmd, args, { stdio, cwd, env, host, timeoutMs, group, writer, waitAtDeadline, maxOutputBytes })` | `cli/src/engine-native/exec.ts` — `HostProcess`, `ProcessOptions` — resolves suffixes, applies `host.invoke`, and passes that invocation's `windowsVerbatimArguments`. Only a `.cmd`/`.bat` shim sets the flag (verify: `bunx vitest run cli/test/unit/os/windows.test.ts -t "normalizes and escapes the Windows command shim path"`; verify: `bunx vitest run cli/test/unit/os/windows.test.ts -t "invokes an executable directly with its arguments untouched"`). The spawn options that `run` gives `spawn` (verify: `bunx vitest run cli/test/unit/update.test.ts -t "keeps Windows shim arguments verbatim when invoking the command interpreter"`). The default stdio discards stderr; pass `["ignore","pipe","pipe"]` when the caller prints `processFailureSummary`; `env` replaces the child environment, else the child gets the environment of the process; `maxOutputBytes` caps each captured pipe: output past it stops the child (the interrupt stop) and gives the output so far with `ENOBUFS`, with no wait for a descendant that holds the pipe |
| Inherited terminal | `group: "shared"` | `exec.ts` — `ProcessOptions.group` — a child that prompts (an installer, `sudo`) keeps the group, the session, and the terminal of the CLI |
| Bounded probe | `captureWithin(cmd, args, ms)` → `output`/`failed`/`timed-out` (an Effect that needs `HostProcess`) | `exec.ts` — `captureWithin` — a read-only probe with the deadline stop: `timed-out` at the deadline, also when the stop fails |
| Version read | `deps.resolveVersion` (an Effect) | `cli/src/engine-native/deps.ts` — `VERSION_PROBE_LIMIT_MS` — the default bounded reader (`<id> --version` through `captureWithin`) reads a failed command and a probe that does not answer in time as no version (""). A spec with its own `version` reader (Bun, omp) has no time limit. A bounded probe whose stop fails reads as no version; only an interrupt stop that fails fails the Effect with `ProcessStopFailed` (verify: `bunx vitest run cli/test/unit/deps.test.ts -t "does not answer within the limit"`) |
| Presence | `ctx.services.deps.probe(id)` (an Effect) | `deps.ts` — `pathProbe`, `findBun` — Bun must resolve to an absolute path because callers run it outside the sync working directory. `probe`, `version`, and `path` are Effects over `deps.ts hostProbeExecutor(hostProcess)`, which `services.ts makeEngineServices({ process })` builds from the process service. The `ProbeExecutor` test doubles return Effects |
| Missing tool warning | `ctx.services.deps.warnMissing(id, logger, context)` | `cli/src/engine-native/services.ts` — `makeDependencyManager` — one warning per tool per manager |
| Host fact | `hostOs(ctx.services.platform.name())` | `cli/src/engine-native/os/types.ts` — `HostOs` — facts that cannot be probed only |
| Supported host | `HOST_TARGETS` | `cli/src/engine-native/os/targets.ts` — `HOST_TARGETS` — adding a row adds a host. `hostTargets.test.ts` checks the table against the host checks of the Bash and PowerShell launchers (verify: `bunx vitest run cli/test/unit/hostTargets.test.ts -t "keeps the Bash launcher aligned with every POSIX host target"`; verify: `bunx vitest run cli/test/unit/hostTargets.test.ts -t "keeps the PowerShell launcher aligned with every Windows host target"`) |
| Atomic write | `replaceFile(target, content, { mode })` (an Effect over `FileSystem`) | `cli/src/engine-native/atomicWrite.ts` — `replaceFile` — keeps a symlinked target a link and writes the new content into its target (verify: `bunx vitest run cli/test/unit/atomicWrite.test.ts -t "replaces the file a symlink names and keeps the link"`). The temporary sibling is `<file>.<pid>.<16 hex>.tmp`, created with `wx`. When that name passes 255 bytes, it is the short `.<tag>.<pid>.<16 hex>.tmp` in the same folder, with `tag` = the first 16 hex of sha256(basename(file)) (verify: `bunx vitest run cli/test/unit/atomicWrite.test.ts -t "puts the PID in the short temporary name"`) |
| Leftovers of a killed write | `removeStaleTemporaries(dir, owns)` | `atomicWrite.ts` — `removeStaleTemporaries` — removes an entry only when its name parses from the right as a temporary name with a PID of 1 or more, `owns` accepts its target (a base name, or a tag for a short name), `lstat` shows a regular file, the PID is not this process, and `processes.ts processExited` is true (ESRCH). It ignores every error. `replaceFile` runs it for its own target after a successful rename; `replaceTextIfChanged` also runs it when the content already matches; `ompPlugins.ts pruneUpgradeLog` runs it for upgrade-event names (verify: `bunx vitest run cli/test/unit/atomicWrite.test.ts -t "replaceFile temporary files of a killed write"`; verify: `bunx vitest run cli/test/unit/ompPluginInventory.test.ts -t "removes the temporary file of a dead event writer"`) |
| Process liveness | `processExited(pid)` | `cli/src/engine-native/processes.ts` — `processExited` — true only when `process.kill(pid, 0)` throws ESRCH. A live process, a process of another user (EPERM), and every other error give false, so a cleanup keeps a file when it is not sure. `atomicWrite.ts` and `tidy.ts darwinProcesses` use it; `hygiene-core.ts hasExited` is a copy, because at run time the omp extension imports only `node:` modules and its relative core; it gets host types only through `import type` from `@oh-my-pi/pi-coding-agent`, which Bun erases, so omp loads it without a package install |

### Windows command-shim encoding

`cli/src/engine-native/os/windows.ts` — `commandShimInvocation`, `escapeArgument`, `commandLineRefusal`, `commandInterpreter`:

- A `.cmd`/`.bat` target runs as `<cmd.exe> /d /v:off /s /c "<line>"` with two caret layers per argument, because a shim that forwards `%*` parses again.
- `%`, CR, and LF cannot be escaped on a cmd line. `invoke` gives a failed `Result` with `HostArgumentRefused`, and `HostProcess.run` fails with it before it spawns (verify: `bunx vitest run cli/test/unit/exec.test.ts -t "rejects an unrepresentable argument after resolving a Windows command shim"`).
- The interpreter path is always absolute (`ComSpec` when absolute, else `SystemRoot\System32\cmd.exe`).

## Key Decisions

- Host modules contribute the order of a fallback chain, never the outcome; the runtime tries and falls back (`os/types.ts` header).
- An unknown platform reuses Linux facts with no toolchain-row filter (`os/index.ts` — `unknown`).
- The kill strategy follows the real platform (`exec.ts` — `WINDOWS_PROCESS`), while an injected `host` shapes only resolution and argv.
- Engine tests inject plain-object `EngineServices` and fake `ProbeExecutor`s; host modules are tested on every runner through `hostOs("<id>")`.

## Gotchas

| Good | Bad | Why |
|---|---|---|
| `HostProcess.run("git", ...)` | `spawnSync("git", ...)` | A pathless name lets Windows search the current directory first; `commands/sync.ts updateNudge` starts `git` through the process service (verify, prints nothing: `git grep -n -e 'spawnSync(' -e 'spawn(' -- cli/src/engine-native cli/src/commands cli/src/engine.ts cli/src/kitHome.ts ':!cli/src/engine-native/exec.ts'`; verify: `bunx vitest run cli/test/unit/syncUpdateNudge.test.ts -t "runs git through the process service"`) |
| `replaceFile(path, text, { mode: 0o600 })` | `writeFileSync(tmp); renameSync(tmp, path)` | The rename replaces a symlink with a regular file; `ompFastMode.ts toggleDeployedOpenAiTier` calls `replaceFile`, so a symlinked `config.yml` stays a link (verify: `bunx vitest run cli/test/unit/ompFastMode.test.ts -t "keeps a symlinked config.yml a link"`) |
| `removeStaleTemporaries(dir, owns)` with an `owns` that accepts only the targets the caller writes | A sweep of `*.tmp` by age, or of every dead-PID `*.tmp` in the folder | Another tool can use the same folder and a similar name; only the writer of a target knows which temporary names are its own |
| `p` used inside a function body in `os/windows.ts` | a top-level `p(...)` call in any `os/*.ts` module | `exec.ts` imports `./os`; `os/posix.ts` avoids importing `../exec` for this reason |
| `stdio: ["ignore","pipe","pipe"]` before `processFailureSummary` | the default stdio | The default discards stderr, so the summary loses git's `fatal:` line |

- `deps.ts DependencySpec` has no requirement class. A missing tool gets one `warnMissing` line (`cli/src/engine-native/DESIGN.md` § Missing dependencies); an abort on a missing tool needs its own check at the call site and a test (verify, prints `0`: `grep -ci requirement cli/src/engine-native/deps.ts`).
- `deps.ts bunInstallHint` renders the host's `HostOs.bunInstaller` at the `SoT/toolchain.json` Bun pin as one download-then-run line: POSIX saves the script in a `mktemp -d` folder before `bash` runs it; Windows saves `install.ps1` with `curl.exe` and runs it with `powershell.exe` only when the download succeeds. Keep every new install hint download-then-run (`AGENTS.md` `## Security`) (verify: `bunx vitest run cli/test/unit/deps.test.ts -t "gives a pinned download-then-run Bun hint on every host"`).
- `logger.ts` `err` writes immediately, also inside an exclusive section. `warn`, `change`, and `echo` stay in a buffer until the section ends.
- `cli/src/services.ts EngineServicesLive` builds the live services when the layer runs, over the `HostProcess` of the same layer. `LoggerTest`, `PlatformTest`, and `DependencyManagerTest` have no consumer (verify, prints only the three `cli/src/services.ts` definitions: `git grep -n -e LoggerTest -e PlatformTest -e DependencyManagerTest -- cli`).

## References

- `cli/src/engine-native/DESIGN.md` § Output Policy, § Platform seam, § Platform Support.
- `cli/test/unit/exec.test.ts`, `deps.test.ts`, `services.test.ts`, `logger.test.ts`, `atomicWrite.test.ts`, `cli/test/unit/os/*.test.ts`.
