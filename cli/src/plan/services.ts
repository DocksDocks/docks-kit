import {
  spawn as spawnChild,
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";

import { Clock, Context, Duration, Effect, FileSystem, Layer } from "effect";

import { errnoCode } from "../runtime/errorText";
import { nodeError } from "../runtime/fileText";
import { engineHome } from "../runtime/home";
import { rawPlatform } from "../runtime/os";
import { createScratchDir, scratchRoot } from "../scratch/scratch";
import {
  dispatchCosts as readDispatchCosts,
  type DispatchCost,
} from "../telemetry/reviewTelemetry";
import { FileError, fileOperation } from "../fileOperation";
import type { GitObjectFormat } from "./core";
import { LateStartError, SpawnError, type RepositoryInfo } from "./types";

export const MAX_OUTPUT_MIB = 256;
const MAX_OUTPUT_BYTES = MAX_OUTPUT_MIB * 1024 * 1024;

const READ_CONCURRENCY = 5;

export const LANDING_READ_DEADLINE_MS = 120_000;

const ROUND_CHILD_DEADLINE_MS = 120_000;

const ROUND_PUBLICATION_WINDOW_MS = 15_000;
const NANOS_PER_MILLI = 1_000_000;

const ROUND_DEADLINE_HOOK = "PLAN_CLI_ROUND_DEADLINE_MS";
const ROUND_WINDOW_HOOK = "PLAN_CLI_ROUND_WINDOW_MS";

const hookedMilliseconds = (hook: string, fallback: number): Effect.Effect<number> =>
  Effect.sync(() => {
    const value = Number(process.env[hook]);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  });

export const roundChildDeadline: Effect.Effect<number> = hookedMilliseconds(
  ROUND_DEADLINE_HOOK,
  ROUND_CHILD_DEADLINE_MS,
);

export const roundPublicationWindow: Effect.Effect<number> = hookedMilliseconds(
  ROUND_WINDOW_HOOK,
  ROUND_PUBLICATION_WINDOW_MS,
);

export interface ClockReading {
  readonly monotonic: bigint;
  readonly wall: number;
  readonly uptime: number;
}

export interface PublicationWindow {
  readonly start: ClockReading;
  readonly milliseconds: number;
}

export const HostUptime = Context.Reference<{ readonly secondsUnsafe: () => number }>(
  "docks-kit/plan/HostUptime",
  { defaultValue: () => ({ secondsUnsafe: () => os.uptime() }) },
);

const UPTIME_ALLOWANCE_MS = 2_000;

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

const windowLeft = (window: PublicationWindow, now: ClockReading): number =>
  Math.floor(
    window.milliseconds -
      Math.max(
        Number(now.monotonic - window.start.monotonic) / NANOS_PER_MILLI,
        now.wall - window.start.wall,
        (now.uptime - window.start.uptime) * 1_000 + UPTIME_ALLOWANCE_MS,
      ),
  );

export interface ProcessControl {
  deadline: number | undefined;
  bound: PublicationWindow | undefined;
  ranOut: boolean;
}

const ProcessScope = Context.Reference<ProcessControl | undefined>("docks-kit/plan/ProcessScope", {
  defaultValue: () => undefined,
});

export const withProcessScope = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() =>
    Effect.provideService(effect, ProcessScope, {
      deadline: undefined,
      bound: undefined,
      ranOut: false,
    }),
  );

export const ReadConcurrency = Context.Reference<number>("docks-kit/plan/ReadConcurrency", {
  defaultValue: () => READ_CONCURRENCY,
});

export interface ProcessOptions {
  readonly cwd?: string;
  readonly input?: string | Uint8Array;

  readonly encoding?: "utf8" | "latin1";
  readonly env?: NodeJS.ProcessEnv;

  readonly inheritStderr?: boolean;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

export interface ProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;

  readonly error: { readonly code: string | undefined; readonly message: string } | undefined;
}

export type FilePath = string | Buffer;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class PlanProcess extends Context.Service<
  PlanProcess,
  {
    readonly run: (
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Effect.Effect<ProcessResult, SpawnError>;

    readonly runAsync: (
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Effect.Effect<ProcessResult, SpawnError>;

    readonly runTimed: (
      command: string,
      args: ReadonlyArray<string>,
      options?: ProcessOptions,
    ) => Effect.Effect<
      { readonly result: ProcessResult; readonly ended: ClockReading },
      SpawnError
    >;

    readonly setDeadline: (ms: number) => Effect.Effect<void>;

    readonly setWindow: (window: PublicationWindow | undefined) => Effect.Effect<void>;

    readonly windowClosed: (window: PublicationWindow) => Effect.Effect<boolean>;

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
      const fallback: ProcessControl = { deadline: undefined, bound: undefined, ranOut: false };
      const control = Effect.map(ProcessScope, (scope) => scope ?? fallback);
      const setDeadline = (ms: number) =>
        Effect.map(control, (scope) => {
          scope.deadline = ms;
        });
      const setWindow = (window: PublicationWindow | undefined) =>
        Effect.map(control, (scope) => {
          scope.bound = window;
          if (window !== undefined) scope.ranOut = false;
        });
      const windowClosed = (window: PublicationWindow) =>
        Effect.gen(function* () {
          const scope = yield* control;
          const readers = yield* clockReaders;
          return scope.ranOut || windowLeft(window, readers.check()) < 1;
        });
      const timeoutFor = ({ timeoutMs }: ProcessOptions, scope: ProcessControl) => {
        if (timeoutMs === undefined) return scope.deadline;
        return scope.deadline === undefined ? timeoutMs : Math.min(scope.deadline, timeoutMs);
      };
      const spawnOptions = (
        options: ProcessOptions,
        scope: ProcessControl,
        timeout = timeoutFor(options, scope),
      ): SpawnSyncOptionsWithStringEncoding => ({
        encoding: options.encoding ?? "utf8",
        maxBuffer: options.maxBufferBytes ?? MAX_OUTPUT_BYTES,
        cwd: options.cwd,
        input: options.input,
        env: options.env,
        timeout,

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
              : { code: errnoCode(result.error), message: result.error.message },
        };
      };
      const asSpawnError = (error: unknown) => new SpawnError({ message: errorMessage(error) });
      const spawnAsync = (
        command: string,
        args: Array<string>,
        options: ProcessOptions,
        timeout: number | undefined,
      ): Effect.Effect<ProcessResult, SpawnError> =>
        Effect.callback<ProcessResult, SpawnError>((resume) => {
          const encoding = options.encoding ?? "utf8";
          const maxBuffer = options.maxBufferBytes ?? MAX_OUTPUT_BYTES;
          let child: ReturnType<typeof spawnChild>;
          try {
            child = spawnChild(command, args, {
              cwd: options.cwd,
              env: options.env,
              stdio: ["pipe", "pipe", options.inheritStderr === true ? "inherit" : "pipe"],
            });
          } catch (error) {
            resume(Effect.fail(asSpawnError(error)));
            return undefined;
          }
          const stdoutChunks: Array<Buffer> = [];
          const stderrChunks: Array<Buffer> = [];
          let stdoutBytes = 0;
          let stderrBytes = 0;
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (status: number | null, error: ProcessResult["error"]): void => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            resume(
              Effect.succeed({
                status,
                stdout: Buffer.concat(stdoutChunks).toString(encoding),
                stderr: Buffer.concat(stderrChunks).toString(encoding),
                error,
              }),
            );
          };
          const abortChild = (code: "ETIMEDOUT" | "ENOBUFS"): void => {
            if (settled) return;
            try {
              child.kill("SIGKILL");
            } catch {}
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(null, { code, message: `spawn ${command} ${code}` });
          };
          if (timeout !== undefined) {
            timer = setTimeout(() => {
              abortChild("ETIMEDOUT");
            }, timeout);
          }
          child.stdout?.on("error", () => undefined);
          child.stdout?.on("data", (chunk: Buffer) => {
            if (settled) return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > maxBuffer) {
              abortChild("ENOBUFS");
              return;
            }
            stdoutChunks.push(chunk);
          });
          child.stderr?.on("error", () => undefined);
          child.stderr?.on("data", (chunk: Buffer) => {
            if (settled) return;
            stderrBytes += chunk.length;
            if (stderrBytes > maxBuffer) {
              abortChild("ENOBUFS");
              return;
            }
            stderrChunks.push(chunk);
          });
          child.on("error", (error) => {
            finish(null, { code: errnoCode(error), message: error.message });
          });
          child.on("close", (code) => {
            finish(code, undefined);
          });
          if (child.stdin !== null) {
            child.stdin.on("error", () => undefined);
            if (options.input !== undefined) child.stdin.end(options.input);
            else child.stdin.end();
          }
          return Effect.sync(() => {
            if (timer !== undefined) clearTimeout(timer);
            if (!settled) {
              settled = true;
              try {
                child.kill("SIGKILL");
              } catch {}
              child.stdin?.destroy();
              child.stdout?.destroy();
              child.stderr?.destroy();
            }
          });
        });
      const run = Effect.fn("PlanProcess.run")(function* (
        command: string,
        args: ReadonlyArray<string>,
        options: ProcessOptions = {},
      ) {
        const argv = [...args];
        const scope = yield* control;
        const window = scope.bound;
        if (window === undefined)
          return yield* Effect.try({
            try: () => spawn(command, argv, spawnOptions(options, scope)),
            catch: asSpawnError,
          });
        const readers = yield* clockReaders;
        return yield* Effect.try({
          try: (): ProcessResult => {
            const left = windowLeft(window, readers.check());
            if (left < 1) {
              scope.ranOut = true;
              return {
                status: null,
                stdout: "",
                stderr: "",
                error: { code: "ETIMEDOUT", message: `spawnSync ${command} ETIMEDOUT` },
              };
            }

            const timeout = timeoutFor(options, scope);
            const byWindow = timeout === undefined || left < timeout;
            const result = spawn(
              command,
              argv,
              spawnOptions(options, scope, byWindow ? left : timeout),
            );
            if (byWindow && result.error?.code === "ETIMEDOUT") scope.ranOut = true;
            return result;
          },
          catch: asSpawnError,
        });
      });
      const runAsync = Effect.fn("PlanProcess.runAsync")(function* (
        command: string,
        args: ReadonlyArray<string>,
        options: ProcessOptions = {},
      ) {
        const argv = [...args];
        const scope = yield* control;
        const window = scope.bound;
        if (window === undefined)
          return yield* spawnAsync(command, argv, options, timeoutFor(options, scope));
        const readers = yield* clockReaders;
        const left = windowLeft(window, readers.check());
        if (left < 1) {
          scope.ranOut = true;
          return {
            status: null,
            stdout: "",
            stderr: "",
            error: { code: "ETIMEDOUT", message: `spawn ${command} ETIMEDOUT` },
          } satisfies ProcessResult;
        }
        const timeout = timeoutFor(options, scope);
        const byWindow = timeout === undefined || left < timeout;
        const result = yield* spawnAsync(command, argv, options, byWindow ? left : timeout);
        if (byWindow && result.error?.code === "ETIMEDOUT") scope.ranOut = true;
        return result;
      });
      const runTimed = Effect.fn("PlanProcess.runTimed")(function* (
        command: string,
        args: ReadonlyArray<string>,
        options: ProcessOptions = {},
      ) {
        const argv = [...args];
        const scope = yield* control;
        const prepared = spawnOptions(options, scope);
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
        const scope = yield* control;
        const prepared = spawnOptions(options, scope);
        const readers = yield* clockReaders;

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
        runAsync,
        runTimed,
        runStartingBy,
        setDeadline,
        setWindow,
        windowClosed,
      });
    }),
  );
}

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

const unlessMissing = <A>(operation: () => A): Effect.Effect<A | undefined, FileError> =>
  fileOperation(() => {
    try {
      return operation();
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw error;
    }
  });

const OTHER_KIND_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EISDIR",
  "ENXIO",
]);

const unlessOtherKind = <A>(
  operation: () => A | undefined,
): Effect.Effect<A | undefined, FileError> =>
  fileOperation(() => {
    try {
      return operation();
    } catch (error) {
      const code = errnoCode(error);
      if (code !== undefined && OTHER_KIND_CODES.has(code)) return undefined;
      throw error;
    }
  });

const REGULAR_FILE_FLAGS =
  fs.constants.O_RDONLY |
  (rawPlatform() === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);

function folderIdentity(path: FilePath): string | undefined {
  const stats = fs.lstatSync(path, { bigint: true });
  return stats.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined;
}

export interface FileStat {
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
}

export type BoundedFileRead =
  | { readonly kind: "ok"; readonly bytes: Buffer }
  | { readonly kind: "not-file" }
  | { readonly kind: "too-large"; readonly size?: number };

const HASH_CHUNK = 1 << 16;

function fileStat(path: FilePath): FileStat | undefined {
  const stats = fs.lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return undefined;
  return {
    isDirectory: stats.isDirectory(),
    isFile: stats.isFile(),
    isSymbolicLink: stats.isSymbolicLink(),
    mode: stats.mode,
  };
}

function fileBlobIdSync(path: FilePath, format: GitObjectFormat): string | undefined {
  const fd = fs.openSync(path, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const hash = createHash(format).update(`blob ${size}\0`);
    const chunk = Buffer.allocUnsafe(HASH_CHUNK);
    let total = 0;
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > size) return undefined;
      hash.update(chunk.subarray(0, read));
    }
    return total === size ? hash.digest("hex") : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function readBoundedSync(path: FilePath, limit: number): BoundedFileRead {
  let fd: number | undefined;
  try {
    const nonBlocking = rawPlatform() === "win32" ? 0 : fs.constants.O_NONBLOCK;
    fd = fs.openSync(path, fs.constants.O_RDONLY | nonBlocking);
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) return { kind: "not-file" };
    if (stats.size > limit) return { kind: "too-large", size: stats.size };

    let data = Buffer.allocUnsafe(stats.size + 1);
    let length = 0;
    for (;;) {
      if (length === data.length) {
        if (length > limit) break;
        const grown = Buffer.allocUnsafe(Math.min(length * 2, limit + 1));
        data.copy(grown, 0, 0, length);
        data = grown;
      }
      const read = fs.readSync(fd, data, length, data.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > limit) return { kind: "too-large" };
    return { kind: "ok", bytes: data.subarray(0, length) };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function regularFileBytes(path: FilePath): Buffer | undefined {
  if (!fs.lstatSync(path).isFile()) return undefined;
  const descriptor = fs.openSync(path, REGULAR_FILE_FLAGS);
  try {
    return fs.fstatSync(descriptor).isFile() ? fs.readFileSync(descriptor) : undefined;
  } finally {
    fs.closeSync(descriptor);
  }
}

const corePlanFiles = {
  entry: (path: Buffer) => fileOperation(() => checkoutEntry(path)),
  lstat: (path: FilePath) => fileOperation(() => fileStat(path)),
  readDirNames: (path: FilePath) =>
    fileOperation((): ReadonlyArray<Buffer> => fs.readdirSync(path, { encoding: "buffer" })),
  readBytes: (path: FilePath) => unlessMissing(() => fs.readFileSync(path)),
  regularFileBytes: (path: FilePath) => unlessOtherKind(() => regularFileBytes(path)),
  readBounded: (path: FilePath, limit: number) => fileOperation(() => readBoundedSync(path, limit)),
  fileBlobId: (path: FilePath, format: GitObjectFormat) =>
    fileOperation(() => fileBlobIdSync(path, format)),
  folderIdentity: (path: FilePath) => unlessOtherKind(() => folderIdentity(path)),
  folderEntryCount: (path: FilePath) => fileOperation(() => fs.readdirSync(path).length),
  linkTarget: (path: FilePath) =>
    unlessMissing(() => fs.readlinkSync(path, { encoding: "buffer" })),
  symlink: (target: Buffer, path: string) => fileOperation(() => fs.symlinkSync(target, path)),
  makeTempDir: (prefix: string) => fileOperation(() => fs.mkdtempSync(prefix)),
  removeEmptyDir: (path: FilePath) => fileOperation(() => fs.rmdirSync(path)),
  removeFolder: (path: FilePath) =>
    fileOperation(() => fs.rmSync(path, { recursive: true, force: true })),
  ensurePrivateDirectory: (path: FilePath) =>
    fileOperation(() => {
      fs.mkdirSync(path, { recursive: true, mode: 0o700 });
      fs.chmodSync(path, 0o700);
    }),
  writeFile: (path: FilePath, data: string, mode?: number) =>
    fileOperation(() =>
      fs.writeFileSync(path, data, mode === undefined ? "utf8" : { encoding: "utf8", mode }),
    ),
  writeBytes: (path: FilePath, data: Uint8Array, mode?: number) =>
    fileOperation(() => fs.writeFileSync(path, data, mode === undefined ? {} : { mode })),
  rename: (from: FilePath, to: FilePath) => fileOperation(() => fs.renameSync(from, to)),
  chmod: (path: FilePath, mode: number) => fileOperation(() => fs.chmodSync(path, mode)),
  readFile: (path: FilePath) => fileOperation(() => fs.readFileSync(path, "utf8")),
  createExclusive: (path: string, data: string, mode: number) =>
    fileOperation(() => {
      const descriptor = fs.openSync(path, "wx", mode);
      try {
        fs.writeFileSync(descriptor, data, "utf8");
      } finally {
        fs.closeSync(descriptor);
      }
    }),
  remove: (path: FilePath) => fileOperation(() => fs.rmSync(path, { force: true })),
};

export class PlanFiles extends Context.Service<
  PlanFiles,
  {
    readonly entry: (path: Buffer) => Effect.Effect<CheckoutEntry, FileError>;

    readonly lstat: (path: FilePath) => Effect.Effect<FileStat | undefined, FileError>;

    readonly readDirNames: (path: FilePath) => Effect.Effect<ReadonlyArray<Buffer>, FileError>;

    readonly readBytes: (path: FilePath) => Effect.Effect<Buffer | undefined, FileError>;

    readonly regularFileBytes: (path: FilePath) => Effect.Effect<Buffer | undefined, FileError>;

    readonly readBounded: (
      path: FilePath,
      limit: number,
    ) => Effect.Effect<BoundedFileRead, FileError>;

    readonly fileBlobId: (
      path: FilePath,
      format: GitObjectFormat,
    ) => Effect.Effect<string | undefined, FileError>;

    readonly folderIdentity: (path: FilePath) => Effect.Effect<string | undefined, FileError>;

    readonly folderEntryCount: (path: FilePath) => Effect.Effect<number, FileError>;

    readonly linkTarget: (path: FilePath) => Effect.Effect<Buffer | undefined, FileError>;

    readonly symlink: (target: Buffer, path: string) => Effect.Effect<void, FileError>;

    readonly scratchFolder: (label: string) => Effect.Effect<string, FileError>;

    readonly dispatchCosts: (
      repository: string,
    ) => Effect.Effect<ReadonlyArray<DispatchCost>, FileError>;

    readonly makeTempDir: (prefix: string) => Effect.Effect<string, FileError>;

    readonly removeEmptyDir: (path: FilePath) => Effect.Effect<void, FileError>;

    readonly removeFolder: (path: FilePath) => Effect.Effect<void, FileError>;

    readonly ensurePrivateDirectory: (path: FilePath) => Effect.Effect<void, FileError>;

    readonly writeFile: (
      path: FilePath,
      data: string,
      mode?: number,
    ) => Effect.Effect<void, FileError>;

    readonly writeBytes: (
      path: FilePath,
      data: Uint8Array,
      mode?: number,
    ) => Effect.Effect<void, FileError>;

    readonly rename: (from: FilePath, to: FilePath) => Effect.Effect<void, FileError>;
    readonly chmod: (path: FilePath, mode: number) => Effect.Effect<void, FileError>;
    readonly readFile: (path: FilePath) => Effect.Effect<string, FileError>;

    readonly createExclusive: (
      path: string,
      data: string,
      mode: number,
    ) => Effect.Effect<void, FileError>;

    readonly remove: (path: FilePath) => Effect.Effect<void, FileError>;
  }
>()("docks-kit/plan/PlanFiles") {
  static readonly direct = PlanFiles.of({
    ...corePlanFiles,
    scratchFolder: () =>
      Effect.fail(new FileError({ message: "scratchFolder requires FileSystem" })),
    dispatchCosts: () =>
      Effect.fail(new FileError({ message: "dispatchCosts requires FileSystem" })),
  });

  static readonly layer = Layer.effect(
    PlanFiles,
    Effect.map(FileSystem.FileSystem, (fileSystem) =>
      PlanFiles.of({
        ...corePlanFiles,

        scratchFolder: (label) =>
          createScratchDir(scratchRoot(engineHome()), label).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.mapError((error) => {
              const cause = error._tag === "PlatformError" ? nodeError(error) : undefined;
              return new FileError({
                message: cause === undefined ? error.message : errorMessage(cause),
                code: errnoCode(error._tag === "ScratchOperationFailed" ? error.cause : cause),
              });
            }),
          ),

        dispatchCosts: (repository) =>
          readDispatchCosts(engineHome(), repository).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.mapError((error) => new FileError({ message: error.message })),
          ),
      }),
    ),
  );
}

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
        return undefined;
      });
      return PlanWaits.of({ sleep });
    }),
  );
}

export class PlanRepository extends Context.Service<
  PlanRepository,
  {
    current: RepositoryInfo | undefined;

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
