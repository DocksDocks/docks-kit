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

const SYNC_LOCK_WAIT_MS = 120_000;
const SYNC_LOCK_WAIT_ERROR = "DOCKS_KIT_SYNC_LOCK_WAIT_MS must be a non-negative safe integer";

function configuredLockWaitMs(): number | undefined {
  const configured = process.env["DOCKS_KIT_SYNC_LOCK_WAIT_MS"];
  if (configured === undefined || configured === "") return SYNC_LOCK_WAIT_MS;
  if (/^\d+$/.test(configured) && Number.isSafeInteger(Number(configured))) {
    return Number(configured);
  }
  return undefined;
}

function heldLine(path: string): string {
  return `another docks-kit sync holds ${path}; run sync again after it ends`;
}

class LockWaitInvalid extends Schema.TaggedError<
  LockWaitInvalid,
  { readonly brand: unique symbol }
>()("LockWaitInvalid", {
  message: Schema.String,
}) {}

export class KitLockHeld extends Schema.TaggedError<
  KitLockHeld,
  { readonly brand: unique symbol }
>()("KitLockHeld", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class LockAcquireError extends Schema.TaggedError<
  LockAcquireError,
  { readonly brand: unique symbol }
>()("LockAcquireError", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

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

interface LockPoll {
  readonly now: Effect.Effect<bigint>;

  readonly deadlineFirst: boolean;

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

const makeLockFolder = Effect.fn("makeLockFolder")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(dirname(path), { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError((error) => lockFailure(path)(error.cause ?? error)));
});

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

export const folderLockPaths = Effect.fn("folderLockPaths")(function* (
  folders: ReadonlyArray<string>,
) {
  const canonical = new Set<string>();
  for (const folder of folders) canonical.add(yield* canonicalFolder(folder, folders.join(", ")));
  return [...canonical].sort(compareCodepoints).map(folderSyncLockPath);
});

const homeLock = (home: string, waitMs: number, poll: LockPoll) =>
  scopedKitLock(syncLockPath(home), true, waitMs, poll);

const folderLocks = Effect.fn("folderLocks")(function* (
  folders: ReadonlyArray<string>,
  waitMs: number,
  poll: LockPoll,
) {
  for (const path of yield* folderLockPaths(folders)) {
    yield* scopedKitLock(path, false, waitMs, poll);
  }
});

export const homeAndFolderLocks = Effect.fn("homeAndFolderLocks")(function* (
  home: string,
  folders: ReadonlyArray<string>,
) {
  const waitMs = yield* lockWaitMs;
  yield* homeLock(home, waitMs, TOGGLE_POLL);
  yield* folderLocks(folders, waitMs, TOGGLE_POLL);
});

export const engineSync = Effect.fn("engineSync")(function* (args: ReadonlyArray<string>) {
  const ctx = yield* EngineContext;
  yield* parseArgs(args);
  if (ctx.dryRun) return yield* runPipeline(yield* ompWriteFolders());
  return yield* Effect.scoped(lockedSync(ctx)).pipe(
    Effect.catchTag("KitLockHeld", (held) => Effect.as(ctx.services.logger.err(held.message), 1)),
  );
});

const lockedSync = Effect.fn("lockedSync")(function* (ctx: Ctx) {
  const waitMs = yield* lockWaitMs;
  yield* homeLock(ctx.home, waitMs, SYNC_HOME_POLL);
  const omp = yield* ompWriteFolders();
  yield* folderLocks([omp.paths.agentDir, omp.paths.dataRoot], waitMs, SYNC_FOLDER_POLL);
  return yield* runPipeline(omp);
});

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

const printFailures = Effect.fnUntraced(function* (ctx: Ctx) {
  const { echo } = ctx.services.logger;
  if (ctx.failures.length === 0) return false;
  yield* echo("");
  yield* echo("--- Failures ---");
  for (const failure of ctx.failures) yield* echo(`- ${failure}`);
  return true;
});
