import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const KIT_LOCK_POLL_MS = 50;

const SQLITE_BUSY = 5;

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

function tryBegin(connection: DatabaseSync): boolean {
  try {
    connection.exec("BEGIN IMMEDIATE");
    return true;
  } catch (cause) {
    if (isBusy(cause)) return false;
    throw cause;
  }
}

export function preparePrivateLockDirectory(path: string): void {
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
