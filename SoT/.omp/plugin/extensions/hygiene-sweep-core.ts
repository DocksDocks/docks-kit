import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { errorCode } from "./docks-kit-cli-core.ts";

const SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1000;
const CLAIM_STALE_MS = 60 * 1000;
export const STAMP_FILE = "tidy.stamp";
const CLAIM_FILE = "tidy.stamp.claim";
const TAKEOVER_FILE = "tidy.stamp.takeover";
const PROBE_FILE = /^tidy\.stamp\.(?:claim|takeover)\.(\d+)\.[0-9a-f]{16}\.probe$/;

export function sweepDue(stampMtimeMs: number | undefined, nowMs: number): boolean {
  return stampMtimeMs === undefined || nowMs - stampMtimeMs >= SWEEP_INTERVAL_MS;
}

export function mtimeMs(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

function probeSucceeds(path: string): boolean {
  const probe = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.probe`;
  try {
    closeSync(openSync(probe, "wx", 0o600));
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function isWindowsContention(error: unknown, path: string): boolean {
  if (process.platform !== "win32") return false;
  const code = errorCode(error);
  return code === "EBUSY" || (code === "EPERM" && probeSucceeds(path));
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && !isWindowsContention(error, path)) throw error;
  }
}

function createOwned(path: string): string | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (errorCode(error) === "EEXIST" || isWindowsContention(error, path)) return undefined;
    throw error;
  }
  const token = `${process.pid} ${randomUUID()}`;
  try {
    writeFileSync(descriptor, token);
  } finally {
    closeSync(descriptor);
  }
  return token;
}

function releaseOwned(path: string, token: string): void {
  try {
    if (readFileSync(path, "utf8") === token) unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && !isWindowsContention(error, path)) throw error;
  }
}

export function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

function removeExitedProbes(cacheDir: string): void {
  for (const name of readdirSync(cacheDir)) {
    const pid = PROBE_FILE.exec(name)?.[1];
    if (pid === undefined || !hasExited(Number(pid))) continue;
    try {
      unlinkSync(join(cacheDir, name));
    } catch {
      continue;
    }
  }
}

function isStale(path: string, nowMs: number): boolean {
  const mtime = mtimeMs(path);
  return mtime === undefined || nowMs - mtime > CLAIM_STALE_MS;
}

function acquireClaim(cacheDir: string, nowMs: number): string | undefined {
  const claim = join(cacheDir, CLAIM_FILE);
  const token = createOwned(claim);
  if (token !== undefined || !isStale(claim, nowMs)) return token;

  const takeover = join(cacheDir, TAKEOVER_FILE);
  let mutex = createOwned(takeover);
  if (mutex === undefined && isStale(takeover, nowMs)) {
    removeIfPresent(takeover);
    mutex = createOwned(takeover);
  }
  if (mutex === undefined) return undefined;
  try {
    if (!isStale(claim, nowMs)) return undefined;
    removeIfPresent(claim);
    return createOwned(claim);
  } finally {
    releaseOwned(takeover, mutex);
  }
}

export function claimSweep(cacheDir: string, nowMs: number): boolean {
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(cacheDir, 0o700);
  removeExitedProbes(cacheDir);
  const token = acquireClaim(cacheDir, nowMs);
  if (token === undefined) return false;
  try {
    const stamp = join(cacheDir, STAMP_FILE);
    if (!sweepDue(mtimeMs(stamp), nowMs)) return false;
    writeFileSync(stamp, "", { mode: 0o600 });
    chmodSync(stamp, 0o600);
    const seconds = nowMs / 1000;
    utimesSync(stamp, seconds, seconds);
    return true;
  } finally {
    releaseOwned(join(cacheDir, CLAIM_FILE), token);
  }
}
