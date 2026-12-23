import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Effect, Schema } from "effect";

import { compareCodepoints } from "../runtime/jq";
import { lockFailure, scopedKitLock } from "../runtime/kitLock";
import { folderSyncLockPath, syncLockPath } from "../runtime/cachePaths";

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

export const lockWaitMs: Effect.Effect<number, LockWaitInvalid> = Effect.suspend(() => {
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

export const homeLock = (home: string, waitMs: number) =>
  scopedKitLock(syncLockPath(home), { waitMs, privateDirectory: true });

export const folderLocks = Effect.fn("folderLocks")(function* (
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
