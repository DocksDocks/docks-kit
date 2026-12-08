# EngineNative Design

## Selection Contract

- `DOCKS_KIT_ENGINE=native-raw` is harness-private. It hands argv to
  EngineNative without `effect/cli`, so tests can feed the internal engine
  vocabulary. Do not route public users through it.

## Behavior Contract

- **Goldens are the engine contract.** `--update-goldens` gives
  byte-identical goldens on an unchanged engine. An intentional behavior
  change updates the goldens in the same reviewed diff.
- **External CLIs stay external.** Spawn `omp`, `npm`, `bun`, and `curl` with
  argv arrays, not shell command strings. Only an external installer contract
  that requires a script interpreter is an exception.
- **Backups precede mutation.** A deployed settings or config file gets its
  `.bak` backup before replacement.
- **Runtime payload is in memory.** `SoT/` is the reviewed authoring tree.
  EngineNative never needs a runtime `SoT/` directory next to it.
- **One verbosity gate.** `index.ts runEngineNative` owns the only
  `ctx.verbose` gate. Do not add a verbosity callback to the logger factory,
  a module-global verbosity flag, or an active logger binding.
- Do not add a sync feature in the same change that changes the engine
  contract.

## Output Policy (log UX contract)

The default run reads like a change report: only actual changes, actionable
warnings, and the summary. Status-quo confirmations are opt-in.

### Channels and levels

- `err` and `warn` write to stderr and always show.
- `change` writes `[ok]` to stderr and always shows. Use it only after an
  operation actually mutated something.
- `verbose` writes `[ok]` to stderr only under `--verbose`. Use it for no-op
  confirmations ("already …", "up to date", "left as-is") and skips.
- `progress` writes one transient status line, only on an interactive
  terminal.
- `echo` writes bare lines to stdout: dry-run report lines, the summary
  block, and usage text. Only `echo` writes to stdout.
- A dry run is a complete inspection report. Its `[dry-run]` lines use `echo`
  and print at every verbosity.
- The level controls visibility, never the prefix.
- Automated tests cannot exercise real input contention, because golden
  children have no TTY on stdin. Verify simultaneous prompts by hand in a
  real TTY.

### Change detection

Every mutating operation reports `changed: boolean`. A changed outcome logs
through `change`, and an unchanged outcome through `verbose`. An operation
may skip a rewrite that is provably identical. Name each such skip as an
intentional behavior change in its golden diff.

### Missing dependencies

Each requested missing tool gets exactly one warn per run, in one shape:
`[warn] <tool> not installed — <platform-correct install command>`. The
dependency registry (`deps.ts`) gives the install command.

### Summary and next steps

`toolchain` modes print no summary block: their stdout is the deliverable.
The `--- Sync complete ---` block prints to stdout after the omp pipeline
settles, also on a dry run. A next-step advice line prints only when its
trigger changed in this run, or under `--verbose`.

### Platform seam

Engine host detection goes through `os/index.ts rawPlatform`, which keeps
platform normalization injectable for tests. Only these sites read
`process.platform` directly:

- the POSIX-only `chmod` guard in `kitDb.ts`;
- the default `platform` argument of `home.ts` `engineHome`;
- `exec.ts` `WINDOWS_PROCESS`;
- `tidy.ts` `listProcesses`;
- `tidyReport.ts` `memorySection`, `processSection`, `trashSection`,
  `scheduledSection`, and `buildTidyReport`;
- `scratch.ts` `removeTemporaryPath`.

Per-OS facts live in `os/linux.ts`, `os/darwin.ts`, and `os/windows.ts` behind
`HostOs`. Consumers select those facts through the package. They do not
branch on the host directly.

### Process service

Every child of the engine, of `engine.ts`, of `kitHome.ts`, and of the
commands `sync`, `update`, `tidy`, and `scratch` starts through
`exec.ts HostProcess.run`. The Windows shim invocation, its
verbatim-arguments flag, and the resolved path stay together there. On
Windows, `run` resolves a bare name to an absolute, verified file and skips a
hit in the current directory.

`run` owns the child in its scope and stops it in one of two ways:

- Interrupt stop, also past the output budget (`maxOutputBytes`): the stop
  waits before a scope above the child, such as a held lock, closes. A POSIX
  `"own"` child (the default) gets `SIGTERM` on its process group, then
  `SIGKILL` on the group after `PROCESS_STOP_GRACE_MS`, and the stop checks
  the group with no deadline until it is gone. A member that the CLI cannot
  signal (`EPERM`) keeps it waiting. A POSIX `"shared"` child, which keeps
  the terminal of the CLI, gets `SIGTERM` alone, and the stop waits for its
  exit. Past the output budget, the result is the output so far with
  `ENOBUFS`, with no wait for a descendant that holds a pipe.
- Deadline stop (`timeoutMs`): a POSIX `"own"` child gets `SIGKILL` on its
  group once, with no grace period and no wait, and the result is the
  partial output with `timedOut`. A POSIX `"shared"` child gets `SIGTERM`
  alone, and the result comes after its exit, with its exit code.

POSIX gives no stable handle for a process group: a stop works on the group
ID of the child. The ID stays reserved while a member of the group runs, and
the stop ends at the first `ESRCH` from its check, so it sends no later
signal to that ID. Between the exit of the last member and the next check or
signal, the operating system can give the ID to a new group. The stop does
not guard that window (known limit).

On Windows every stop kills the direct child through its handle, which pins
its identity. No stop reaches its descendants. An interrupt stop waits for the
exit of a `writer` child (the default) with no deadline. A deadline stop waits
only when `waitAtDeadline` is true (default: `writer`). A read-only child
(`writer: false`, such as a version probe) is not waited for: a live one is
unreferenced, so the CLI can exit.

- A failed stop fails `run` with `ProcessStopFailed`. `captureWithin` gives
  `timed-out` for a failed bounded stop instead, so `toolchain check` prints
  `unknown`.
- The public runner `cli/src/publicRun.ts` records a SIGINT or SIGTERM
  around the whole command run (`signalGuard.ts recordSignal`), and the
  runtime interrupts the run. The CLI exits with the recorded code after the
  stops and the finalizers, also when a stop or a finalizer failed. Only a
  started mutation (`signalGuard.ts mutationRegion`) runs to its end.

## Platform Support

The supported hosts are the rows of `os/targets.ts HOST_TARGETS`. An
unsupported host fails before launcher fallback, dependency probes,
downloads, settings writes, or sync work.
