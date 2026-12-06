/**
 * The Effect services of `docks-kit plan`: child processes (gh and git), files, waits, and the repository that the
 * latest GitHub read named. The command entry provides `PlanServicesLive`; tests provide their own layers.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";

import { Clock, Context, Duration, Effect, FileSystem, Layer, Predicate } from "effect";

import { nodeError } from "../engine-native/fileText";
import { engineHome } from "../engine-native/home";
import { createScratchDir, scratchRoot } from "../engine-native/scratch";
import { FileError, SpawnError, type RepositoryInfo } from "./types";

// plan.mjs reads gh output up to this size; a larger output is a refusal, not a cut.
export const MAX_OUTPUT_MIB = 256;
// The deadline of each read of `land-check` and `land-confirm`: a read that GitHub does not finish in this time fails.
export const LANDING_READ_DEADLINE_MS = 120_000;
// The deadline of each child of `review-inputs` and `round-comment`, a GitHub read or the post: a child that does not
// finish in this time fails.
const ROUND_CHILD_DEADLINE_MS = 120_000;
// The publication window of `round-comment` (D19): the checks after the final read that authorizes the post, both stop
// checks and the HEAD and tip comparison, and the start of the mutation fit in it, counted from the end of that read.
// GitHub's addComment checks neither the assignee nor the checkout, so no order of calls makes the read and the post
// atomic; a short window bounds how old the authorization can be. 15 s holds four local git calls on a slow disk and
// stays far below the child deadline, so a stalled git call refuses instead of posting minutes later.
const ROUND_PUBLICATION_WINDOW_MS = 15_000;
// Test hooks: `PLAN_CLI_ROUND_DEADLINE_MS` replaces the child deadline and `PLAN_CLI_ROUND_WINDOW_MS` the publication
// window of the round commands, so that a case need not wait for them. No other command reads them.
const ROUND_DEADLINE_HOOK = "PLAN_CLI_ROUND_DEADLINE_MS";
const ROUND_WINDOW_HOOK = "PLAN_CLI_ROUND_WINDOW_MS";

/** The positive integer of the test hook `hook`, or `fallback`; zero and any other value give `fallback`. */
const hookedMilliseconds = (hook: string, fallback: number): Effect.Effect<number> =>
  Effect.sync(() => {
    const value = Number(process.env[hook]);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  });

/** The child deadline of `review-inputs` and `round-comment`: the test hook, or 120 seconds. */
export const roundChildDeadline: Effect.Effect<number> = hookedMilliseconds(
  ROUND_DEADLINE_HOOK,
  ROUND_CHILD_DEADLINE_MS,
);

/** The publication window of `round-comment` in milliseconds: the test hook, or 15 seconds. */
export const roundPublicationWindow: Effect.Effect<number> = hookedMilliseconds(
  ROUND_WINDOW_HOOK,
  ROUND_PUBLICATION_WINDOW_MS,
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
     * End every later child after `ms` milliseconds; its result then carries the error code `ETIMEDOUT`. The landing
     * and round commands set it before their first child; the other commands run their children without a deadline.
     */
    readonly setDeadline: (ms: number) => Effect.Effect<void>;
    /**
     * End every later child by the clock time `at` (epoch milliseconds) too: a child gets the shorter of its deadline
     * and the time left, and a child with no time left does not start; either result carries the error code
     * `ETIMEDOUT`. Undefined lifts the bound. `round-comment` sets it for the checks of its publication window.
     */
    readonly setEndTime: (at: number | undefined) => Effect.Effect<void>;
  }
>()("docks-kit/plan/PlanProcess") {
  static readonly layer = Layer.effect(
    PlanProcess,
    Effect.sync(() => {
      let deadline: number | undefined;
      let endTime: number | undefined;
      const setDeadline = (ms: number) =>
        Effect.sync(() => {
          deadline = ms;
        });
      const setEndTime = (at: number | undefined) =>
        Effect.sync(() => {
          endTime = at;
        });
      const run = Effect.fn("PlanProcess.run")(function* (
        command: string,
        args: ReadonlyArray<string>,
        options: ProcessOptions = {},
      ) {
        const left = endTime === undefined ? undefined : endTime - (yield* Clock.currentTimeMillis);
        if (left !== undefined && left <= 0) {
          const expired: ProcessResult = {
            status: null,
            stdout: "",
            stderr: "",
            error: { code: "ETIMEDOUT", message: `spawnSync ${command} ETIMEDOUT` },
          };
          return expired;
        }
        // The child timer counts whole milliseconds and can end a child up to one millisecond early, so a child that
        // the end time bounds gets one more: when it ends, the clock has reached the end time.
        const timeout =
          left === undefined
            ? deadline
            : deadline === undefined || left < deadline
              ? left + 1
              : deadline;
        const result = yield* Effect.try({
          try: () =>
            spawnSync(command, [...args], {
              encoding: options.encoding ?? "utf8",
              maxBuffer: MAX_OUTPUT_MIB * 1024 * 1024,
              cwd: options.cwd,
              input: options.input,
              env: options.env,
              timeout,
              // A child that handles SIGTERM still ends at the deadline; an untimed child keeps the defaults.
              ...(timeout === undefined ? {} : { killSignal: "SIGKILL" as const }),
              stdio: ["pipe", "pipe", options.inheritStderr === true ? "inherit" : "pipe"],
            }),
          catch: (error) => new SpawnError({ message: errorMessage(error) }),
        });
        const processResult: ProcessResult = {
          status: result.status,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
          error:
            result.error === undefined
              ? undefined
              : { code: errorCode(result.error), message: result.error.message },
        };
        return processResult;
      });
      return PlanProcess.of({ run, setDeadline, setEndTime });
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
