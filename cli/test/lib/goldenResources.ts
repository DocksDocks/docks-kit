/**
 * Filesystem resources shared by the golden regression suites.
 */
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { errnoCode } from "../../src/engine-native/errorText";
import { hostOs, type PlatformName } from "../../src/engine-native/os";
import { OMP_PATH_ENV_KEYS } from "../../src/engine-native/ompPaths";
import { STUB_EXITED_SUFFIX, STUB_STARTED_SUFFIX } from "./supervisedRun";
import { verifiedVersion } from "./toolchainManifest";

export const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const FIXTURES_DIR = join(REPO_DIR, "cli", "test", "fixtures");

const HARNESS_TEMP_PREFIXES = [
  "golden-bun-cache-",
  "golden-bun-transpiler-",
  "golden-home-",
  "golden-stubs-",
  "golden-mask-",
  "golden-fixture-",
  "docks-kit-talk-build-",
] as const;
const STALE_TEMP_DIR_AGE_MS = 60 * 60 * 1000;
const OWNER_PID_SUFFIX = ".owner-pid";
const TEMP_DIRS = new Set<string>();
const RETAINED_TEMP_DIRS = new Map<string, Map<symbol | string, string>>();
const DEFAULT_RETENTION_OWNER = "default";
export const AGGREGATE_SHUTDOWN_OWNER = Symbol("aggregate-shutdown");
const FILES_REMOVED_AT_EXIT = new Set<string>();
const RETAINED_EXIT_FILES = new Map<string, Map<symbol | string, string>>();

export function removeAtExit(file: string): void {
  FILES_REMOVED_AT_EXIT.add(file);
}

export function retainExitFile(
  file: string,
  reason: string,
  owner: symbol | string = DEFAULT_RETENTION_OWNER,
): void {
  let owners = RETAINED_EXIT_FILES.get(file);
  if (owners === undefined) {
    owners = new Map();
    RETAINED_EXIT_FILES.set(file, owners);
  }
  owners.set(owner, reason);
}

export function releaseRetainedExitFile(file: string, owner?: symbol | string): void {
  if (owner === undefined) {
    RETAINED_EXIT_FILES.delete(file);
    return;
  }
  const owners = RETAINED_EXIT_FILES.get(file);
  if (owners === undefined) return;
  owners.delete(owner);
  if (owners.size === 0) RETAINED_EXIT_FILES.delete(file);
}

export function isExitFileRetained(file: string): boolean {
  const owners = RETAINED_EXIT_FILES.get(file);
  return owners !== undefined && owners.size > 0;
}

function retainedExitFileReason(file: string): string | undefined {
  const owners = RETAINED_EXIT_FILES.get(file);
  if (owners === undefined || owners.size === 0) return undefined;
  return [...new Set(owners.values())].join("; ");
}

export function retainTemporaryDir(
  dir: string,
  reason: string,
  owner: symbol | string = DEFAULT_RETENTION_OWNER,
): void {
  let owners = RETAINED_TEMP_DIRS.get(dir);
  if (owners === undefined) {
    owners = new Map();
    RETAINED_TEMP_DIRS.set(dir, owners);
  }
  owners.set(owner, reason);
}

export function releaseRetainedTemporaryDir(dir: string, owner?: symbol | string): void {
  if (owner === undefined) {
    RETAINED_TEMP_DIRS.delete(dir);
    return;
  }
  const owners = RETAINED_TEMP_DIRS.get(dir);
  if (owners === undefined) return;
  owners.delete(owner);
  if (owners.size === 0) RETAINED_TEMP_DIRS.delete(dir);
}

export function isTemporaryDirRetained(dir: string): boolean {
  const owners = RETAINED_TEMP_DIRS.get(dir);
  return owners !== undefined && owners.size > 0;
}

export function retainedTemporaryDirReason(dir: string): string | undefined {
  const owners = RETAINED_TEMP_DIRS.get(dir);
  if (owners === undefined || owners.size === 0) return undefined;
  return [...new Set(owners.values())].join("; ");
}

/**
 * Heal externally killed runs by using recorded owner liveness.
 *
 * Current harness directories have a sibling marker that records the owner
 * process. We remove a directory only when `kill(pid, 0)` reports ESRCH.
 *
 * Older harness versions have no marker.
 * When marker data is unreadable or invalid, the sweep uses directory age.
 * This fallback heals old orphans while sparing young runs.
 *
 * A sibling marker survives fixture replacement and stays outside snapshots.
 * The sweep removes dead or old orphan markers after their directory disappears.
 */
export function sweepStaleTemporaryDirs(nowMs = Date.now()): void {
  // Windows has no numeric uid; its temp root is user-scoped, so owner
  // marker liveness and age remain the sweep boundary there.
  const ownerUid = process.getuid?.();
  const root = tmpdir();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      sweepOrphanOwnerMarker(root, entry.name, ownerUid, nowMs);
      continue;
    }
    if (!HARNESS_TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const path = join(root, entry.name);
    try {
      const stat = lstatSync(path);
      if (ownerUid !== undefined && stat.uid !== ownerUid) continue;
      if (TEMP_DIRS.has(path)) continue;

      const ownerPath = `${path}${OWNER_PID_SUFFIX}`;
      const ownerPid = readOwnerPid(ownerPath, ownerUid);
      if (ownerPid !== undefined) {
        if (ownerPid === process.pid || processIsAlive(ownerPid)) continue;
      } else if (nowMs - stat.mtimeMs < STALE_TEMP_DIR_AGE_MS) {
        continue;
      }

      try {
        rmSync(path, { recursive: true, force: true });
        rmSync(ownerPath, { force: true });
      } catch {
        // A protected directory must not stop the remaining stale sweep.
      }
    } catch {
      // An unreadable entry must not stop the remaining stale sweep.
    }
  }
}

function sweepOrphanOwnerMarker(
  root: string,
  entryName: string,
  ownerUid: number | undefined,
  nowMs: number,
): void {
  if (!entryName.endsWith(OWNER_PID_SUFFIX)) return;
  const directoryName = entryName.slice(0, -OWNER_PID_SUFFIX.length);
  if (!HARNESS_TEMP_PREFIXES.some((prefix) => directoryName.startsWith(prefix))) return;

  const directoryPath = join(root, directoryName);
  try {
    lstatSync(directoryPath);
    return;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") return;
  }

  const ownerPath = join(root, entryName);
  try {
    const stat = lstatSync(ownerPath);
    if (ownerUid !== undefined && stat.uid !== ownerUid) return;
    const ownerPid = readOwnerPid(ownerPath, ownerUid);
    if (ownerPid !== undefined) {
      if (ownerPid === process.pid || processIsAlive(ownerPid)) return;
    } else if (nowMs - stat.mtimeMs < STALE_TEMP_DIR_AGE_MS) {
      return;
    }

    try {
      rmSync(ownerPath, { force: true });
    } catch {
      // A protected marker must not stop the remaining stale sweep.
    }
  } catch {
    // An unreadable marker must not stop the remaining stale sweep.
  }
}

function readOwnerPid(ownerPath: string, ownerUid: number | undefined): number | undefined {
  try {
    if (ownerUid !== undefined && lstatSync(ownerPath).uid !== ownerUid) return undefined;
    const ownerPid = Number(readFileSync(ownerPath, "utf8").trim());
    return Number.isSafeInteger(ownerPid) && ownerPid > 0 ? ownerPid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Report owner liveness. A signal-zero probe that raises ESRCH proves the
 * owner is gone; any other error means the probe itself failed, so the owner
 * counts as alive and its resources stay.
 */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

/**
 * Whether `pid` has ended, by operating-system evidence: `kill(pid, 0)` gives
 * `ESRCH`, or, on Linux, `/proc/<pid>/stat` reads as a zombie (an orphan can
 * stay one until an init process reaps it). A state that cannot be read
 * counts as running.
 */
export function processEnded(pid: number): boolean {
  if (!processIsAlive(pid)) return true;
  if (process.platform !== "linux") return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
  } catch {
    return false;
  }
}

/** The lifeline of a fixture: every process that runs `guard` ends once `path` is gone. */
export interface FixtureLifeline {
  readonly path: string;
  /** One statement for a `node -e` or Bun script; it keeps no process alive. */
  readonly guard: string;
  /** Remove the lifeline file, as a removal of its folder does. */
  readonly release: () => void;
}

/**
 * Write `<folder>/lifeline`. A fixture process that starts with `guard`
 * exits 0 at once when the file is gone, else at the first unref'd 50 ms poll
 * after it goes. Its owner needs no pid record of that process: removing the
 * file, or the folder, ends it.
 */
export function fixtureLifeline(folder: string): FixtureLifeline {
  const path = join(folder, "lifeline");
  writeFileSync(path, "");
  const quoted = JSON.stringify(path);
  const guard =
    `{ const fs = process.getBuiltinModule("node:fs"); ` +
    `if (!fs.existsSync(${quoted})) process.exit(0); ` +
    `setInterval(() => { if (!fs.existsSync(${quoted})) process.exit(0); }, 50).unref(); }`;
  return { path, guard, release: () => rmSync(path, { force: true }) };
}

/**
 * Poll `check` every 20 ms until it gives true; throw `<what> did not happen
 * by its deadline` past `deadline` (`performance.now()` time).
 */
export async function untilTrue(
  check: () => boolean,
  deadline: number,
  what: string,
): Promise<void> {
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`${what} did not happen by its deadline`);
    await sleep(20);
  }
}

/** A direct child of a fixture, watched from its spawn. */
export interface FixtureChild {
  readonly child: ChildProcess;
  /** The real stop of the child, kept before a case replaces its `kill`. */
  readonly stop: () => boolean;
  /** True once the child closed, or once its start failed: a failed start is final. */
  readonly ended: () => boolean;
  /** The error of a start that failed (an `error` with no pid); an error of a started child is not one. */
  readonly startError: () => Error | undefined;
}

/**
 * Watch `child` from its spawn. Call it in the same turn as the spawn, before
 * any await, so that no `close` or `error` goes by unseen. `stop` is the real
 * stop of the child; by default its own `kill("SIGKILL")`.
 */
export function watchFixtureChild(
  child: ChildProcess,
  stop: () => boolean = () => child.kill("SIGKILL"),
): FixtureChild {
  let closed = false;
  let startError: Error | undefined;
  child.once("close", () => {
    closed = true;
  });
  child.on("error", (error) => {
    if (child.pid === undefined) startError ??= error;
  });
  return {
    child,
    stop,
    ended: () => closed || startError !== undefined,
    startError: () => startError,
  };
}

/** What the teardown of a fixture owns. */
export interface FixtureTeardown {
  /** The folder of the fixture; it goes only after every end is confirmed. */
  readonly folder: string;
  readonly lifeline?: FixtureLifeline;
  /** The direct children, each watched from its spawn. */
  readonly children?: ReadonlyArray<FixtureChild>;
  /** Pids that the case knows, of processes that are not direct children. */
  readonly pids?: ReadonlyArray<number>;
  /** Pid record files, each holding pids that are separated by white space; a missing file holds none. */
  readonly records?: ReadonlyArray<string>;
  /** Other ends that the folder waits for, each with the name that a failure reports. */
  readonly ends?: ReadonlyArray<FixtureEnd>;
  /** The bound of all the waits, in ms. */
  readonly boundMs?: number;
}

/** One end that the folder of a fixture waits for, with the name that a failure reports. */
interface FixtureEnd {
  readonly what: string;
  readonly ended: () => boolean;
}

/** Wait until each end holds or `deadline` passes; give the names of the ends that do not hold. */
async function unconfirmedEnds(
  ends: ReadonlyArray<FixtureEnd>,
  deadline: number,
): Promise<Array<string>> {
  while (!ends.every((end) => end.ended()) && performance.now() <= deadline) await sleep(20);
  return ends.filter((end) => !end.ended()).map((end) => end.what);
}

/** The error code of a thrown value, such as `EACCES`, else its text. */
function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : String(error);
}

/** The removal errors that a handle which Windows has not yet released can cause; a retry can cure them. */
const BUSY_REMOVAL_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
/** The pause between two removals of a busy fixture folder. */
const BUSY_RETRY_MS = 100;

/**
 * Remove `folder`, retrying a busy removal every 100 ms until `boundMs` from the first try; give the code of the
 * last error when the folder outlasts the bound, else undefined. Node 22 throws the first EBUSY of a folder at once,
 * whatever its `maxRetries`, so the retry is the teardown's own.
 */
async function removeFixtureFolder(folder: string, boundMs: number): Promise<string | undefined> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      return undefined;
    } catch (error) {
      const code = errorCode(error);
      if (!BUSY_REMOVAL_CODES.has(code)) throw error;
      if (performance.now() + BUSY_RETRY_MS > deadline) return code;
      await sleep(BUSY_RETRY_MS);
    }
  }
}

/**
 * The one teardown of a fixture, also after a failed case. In order: remove
 * the lifeline, where a removal that throws is reported and the teardown goes
 * on; stop each direct child that has not ended, once, through its real
 * handle; wait for the `close` of each child (a failed start is final); read
 * the pid records, where a read error other than `ENOENT` is reported; wait
 * for each known and recorded pid to end; and only then remove the folder.
 * When the lifeline release fails, an end stays unconfirmed by the bound, or a
 * record cannot be read, the folder stays and the teardown throws with each of
 * them named, and with `caseError` as its cause. A busy removal of the folder
 * is retried within the same bound, counted from the removal, and named when
 * the folder outlasts it.
 */
export async function endFixture(teardown: FixtureTeardown, caseError?: unknown): Promise<void> {
  const deadline = performance.now() + (teardown.boundMs ?? 5_000);
  const unconfirmed: Array<string> = [];
  const { lifeline } = teardown;
  if (lifeline !== undefined) {
    try {
      lifeline.release();
    } catch (error) {
      unconfirmed.push(`the release of the lifeline ${lifeline.path} (${errorCode(error)})`);
    }
  }
  const children = teardown.children ?? [];
  for (const watched of children) if (!watched.ended()) watched.stop();
  unconfirmed.push(
    ...(await unconfirmedEnds(
      children.map((watched) => ({
        what: `the close of child ${watched.child.pid}`,
        ended: watched.ended,
      })),
      deadline,
    )),
  );
  const pids = [...(teardown.pids ?? [])];
  for (const record of teardown.records ?? []) {
    let text = "";
    try {
      text = readFileSync(record, "utf8");
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT") unconfirmed.push(`the record ${record} (${code})`);
    }
    for (const word of text.split(/\s+/)) if (/^\d+$/.test(word)) pids.push(Number(word));
  }
  unconfirmed.push(
    ...(await unconfirmedEnds(
      [
        ...pids
          .filter((pid) => pid > 0)
          .map((pid) => ({ what: `the end of ${pid}`, ended: () => processEnded(pid) })),
        ...(teardown.ends ?? []),
      ],
      deadline,
    )),
  );
  if (unconfirmed.length > 0) {
    throw new Error(`unconfirmed: ${unconfirmed.join("; ")}; ${teardown.folder} stays`, {
      cause: caseError,
    });
  }
  const busy = await removeFixtureFolder(teardown.folder, teardown.boundMs ?? 5_000);
  if (busy !== undefined) {
    throw new Error(
      `unconfirmed: the removal of ${teardown.folder} (${busy}); ${teardown.folder} stays`,
      { cause: caseError },
    );
  }
}

export function temporaryDirIn(base: string, prefix: string): string {
  const dir = mkdtempSync(join(base, prefix));
  TEMP_DIRS.add(dir);
  writeFileSync(`${dir}${OWNER_PID_SUFFIX}`, `${process.pid}\n`);
  return dir;
}

export function temporaryDir(prefix: string): string {
  return temporaryDirIn(tmpdir(), prefix);
}

export function registeredTemporaryDirs(): ReadonlyArray<string> {
  return [...TEMP_DIRS];
}

/**
 * True for the error codes of a removal that a missing folder permission can
 * block: `EACCES` and `EPERM`, and `ENOTEMPTY`, which macOS reports when a
 * folder below holds entries that it cannot list.
 */
function mayNeedPermissionRepair(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "EACCES" || code === "EPERM" || code === "ENOTEMPTY";
}

/**
 * Give the owner read, write, and search permission on `folder` and on each
 * folder below it, so a recursive removal can list them. Only folders get a
 * stat; a path that `lstat` does not show as a folder, such as a symbolic
 * link, keeps its mode and is not entered.
 */
function restoreFolderPermissions(folder: string): void {
  const stat = lstatSync(folder);
  if (!stat.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) chmodSync(folder, stat.mode | 0o700);
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) restoreFolderPermissions(join(folder, entry.name));
  }
}

const REMOVE_TREE_BOUND_MS = 5_000;

export interface RemoveTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly boundMs?: number;
  readonly retryMs?: number;
  readonly now?: () => number;
  readonly waitMs?: (ms: number) => void;
  readonly remove?: (path: string) => void;
}

function waitSynchronously(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Remove `path` and everything below it. A sync can leave a nonempty folder
 * at mode 000: after a removal error that a missing folder permission can
 * cause on POSIX, this gives the folders below `path` their owner permissions
 * and tries once more. Returns the message of the last failed removal when
 * `path` stays, else undefined; it never throws.
 */
export function removeTree(path: string, options?: RemoveTreeOptions): string | undefined {
  const platform = options?.platform ?? process.platform;
  const remove =
    options?.remove ?? ((target: string) => rmSync(target, { recursive: true, force: true }));
  if (platform === "win32") {
    const boundMs = options?.boundMs ?? REMOVE_TREE_BOUND_MS;
    const retryMs = options?.retryMs ?? BUSY_RETRY_MS;
    const now = options?.now ?? (() => performance.now());
    const waitMs = options?.waitMs ?? waitSynchronously;
    const deadline = now() + boundMs;
    for (;;) {
      try {
        remove(path);
        return undefined;
      } catch (error) {
        const code = errnoCode(error);
        if (code === undefined || !BUSY_REMOVAL_CODES.has(code)) return errorMessage(error);
        if (now() + retryMs > deadline) return errorMessage(error);
        waitMs(retryMs);
      }
    }
  }
  try {
    remove(path);
    return undefined;
  } catch (error) {
    if (!mayNeedPermissionRepair(error)) return errorMessage(error);
  }
  try {
    restoreFolderPermissions(path);
  } catch {
    // The second removal reports what still blocks it.
  }
  try {
    remove(path);
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/** The message of a thrown value, for a problem line. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Remove each registered temporary folder and its owner marker, and return
 * one problem line for each folder that stays; it never throws, so one
 * folder that stays does not keep the next ones. A folder that stays keeps
 * its marker, so a later stale sweep can find its owner. TEMP_DIRS keeps the
 * path strings for snapshot normalization.
 */
export function removeTemporaryDirs(): Array<string> {
  const problems: Array<string> = [];
  for (const dir of TEMP_DIRS) {
    const retainedReason = retainedTemporaryDirReason(dir);
    if (retainedReason !== undefined) {
      problems.push(`golden: retained temporary folder ${dir}: ${retainedReason}`);
      continue;
    }
    const problem = removeTree(dir);
    if (problem === undefined) {
      problems.push(...removeOwnerMarker(dir));
    } else {
      problems.push(`golden: temporary folder ${dir} cannot be removed: ${problem}`);
    }
  }
  return problems;
}

/** `removeTemporaryDirs` for a test hook: after every removal, a folder that stays throws. */
export function cleanupTemporaryDirs(): void {
  const problems = removeTemporaryDirs();
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

/** Remove the owner marker of `dir`; a problem line when it stays. */
function removeOwnerMarker(dir: string): Array<string> {
  try {
    rmSync(`${dir}${OWNER_PID_SUFFIX}`, { force: true });
    return [];
  } catch (error) {
    return [
      `golden: owner marker ${dir}${OWNER_PID_SUFFIX} cannot be removed: ${errorMessage(error)}`,
    ];
  }
}

export function removeExitFiles(): Array<string> {
  const problems: Array<string> = [];
  for (const file of FILES_REMOVED_AT_EXIT) {
    const retainedReason = retainedExitFileReason(file);
    if (retainedReason !== undefined) {
      problems.push(`golden: retained exit file ${file}: ${retainedReason}`);
      continue;
    }
    try {
      rmSync(file, { force: true });
    } catch (error) {
      problems.push(`golden: ${file} cannot be removed: ${errorMessage(error)}`);
    }
  }
  return problems;
}

/** Run the exit sweep and print each folder that stays. */
function reportTemporaryDirCleanup(): void {
  for (const problem of removeTemporaryDirs()) console.error(problem);
  for (const problem of removeExitFiles()) console.error(problem);
}

/**
 * Work that a test file registers to run on the signal path before the
 * temporary folders go, such as stopping the processes that still use them.
 */
const BEFORE_REMOVAL = new Set<(signal: "SIGINT" | "SIGTERM") => Promise<boolean | void>>();

/** How long the signal path waits for the registered work before it removes the folders. */
const BEFORE_REMOVAL_BOUND_MS = 2_000;

/**
 * Register `stop` to run, and be awaited for up to two seconds, when a
 * SIGINT or SIGTERM ends the worker, before its temporary folders are removed.
 */
export function registerBeforeTemporaryDirRemoval(
  stop: (signal: "SIGINT" | "SIGTERM") => Promise<boolean | void>,
): () => void {
  BEFORE_REMOVAL.add(stop);
  return () => {
    BEFORE_REMOVAL.delete(stop);
  };
}

let activeBeforeRemovalBarrier: Promise<void> | undefined;
let signalShutdownStarted = false;

export function pendingBeforeTemporaryDirRemoval(): Promise<void> | undefined {
  return activeBeforeRemovalBarrier;
}

export async function runBeforeTemporaryDirRemoval(
  signal: "SIGINT" | "SIGTERM",
  boundMs = BEFORE_REMOVAL_BOUND_MS,
): Promise<{
  readonly confirmed: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly release: () => void;
}> {
  if (BEFORE_REMOVAL.size === 0) return { confirmed: true, reasons: [], release: () => {} };
  const ownBarrier =
    activeBeforeRemovalBarrier === undefined ? Promise.withResolvers<void>() : undefined;
  if (ownBarrier !== undefined) activeBeforeRemovalBarrier = ownBarrier.promise;
  try {
    const { promise: bound, resolve: endWait } = Promise.withResolvers<void>();
    const timer = setTimeout(endWait, boundMs);
    // Each call starts inside the promise, so a synchronous throw cannot skip the removal.
    const stopping = [...BEFORE_REMOVAL].map((stop) => Promise.resolve().then(() => stop(signal)));
    const settled = await Promise.race([
      Promise.allSettled(stopping).then((outcomes) => ({ timedOut: false as const, outcomes })),
      bound.then(() => ({ timedOut: true as const })),
    ]);
    clearTimeout(timer);
    const reasons: Array<string> = [];
    if (settled.timedOut) {
      reasons.push(`before-removal teardown timed out after ${boundMs}ms on ${signal}`);
    } else {
      for (const outcome of settled.outcomes) {
        if (outcome.status === "rejected") {
          reasons.push(
            `before-removal teardown failed on ${signal}: ${errorMessage(outcome.reason)}`,
          );
        } else if (outcome.value === false) {
          reasons.push(`before-removal teardown unconfirmed on ${signal}`);
        }
      }
    }
    if (reasons.length > 0) {
      const joined = reasons.join("; ");
      const retainedDirs: Array<string> = [];
      for (const dir of TEMP_DIRS) {
        retainTemporaryDir(dir, joined, AGGREGATE_SHUTDOWN_OWNER);
        retainedDirs.push(dir);
      }
      const retainedFiles: Array<string> = [];
      for (const file of FILES_REMOVED_AT_EXIT) {
        retainExitFile(file, joined, AGGREGATE_SHUTDOWN_OWNER);
        retainedFiles.push(file);
      }
      return {
        confirmed: false,
        reasons,
        release: () => {
          for (const dir of retainedDirs) {
            releaseRetainedTemporaryDir(dir, AGGREGATE_SHUTDOWN_OWNER);
          }
          for (const file of retainedFiles) {
            releaseRetainedExitFile(file, AGGREGATE_SHUTDOWN_OWNER);
          }
        },
      };
    }
    return { confirmed: true, reasons: [], release: () => {} };
  } finally {
    if (ownBarrier !== undefined) {
      if (activeBeforeRemovalBarrier === ownBarrier.promise) activeBeforeRemovalBarrier = undefined;
      ownBarrier.resolve();
    }
  }
}

/** Remove the temporary folders, then raise `signal` again without this handler. */
function endOnSignal(signal: "SIGINT" | "SIGTERM", handler: () => void): void {
  if (signalShutdownStarted) return;
  signalShutdownStarted = true;
  const finish = (): void => {
    try {
      reportTemporaryDirCleanup();
    } finally {
      process.off(signal, handler);
      process.kill(process.pid, signal);
    }
  };
  if (BEFORE_REMOVAL.size === 0) {
    finish();
    return;
  }
  const done = Promise.withResolvers<void>();
  const previous = activeBeforeRemovalBarrier;
  activeBeforeRemovalBarrier = done.promise;
  void runBeforeTemporaryDirRemoval(signal)
    .then(finish)
    .finally(() => {
      if (activeBeforeRemovalBarrier === done.promise) activeBeforeRemovalBarrier = previous;
      done.resolve();
    });
}

function handleSigint(): void {
  endOnSignal("SIGINT", handleSigint);
}

function handleSigterm(): void {
  endOnSignal("SIGTERM", handleSigterm);
}

sweepStaleTemporaryDirs();
process.on("exit", reportTemporaryDirCleanup);
process.on("SIGINT", handleSigint);
process.on("SIGTERM", handleSigterm);

/** The npm rows of one omp plugin store in a stub inventory. */
type StubNpmRows = ReadonlyArray<Readonly<Record<string, string>>>;

/**
 * The stub omp body: it prints the omp version and answers each
 * `plugin list --json` with no marketplace row and the npm rows of the store
 * that its environment selects, as omp does: `OMP_PROFILE`, else
 * `PI_PROFILE`. `npm` holds the rows of the default store, `profiles` the rows
 * of each named profile; a profile without an entry answers no npm row. Every
 * other omp command succeeds without output.
 */
export function ompStubBody(
  npm: StubNpmRows = [],
  profiles: Readonly<Record<string, StubNpmRows>> = {},
): string {
  const stores = { "": npm, ...profiles };
  return `if (args[0] === "--version") {
  console.log("omp/${verifiedVersion("omp")}")
} else if (args[0] === "plugin" && args[1] === "list") {
  const stores = ${JSON.stringify(stores)}
  const profile = process.env["OMP_PROFILE"] ?? process.env["PI_PROFILE"] ?? ""
  console.log(JSON.stringify({ npm: Object.hasOwn(stores, profile) ? stores[profile] : [], marketplace: [] }))
}`;
}

/**
 * Canned stub behavior. Each stub appends "<name>\t<args>" to
 * `GOLDEN_ARGV_LOG` and emits just enough output for the engine's probes to
 * take a deterministic branch. Bodies are JavaScript so one runner can back
 * both POSIX launchers and Windows `.cmd` launchers.
 */
const STUB_BODIES: Record<string, string> = {
  // git and jq are version-probed by `toolchain check` but never do real work
  // in the engine — pin them so the goldens don't embed the recording
  // machine's host versions.
  git: `if (args[0] === "--version") console.log("git version 2.43.0")`,
  jq: `if (args[0] === "--version") console.log("jq-1.7.1")`,
  // The inventory stays empty on every call, so a replay row pins the link
  // path rather than the already-linked path; ompSync's present-detection
  // is covered by cli/test/unit/ompPluginInventory.test.ts instead. A case
  // that needs inventory rows overrides this body with `ompStubBody(rows)`.
  omp: ompStubBody(),
  npm: `if (args[0] === "view") console.log("0.0.1")`,
  bun: `if (args[0] === "--version") console.log("${verifiedVersion("bun")}")`,
  curl: ``,
  // Windows user-environment persistence. A real `setx` writes HKCU and then
  // broadcasts WM_SETTINGCHANGE, which blocks for seconds on a headless runner
  // and mutates the machine outside the fixture home; `reg` reports the value
  // as absent so the engine takes its apply branch deterministically.
  reg: `process.exitCode = 1`,
  setx: ``,
};

/**
 * Inherit the caller's environment, then apply `overrides` so they actually
 * take effect. Windows environment names are case-insensitive but keep their
 * creation spelling, so a plain spread can leave an inherited `UserProfile`
 * beside an explicit `USERPROFILE`; the child then reads whichever the OS
 * happens to hand it and the override is silently lost. Drop every inherited
 * key that matches an override case-insensitively before applying it.
 */
export function childEnv(overrides: Record<string, string>): Record<string, string> {
  const shadowed = new Set(Object.keys(overrides).map((name) => name.toUpperCase()));
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || shadowed.has(name.toUpperCase())) continue;
    inherited[name] = value;
  }
  return { ...inherited, ...overrides };
}

export function isolatedHomeEnv(
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const cleared = Object.fromEntries(OMP_PATH_ENV_KEYS.map((key) => [key, ""]));
  return childEnv({ ...cleared, HOME: home, USERPROFILE: home, ...extra });
}

/** The host a child runs as: native recording host, or Linux via the preload. */
export function childHostId(nativeHost: boolean): PlatformName {
  return nativeHost ? hostOs().id : "linux";
}

const STUB_HOST_MARKER = ".golden-stub-host";

export function readStubHost(stubDir: string): string {
  try {
    return readFileSync(join(stubDir, STUB_HOST_MARKER), "utf8").trim();
  } catch {
    return "unrecorded";
  }
}

/**
 * The ticket code of a stub of a supervised fixture (`supervisedRun.ts`).
 *
 * At startup, in this order: the stub creates its ticket exclusively, and
 * ends nonzero without its body when it cannot, so the engine sees a failed
 * tool; it arms its exit action; it writes its pid into the ticket and closes
 * it; it records its start as `<id>.started`. Then its body runs.
 *
 * On every exit path, its one exit action renames the ticket to its exit
 * record `<id>.stub-exited`, which releases the ticket and publishes the
 * record in one step. When that rename fails, the ticket stays and keeps the
 * root from removal.
 */
function supervisedStubPrelude(folders: {
  readonly tickets: string;
  readonly records: string;
}): string {
  return `import { randomUUID } from "node:crypto"
import { closeSync, openSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const stubId = randomUUID()
const ticket = join(${JSON.stringify(folders.tickets)}, stubId)
const records = ${JSON.stringify(folders.records)}
let held
try {
  held = openSync(ticket, "wx")
} catch (error) {
  process.stderr.write(\`golden stub: no ticket in a closed or failed fixture: \${String(error)}\\n\`)
  process.exit(1)
}
process.on("exit", () => {
  try {
    renameSync(ticket, join(records, \`\${stubId}${STUB_EXITED_SUFFIX}\`))
  } catch (error) {
    process.stderr.write(\`golden stub: the ticket \${ticket} stays: \${String(error)}\\n\`)
  }
})
writeFileSync(held, \`\${process.pid}\\n\`)
closeSync(held)
writeFileSync(join(records, \`\${stubId}${STUB_STARTED_SUFFIX}\`), \`\${process.pid}\\n\`)`;
}

/**
 * Why `dir` cannot be a stub folder on `host`: a consumer puts the absolute
 * folder on PATH, where the delimiter of the host would split it. The advice
 * names the variable that moves `os.tmpdir()` there: `TEMP` on Windows,
 * `TMPDIR` elsewhere. No problem for a folder without the delimiter.
 */
export function stubFolderProblem(dir: string, host: PlatformName): string | undefined {
  const [pathDelimiter, variable] = host === "windows" ? [";", "TEMP"] : [":", "TMPDIR"];
  return dir.includes(pathDelimiter)
    ? `golden stub folder ${dir} holds the PATH delimiter "${pathDelimiter}"; set ${variable} to a folder without it`
    : undefined;
}

/**
 * `overrides` replaces a stub's JavaScript body per test row; `null` omits the
 * stub entirely (tool missing). `opts.nativeHost` must match the run helper the
 * stubs are handed to: the launcher form is the host's, so a Linux-preloaded
 * child needs extensionless launchers even when recording on Windows.
 * `opts.dir` plants the stubs in an existing folder that the caller owns;
 * else they go to a new registered temporary folder. `opts.supervised` makes
 * each stub hold a ticket in the folders of a supervised fixture root
 * (`supervisedRun.ts`); other stubs carry no ticket code.
 */
export function makeStubDir(
  overrides: Record<string, string | null> = {},
  opts: {
    readonly nativeHost?: boolean;
    readonly dir?: string;
    readonly supervised?: { readonly tickets: string; readonly records: string };
  } = {},
): string {
  const unknownNames = Object.keys(overrides)
    .filter((name) => !Object.hasOwn(STUB_BODIES, name))
    .sort();
  if (unknownNames.length > 0) {
    throw new Error(`Unknown golden stub override(s): ${unknownNames.join(", ")}`);
  }
  const hostId = childHostId(opts.nativeHost === true);
  const dir = opts.dir ?? temporaryDir("golden-stubs-");
  const problem = stubFolderProblem(dir, hostOs().id);
  if (problem !== undefined) throw new Error(problem);
  writeFileSync(join(dir, STUB_HOST_MARKER), `${hostId}\n`);
  const runnerPath = join(dir, "golden-stub-runner.mjs");
  const cases: Array<string> = [];
  for (const [name, defaultBody] of Object.entries(STUB_BODIES)) {
    const body = name in overrides ? overrides[name] : defaultBody;
    if (body === null || body === undefined) continue;
    cases.push(`case ${JSON.stringify(name)}: {\n${body}\nbreak\n}`);
  }
  writeFileSync(
    runnerPath,
    `import { appendFileSync } from "node:fs"
${opts.supervised === undefined ? "" : supervisedStubPrelude(opts.supervised)}
const [name, ...args] = process.argv.slice(2)
const argvLog = process.env["GOLDEN_ARGV_LOG"]
if (argvLog !== undefined) appendFileSync(argvLog, \`\${name}\\t\${args.join(" ")}\\n\`)
switch (name) {
${cases.join("\n")}
default: throw new Error(\`unknown golden stub: \${String(name)}\`)
}
`,
  );

  // A Linux-preloaded child resolves extensionless names even when recording on
  // Windows, so the launcher form follows the paired host, not this machine.
  const windows = hostId === "windows";
  const suffix = windows
    ? hostOs("windows").executableSuffixes.find((candidate) => candidate.toLowerCase() === ".cmd")
    : "";
  if (suffix === undefined)
    throw new Error("Windows host facts do not declare a .cmd executable suffix");

  for (const name of Object.keys(STUB_BODIES)) {
    if (name in overrides && overrides[name] === null) continue;
    const path = join(dir, `${name}${suffix}`);
    if (windows) {
      // The engine resolves this suffix and host.invoke routes it through cmd.exe.
      writeFileSync(path, `@echo off\r\n"${process.execPath}" "${runnerPath}" "${name}" %*\r\n`);
    } else {
      writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${runnerPath}" "${name}" "$@"\n`);
      chmodSync(path, 0o755);
    }
  }
  return dir;
}
