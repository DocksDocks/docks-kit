/**
 * The Effect services of `docks-kit plan`: child processes (gh and git), files, waits, and the repository that the
 * latest GitHub read named. The command entry provides `PlanServicesLive`; tests provide their own layers.
 */
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

import { Clock, Context, Duration, Effect, FileSystem, Layer, Predicate } from "effect";

import { nodeError } from "../engine-native/fileText";
import { engineHome } from "../engine-native/home";
import { createScratchDir, scratchRoot } from "../engine-native/scratch";
import { FileError, LateStartError, SpawnError, type RepositoryInfo } from "./types";

// plan.mjs reads gh output up to this size; a larger output is a refusal, not a cut.
export const MAX_OUTPUT_MIB = 256;
// The deadline of each read of `land-check` and `land-confirm`: a read that GitHub does not finish in this time fails.
export const LANDING_READ_DEADLINE_MS = 120_000;
// The deadline of each child of `review-inputs`, `round-comment`, and `record`, a GitHub read or the post: a child that
// does not finish in this time fails.
const ROUND_CHILD_DEADLINE_MS = 120_000;
// The publication window of `round-comment` and `record` (D19): the checks after the final read that authorizes the
// post, the stop checks and the HEAD and tip comparison of a code round included, and the start of the mutation fit in
// it, counted from the end of that read.
// GitHub's addComment checks neither the assignee nor the checkout, so no order of calls makes the read and the post
// atomic; a short window bounds how old the authorization can be. 15 s holds four local git calls on a slow disk and
// stays far below the child deadline, so a stalled git call refuses instead of posting minutes later.
const ROUND_PUBLICATION_WINDOW_MS = 15_000;
const NANOS_PER_MILLI = 1_000_000;
// Test hooks: `PLAN_CLI_ROUND_DEADLINE_MS` replaces the child deadline and `PLAN_CLI_ROUND_WINDOW_MS` the publication
// window of the round commands and `record`, so that a case need not wait for them; the other commands read neither.
const ROUND_DEADLINE_HOOK = "PLAN_CLI_ROUND_DEADLINE_MS";
const ROUND_WINDOW_HOOK = "PLAN_CLI_ROUND_WINDOW_MS";

/** The positive integer of the test hook `hook`, or `fallback`; zero and any other value give `fallback`. */
const hookedMilliseconds = (hook: string, fallback: number): Effect.Effect<number> =>
  Effect.sync(() => {
    const value = Number(process.env[hook]);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  });

/** The child deadline of `review-inputs`, `round-comment`, and `record`: the test hook, or 120 seconds. */
export const roundChildDeadline: Effect.Effect<number> = hookedMilliseconds(
  ROUND_DEADLINE_HOOK,
  ROUND_CHILD_DEADLINE_MS,
);

/** The publication window of `round-comment` and `record` in milliseconds: the test hook, or 15 seconds. */
export const roundPublicationWindow: Effect.Effect<number> = hookedMilliseconds(
  ROUND_WINDOW_HOOK,
  ROUND_PUBLICATION_WINDOW_MS,
);

/**
 * A reading of the three clocks of the publication window: the monotonic clock of the Effect `Clock` in nanoseconds,
 * which no change of the system time moves; its wall clock in milliseconds, which counts the time that the host was
 * suspended; and the uptime of the host in seconds (`HostUptime`), which counts both and no change of the system time
 * moves.
 */
export interface ClockReading {
  readonly monotonic: bigint;
  readonly wall: number;
  readonly uptime: number;
}

/**
 * The publication window of `round-comment` and `record` (D19): the clocks at its start and its length in milliseconds.
 */
export interface PublicationWindow {
  readonly start: ClockReading;
  readonly milliseconds: number;
}

/**
 * The uptime of the host in seconds, which counts a suspended host and which no change of the system time moves: the
 * `os.uptime()` of the runtime. Bun 1.4.5 reads `sysinfo().uptime` on Linux, which Linux rounds up to whole seconds,
 * and on macOS subtracts the whole seconds of `kern.boottime` from the wall time. A test provides its own.
 */
export const HostUptime = Context.Reference<{ readonly secondsUnsafe: () => number }>(
  "docks-kit/plan/HostUptime",
  { defaultValue: () => ({ secondsUnsafe: () => os.uptime() }) },
);

// The uptime counts whole seconds, so the count between two readings can fall short of the time that passed by up to
// one second, and by up to two on macOS, where XNU moves `kern.boottime` with a step of the wall clock and Bun
// subtracts whole seconds of both. The window adds those two seconds, so the uptime never counts less than the time
// that passed; a finer uptime only closes the window up to two seconds early.
const UPTIME_ALLOWANCE_MS = 2_000;

/**
 * The readers of the three clocks of the fiber, the Effect clock and the uptime, for a synchronous step. The start of
 * a window reads the uptime first and a later check reads it last, so that a pause between the samples of a reading
 * moves the start earlier and the check later on the uptime: neither extends the window.
 */
const clockReaders = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const uptime = yield* HostUptime;
  const start = (): ClockReading => {
    const up = uptime.secondsUnsafe();
    const monotonic = clock.monotonicTimeNanosUnsafe();
    return { monotonic, wall: clock.currentTimeMillisUnsafe(), uptime: up };
  };
  const check = (): ClockReading => {
    const monotonic = clock.monotonicTimeNanosUnsafe();
    const wall = clock.currentTimeMillisUnsafe();
    return { monotonic, wall, uptime: uptime.secondsUnsafe() };
  };
  return { start, check };
});

/**
 * The whole milliseconds of `window` left at `now`, rounded down: its length less the largest of the times that the
 * three clocks counted since its start, the uptime with its allowance, so that neither a change of the system time nor
 * a suspended host extends it. Below one millisecond the window has closed, as a child timeout of zero would mean no
 * timeout.
 */
const windowLeft = (window: PublicationWindow, now: ClockReading): number =>
  Math.floor(
    window.milliseconds -
      Math.max(
        Number(now.monotonic - window.start.monotonic) / NANOS_PER_MILLI,
        now.wall - window.start.wall,
        (now.uptime - window.start.uptime) * 1_000 + UPTIME_ALLOWANCE_MS,
      ),
  );

export interface ProcessOptions {
  readonly cwd?: string;
  readonly input?: string | Uint8Array;
  /** `latin1` keeps each byte of the output as one character, for byte-exact path output. */
  readonly encoding?: "utf8" | "latin1";
  readonly env?: NodeJS.ProcessEnv;
  /** Pass the child's stderr through to this process, as a shell script does. */
  readonly inheritStderr?: boolean;
}

export interface ProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the child could not start or its output passed the limit. */
  readonly error: { readonly code: string | undefined; readonly message: string } | undefined;
}

/** A file path as text, or as raw bytes for a path that is not UTF-8. */
export type FilePath = string | Buffer;

const errorCode = (error: unknown): string | undefined => {
  const code = Predicate.hasProperty(error, "code") ? error.code : undefined;
  return Predicate.isString(code) ? code : undefined;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Runs a child process with an argv and no shell, and waits for it. */
export class PlanProcess extends Context.Service<
  PlanProcess,
  {
    readonly run: (
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Effect.Effect<ProcessResult, SpawnError>;
    /**
     * `run` with the deadline only, and the clocks read right after the child ended, in the step of its spawn, the
     * uptime first: the start of the publication window that the read authorizes.
     */
    readonly runTimed: (
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Effect.Effect<
      { readonly result: ProcessResult; readonly ended: ClockReading },
      SpawnError
    >;
    /**
     * End every later child after `ms` milliseconds; its result then carries the error code `ETIMEDOUT`. The landing
     * commands, the round commands, and `record` set it before their first child; the other commands run their children
     * without a deadline.
     */
    readonly setDeadline: (ms: number) => Effect.Effect<void>;
    /**
     * End every later child when `window` closes too: a child gets the shorter of its deadline and the time that the
     * window has left, and a child with no time left does not start; either result carries the error code
     * `ETIMEDOUT`. Undefined lifts the bound. `round-comment` sets it for the checks of its publication window.
     */
    readonly setWindow: (window: PublicationWindow | undefined) => Effect.Effect<void>;
    /**
     * Whether `window` has closed: on the clocks, or as a child that it bounded did not start or was ended by it,
     * which the uptime of whole seconds may not show yet.
     */
    readonly windowClosed: (window: PublicationWindow) => Effect.Effect<boolean>;
    /**
     * `run` with the deadline only, when `window` is still open right before the spawn: the clocks are read and the
     * child spawned in one synchronous step, after its arguments are prepared. A call once the window has closed starts
     * nothing and fails with `LateStartError`; a started child runs to its deadline, past the window too.
     */
    readonly runStartingBy: (
      window: PublicationWindow,
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Effect.Effect<ProcessResult, SpawnError | LateStartError>;
  }
>()("docks-kit/plan/PlanProcess") {
  static readonly layer = Layer.effect(
    PlanProcess,
    Effect.sync(() => {
      let deadline: number | undefined;
      let bound: PublicationWindow | undefined;
      // Set once a child that the window bounds did not start or was ended by it.
      let ranOut = false;
      const setDeadline = (ms: number) =>
        Effect.sync(() => {
          deadline = ms;
        });
      const setWindow = (window: PublicationWindow | undefined) =>
        Effect.sync(() => {
          bound = window;
          if (window !== undefined) ranOut = false;
        });
      const windowClosed = (window: PublicationWindow) =>
        Effect.map(clockReaders, (readers) => ranOut || windowLeft(window, readers.check()) < 1);
      const spawnOptions = (
        options: ProcessOptions,
        timeout: number | undefined,
      ): SpawnSyncOptionsWithStringEncoding => ({
        encoding: options.encoding ?? "utf8",
        maxBuffer: MAX_OUTPUT_MIB * 1024 * 1024,
        cwd: options.cwd,
        input: options.input,
        env: options.env,
        timeout,
        // A child that handles SIGTERM still ends at the deadline; an untimed child keeps the defaults.
        ...(timeout === undefined ? {} : { killSignal: "SIGKILL" as const }),
        stdio: ["pipe", "pipe", options.inheritStderr === true ? "inherit" : "pipe"],
      });
      const spawn = (
        command: string,
        args: Array<string>,
        options: SpawnSyncOptionsWithStringEncoding,
      ): ProcessResult => {
        const result = spawnSync(command, args, options);
        return {
          status: result.status,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
          error:
            result.error === undefined
              ? undefined
              : { code: errorCode(result.error), message: result.error.message },
        };
      };
      const asSpawnError = (error: unknown) => new SpawnError({ message: errorMessage(error) });
      const run = Effect.fn("PlanProcess.run")(function* (
        command: string,
        args: ReadonlyArray<string>,
        options: ProcessOptions = {},
      ) {
        const argv = [...args];
        const window = bound;
        if (window === undefined)
          return yield* Effect.try({
            try: () => spawn(command, argv, spawnOptions(options, deadline)),
            catch: asSpawnError,
          });
        const readers = yield* clockReaders;
        return yield* Effect.try({
          try: (): ProcessResult => {
            const left = windowLeft(window, readers.check());
            if (left < 1) {
              ranOut = true;
              return {
                status: null,
                stdout: "",
                stderr: "",
                error: { code: "ETIMEDOUT", message: `spawnSync ${command} ETIMEDOUT` },
              };
            }
            // A child that the window bounds gets the whole milliseconds left as its timeout. A child that this bound
            // ends ran out of the window, which `windowClosed` then reports, though the clocks may not show it yet.
            const byWindow = deadline === undefined || left < deadline;
            const result = spawn(command, argv, spawnOptions(options, byWindow ? left : deadline));
            if (byWindow && result.error?.code === "ETIMEDOUT") ranOut = true;
            return result;
          },
          catch: asSpawnError,
        });
      });
      const runTimed = Effect.fn("PlanProcess.runTimed")(function* (
        command: string,
        args: ReadonlyArray<string>,
        options: ProcessOptions = {},
      ) {
        const argv = [...args];
        const prepared = spawnOptions(options, deadline);
        const readers = yield* clockReaders;
        return yield* Effect.try({
          try: () => {
            const result = spawn(command, argv, prepared);
            return { result, ended: readers.start() };
          },
          catch: asSpawnError,
        });
      });
      const runStartingBy = Effect.fn("PlanProcess.runStartingBy")(function* (
        window: PublicationWindow,
        command: string,
        args: ReadonlyArray<string>,
        options: ProcessOptions = {},
      ) {
        const argv = [...args];
        const prepared = spawnOptions(options, deadline);
        const readers = yield* clockReaders;
        // The check and the spawn are one synchronous step: nothing can run between them.
        return yield* Effect.try({
          try: () => {
            if (windowLeft(window, readers.check()) < 1)
              throw new LateStartError({
                message: `${command} did not start: its publication window had closed`,
              });
            return spawn(command, argv, prepared);
          },
          catch: (error) => (error instanceof LateStartError ? error : asSpawnError(error)),
        });
      });
      return PlanProcess.of({
        run,
        runTimed,
        runStartingBy,
        setDeadline,
        setWindow,
        windowClosed,
      });
    }),
  );
}

const fileOperation = <A>(operation: () => A): Effect.Effect<A, FileError> =>
  Effect.try({
    try: operation,
    catch: (error) => new FileError({ message: errorMessage(error), code: errorCode(error) }),
  });

/** What a path of a checkout holds on disk, as the `test` operators of a shell script see it. */
export type CheckoutEntry =
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "file"; readonly executable: boolean }
  | { readonly kind: "directory" }
  | { readonly kind: "special" }
  | { readonly kind: "missing" };

function checkoutEntry(path: Buffer): CheckoutEntry {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(path);
  } catch {
    return { kind: "missing" };
  }
  if (stats.isSymbolicLink())
    return {
      kind: "link",
      target: fs.readlinkSync(path, { encoding: "buffer" }).toString("latin1"),
    };
  if (stats.isFile()) {
    let executable = true;
    try {
      fs.accessSync(path, fs.constants.X_OK);
    } catch {
      executable = false;
    }
    return { kind: "file", executable };
  }
  return stats.isDirectory() ? { kind: "directory" } : { kind: "special" };
}

/** A file read whose missing file gives undefined. */
const unlessMissing = <A>(operation: () => A): Effect.Effect<A | undefined, FileError> =>
  fileOperation(() => {
    try {
      return operation();
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  });

// The error codes of a path that is gone or of another kind than a kind-checked read expects: no entry, a file in the
// path, a link that the open does not follow, a folder, or a socket, which no open reads.
const OTHER_KIND_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EISDIR",
  "ENXIO",
]);

/** A kind-checked read whose path that is gone or of another kind gives undefined; other failures stay. */
const unlessOtherKind = <A>(
  operation: () => A | undefined,
): Effect.Effect<A | undefined, FileError> =>
  fileOperation(() => {
    try {
      return operation();
    } catch (error) {
      const code = errorCode(error);
      if (code !== undefined && OTHER_KIND_CODES.has(code)) return undefined;
      throw error;
    }
  });

// A regular file opens without following a final link and, outside Windows, without blocking on a named pipe. Windows
// has neither flag, so there the lstat before the open refuses a link.
const REGULAR_FILE_FLAGS =
  fs.constants.O_RDONLY |
  (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);

/** The identity of the real folder `path`, the device and the inode of its lstat, or undefined for another kind. */
function folderIdentity(path: FilePath): string | undefined {
  const stats = fs.lstatSync(path, { bigint: true });
  return stats.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined;
}

function regularFileBytes(path: FilePath): Buffer | undefined {
  if (!fs.lstatSync(path).isFile()) return undefined;
  const descriptor = fs.openSync(path, REGULAR_FILE_FLAGS);
  try {
    // The entry can change between the lstat and the open; the open entry is the one read.
    return fs.fstatSync(descriptor).isFile() ? fs.readFileSync(descriptor) : undefined;
  } finally {
    fs.closeSync(descriptor);
  }
}

/** File access. A failure carries the Node error message and code. */
export class PlanFiles extends Context.Service<
  PlanFiles,
  {
    /**
     * What the path holds on disk; the bytes of a link target are latin1 characters. Only a failed link read fails.
     */
    readonly entry: (path: Buffer) => Effect.Effect<CheckoutEntry, FileError>;
    /** The bytes of a file, or undefined when it does not exist. */
    readonly readBytes: (path: FilePath) => Effect.Effect<Buffer | undefined, FileError>;
    /**
     * The bytes of the regular file `path`, or undefined when it is gone or of another kind: a link, which is not
     * followed, a folder, or a named pipe or another special file, which is not read. Other failures stay.
     */
    readonly regularFileBytes: (path: FilePath) => Effect.Effect<Buffer | undefined, FileError>;
    /**
     * The identity of the real folder `path`, or undefined when it is gone or of another kind, a link to a folder
     * included. Other failures stay. It lists no entry.
     */
    readonly folderIdentity: (path: FilePath) => Effect.Effect<string | undefined, FileError>;
    /**
     * The number of entries that a listing of `path` reads; it follows a link. Every failure stays: the caller checks
     * the identity of the folder around it, so that a folder that was replaced reads as changed and a listing error of
     * the same folder stays an error.
     */
    readonly folderEntryCount: (path: FilePath) => Effect.Effect<number, FileError>;
    /** The target bytes of a symbolic link, or undefined when the link does not exist. */
    readonly linkTarget: (path: string) => Effect.Effect<Buffer | undefined, FileError>;
    /** Create the symbolic link `path` to `target`. */
    readonly symlink: (target: Buffer, path: string) => Effect.Effect<void, FileError>;
    /** Create a private folder under the kit scratch root and return its path. */
    readonly scratchFolder: (label: string) => Effect.Effect<string, FileError>;
    /** Remove a folder and what it holds, without following a link in it. */
    readonly removeFolder: (path: FilePath) => Effect.Effect<void, FileError>;
    /** Create the directory and its parents, and set its mode to 0700. */
    readonly ensurePrivateDirectory: (path: FilePath) => Effect.Effect<void, FileError>;
    /** Write a UTF-8 file; `mode` applies when the write creates it. */
    readonly writeFile: (
      path: FilePath,
      data: string,
      mode?: number,
    ) => Effect.Effect<void, FileError>;
    /** Write the bytes of a file; `mode` applies when the write creates it. */
    readonly writeBytes: (
      path: FilePath,
      data: Uint8Array,
      mode?: number,
    ) => Effect.Effect<void, FileError>;
    /** Rename `from` to `to`; a folder `to` must be empty. */
    readonly rename: (from: FilePath, to: FilePath) => Effect.Effect<void, FileError>;
    readonly chmod: (path: FilePath, mode: number) => Effect.Effect<void, FileError>;
    readonly readFile: (path: FilePath) => Effect.Effect<string, FileError>;
    /** Create a new file that must not exist yet, write it, and close it. */
    readonly createExclusive: (
      path: string,
      data: string,
      mode: number,
    ) => Effect.Effect<void, FileError>;
    /** Remove a file; a missing file is no failure. */
    readonly remove: (path: FilePath) => Effect.Effect<void, FileError>;
  }
>()("docks-kit/plan/PlanFiles") {
  static readonly layer = Layer.effect(
    PlanFiles,
    Effect.map(FileSystem.FileSystem, (fileSystem) =>
      PlanFiles.of({
        entry: (path) => fileOperation(() => checkoutEntry(path)),
        readBytes: (path) => unlessMissing(() => fs.readFileSync(path)),
        regularFileBytes: (path) => unlessOtherKind(() => regularFileBytes(path)),
        folderIdentity: (path) => unlessOtherKind(() => folderIdentity(path)),
        folderEntryCount: (path) => fileOperation(() => fs.readdirSync(path).length),
        linkTarget: (path) => unlessMissing(() => fs.readlinkSync(path, { encoding: "buffer" })),
        symlink: (target, path) => fileOperation(() => fs.symlinkSync(target, path)),
        // The folder is made through the Effect `FileSystem`; each failure keeps its message and its errno code.
        scratchFolder: (label) =>
          createScratchDir(scratchRoot(engineHome()), label).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.mapError((error) => {
              const cause = error._tag === "PlatformError" ? nodeError(error) : undefined;
              return new FileError({
                message: cause === undefined ? error.message : errorMessage(cause),
                code: errorCode(error._tag === "ScratchOperationFailed" ? error.cause : cause),
              });
            }),
          ),
        removeFolder: (path) =>
          fileOperation(() => fs.rmSync(path, { recursive: true, force: true })),
        ensurePrivateDirectory: (path) =>
          fileOperation(() => {
            fs.mkdirSync(path, { recursive: true, mode: 0o700 });
            fs.chmodSync(path, 0o700);
          }),
        writeFile: (path, data, mode) =>
          fileOperation(() =>
            fs.writeFileSync(path, data, mode === undefined ? "utf8" : { encoding: "utf8", mode }),
          ),
        writeBytes: (path, data, mode) =>
          fileOperation(() => fs.writeFileSync(path, data, mode === undefined ? {} : { mode })),
        rename: (from, to) => fileOperation(() => fs.renameSync(from, to)),
        chmod: (path, mode) => fileOperation(() => fs.chmodSync(path, mode)),
        readFile: (path) => fileOperation(() => fs.readFileSync(path, "utf8")),
        createExclusive: (path, data, mode) =>
          fileOperation(() => {
            const descriptor = fs.openSync(path, "wx", mode);
            try {
              fs.writeFileSync(descriptor, data, "utf8");
            } finally {
              fs.closeSync(descriptor);
            }
          }),
        remove: (path) => fileOperation(() => fs.rmSync(path, { force: true })),
      }),
    ),
  );
}

/**
 * The pauses of `reopen` and `archive`, on the Effect clock. With `PLAN_CLI_SKIP_WAITS=1` (a test hook), a pause
 * returns at once and appends its length in milliseconds and a newline to the file that `PLAN_CLI_WAIT_LOG` names.
 */
export class PlanWaits extends Context.Service<
  PlanWaits,
  { readonly sleep: (milliseconds: number) => Effect.Effect<void, FileError> }
>()("docks-kit/plan/PlanWaits") {
  static readonly layer = Layer.effect(
    PlanWaits,
    Effect.sync(() => {
      const sleep = Effect.fn("PlanWaits.sleep")(function* (milliseconds: number) {
        if (process.env["PLAN_CLI_SKIP_WAITS"] !== "1")
          return yield* Effect.sleep(Duration.millis(milliseconds));
        const log = process.env["PLAN_CLI_WAIT_LOG"];
        if (log) yield* fileOperation(() => fs.appendFileSync(log, `${milliseconds}\n`));
      });
      return PlanWaits.of({ sleep });
    }),
  );
}

/** The repository that the latest snapshot read named; one per command run. */
export class PlanRepository extends Context.Service<
  PlanRepository,
  {
    current: RepositoryInfo | undefined;
    /**
     * The host and repository that origin's push URLs name, set by `land-check`: every GraphQL read then names them in
     * full, and a snapshot of another repository refuses.
     */
    target: { readonly host: string; readonly nameWithOwner: string } | undefined;
  }
>()("docks-kit/plan/PlanRepository") {
  static readonly layer = Layer.effect(
    PlanRepository,
    Effect.sync(() => PlanRepository.of({ current: undefined, target: undefined })),
  );
}

export const PlanServicesLive = Layer.mergeAll(
  PlanProcess.layer,
  PlanFiles.layer,
  PlanWaits.layer,
  PlanRepository.layer,
);
