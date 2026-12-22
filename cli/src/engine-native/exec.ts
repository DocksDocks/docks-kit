import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { Clock, Context, Deferred, Effect, Exit, Layer, Option, Result, Schema } from "effect";

import { errnoCode, errorMessage } from "./errorText";
import { hostOs, rawPlatform, type HostArgumentRefused, type HostOs, type Invocation } from "./os";

export { HostArgumentRefused } from "./os";

export function p(...parts: Array<string>): string {
  return parts.join("/");
}

export const PROCESS_STOP_GRACE_MS = 3000;

const PROCESS_GONE_POLL_MS = 50;

export const SPAWN_SYNC_MAX_OUTPUT = 1024 * 1024;

export class ProcessStopFailed extends Schema.TaggedError<
  ProcessStopFailed,
  { readonly brand: unique symbol }
>()("ProcessStopFailed", {
  command: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly error?: Error;
  readonly timedOut?: true;
}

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
  readonly stdio?: SpawnOptions["stdio"];

  readonly cwd?: string;

  readonly env?: NodeJS.ProcessEnv;

  readonly host?: HostOs;

  readonly exactExecutable?: boolean;

  readonly timeoutMs?: number;

  readonly group?: "own" | "shared";

  readonly writer?: boolean;

  readonly waitAtDeadline?: boolean;

  readonly maxOutputBytes?: number;
}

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

const WINDOWS_PROCESS = rawPlatform() === "win32";

const notFound = (command: string): ProcessResult => ({
  exitCode: null,
  stdout: "",
  stderr: "",
  error: new Error(`command not found on PATH: ${command}`),
});

const errorOf = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

interface CapturedPipe {
  readonly chunks: Array<Buffer>;
  bytes: number;
}

interface RunningChild {
  readonly child: ChildProcess;
  readonly command: string;
  readonly group: "own" | "shared";
  readonly writer: boolean;
  readonly waitAtDeadline: boolean;
  readonly stdout: CapturedPipe;
  readonly stderr: CapturedPipe;
  error: Error | undefined;

  readonly exited: Deferred.Deferred<void>;

  readonly ended: Deferred.Deferred<Ended>;

  settled: boolean;
}

type Ended =
  | { readonly kind: "closed"; readonly code: number | null }
  | { readonly kind: "overflowed" };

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

const disposePipes = (running: RunningChild): void => {
  running.child.stdin?.destroy();
  running.child.stdout?.destroy();
  running.child.stderr?.destroy();
};

const signalGroup = (running: RunningChild, pid: number, signal: NodeJS.Signals | 0) =>
  Effect.try({
    try: () => {
      process.kill(-pid, signal);
      return true;
    },
    catch: (cause) =>
      new ProcessStopFailed({ command: running.command, message: errorMessage(cause), cause }),
  }).pipe(
    Effect.catchTag("ProcessStopFailed", (failed) =>
      errnoCode(failed.cause) === "ESRCH"
        ? Effect.succeed(false)
        : errnoCode(failed.cause) === "EPERM"
          ? Effect.succeed(true)
          : Effect.fail(failed),
    ),
  );

const groupRuns = (running: RunningChild, pid: number) => signalGroup(running, pid, 0);

const waitGroupGone = (running: RunningChild, pid: number, graceMs?: number) =>
  Effect.gen(function* () {
    if (!(yield* groupRuns(running, pid))) return false;
    const deadline =
      graceMs === undefined
        ? undefined
        : (yield* Clock.monotonicTimeNanos) + BigInt(graceMs) * 1_000_000n;
    let racedExit = yield* Deferred.isDone(running.exited);
    for (;;) {
      let waitMs = PROCESS_GONE_POLL_MS;
      if (deadline !== undefined) {
        const remaining = deadline - (yield* Clock.monotonicTimeNanos);
        if (remaining <= 0n) return true;
        waitMs = Math.min(PROCESS_GONE_POLL_MS, Math.ceil(Number(remaining) / 1e6));
      }
      if (!racedExit) {
        const exited = yield* Deferred.await(running.exited).pipe(Effect.timeoutOption(waitMs));
        if (Option.isSome(exited)) racedExit = true;
      } else {
        yield* Effect.sleep(waitMs);
      }
      if (!(yield* groupRuns(running, pid))) return false;
    }
  });

const stopGroup = (running: RunningChild, pid: number) =>
  Effect.gen(function* () {
    if (!(yield* groupRuns(running, pid))) return;
    if (!(yield* signalGroup(running, pid, "SIGTERM"))) return;
    if (!(yield* waitGroupGone(running, pid, PROCESS_STOP_GRACE_MS))) return;
    if (!(yield* signalGroup(running, pid, "SIGKILL"))) return;
    yield* waitGroupGone(running, pid);
  });

const stopOnWindows = (running: RunningChild, wait: boolean) =>
  Effect.gen(function* () {
    const killed = childExited(running.child) || running.child.kill();
    disposePipes(running);
    if (wait) return yield* Deferred.await(running.exited);
    if (childExited(running.child)) return undefined;
    running.child.unref();
    if (!killed) {
      return yield* new ProcessStopFailed({
        command: running.command,
        message: `cannot stop ${running.command}`,
        cause: running.error,
      });
    }
    return undefined;
  });

const stopDirectChild = Effect.fnUntraced(function* (running: RunningChild) {
  const { child } = running;
  const exited = Deferred.await(running.exited);
  if (child.pid === undefined || childExited(child)) return yield* exited;

  child.kill("SIGTERM");
  const stopped = yield* Effect.timeoutOption(exited, PROCESS_STOP_GRACE_MS);
  if (Option.isSome(stopped)) return undefined;

  if (!childExited(child)) child.kill("SIGKILL");
  return yield* exited;
}, Effect.uninterruptible);

const stopChild = (running: RunningChild) =>
  Effect.gen(function* () {
    if (WINDOWS_PROCESS) return yield* stopOnWindows(running, running.writer);
    const pid = running.child.pid;
    if (pid !== undefined && running.group === "own") {
      yield* stopGroup(running, pid);

      if (!childExited(running.child)) running.child.kill("SIGKILL");
      yield* Deferred.await(running.exited);
    } else {
      yield* stopDirectChild(running);
    }
    disposePipes(running);
    return undefined;
  });

const atDeadline = (running: RunningChild) =>
  Effect.gen(function* () {
    const child = running.child;
    if (WINDOWS_PROCESS) {
      yield* stopOnWindows(running, running.waitAtDeadline);
      return timedOutResult(running, null);
    }
    if (running.group === "shared") {
      yield* stopChild(running);
      return timedOutResult(running, child.exitCode);
    }
    const pid = child.pid;
    if (pid !== undefined) {
      const signalled = yield* signalGroup(running, pid, "SIGKILL").pipe(
        Effect.orElseSucceed(() => false),
      );
      if (!signalled) child.kill("SIGKILL");
    }
    disposePipes(running);
    child.unref();
    return timedOutResult(running, null);
  });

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
  const onData = (chunk: Buffer) => {
    if (budget !== undefined && pipe.bytes + chunk.length > budget) {
      if (pipe.bytes < budget) pipe.chunks.push(chunk.subarray(0, budget - pipe.bytes));
      pipe.bytes = budget;
      stream.off("data", onData);
      stream.pause();
      overflow(running);
      return;
    }
    pipe.bytes += chunk.length;
    pipe.chunks.push(chunk);
  };
  stream.on("data", onData);
  stream.on("error", (cause) => {
    running.error ??= cause;
  });
};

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
      return {
        kind: "failed",
        result: { exitCode: null, stdout: "", stderr: "", error: errorOf(cause) },
      };
    }
  });

const settledOnFailure = <A, E>(stop: Effect.Effect<A, E>, running: RunningChild) =>
  stop.pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        running.settled = true;
      }),
    ),
  );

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

const runHostProcess = (
  command: string,
  args: ReadonlyArray<string>,
  options: ProcessOptions = {},
): Effect.Effect<ProcessResult, HostArgumentRefused | ProcessStopFailed> =>
  Effect.suspend((): Effect.Effect<ProcessResult, HostArgumentRefused | ProcessStopFailed> => {
    const host = options.host ?? hostOs();
    const resolvesSuffixes =
      !(options.exactExecutable && isAbsolute(command)) &&
      host.executableSuffixes.some((suffix) => suffix !== "");
    const executablePath = resolvesSuffixes
      ? hostExecutable(command, host.executableSuffixes)
      : command;

    if (executablePath === "") return Effect.succeed(notFound(command));
    const invocation = host.invoke(
      resolvesSuffixes ? resolve(executablePath) : executablePath,
      args,
    );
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

export const liveHostProcess: HostProcess["Service"] = { run: runHostProcess };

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

export const capture = Effect.fnUntraced(function* (cmd: string, args: ReadonlyArray<string>) {
  const hostProcess = yield* HostProcess;
  const res = yield* refusalAsResult(
    hostProcess.run(cmd, args, { stdio: ["ignore", "pipe", "ignore"], writer: false }),
  );
  if (res.error !== undefined || res.exitCode !== 0) return "";
  return res.stdout.replace(/[\r\n]+$/, "");
});

export type CaptureOutcome =
  | { readonly kind: "output"; readonly stdout: string }
  | { readonly kind: "failed" }
  | { readonly kind: "timed-out" };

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

export function windowsSearchDirectory(directory: string): string {
  return /^[A-Za-z]:$/.test(directory) ? `${directory}.` : directory;
}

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
  return entries.map((value) =>
    windowsSearchDirectory(/^".*"$/.test(value) ? value.slice(1, -1) : value),
  );
}

export function resolveForSpawn(command: string): string {
  const host = hostOs();
  if (host.id !== "windows") return which(command, host.executableSuffixes);
  return windowsSearch(command, host.executableSuffixes);
}

function hostExecutable(command: string, suffixes: ReadonlyArray<string>): string {
  if (command.includes("/") || command.includes("\\")) {
    return findExecutable(command, suffixes, () => true);
  }
  return windowsSearch(command, suffixes);
}

function windowsSearch(command: string, suffixes: ReadonlyArray<string>): string {
  const current = canonicalFolder(".");
  if (current === undefined) return "";
  const outsideCurrent = (candidate: string): boolean => {
    const folder = canonicalFolder(dirname(candidate));
    return folder !== undefined && folder !== current;
  };
  if (isAbsolute(command)) {
    return isExecutable(command, suffixes) && outsideCurrent(command) ? command : "";
  }
  return findExecutable(command, suffixes, outsideCurrent);
}

function canonicalFolder(folder: string): string | undefined {
  try {
    return realpathSync.native(folder).toLowerCase();
  } catch {
    return undefined;
  }
}

export function which(
  name: string,
  suffixes: ReadonlyArray<string> = hostOs().executableSuffixes,
): string {
  return findExecutable(name, suffixes, () => true);
}

function findExecutable(
  name: string,
  suffixes: ReadonlyArray<string>,
  accepts: (candidate: string) => boolean,
): string {
  const lowerName = name.toLowerCase();
  const hasKnownSuffix = suffixes.some(
    (suffix) => suffix !== "" && lowerName.endsWith(suffix.toLowerCase()),
  );
  const orderedSuffixes = hasKnownSuffix
    ? ["", ...suffixes.filter((suffix) => suffix !== "")]
    : suffixes;
  const runnableCandidate = (base: string): string => {
    for (const suffix of orderedSuffixes) {
      const candidate = `${base}${suffix}`;
      if (isExecutable(candidate, suffixes) && accepts(candidate)) return candidate;
    }
    return "";
  };

  const windowsRules = suffixes.some((suffix) => suffix !== "");
  if (isAbsolute(name) || name.includes("/") || (windowsRules && name.includes("\\"))) {
    return runnableCandidate(name);
  }
  const path = process.env["PATH"] ?? "";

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
