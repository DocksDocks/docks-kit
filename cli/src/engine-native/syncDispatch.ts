/**
 * EngineNative sync dispatch: take the sync and folder locks, run the omp
 * pipeline, then print the summary and advice. Split from index.ts; the
 * `sync`/`toolchain` entry routing still lives there.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Cause, Clock, Effect, FileSystem, Schema, type Scope } from "effect";

import { EngineContext, type Ctx } from "./engineCtx";
import { errorMessage } from "./errorText";
import { compareCodepoints } from "./jq";
import {
  KIT_LOCK_POLL_MS,
  preparePrivateLockDirectory,
  releaseKitLock,
  tryAcquireKitLock,
  type KitLock,
} from "./kitLock";
import {
  ompNextSteps,
  ompSummary,
  ompSync,
  ompWriteFolders,
  type OmpWriteFolders,
} from "./ompSync";
import { parseArgs } from "./parseArgs";
import { folderSyncLockPath, syncLockPath } from "./scratch";

/** The default time that a sync waits for another sync to release the sync lock. */
export const SYNC_LOCK_WAIT_MS = 120_000;
const SYNC_LOCK_WAIT_ERROR = "DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer";

/** The wait bound from `DOCKS_KIT_SYNC_LOCK_WAIT_MS`, or undefined for an invalid value. */
function configuredLockWaitMs(): number | undefined {
  const configured = process.env["DOCKS_KIT_SYNC_LOCK_WAIT_MS"];
  if (configured === undefined || configured === "") return SYNC_LOCK_WAIT_MS;
  if (/^\d+$/.test(configured) && Number.isSafeInteger(Number(configured))) {
    return Number(configured);
  }
  return undefined;
}

/** The line that a run prints when another sync keeps the lock at `path` past the wait bound. */
function heldLine(path: string): string {
  return `another docks-kit sync holds ${path}; run sync again after it ends`;
}

/** `DOCKS_KIT_SYNC_LOCK_WAIT_MS` is not a non-negative safe integer; the run exits 2. */
export class LockWaitInvalid extends Schema.TaggedError<
  LockWaitInvalid,
  { readonly brand: unique symbol }
>()("LockWaitInvalid", {
  message: Schema.String,
}) {}

/** Another sync kept a lock past the wait bound; the run exits 1. */
export class KitLockHeld extends Schema.TaggedError<
  KitLockHeld,
  { readonly brand: unique symbol }
>()("KitLockHeld", {
  path: Schema.String,
  message: Schema.String,
}) {}

/** A lock folder or lock file could not be resolved, made, or opened; the run exits 1. */
export class LockAcquireError extends Schema.TaggedError<
  LockAcquireError,
  { readonly brand: unique symbol }
>()("LockAcquireError", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * The sync lock wait bound: `DOCKS_KIT_SYNC_LOCK_WAIT_MS` in ms, or
 * `SYNC_LOCK_WAIT_MS` when unset or empty. A value above
 * `Number.MAX_SAFE_INTEGER` fails: `Number` would round it or make it
 * Infinity, and an Infinity wait never ends.
 */
const lockWaitMs: Effect.Effect<number, LockWaitInvalid> = Effect.suspend(() => {
  const waitMs = configuredLockWaitMs();
  return waitMs === undefined
    ? Effect.fail(new LockWaitInvalid({ message: SYNC_LOCK_WAIT_ERROR }))
    : Effect.succeed(waitMs);
});

const lockFailure = (path: string) => (cause: unknown) =>
  new LockAcquireError({
    path,
    message: `cannot take the lock ${path}: ${errorMessage(cause)}`,
    cause,
  });

const NANOS_PER_MS = 1_000_000n;

/**
 * How a lock wait polls. A sync keeps the poll of its former Promise lock
 * wait: the wall clock, a sync lock deadline that starts before its lock
 * folder is prepared, and one more try after the sleep that reaches the
 * deadline. The root tier toggles run on the monotonic clock,
 * so a wall-clock change cannot extend their wait, and start no try after it.
 */
interface LockPoll {
  /** The clock of the wait bound, in ns. */
  readonly now: Effect.Effect<bigint>;
  /** True: the deadline starts before the lock folder is prepared. */
  readonly deadlineFirst: boolean;
  /** True: try once more after the sleep that reaches the deadline. */
  readonly lastAttempt: boolean;
}

const wallClockNanos = Effect.map(Clock.currentTimeMillis, (ms) => BigInt(ms) * NANOS_PER_MS);

const SYNC_HOME_POLL: LockPoll = { now: wallClockNanos, deadlineFirst: true, lastAttempt: true };
const SYNC_FOLDER_POLL: LockPoll = { now: wallClockNanos, deadlineFirst: false, lastAttempt: true };
const TOGGLE_POLL: LockPoll = {
  now: Clock.monotonicTimeNanos,
  deadlineFirst: false,
  lastAttempt: false,
};

/**
 * Make the folder of the folder lock `path` before the lock, with mode 0700
 * for each folder that this creates, as `ompFileDeploy.ts ensureDirectory`
 * gives the parents of an omp folder. An existing folder keeps its mode: the
 * mode applies only to the folders that the call creates.
 */
const makeLockFolder = Effect.fn("makeLockFolder")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(dirname(path), { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError((error) => lockFailure(path)(error.cause ?? error)));
});

/**
 * Take the lock at `path` for the rest of the scope, polling as `poll` says
 * until the wait bound ends. The lock folder is prepared once: with
 * `privateDirectory`, the private folder of the sync lock, else the folder of
 * a folder lock. Each try and the release that the scope registers for it run
 * without interruption; only the sleep between two tries can be interrupted,
 * when no lock of a try is held.
 */
const scopedKitLock = (
  path: string,
  privateDirectory: boolean,
  waitMs: number,
  poll: LockPoll,
): Effect.Effect<KitLock, KitLockHeld | LockAcquireError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const prepare = privateDirectory
        ? Effect.try({ try: () => preparePrivateLockDirectory(path), catch: lockFailure(path) })
        : makeLockFolder(path);
      let deadline: bigint;
      if (poll.deadlineFirst) {
        deadline = (yield* poll.now) + BigInt(waitMs) * NANOS_PER_MS;
        yield* prepare;
      } else {
        yield* prepare;
        deadline = (yield* poll.now) + BigInt(waitMs) * NANOS_PER_MS;
      }
      const held = new KitLockHeld({ path, message: heldLine(path) });
      for (;;) {
        const lock = yield* Effect.try({
          try: () => tryAcquireKitLock(path, { privateDirectory: false }),
          catch: lockFailure(path),
        });
        if (lock !== undefined) return lock;
        const remaining = deadline - (yield* poll.now);
        if (remaining <= 0n) return yield* held;
        const sleepMs = Math.min(KIT_LOCK_POLL_MS, Math.ceil(Number(remaining) / 1e6));
        yield* Effect.interruptible(Effect.sleep(sleepMs));
        if (!poll.lastAttempt && (yield* poll.now) >= deadline) return yield* held;
      }
    }),
    (lock) => Effect.sync(() => releaseKitLock(lock)),
  );

/**
 * The canonical path of `folder`, which can be missing: the real path of its
 * nearest existing ancestor, joined with the rest of the path. The probe is
 * `existsSync`, which follows a junction and treats every error as missing,
 * so the walk goes up as far as before; the real path is the native one.
 */
const canonicalFolder = Effect.fn("canonicalFolder")(function* (folder: string, label: string) {
  const missing: Array<string> = [];
  let current = folder;
  while (!(yield* Effect.sync(() => existsSync(current))) && dirname(current) !== current) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  const ancestor = current;
  const real = yield* Effect.try({
    try: () => realpathSync.native(ancestor),
    catch: lockFailure(label),
  });
  return join(real, ...missing);
});

/**
 * The folder lock path of each folder, by the canonical path of the folder,
 * with no duplicates, sorted by folder. Every sync takes its folder locks in
 * this order, so no two syncs can wait on each other in a cycle. An ancestor
 * sorts before its descendants, and a nested folder keeps its own lock.
 */
export const folderLockPaths = Effect.fn("folderLockPaths")(function* (
  folders: ReadonlyArray<string>,
) {
  const canonical = new Set<string>();
  for (const folder of folders) canonical.add(yield* canonicalFolder(folder, folders.join(", ")));
  return [...canonical].sort(compareCodepoints).map(folderSyncLockPath);
});

/** Hold the sync lock of `home` for the rest of the scope. Two runs of the same home meet here. */
const homeLock = (home: string, waitMs: number, poll: LockPoll) =>
  scopedKitLock(syncLockPath(home), true, waitMs, poll);

/**
 * Hold the folder lock of each folder in `folders` for the rest of the scope,
 * after the sync lock: runs of different homes can share an omp folder, and
 * their sync locks differ. A missing folder is created under the locks of its
 * ancestors in the set.
 */
const folderLocks = Effect.fn("folderLocks")(function* (
  folders: ReadonlyArray<string>,
  waitMs: number,
  poll: LockPoll,
) {
  for (const path of yield* folderLockPaths(folders)) {
    yield* scopedKitLock(path, false, waitMs, poll);
  }
});

/**
 * Hold the sync lock of `home`, then the folder lock of each folder in
 * `folders`, for the rest of the scope, with the wait and the held line of a
 * sync. A command that writes a sync file outside a sync run uses it. The
 * folder lock paths are resolved after the sync lock. Each taken lock goes
 * when the scope closes: after the run, a failure, or an interrupt.
 */
export const homeAndFolderLocks = Effect.fn("homeAndFolderLocks")(function* (
  home: string,
  folders: ReadonlyArray<string>,
) {
  const waitMs = yield* lockWaitMs;
  yield* homeLock(home, waitMs, TOGGLE_POLL);
  yield* folderLocks(folders, waitMs, TOGGLE_POLL);
});

/**
 * Run a sync. `parseArgs` reads the flags first, so an unknown argument and
 * `-h` or `--help` end the run before any lock or write, and `--dry-run` sets
 * `ctx.dryRun` before the lock check. A dry run takes no lock: `--dry-run` or
 * the `DRY_RUN` env global sets `ctx.dryRun`, and `makeCtx` reads the env
 * global only on the channel that reads env globals. A writing sync takes the
 * sync lock, then resolves the omp folders under it, then takes their folder
 * locks, all in one scope. When another sync keeps a lock past the wait bound,
 * the run prints the held line and returns 1 before the pipeline.
 */
export const engineSync = Effect.fn("engineSync")(function* (args: ReadonlyArray<string>) {
  const ctx = yield* EngineContext;
  yield* parseArgs(args);
  if (ctx.dryRun) return yield* runPipeline(yield* ompWriteFolders());
  return yield* Effect.scoped(lockedSync(ctx)).pipe(
    Effect.catchTag("KitLockHeld", (held) => Effect.as(ctx.services.logger.err(held.message), 1)),
  );
});

/**
 * The writing sync under its locks. The omp folders are resolved once, under
 * the sync lock: the omp pipeline and its omp children use these paths, so a
 * data root that appears after the locks cannot move them. A missing folder
 * is created under the locks of its ancestors in the set.
 */
const lockedSync = Effect.fn("lockedSync")(function* (ctx: Ctx) {
  const waitMs = yield* lockWaitMs;
  yield* homeLock(ctx.home, waitMs, SYNC_HOME_POLL);
  const omp = yield* ompWriteFolders();
  yield* folderLocks([omp.paths.agentDir, omp.paths.dataRoot], waitMs, SYNC_FOLDER_POLL);
  return yield* runPipeline(omp);
});

/** Run the omp pipeline in the omp folders `omp`, then print the summary and advice. */
const runPipeline = Effect.fn("runPipeline")(function* (omp: OmpWriteFolders) {
  const ctx = yield* EngineContext;
  const { echo, withTerminal } = ctx.services.logger;

  const ompState = yield* withTerminal("Syncing omp...", (lease) =>
    Effect.suspend(() => {
      ctx.terminalLease = lease;
      return ompSync(omp);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          ctx.terminalLease = undefined;
        }),
      ),
    ),
  ).pipe(
    // A failed pipeline skips the summary. Print the failures that it recorded
    // before it stopped; a failed print comes after the pipeline failure.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : printFailures(ctx).pipe(
            Effect.catchCause((printed) => Effect.failCause(Cause.combine(cause, printed))),
            Effect.andThen(Effect.failCause(cause)),
          ),
    ),
  );

  yield* echo("");
  yield* echo("--- Sync complete ---");
  yield* echo(`Repo:     ${ctx.repoDir}`);
  yield* ompSummary(ctx, ompState);

  const advice = ompNextSteps(ctx);
  if (advice.length > 0) {
    yield* echo("");
    for (const line of advice) yield* echo(line);
  }
  return (yield* printFailures(ctx)) ? 1 : 0;
});

/** Print the `--- Failures ---` ledger. Succeeds with true when the ledger has entries. */
const printFailures = Effect.fnUntraced(function* (ctx: Ctx) {
  const { echo } = ctx.services.logger;
  if (ctx.failures.length === 0) return false;
  yield* echo("");
  yield* echo("--- Failures ---");
  for (const failure of ctx.failures) yield* echo(`- ${failure}`);
  return true;
});
