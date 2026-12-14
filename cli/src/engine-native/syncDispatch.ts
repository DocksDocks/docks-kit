import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Cause, Effect, Schema } from "effect";

import { EngineContext, type Ctx } from "./engineCtx";
import { compareCodepoints } from "./jq";
import type { OmpPaths } from "./ompPaths";
import { lockFailure, scopedKitLock } from "./kitLock";
import { ompNextSteps, ompSummary, ompSync, ompWriteFolders } from "./ompSync";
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

class LockWaitInvalid extends Schema.TaggedError<
  LockWaitInvalid,
  { readonly brand: unique symbol }
>()("LockWaitInvalid", {
  message: Schema.String,
}) {}

const lockWaitMs: Effect.Effect<number, LockWaitInvalid> = Effect.suspend(() => {
  const waitMs = configuredLockWaitMs();
  return waitMs === undefined
    ? Effect.fail(new LockWaitInvalid({ message: SYNC_LOCK_WAIT_ERROR }))
    : Effect.succeed(waitMs);
});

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

const homeLock = (home: string, waitMs: number) =>
  scopedKitLock(syncLockPath(home), { waitMs, privateDirectory: true });

const folderLocks = Effect.fn("folderLocks")(function* (
  folders: ReadonlyArray<string>,
  waitMs: number,
) {
  for (const path of yield* folderLockPaths(folders)) {
    yield* scopedKitLock(path, { waitMs, privateDirectory: false });
  }
});

export const homeAndFolderLocks = Effect.fn("homeAndFolderLocks")(function* (
  home: string,
  folders: ReadonlyArray<string>,
) {
  const waitMs = yield* lockWaitMs;
  yield* homeLock(home, waitMs);
  yield* folderLocks(folders, waitMs);
});

export const engineSync = Effect.fn("engineSync")(function* () {
  const ctx = yield* EngineContext;
  if (ctx.dryRun) return yield* runPipeline(yield* ompWriteFolders());
  return yield* Effect.scoped(lockedSync(ctx)).pipe(
    Effect.catchTag("KitLockHeld", (held) => Effect.as(ctx.services.logger.err(held.message), 1)),
  );
});

const lockedSync = Effect.fn("lockedSync")(function* (ctx: Ctx) {
  const waitMs = yield* lockWaitMs;
  yield* homeLock(ctx.home, waitMs);
  const omp = yield* ompWriteFolders();
  yield* folderLocks([omp.agentDir, omp.dataRoot], waitMs);
  return yield* runPipeline(omp);
});

const runPipeline = Effect.fn("runPipeline")(function* (omp: OmpPaths) {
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
