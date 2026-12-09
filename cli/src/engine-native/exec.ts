/**
 * The process service and the PATH primitives. Golden rule: every external
 * probe spawns the intended binary with deterministic argv, and `capture`
 * mirrors command substitution: stdout with trailing newlines stripped, empty
 * on failure.
 *
 * Every child starts through `HostProcess.run`, because two host facts must
 * never be separated from the argv that they describe: a Windows shim
 * invocation is only correct with the verbatim-arguments flag, and a pathless
 * name would let CreateProcess search the current directory of the parent
 * before the system one. `run` owns the child in its own scope: an interrupt
 * stops the child and waits as the stop rules below say, so no scope above it
 * (a held lock, for example) closes while the child runs. The service never
 * exits the process.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { Context, Deferred, Effect, Exit, Layer, Option, Result, Schedule, Schema } from "effect";

import { hostOs, type HostArgumentRefused, type HostOs, type Invocation } from "./os";

export { HostArgumentRefused } from "./os";

/** Keep engine paths slash-separated so rendered output is host-stable. */
export function p(...parts: Array<string>): string {
  return parts.join("/");
}

/**
 * The time that a POSIX process group gets after `SIGTERM` before it gets
 * `SIGKILL`, when an interrupt stops an `"own"` child.
 */
export const PROCESS_STOP_GRACE_MS = 3000;

/** The interval of the group checks while a stop waits for the group to end. */
export const PROCESS_GONE_POLL_MS = 50;

/**
 * The output budget of each captured pipe of a former `spawnSync` caller: the
 * default `maxBuffer` of Bun's `spawnSync` (1 MiB).
 */
export const SPAWN_SYNC_MAX_OUTPUT = 1024 * 1024;

/**
 * The stop of a child failed: a signal to its POSIX group, or the Windows
 * kill of a read-only child that still runs. `message` is the text of the
 * Node error, which `cause` keeps.
 */
export class ProcessStopFailed extends Schema.TaggedError<
  ProcessStopFailed,
  { readonly brand: unique symbol }
>()("ProcessStopFailed", {
  command: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * The result of one child. A deadline gives `timedOut` with the partial
 * output: an `"own"` child and every Windows child have no exit code then,
 * and a POSIX `"shared"` child keeps the exit code that it gave after its
 * `SIGTERM`, as `spawnSync` with a `timeout` did.
 */
export interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly error?: Error;
  readonly timedOut?: true;
}

/**
 * One-line failure text for a warning. A harness CLI that wraps git puts its own
 * message first, and the first line alone is often only git's `Cloning into`
 * line. Keep the first line and add the first later `fatal:` or `error:` line,
 * or the last line when no such line exists, because the CLI can print more
 * text after git's error.
 */
export function processFailureSummary(result: ProcessResult): string {
  const lines = [...result.stdout.split("\n"), ...result.stderr.split("\n")]
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const [first, ...rest] = lines;
  if (first === undefined) return result.error?.message ?? "unknown error";
  const cause = rest.find((line) => /^(fatal|error):/i.test(line)) ?? rest.at(-1);
  return cause === undefined ? first : `${first} | ${cause}`;
}

export interface ProcessOptions {
  /** The stdio of the child; `["ignore", "pipe", "ignore"]` when absent. */
  readonly stdio?: SpawnOptions["stdio"];
  /** Working directory for the child; the parent's when absent. */
  readonly cwd?: string;
  /** Environment of the child; the parent's when absent. */
  readonly env?: NodeJS.ProcessEnv;
  /** Host whose executable resolution and argv shaping apply; tests inject it. */
  readonly host?: HostOs;
  /**
   * Stop the child and resolve with `timedOut` when it does not close within
   * this many milliseconds. No limit when absent.
   */
  readonly timeoutMs?: number;
  /**
   * `"own"` (the default): on POSIX the child leads its own process group in
   * a new session with no controlling terminal, and a stop works on the
   * group. `"shared"`: the child keeps the group, the session, and the
   * terminal of the CLI, and a stop sends `SIGTERM` to the child alone and
   * waits for its exit, as `spawnSync` did.
   */
  readonly group?: "own" | "shared";
  /**
   * True (the default) when the child can write state. On Windows, after the
   * kill of a stop, a writer is waited for until its exit with no deadline; a
   * read-only child (false) is not waited for.
   */
  readonly writer?: boolean;
  /**
   * Windows only: whether the stop at the deadline (`timeoutMs`) waits for the
   * exit of the child; `writer` when absent. False lets a writer whose
   * deadline must not block the CLI (the nudge `git fetch`) resolve after the
   * kill. An interrupt stop always follows `writer`.
   */
  readonly waitAtDeadline?: boolean;
  /**
   * The output budget of each captured pipe. Output past it on one pipe stops
   * the child and gives the output so far with an `ENOBUFS` error. No budget
   * when absent.
   */
  readonly maxOutputBytes?: number;
}

/**
 * The kit process service: the one spawn path of the CLI. Every child of the
 * engine, `engine.ts`, `kitHome.ts`, and the `sync`, `update`, `tidy`, and
 * `scratch` commands starts here (oxlint bans `node:child_process` elsewhere),
 * with an argv array, never a shell string. `run` owns the child in its scope
 * and stops it in one of two ways:
 *
 * - Interrupt stop, also past `maxOutputBytes`: the stop finishes before a scope
 *   above the child, such as a held lock, closes. A POSIX `"own"` child gets
 *   SIGTERM on its group, then SIGKILL after `PROCESS_STOP_GRACE_MS`, and the
 *   stop waits until the group is gone; a member that gives EPERM keeps it
 *   waiting. A POSIX `"shared"` child gets SIGTERM alone. Past the output
 *   budget, the result is the output so far with ENOBUFS.
 * - Deadline stop (`timeoutMs`): a POSIX `"own"` group gets one SIGKILL with no
 *   wait, and the result is the partial output with `timedOut`.
 *
 * Known limit: POSIX has no stable handle for a group. Between the exit of the
 * last member and the next check, the system can give the group id to a new
 * group, and the stop does not guard that window. On Windows every stop kills
 * the direct child through its handle and reaches no descendant. An interrupt
 * or output-budget stop waits for the exit of a `writer` child; a deadline
 * stop waits only when `waitAtDeadline` is true (`writer` when absent). A
 * failed stop fails `run` with `ProcessStopFailed`; `captureWithin` gives
 * `timed-out` instead.
 */
export class HostProcess extends Context.Service<
  HostProcess,
  {
    readonly run: (
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Effect.Effect<ProcessResult, HostArgumentRefused | ProcessStopFailed>;
  }
>()("docks-kit/engine-native/HostProcess") {
  static readonly layer = Layer.sync(HostProcess, () => liveHostProcess);
}

/**
 * The kill strategy follows the real platform, not the injected `host`: the
 * host only shapes command resolution and argv.
 */
const WINDOWS_PROCESS = process.platform === "win32";

/** A tool this host cannot resolve, shaped like the failed spawn that it replaces. */
const notFound = (command: string): ProcessResult => ({
  exitCode: null,
  stdout: "",
  stderr: "",
  error: new Error(`command not found on PATH: ${command}`),
});

const errorOf = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

const errnoCode = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

/** The captured bytes of one pipe, up to the budget of the run. */
interface CapturedPipe {
  readonly chunks: Array<Buffer>;
  bytes: number;
}

/** One started child and the events that the acquire of `run` records for it. */
interface RunningChild {
  readonly child: ChildProcess;
  readonly command: string;
  readonly group: "own" | "shared";
  readonly writer: boolean;
  readonly waitAtDeadline: boolean;
  readonly stdout: CapturedPipe;
  readonly stderr: CapturedPipe;
  error: Error | undefined;
  /** Done at the `exit` of the direct child, or at a spawn failure. */
  readonly exited: Deferred.Deferred<void>;
  /**
   * Done at `close`, after the exit and the end of every pipe, with its exit
   * code, or before it when the output of a pipe passed its budget; the first
   * of the two wins.
   */
  readonly ended: Deferred.Deferred<Ended>;
  /** True when the use of `run` gave its result, so the release has nothing to stop. */
  settled: boolean;
}

/** The end of the wait of `awaitChild`: the `close` of the child, or an output past its budget. */
type Ended =
  | { readonly kind: "closed"; readonly code: number | null }
  | { readonly kind: "overflowed" };

/** The acquire of `run`: a started child, or a spawn that failed at once. */
type Started =
  | { readonly kind: "running"; readonly running: RunningChild }
  | { readonly kind: "failed"; readonly result: ProcessResult };

const decoded = (pipe: CapturedPipe): string => Buffer.concat(pipe.chunks).toString("utf8");

const resultOf = (running: RunningChild, exitCode: number | null): ProcessResult => ({
  exitCode,
  stdout: decoded(running.stdout),
  stderr: decoded(running.stderr),
  ...(running.error !== undefined ? { error: running.error } : {}),
});

const timedOutResult = (running: RunningChild, exitCode: number | null): ProcessResult => ({
  exitCode,
  timedOut: true,
  stdout: decoded(running.stdout),
  stderr: decoded(running.stderr),
});

const childExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

/** Close the ends of the pipes that the parent holds. */
const disposePipes = (running: RunningChild): void => {
  running.child.stdin?.destroy();
  running.child.stdout?.destroy();
  running.child.stderr?.destroy();
};

/**
 * Send `signal` to the POSIX group of an `"own"` child. The group id stays
 * reserved only while a member runs; after the last member exits, the system
 * can give it to a new group before the next check (the known limit in the
 * `HostProcess` comment). Gives
 * false when the group is gone (`ESRCH`). `EPERM` means that a member runs
 * that this process cannot signal: the group still runs, so the stop goes on
 * and checks it until it is gone. Another error fails with
 * `ProcessStopFailed`.
 */
const signalGroup = (running: RunningChild, pid: number, signal: NodeJS.Signals | 0) =>
  Effect.try({
    try: () => {
      process.kill(-pid, signal);
      return true;
    },
    catch: (cause) =>
      new ProcessStopFailed({ command: running.command, message: errorOf(cause).message, cause }),
  }).pipe(
    Effect.catchTag("ProcessStopFailed", (failed) =>
      errnoCode(failed.cause) === "ESRCH"
        ? Effect.succeed(false)
        : errnoCode(failed.cause) === "EPERM"
          ? Effect.succeed(true)
          : Effect.fail(failed),
    ),
  );

/** True while a process of the group runs; a zombie counts until a parent reaps it. */
const groupRuns = (running: RunningChild, pid: number) => signalGroup(running, pid, 0);

/** Check the group each `PROCESS_GONE_POLL_MS` until it is gone, at most `times` more checks. */
const pollGroupGone = (running: RunningChild, pid: number, times?: number) =>
  groupRuns(running, pid).pipe(
    Effect.repeat({
      schedule: Schedule.spaced(PROCESS_GONE_POLL_MS),
      until: (runs) => !runs,
      ...(times !== undefined ? { times } : {}),
    }),
  );

/**
 * Stop the POSIX group of an `"own"` child, whatever the state of its leader:
 * `SIGTERM`, up to `PROCESS_STOP_GRACE_MS` of checks, then `SIGKILL` and
 * checks with no deadline until no process of the group runs. `SIGKILL`
 * cannot be caught, and an orphan goes to a system process that reaps it. A
 * member that this process cannot signal keeps the stop waiting until it
 * ends, so no lock above the child goes while the group runs.
 */
const stopGroup = (running: RunningChild, pid: number) =>
  Effect.gen(function* () {
    if (!(yield* groupRuns(running, pid))) return;
    if (!(yield* signalGroup(running, pid, "SIGTERM"))) return;
    const runs = yield* pollGroupGone(
      running,
      pid,
      Math.ceil(PROCESS_STOP_GRACE_MS / PROCESS_GONE_POLL_MS),
    );
    if (!runs) return;
    if (!(yield* signalGroup(running, pid, "SIGKILL"))) return;
    yield* pollGroupGone(running, pid);
  });

/**
 * The Windows stop: kill the direct child through its handle and close the
 * pipe ends. With `wait` (a writer at an interrupt, or at a deadline unless
 * `waitAtDeadline` is false), the stop then waits for the exit of the child
 * with no deadline, also when the kill failed. Without it, a live child is
 * unreferenced, so the CLI can exit, and a failed kill of a live one gives
 * `ProcessStopFailed`.
 */
const stopOnWindows = (running: RunningChild, wait: boolean) =>
  Effect.gen(function* () {
    // The kill goes through the handle of the direct child, which pins its identity.
    const killed = childExited(running.child) || running.child.kill();
    disposePipes(running);
    if (wait) return yield* Deferred.await(running.exited);
    if (childExited(running.child)) return;
    running.child.unref();
    if (!killed) {
      return yield* new ProcessStopFailed({
        command: running.command,
        message: `cannot stop ${running.command}`,
        cause: running.error,
      });
    }
  });

/**
 * The stop at an interrupt or past the output budget. A POSIX `"own"` child:
 * the group stop, then the exit of the direct child. A POSIX `"shared"`
 * child: `SIGTERM` to the child alone, then its exit. Windows:
 * `stopOnWindows`, which waits for a writer.
 */
const stopChild = (running: RunningChild) =>
  Effect.gen(function* () {
    if (WINDOWS_PROCESS) return yield* stopOnWindows(running, running.writer);
    const pid = running.child.pid;
    if (pid !== undefined && running.group === "own") {
      yield* stopGroup(running, pid);
      // A leader that left its group still runs; end it alone.
      if (!childExited(running.child)) running.child.kill("SIGKILL");
    } else if (!childExited(running.child)) {
      running.child.kill("SIGTERM");
    }
    yield* Deferred.await(running.exited);
    disposePipes(running);
  });

/**
 * The deadline of a bounded child. A POSIX `"own"` probe keeps the base rule:
 * `SIGKILL` to the group once, close the pipe ends, unreference the child,
 * and give the partial output at once, also when a process of the group still
 * holds a pipe. A POSIX `"shared"` child gets `SIGTERM` alone and gives its
 * exit code after its exit. Windows: `stopOnWindows`, which waits for the exit
 * only when `waitAtDeadline` is true.
 */
const atDeadline = (running: RunningChild) =>
  Effect.gen(function* () {
    const child = running.child;
    if (WINDOWS_PROCESS) {
      yield* stopOnWindows(running, running.waitAtDeadline);
      return timedOutResult(running, null);
    }
    if (running.group === "shared") {
      if (!childExited(child)) child.kill("SIGTERM");
      yield* Deferred.await(running.exited);
      disposePipes(running);
      return timedOutResult(running, child.exitCode);
    }
    const pid = child.pid;
    if (pid !== undefined) {
      // A version proxy, such as rustup, runs the real tool as its own child.
      const signalled = yield* signalGroup(running, pid, "SIGKILL").pipe(
        Effect.orElseSucceed(() => false),
      );
      if (!signalled) child.kill("SIGKILL");
    }
    disposePipes(running);
    child.unref();
    return timedOutResult(running, null);
  });

/**
 * Output past the budget of a pipe: record `ENOBUFS` and end the wait of
 * `awaitChild`, which stops the child and gives the output so far.
 */
const overflow = (running: RunningChild): void => {
  if (running.error !== undefined && errnoCode(running.error) === "ENOBUFS") return;
  running.error = Object.assign(new Error(`spawn ${running.command} ENOBUFS`), {
    code: "ENOBUFS",
  });
  Deferred.doneUnsafe(running.ended, Effect.succeed({ kind: "overflowed" }));
};

const capturePipe = (
  running: RunningChild,
  stream: Readable | null,
  pipe: CapturedPipe,
  budget: number | undefined,
): void => {
  if (stream === null) return;
  stream.on("data", (chunk: Buffer) => {
    if (budget !== undefined && pipe.bytes + chunk.length > budget) {
      if (pipe.bytes < budget) pipe.chunks.push(chunk.subarray(0, budget - pipe.bytes));
      pipe.bytes = budget;
      overflow(running);
      return;
    }
    pipe.bytes += chunk.length;
    pipe.chunks.push(chunk);
  });
  stream.on("error", (cause) => {
    running.error ??= cause;
  });
};

/** Spawn the child and record its events at once. */
const startChild = (
  command: string,
  invocation: Invocation,
  options: ProcessOptions,
): RunningChild => {
  const group = options.group ?? "own";
  const child = spawn(invocation.command, [...invocation.args], {
    stdio: options.stdio ?? ["ignore", "pipe", "ignore"],
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    // An "own" child leads its own process group on POSIX, so a stop can end
    // the processes that it started too.
    ...(group === "own" && !WINDOWS_PROCESS ? { detached: true } : {}),
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  const writer = options.writer ?? true;
  const running: RunningChild = {
    child,
    command,
    group,
    writer,
    waitAtDeadline: options.waitAtDeadline ?? writer,
    stdout: { chunks: [], bytes: 0 },
    stderr: { chunks: [], bytes: 0 },
    error: undefined,
    exited: Deferred.makeUnsafe<void>(),
    ended: Deferred.makeUnsafe<Ended>(),
    settled: false,
  };
  child.once("exit", () => {
    Deferred.doneUnsafe(running.exited, Effect.void);
  });
  child.on("error", (cause) => {
    running.error ??= cause;
    // A spawn that failed gives `error` and `close`, but no `exit`.
    if (child.pid === undefined) Deferred.doneUnsafe(running.exited, Effect.void);
  });
  child.once("close", (exitCode: number | null) => {
    Deferred.doneUnsafe(running.exited, Effect.void);
    Deferred.doneUnsafe(running.ended, Effect.succeed({ kind: "closed", code: exitCode }));
  });
  capturePipe(running, child.stdout, running.stdout, options.maxOutputBytes);
  capturePipe(running, child.stderr, running.stderr, options.maxOutputBytes);
  return running;
};

const start = (command: string, invocation: Invocation, options: ProcessOptions) =>
  Effect.sync((): Started => {
    try {
      return { kind: "running", running: startChild(command, invocation, options) };
    } catch (cause) {
      // A value that `spawn` rejects at once, such as a NUL byte, is a failed spawn.
      return {
        kind: "failed",
        result: { exitCode: null, stdout: "", stderr: "", error: errorOf(cause) },
      };
    }
  });

/**
 * A stop of the use (`atDeadline`, or `stopChild` past the budget) that
 * fails leaves the child to its policy: the release does not stop it again
 * with the interrupt policy. An interrupt during the stop still does.
 */
const settledOnFailure = <A, E>(stop: Effect.Effect<A, E>, running: RunningChild) =>
  stop.pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        running.settled = true;
      }),
    ),
  );

/**
 * The use of `run`: the result after `close`, the deadline result, or, past
 * the output budget, the output so far with `ENOBUFS` after the stop of the
 * child (`stopChild`), with no wait for a process that still holds a pipe.
 */
const awaitChild = (running: RunningChild, timeoutMs: number | undefined) =>
  Effect.gen(function* () {
    const ended = Deferred.await(running.ended);
    const outcome =
      timeoutMs === undefined
        ? Option.some(yield* ended)
        : yield* ended.pipe(Effect.timeoutOption(timeoutMs));
    let result: ProcessResult;
    if (Option.isNone(outcome)) result = yield* settledOnFailure(atDeadline(running), running);
    else if (outcome.value.kind === "closed") result = resultOf(running, outcome.value.code);
    else {
      yield* settledOnFailure(stopChild(running), running);
      result = resultOf(running, running.child.exitCode);
    }
    running.settled = true;
    return result;
  });

/**
 * Run `command` with `args` on the host of `options`. A value that the host
 * cannot put on a command line fails with `HostArgumentRefused` and spawns
 * nothing; a name that a suffix host cannot resolve gives a result with the
 * `command not found on PATH` error; a spawn failure gives a result with its
 * error. An interrupt stops the child (`stopChild`); a failed stop fails with
 * `ProcessStopFailed`.
 */
const runHostProcess = (
  command: string,
  args: ReadonlyArray<string>,
  options: ProcessOptions = {},
): Effect.Effect<ProcessResult, HostArgumentRefused | ProcessStopFailed> =>
  Effect.suspend((): Effect.Effect<ProcessResult, HostArgumentRefused | ProcessStopFailed> => {
    const host = options.host ?? hostOs();
    const resolvesSuffixes = host.executableSuffixes.some((suffix) => suffix !== "");
    const executablePath = resolvesSuffixes
      ? hostExecutable(command, host.executableSuffixes)
      : command;
    // Never hand a pathless name to a host that resolves suffixes: CreateProcess
    // searches the current directory of the parent before the system one.
    if (executablePath === "") return Effect.succeed(notFound(command));
    const invocation = host.invoke(executablePath, args);
    if (Result.isFailure(invocation)) return Effect.fail(invocation.failure);
    return Effect.acquireUseRelease(
      start(command, invocation.success, options),
      (started) =>
        started.kind === "failed"
          ? Effect.succeed(started.result)
          : awaitChild(started.running, options.timeoutMs),
      (started, exit) =>
        started.kind === "failed" || started.running.settled || Exit.isSuccess(exit)
          ? Effect.void
          : stopChild(started.running),
    );
  });

/** The live process service, which `HostProcess.layer` provides. */
export const liveHostProcess: HostProcess["Service"] = { run: runHostProcess };

/**
 * Fold a refused argument into a result whose `error` holds the text of the
 * encoder, as a failed spawn: the callers that record or warn about a failed
 * child keep their outcome.
 */
export const refusalAsResult = <R>(
  run: Effect.Effect<ProcessResult, HostArgumentRefused | ProcessStopFailed, R>,
): Effect.Effect<ProcessResult, ProcessStopFailed, R> =>
  run.pipe(
    Effect.catchTag("HostArgumentRefused", (refused) =>
      Effect.succeed<ProcessResult>({
        exitCode: null,
        stdout: "",
        stderr: "",
        error: new Error(refused.message),
      }),
    ),
  );

/** The stdout of a read-only probe, or "" when it fails. */
export const capture = Effect.fnUntraced(function* (cmd: string, args: ReadonlyArray<string>) {
  const hostProcess = yield* HostProcess;
  const res = yield* refusalAsResult(
    hostProcess.run(cmd, args, { stdio: ["ignore", "pipe", "ignore"], writer: false }),
  );
  if (res.error !== undefined || res.exitCode !== 0) return "";
  return res.stdout.replace(/[\r\n]+$/, "");
});

/** The result of `captureWithin`: the output, a failure, or no answer in time. */
export type CaptureOutcome =
  | { readonly kind: "output"; readonly stdout: string }
  | { readonly kind: "failed" }
  | { readonly kind: "timed-out" };

/**
 * `capture` with a time limit. A command that does not close within
 * `timeoutMs` is stopped and reported as `timed-out`, not as an empty output,
 * so the caller can tell "no answer" from "no version". A stop that fails is
 * `timed-out` too.
 */
export const captureWithin = Effect.fnUntraced(function* (
  cmd: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
) {
  const hostProcess = yield* HostProcess;
  const res = yield* refusalAsResult(
    hostProcess.run(cmd, args, {
      stdio: ["ignore", "pipe", "ignore"],
      timeoutMs,
      writer: false,
    }),
  ).pipe(Effect.catchTag("ProcessStopFailed", () => Effect.succeed(undefined)));
  if (res === undefined || res.timedOut === true) return { kind: "timed-out" } as const;
  if (res.error !== undefined || res.exitCode !== 0) return { kind: "failed" } as const;
  return { kind: "output", stdout: res.stdout.replace(/[\r\n]+$/, "") } as const;
});

/**
 * Splits a Windows PATH on semicolons outside double quotes, then removes one
 * enclosing quote pair from each entry. cmd.exe and libuv read PATH this way.
 */
function windowsPathEntries(path: string): Array<string> {
  const entries: Array<string> = [];
  let entry = "";
  let quoted = false;
  for (const char of path) {
    if (char === '"') quoted = !quoted;
    if (char === ";" && !quoted) {
      entries.push(entry);
      entry = "";
    } else {
      entry += char;
    }
  }
  entries.push(entry);
  return entries.map((value) => (/^".*"$/.test(value) ? value.slice(1, -1) : value));
}

/**
 * The executable that a host with suffixes (Windows) runs for `command`, as
 * an absolute path. It does not use `which` as is: the lookup is the PATH
 * search of `which` with a filter. For a bare name, it skips each hit whose
 * folder is the current directory, also through another path to the same
 * folder (a link or a relative entry), and each hit whose folder has no real
 * path that the host can give, and goes on to the next PATH entry, as
 * CreateProcess would find a file in the current directory first. When the
 * host cannot give the real path of the current directory, it refuses a bare
 * name before the PATH search. It gives "" when no allowed hit exists. A
 * command with a folder part is the choice of the caller: an absolute path to
 * an existing executable file still runs, and a relative path with only
 * backslash separators (for example `.\tool.exe`) goes through the PATH
 * search. Such an absolute path skips only the current-directory check; the
 * other checks of `run` still apply. Plain `which` keeps the first hit.
 */
function hostExecutable(command: string, suffixes: ReadonlyArray<string>): string {
  let found: string;
  if (command.includes("/") || command.includes("\\")) {
    found = findExecutable(command, suffixes, () => true);
  } else {
    // A bare-name hit needs verified folder identities on both sides, and its folder must
    // not be the current directory; without the real path of the current directory, no
    // PATH entry is searched.
    const current = canonicalFolder(".");
    if (current === undefined) return "";
    found = findExecutable(command, suffixes, (candidate) => {
      const folder = canonicalFolder(dirname(candidate));
      return folder !== undefined && folder !== current;
    });
  }
  return found === "" ? "" : resolve(found);
}

/** The real path of `folder` in lower case, or `undefined` when the host cannot give it. */
function canonicalFolder(folder: string): string | undefined {
  try {
    return realpathSync.native(folder).toLowerCase();
  } catch {
    return undefined;
  }
}

/** `command -v` — resolve an executable name on PATH. */
export function which(
  name: string,
  suffixes: ReadonlyArray<string> = hostOs().executableSuffixes,
): string {
  return findExecutable(name, suffixes, () => true);
}

/** `which`, which also skips each executable candidate that `accepts` refuses. */
function findExecutable(
  name: string,
  suffixes: ReadonlyArray<string>,
  accepts: (candidate: string) => boolean,
): string {
  const runnableCandidate = (base: string): string => {
    for (const suffix of suffixes) {
      const candidate = `${base}${suffix}`;
      if (isExecutable(candidate, suffixes) && accepts(candidate)) return candidate;
    }
    return "";
  };

  if (isAbsolute(name) || name.includes("/")) return runnableCandidate(name);
  const path = process.env["PATH"] ?? "";
  // Windows rules (a non-empty suffix) read quoted PATH entries; POSIX keeps the literal split.
  const windowsRules = suffixes.some((suffix) => suffix !== "");
  for (const dir of windowsRules ? windowsPathEntries(path) : path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = runnableCandidate(join(dir, name));
    if (candidate !== "") return candidate;
  }
  return "";
}

export function commandExists(name: string): boolean {
  return which(name) !== "";
}

function isExecutable(
  path: string,
  suffixes: ReadonlyArray<string> = hostOs().executableSuffixes,
): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (suffixes.some((suffix) => suffix !== "")) {
      const lowerPath = path.toLowerCase();
      return suffixes.some((suffix) =>
        suffix === "" ? extname(path) === "" : lowerPath.endsWith(suffix.toLowerCase()),
      );
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
