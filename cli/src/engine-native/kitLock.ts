import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Clock, Effect, Exit, FileSystem, Schema, type Scope } from "effect";

import { errorMessage } from "./errorText";

const KIT_LOCK_POLL_MS = 50;

const SQLITE_BUSY = 5;
const SQLITE_IOERR_FSTAT = 1802;

export interface KitLockOptions {
  readonly privateDirectory?: boolean;
}

export interface KitLock {
  readonly path: string;
  readonly connection: DatabaseSync;
}

const heldConnections = new Set<DatabaseSync>();

function isBusy(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null || !("errcode" in cause)) return false;
  return typeof cause.errcode === "number" && (cause.errcode & 0xff) === SQLITE_BUSY;
}

function isStaleLockFile(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "errcode" in cause &&
    cause.errcode === SQLITE_IOERR_FSTAT
  );
}

type BeginOutcome =
  | { readonly kind: "acquired" }
  | { readonly kind: "busy" }
  | { readonly kind: "stale"; readonly cause: unknown };

function tryBegin(connection: DatabaseSync): boolean {
  try {
    connection.exec("BEGIN IMMEDIATE");
    return true;
  } catch (cause) {
    if (isBusy(cause)) return false;
    throw cause;
  }
}

function tryBeginForWait(connection: DatabaseSync): BeginOutcome {
  try {
    connection.exec("BEGIN IMMEDIATE");
    return { kind: "acquired" };
  } catch (cause) {
    if (isBusy(cause)) return { kind: "busy" };
    if (isStaleLockFile(cause)) return { kind: "stale", cause };
    throw cause;
  }
}

function closeQuietly(connection: DatabaseSync): void {
  try {
    connection.close();
  } catch {}
}

function preparePrivateLockDirectory(path: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

function openLockConnection(path: string, privateDirectory: boolean | undefined): DatabaseSync {
  if (privateDirectory !== false) preparePrivateLockDirectory(path);
  const connection = new DatabaseSync(path);
  try {
    connection.exec("PRAGMA busy_timeout = 0");
  } catch (cause) {
    connection.close();
    throw cause;
  }
  return connection;
}

export function tryAcquireKitLock(path: string, options: KitLockOptions): KitLock | undefined {
  const connection = openLockConnection(path, options.privateDirectory);
  try {
    if (tryBegin(connection)) {
      heldConnections.add(connection);
      return { path, connection };
    }
  } catch (cause) {
    connection.close();
    throw cause;
  }
  connection.close();
  return undefined;
}

export function releaseKitLock(lock: KitLock): void {
  heldConnections.delete(lock.connection);
  try {
    lock.connection.exec("ROLLBACK");
  } finally {
    lock.connection.close();
  }
}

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

export const lockFailure = (path: string) => (cause: unknown) =>
  new LockAcquireError({
    path,
    message: `cannot take the lock ${path}: ${errorMessage(cause)}`,
    cause,
  });

const NANOS_PER_MS = 1_000_000n;

const prepareLockFolder = Effect.fnUntraced(function* (path: string, privateDirectory: boolean) {
  if (privateDirectory) {
    return yield* Effect.try({
      try: () => preparePrivateLockDirectory(path),
      catch: lockFailure(path),
    });
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .makeDirectory(dirname(path), { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError((error) => lockFailure(path)(error.cause ?? error)));
});

export const scopedKitLock = (
  path: string,
  { waitMs, privateDirectory }: { readonly waitMs: number; readonly privateDirectory: boolean },
): Effect.Effect<KitLock, KitLockHeld | LockAcquireError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      yield* prepareLockFolder(path, privateDirectory);
      let connection: DatabaseSync | undefined = yield* Effect.try({
        try: () => openLockConnection(path, false),
        catch: lockFailure(path),
      });
      let acquired = false;
      return yield* Effect.gen(function* () {
        const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(waitMs) * NANOS_PER_MS;
        let reopened = false;
        for (;;) {
          const current = connection;
          if (current === undefined) {
            yield* prepareLockFolder(path, privateDirectory);
            connection = yield* Effect.try({
              try: () => openLockConnection(path, false),
              catch: lockFailure(path),
            });
            continue;
          }
          const outcome = yield* Effect.try({
            try: () => tryBeginForWait(current),
            catch: lockFailure(path),
          });
          if (outcome.kind === "acquired") {
            heldConnections.add(current);
            acquired = true;
            return { path, connection: current };
          }
          if (outcome.kind === "stale") {
            closeQuietly(current);
            connection = undefined;
            const remaining = deadline - (yield* Clock.monotonicTimeNanos);
            if (remaining <= 0n) return yield* lockFailure(path)(outcome.cause);
            if (reopened) {
              const sleepMs = Math.min(KIT_LOCK_POLL_MS, Math.ceil(Number(remaining) / 1e6));
              yield* Effect.interruptible(Effect.sleep(sleepMs));
            }
            reopened = true;
            continue;
          }
          reopened = false;
          const remaining = deadline - (yield* Clock.monotonicTimeNanos);
          if (remaining <= 0n) {
            return yield* new KitLockHeld({
              path,
              message: `another docks-kit sync holds ${path}; run sync again after it ends`,
            });
          }
          const sleepMs = Math.min(KIT_LOCK_POLL_MS, Math.ceil(Number(remaining) / 1e6));
          yield* Effect.interruptible(Effect.sleep(sleepMs));
        }
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && acquired
            ? Effect.void
            : Effect.sync(() => {
                if (connection === undefined) return;
                heldConnections.delete(connection);
                closeQuietly(connection);
              }),
        ),
      );
    }),
    (lock) => Effect.sync(() => releaseKitLock(lock)),
  );
