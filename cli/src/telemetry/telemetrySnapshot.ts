import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { rawPlatform } from "../runtime/os";

const SQLITE_BUSY = 5;
const SQLITE_CANTOPEN = 14;
const DARWIN_O_EXLOCK = 0x20;
const SNAPSHOT_TIMEOUT_MS = 1_000;
const READ_BUSY_TIMEOUT_MS = 75;
const LOCK_POLL_MS = 5;
const SIDECARS = ["-wal", "-shm", "-journal"];

interface TelemetrySnapshot {
  readonly db: DatabaseSync;
  readonly version: number;
  readonly close: () => void;
}

function beginRead(file: string, busyTimeoutMs = READ_BUSY_TIMEOUT_MS): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("BEGIN");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function pinSnapshot(db: DatabaseSync, lock?: number): TelemetrySnapshot {
  try {
    const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
    return {
      db,
      version: typeof version === "number" ? version : 0,
      close() {
        try {
          db.close();
        } finally {
          if (lock !== undefined) closeSync(lock);
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function waitForLock(deadline: number, error: unknown): void {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw error;
  Bun.sleepSync(Math.min(LOCK_POLL_MS, remaining));
  if (performance.now() >= deadline) throw error;
}

function isBusyError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    (error.errcode & 0xff) === SQLITE_BUSY
  );
}

function isCantOpenError(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && error.errcode === SQLITE_CANTOPEN;
}

function isWalImage(file: string, fd: number): boolean {
  const held = fstatSync(fd, { bigint: true });
  const named = statSync(file, { bigint: true });
  if (!held.isFile() || held.dev !== named.dev || held.ino !== named.ino) return false;
  const header = Buffer.alloc(20);
  return (
    readSync(fd, header, 0, header.length, 0) === header.length &&
    header.toString("latin1", 0, 16) === "SQLite format 3\0" &&
    header[18] === 2 &&
    header[19] === 2
  );
}

type ClosedWalAttempt =
  | { readonly kind: "snapshot"; readonly snapshot: TelemetrySnapshot }
  | { readonly kind: "retry"; readonly error: unknown };

function tryReadClosedWal(file: string, cause: unknown, busyTimeoutMs: number): ClosedWalAttempt {
  const path = realpathSync(file);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | DARWIN_O_EXLOCK;
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      (error.code !== "EAGAIN" && error.code !== "EWOULDBLOCK")
    )
      throw error;
    return { kind: "retry", error };
  }

  let locked: TelemetrySnapshot | undefined;
  try {
    if (
      SIDECARS.every((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }) === undefined)
    ) {
      if (!isWalImage(file, fd)) throw cause;
      locked = pinSnapshot(beginRead(`file:/dev/fd/${fd}?immutable=1`, busyTimeoutMs), fd);
    }
  } finally {
    if (locked === undefined) closeSync(fd);
  }
  return locked === undefined
    ? { kind: "retry", error: cause }
    : { kind: "snapshot", snapshot: locked };
}

function tryOpenSnapshotOnce(file: string, busyTimeoutMs = READ_BUSY_TIMEOUT_MS): ClosedWalAttempt {
  try {
    const db = beginRead(file, busyTimeoutMs);
    try {
      return { kind: "snapshot", snapshot: pinSnapshot(db) };
    } catch (error) {
      if (!isCantOpenError(error)) throw error;
      return tryReadClosedWal(file, error, busyTimeoutMs);
    }
  } catch (error) {
    if (!isBusyError(error)) throw error;
    return { kind: "retry", error };
  }
}

export function openTelemetrySnapshot(file: string): TelemetrySnapshot {
  if (rawPlatform() !== "darwin" || process.versions["bun"] === undefined)
    return pinSnapshot(beginRead(file));

  const deadline = performance.now() + SNAPSHOT_TIMEOUT_MS;
  for (;;) {
    const attempt = tryOpenSnapshotOnce(file);
    if (attempt.kind === "snapshot") return attempt.snapshot;
    waitForLock(deadline, attempt.error);
  }
}
