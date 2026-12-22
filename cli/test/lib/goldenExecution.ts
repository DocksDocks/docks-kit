/**
 * Deterministic subprocess execution for golden regressions.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { errnoCode } from "../../src/engine-native/errorText";
import { hostOs } from "../../src/engine-native/os";

import { BUN_RUNTIME, GOLDEN_ENGINE_SOURCE, cliEntry, testEntry } from "./cliEntry";
import {
  FIXTURES_DIR,
  REPO_DIR,
  childHostId,
  isTemporaryDirRetained,
  pendingBeforeTemporaryDirRemoval,
  processIsAlive,
  readStubHost,
  registerBeforeTemporaryDirRemoval,
  releaseRetainedExitFile,
  releaseRetainedTemporaryDir,
  removeTree,
  retainExitFile,
  retainTemporaryDir,
  retainedTemporaryDirReason,
  temporaryDir,
} from "./goldenResources";
import { normalizeOutput, writeSeededTree, type SeededTree } from "./goldenSnapshot";

const GOLDEN_TIMEOUT_MS = 120_000;
const GOLDEN_STOP_GRACE_MS = 2_000;
const GOLDEN_KILL_CONFIRM_MS = 2_000;
const INTERRUPT_GRACE_MS = 250;
const INTERRUPT_KILL_CONFIRM_MS = 1_250;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
export const GOLDEN_CONCURRENCY = 4;

export interface GoldenSpawnLimits {
  readonly timeoutMs?: number;
  readonly graceMs?: number;
  readonly killConfirmMs?: number;
  readonly maxBufferBytes?: number;
  readonly home?: string;
  readonly sharedDirs?: ReadonlyArray<string>;
  readonly sharedFiles?: ReadonlyArray<string>;
  readonly probeGroupAlive?: (pid: number) => boolean;
  readonly onChild?: (child: ChildProcess) => void;
}

export interface RunBoundedOptions<R> {
  readonly onResult?: (value: R, index: number) => void;
  readonly isInterrupted?: () => boolean;
}

export interface InterruptResult {
  readonly signal: "SIGINT" | "SIGTERM";
  readonly confirmed: boolean;
  readonly retainedHomes: ReadonlyArray<{ readonly home: string; readonly reason: string }>;
}

interface TrackedChildGroup {
  readonly child: ChildProcess;
  pid: number | undefined;
  readonly detached: boolean;
  readonly home?: string;
  readonly retainedDirs: ReadonlyArray<string>;
  readonly retainedFiles: ReadonlyArray<string>;
  readonly retentionOwner: symbol;
  readonly destroyPipes: () => void;
  readonly notifyInterrupted: (signal: "SIGINT" | "SIGTERM", unconfirmedReason?: string) => void;
  readonly probeGroupAlive?: (pid: number) => boolean;
  stopPromise?: Promise<boolean>;
  escalateKill?: () => void;
  unconfirmedReason?: string;
  killSent: boolean;
  confirmedGone: boolean;
}

const activeGroups = new Set<TrackedChildGroup>();
let interruptedSignal: "SIGINT" | "SIGTERM" | undefined;

function collectRetainedDirs(limits: GoldenSpawnLimits): ReadonlyArray<string> {
  const dirs = new Set<string>();
  if (limits.home !== undefined) dirs.add(limits.home);
  for (const dir of limits.sharedDirs ?? []) dirs.add(dir);
  return [...dirs];
}

function collectRetainedFiles(limits: GoldenSpawnLimits): ReadonlyArray<string> {
  return [...new Set(limits.sharedFiles ?? [])];
}

function retainGroupDirs(group: TrackedChildGroup, reason: string): void {
  for (const dir of group.retainedDirs) {
    retainTemporaryDir(dir, reason, group.retentionOwner);
  }
  for (const file of group.retainedFiles) {
    retainExitFile(file, reason, group.retentionOwner);
  }
}

function releaseGroupDirs(group: TrackedChildGroup): void {
  for (const dir of group.retainedDirs) {
    releaseRetainedTemporaryDir(dir, group.retentionOwner);
  }
  for (const file of group.retainedFiles) {
    releaseRetainedExitFile(file, group.retentionOwner);
  }
}

function isGroupAlive(group: TrackedChildGroup): boolean {
  if (group.pid === undefined) return false;
  if (group.probeGroupAlive !== undefined) return group.probeGroupAlive(group.pid);
  if (group.detached && process.platform !== "win32") {
    try {
      process.kill(-group.pid, 0);
      return true;
    } catch (error) {
      return errnoCode(error) !== "ESRCH";
    }
  }
  if (group.child.exitCode !== null || group.child.signalCode !== null) return false;
  return processIsAlive(group.pid);
}

function signalChildGroup(group: TrackedChildGroup, signal: NodeJS.Signals): boolean {
  if (group.pid === undefined) return true;
  if (group.detached && process.platform !== "win32") {
    try {
      process.kill(-group.pid, signal);
      return false;
    } catch (error) {
      if (errnoCode(error) === "ESRCH") return true;
      throw error;
    }
  }
  if (group.child.exitCode !== null || group.child.signalCode !== null) return true;
  try {
    group.child.kill(signal);
    return false;
  } catch (error) {
    if (errnoCode(error) === "ESRCH") return true;
    throw error;
  }
}

async function waitForGroupGone(
  group: TrackedChildGroup,
  budgetMs: number,
  cancel?: { readonly signal: Promise<void> },
): Promise<boolean> {
  if (!isGroupAlive(group)) return true;
  if (budgetMs <= 0) return !isGroupAlive(group);
  const deadline = performance.now() + budgetMs;
  const state = { cancelled: false };
  if (cancel !== undefined) {
    void cancel.signal.then(() => {
      state.cancelled = true;
    });
  }
  while (performance.now() < deadline) {
    if (state.cancelled) break;
    const remaining = deadline - performance.now();
    const wait = sleep(Math.min(20, Math.max(1, remaining)));
    if (cancel !== undefined) await Promise.race([wait, cancel.signal]);
    else await wait;
    if (!isGroupAlive(group)) return true;
  }
  return !isGroupAlive(group);
}

function stopChildGroup(
  group: TrackedChildGroup,
  options: {
    readonly graceMs: number;
    readonly killConfirmMs: number;
    readonly immediateKill: boolean;
  },
): Promise<boolean> {
  if (group.confirmedGone) return Promise.resolve(true);
  if (group.stopPromise !== undefined) {
    if (options.immediateKill && !group.killSent) {
      group.escalateKill?.();
    }
    return group.stopPromise;
  }
  const escalate = Promise.withResolvers<void>();
  group.escalateKill = () => escalate.resolve();
  const stop = (async (): Promise<boolean> => {
    if (!isGroupAlive(group)) {
      group.confirmedGone = true;
      activeGroups.delete(group);
      return true;
    }
    if (!options.immediateKill) {
      const goneOnTerm = signalChildGroup(group, "SIGTERM");
      if (goneOnTerm && !isGroupAlive(group)) {
        group.confirmedGone = true;
        activeGroups.delete(group);
        return true;
      }
      if (await waitForGroupGone(group, options.graceMs, { signal: escalate.promise })) {
        group.confirmedGone = true;
        activeGroups.delete(group);
        return true;
      }
    }
    group.killSent = true;
    const goneOnKill = signalChildGroup(group, "SIGKILL");
    if (goneOnKill && !isGroupAlive(group)) {
      group.confirmedGone = true;
      activeGroups.delete(group);
      return true;
    }
    const gone = await waitForGroupGone(group, options.killConfirmMs);
    if (gone) {
      group.confirmedGone = true;
      activeGroups.delete(group);
    }
    return gone;
  })();
  group.stopPromise = stop;
  return stop;
}

export async function interruptActiveGoldenRuns(
  signal: "SIGINT" | "SIGTERM",
  options?: {
    readonly graceMs?: number;
    readonly killConfirmMs?: number;
    readonly immediateKill?: boolean;
  },
): Promise<InterruptResult> {
  interruptedSignal = signal;
  const graceMs = options?.graceMs ?? INTERRUPT_GRACE_MS;
  const killConfirmMs = options?.killConfirmMs ?? INTERRUPT_KILL_CONFIRM_MS;
  const immediateKill = options?.immediateKill ?? false;
  const groups = [...activeGroups];
  for (const group of groups) {
    retainGroupDirs(
      group,
      group.unconfirmedReason ??
        `process group ${String(group.pid ?? "unknown")} shutdown unconfirmed after ${signal}`,
    );
  }
  const retainedHomes: Array<{ readonly home: string; readonly reason: string }> = [];
  let allConfirmed = true;
  await Promise.all(
    groups.map(async (group) => {
      group.destroyPipes();
      let confirmed = false;
      let stopFailure: string | undefined;
      try {
        confirmed = await stopChildGroup(group, { graceMs, killConfirmMs, immediateKill });
      } catch (error) {
        stopFailure = error instanceof Error ? error.message : String(error);
      }
      if (confirmed) {
        releaseGroupDirs(group);
        group.notifyInterrupted(signal, undefined);
        return;
      }
      allConfirmed = false;
      const reason =
        group.unconfirmedReason ??
        (stopFailure !== undefined
          ? `process group ${String(group.pid ?? "unknown")} shutdown failed (${stopFailure}) after ${signal}`
          : `process group ${String(group.pid ?? "unknown")} shutdown unconfirmed after ${signal}`);
      group.unconfirmedReason = reason;
      retainGroupDirs(group, reason);
      if (group.home !== undefined) {
        retainedHomes.push({ home: group.home, reason });
      }
      group.notifyInterrupted(signal, reason);
    }),
  );
  return {
    signal,
    confirmed: allConfirmed && retainedHomes.length === 0 && activeGroups.size === 0,
    retainedHomes,
  };
}

export function resetGoldenInterruption(): void {
  interruptedSignal = undefined;
  for (const group of activeGroups) {
    if (group.probeGroupAlive !== undefined) activeGroups.delete(group);
  }
}

registerBeforeTemporaryDirRemoval(async (signal) => {
  const result = await interruptActiveGoldenRuns(signal);
  return result.confirmed;
});

export async function runBounded<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options?: RunBoundedOptions<R>,
): Promise<Array<R>> {
  const results: Array<PromiseSettledResult<R> | undefined> = Array.from({ length: items.length });
  let next = 0;
  let firstFailureIndex = items.length;
  const stopped = (): boolean =>
    interruptedSignal !== undefined || options?.isInterrupted?.() === true;
  const count = Math.min(Math.max(1, concurrency), items.length);
  const lanes = Array.from({ length: count }, async () => {
    while (next < items.length) {
      if (stopped() || next >= firstFailureIndex) break;
      const index = next;
      next += 1;
      try {
        const value = await worker(items[index], index);
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        if (index < firstFailureIndex) firstFailureIndex = index;
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(lanes);
  const values: Array<R> = [];
  for (let index = 0; index < items.length; index += 1) {
    const settled = results[index];
    if (settled === undefined) {
      if (stopped()) {
        throw new Error(`golden execution interrupted by ${interruptedSignal ?? "signal"}`);
      }
      throw new Error("bounded worker exited without settling a slot");
    }
    if (settled.status === "rejected") throw settled.reason;
    options?.onResult?.(settled.value, index);
    values.push(settled.value);
  }
  return values;
}

const BUN_INSTALL_CACHE_DIR = temporaryDir("golden-bun-cache-");
const BUN_RUNTIME_TRANSPILER_CACHE_PATH = temporaryDir("golden-bun-transpiler-");

/**
 * Preload first, then the entry. The preload spoofs the host before the CLI
 * reads it, and it stays a TypeScript file: one small module per spawn is
 * cheap, and bundling it would fix the spoof into the entry every child uses.
 */
const childEntryArgs = (entry: string, nativeHost: boolean): Array<string> =>
  nativeHost
    ? [entry]
    : ["--preload", join(REPO_DIR, "cli", "test", "lib", "goldenPlatform.ts"), entry];

export interface EngineRun {
  readonly exitCode: number;
  readonly output: string;
  /** Alias for ordered merged output; retained for focused assertions. */
  readonly stdout: string;
  readonly home: string;
  readonly argvLog: string;
}

/** Channel-aware run: stdout and stderr captured separately (no 2>&1 merge). */
export interface SplitRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly home: string;
}

/**
 * PATH with every directory holding one of `names` replaced by a shadow
 * dir mirroring its other entries — the "tool missing" half of a `null`
 * stub override. Omitting the stub alone is NOT absence: PATH search falls
 * through to the real binary on the host (observed: a null-stub row without
 * masking ran the REAL harness CLI, which cloned a marketplace into the temp
 * HOME and diverged on git internals). Shadowing (not dropping) the dir keeps its
 * unrelated tools reachable — the real omp may live beside jq/git in
 * /usr/local/bin, and hiding those would fail the run for the wrong reason.
 */
function maskedPathWithDirs(names: ReadonlyArray<string>): {
  readonly path: string;
  readonly shadowDirs: ReadonlyArray<string>;
} {
  const dirs = (process.env["PATH"] ?? "").split(delimiter);
  if (names.length === 0) return { path: dirs.join(delimiter), shadowDirs: [] };
  const blockedNames = names.flatMap((name) =>
    hostOs().executableSuffixes.map((suffix) => `${name}${suffix}`.toLowerCase()),
  );
  const blocked = new Set(blockedNames);
  const holdsMasked = (dir: string): boolean =>
    dir !== "" && blockedNames.some((name) => existsSync(join(dir, name)));
  const shadowDirs: Array<string> = [];
  const mapped = dirs.map((dir) => {
    if (!holdsMasked(dir)) return dir;
    const shadow = shadowDir(dir, blocked);
    shadowDirs.push(shadow);
    return shadow;
  });
  return { path: mapped.join(delimiter), shadowDirs };
}

function shadowDir(dir: string, blocked: ReadonlySet<string>): string {
  const shadow = temporaryDir("golden-mask-");
  for (const entry of readdirSync(dir)) {
    if (blocked.has(entry.toLowerCase())) continue;
    try {
      symlinkSync(join(dir, entry), join(shadow, entry));
    } catch {
      try {
        copyFileSync(join(dir, entry), join(shadow, entry));
      } catch {
        // subdirectory or unreadable entry — PATH lookup doesn't need it
      }
    }
  }
  return shadow;
}

interface RunOpts {
  readonly maskTools?: ReadonlyArray<string>;
  /** Run against an existing HOME (sequential replay) instead of materializing the fixture. */
  readonly reuseHome?: string;
  /** Extra env for the child (e.g. OMP_PROFILE). */
  readonly env?: Record<string, string>;
  /** Exercise the recording host instead of the Linux-canonical golden preload. */
  readonly nativeHost?: boolean;
  /** Working directory of the child; the repository root by default. */
  readonly cwd?: string;
  /** Files that `runEngine` writes below HOME before the run, with their exact bytes. */
  readonly seed?: SeededTree;
}

function childArgv(entry: string, args: ReadonlyArray<string>, opts: RunOpts): Array<string> {
  return [...childEntryArgs(entry, opts.nativeHost === true), ...args];
}

/**
 * The stub directory and the child must agree on one host: a Linux-preloaded
 * child resolves extensionless names, a native Windows child resolves `.cmd`.
 * `makeStubDir` records the host it planted for, so a mismatched pair fails
 * here with a named cause instead of as an unreproducible tool-missing branch
 * on one runner.
 */
function requirePairedStubHost(stubDir: string, opts: RunOpts): void {
  const expected = childHostId(opts.nativeHost === true);
  const planted = readStubHost(stubDir);
  if (planted !== expected) {
    throw new Error(
      `stub host mismatch: stubs were planted for ${planted} but this child runs as ${expected}. ` +
        `Pass the same options object to makeStubDir and to the run helper.`,
    );
  }
}

function materializeHome(kind: string, fixture: string, reuseHome?: string): string {
  if (reuseHome !== undefined) return reuseHome;
  const home = temporaryDir(`golden-home-${kind}-`);
  rmSync(home, { recursive: true });
  const source = isAbsolute(fixture) ? fixture : join(FIXTURES_DIR, fixture);
  cpSync(source, home, { recursive: true });
  return home;
}

function buildRunEnv(
  home: string,
  stubDir: string,
  argvLog: string,
  opts: RunOpts,
): { readonly env: Record<string, string>; readonly sharedDirs: ReadonlyArray<string> } {
  const masked = maskedPathWithDirs(opts.maskTools ?? []);
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    PATH: `${stubDir}${delimiter}${masked.path}`,
    GOLDEN_ARGV_LOG: argvLog,
    GOLDEN_STUB_DIR: stubDir,
    LC_ALL: "C",
    TERM: "dumb",
    // The native side runs under the bun runtime, which would otherwise drop
    // both its install cache and its >50KB transpiler cache inside the temp
    // HOME and pollute the tree diff.
    BUN_INSTALL_CACHE_DIR,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH,
    // No process.env spread: nothing leaks in from the invoking shell.
    ...opts.env,
  };
  return {
    env,
    sharedDirs: [
      stubDir,
      BUN_INSTALL_CACHE_DIR,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH,
      ...masked.shadowDirs,
    ],
  };
}

function runEnv(
  home: string,
  stubDir: string,
  argvLog: string,
  opts: RunOpts,
): Record<string, string> {
  return buildRunEnv(home, stubDir, argvLog, opts).env;
}

/** Run the `goldenEngineEntry.ts` operation `args`: no CLI parse, no sync nudge. */
export function runEngine(
  args: ReadonlyArray<string>,
  fixture: string,
  stubDir: string,
  opts: RunOpts = {},
): EngineRun {
  requirePairedStubHost(stubDir, opts);
  const home = materializeHome("native", fixture, opts.reuseHome);
  if (opts.seed !== undefined) writeSeededTree(home, opts.seed);
  const argvLog = join(home, ".golden-argv.log");
  writeFileSync(argvLog, "");

  const argv = childArgv(testEntry(GOLDEN_ENGINE_SOURCE), args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const mergedOutputPath = join(home, ".golden-merged-output");
  const mergedOutputFd = openSync(mergedOutputPath, "w");
  let result: SpawnSyncReturns<string>;
  try {
    result = spawnSync(BUN_RUNTIME, argv, {
      cwd: opts.cwd ?? REPO_DIR,
      env: runEnv(home, stubDir, argvLog, opts),
      stdio: ["ignore", mergedOutputFd, mergedOutputFd],
      encoding: "utf8",
      timeout: 120_000,
    });
  } finally {
    closeSync(mergedOutputFd);
  }
  const output = normalizeOutput(readFileSync(mergedOutputPath, "utf8"), home, stubDir);
  rmSync(mergedOutputPath, { force: true });
  return {
    exitCode: checkedSpawnExitCode(command, result),
    output,
    stdout: output,
    home,
    argvLog,
  };
}

/**
 * Run the PUBLIC CLI with split channels. Exercises real flag parsing and
 * command wiring.
 */
export function runPublicCli(
  args: ReadonlyArray<string>,
  fixture: string,
  stubDir: string,
  opts: RunOpts = {},
): SplitRun {
  requirePairedStubHost(stubDir, opts);
  const home = materializeHome("cli", fixture, opts.reuseHome);
  const argvLog = join(home, ".golden-argv.log");
  writeFileSync(argvLog, "");
  const argv = childArgv(cliEntry(), args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const result = spawnSync(BUN_RUNTIME, argv, {
    cwd: opts.cwd ?? REPO_DIR,
    env: runEnv(home, stubDir, argvLog, opts),
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 120_000,
  });
  return {
    exitCode: checkedSpawnExitCode(command, result),
    stdout: normalizeOutput(result.stdout ?? "", home, stubDir),
    stderr: normalizeOutput(result.stderr ?? "", home, stubDir),
    home,
  };
}

export function spawnAsyncMerged(
  argv: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  command: string,
  limits: GoldenSpawnLimits = {},
): Promise<{ readonly exitCode: number; readonly output: string }> {
  if (interruptedSignal !== undefined) {
    const error = new Error(`${command} interrupted by ${interruptedSignal}`);
    const barrier = pendingBeforeTemporaryDirRemoval();
    return barrier === undefined
      ? Promise.reject(error)
      : barrier.then(() => Promise.reject(error));
  }
  const timeoutMs = limits.timeoutMs ?? GOLDEN_TIMEOUT_MS;
  const graceMs = limits.graceMs ?? GOLDEN_STOP_GRACE_MS;
  const killConfirmMs = limits.killConfirmMs ?? GOLDEN_KILL_CONFIRM_MS;
  const maxBufferBytes = limits.maxBufferBytes ?? MAX_OUTPUT_BYTES;
  const detached = process.platform !== "win32";

  return new Promise((resolvePromise, rejectPromise) => {
    const child = detached
      ? spawn("/bin/sh", ["-c", 'exec "$@" 2>&1', "_", BUN_RUNTIME, ...argv], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "ignore"],
          detached,
        })
      : spawn(BUN_RUNTIME, [...argv], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached,
        });
    const destroyPipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const group: TrackedChildGroup = {
      child,
      pid: child.pid,
      detached,
      home: limits.home,
      retainedDirs: collectRetainedDirs(limits),
      retainedFiles: collectRetainedFiles(limits),
      retentionOwner: Symbol("golden-merged"),
      destroyPipes,
      notifyInterrupted: (signal, unconfirmedReason) => {
        const primary = new Error(`${command} interrupted by ${signal}`);
        if (unconfirmedReason === undefined) {
          finishReject(primary);
          return;
        }
        finishReject(
          new Error(`${primary.message}; cleanup unconfirmed: ${unconfirmedReason}`, {
            cause: primary,
          }),
        );
      },
      probeGroupAlive: limits.probeGroupAlive,
      killSent: false,
      confirmedGone: false,
    };
    activeGroups.add(group);

    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let settled = false;
    let stopping = false;
    let spawned = child.pid !== undefined;
    let closeObserved = false;
    let closeCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let lingeringPoll: NodeJS.Timeout | undefined;

    const finishReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
      const barrier = pendingBeforeTemporaryDirRemoval();
      if (barrier === undefined) {
        rejectPromise(error);
        return;
      }
      void barrier.then(() => rejectPromise(error));
    };

    const finishResolve = (value: { readonly exitCode: number; readonly output: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
      activeGroups.delete(group);
      releaseGroupDirs(group);
      const barrier = pendingBeforeTemporaryDirRemoval();
      if (barrier === undefined) {
        resolvePromise(value);
        return;
      }
      void barrier.then(() => resolvePromise(value));
    };

    const failAndStop = (error: Error, immediateKill: boolean): void => {
      if (stopping || settled) return;
      stopping = true;
      clearTimeout(timeoutTimer);
      if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
      destroyPipes();
      retainGroupDirs(
        group,
        `process group ${String(group.pid ?? "unknown")} shutdown in progress after ${error.message}`,
      );
      void stopChildGroup(group, { graceMs, killConfirmMs, immediateKill }).then(
        (confirmed) => {
          if (confirmed) {
            releaseGroupDirs(group);
            finishReject(error);
            return;
          }
          const reason = `process group ${String(group.pid ?? "unknown")} shutdown unconfirmed after ${error.message}`;
          group.unconfirmedReason = reason;
          retainGroupDirs(group, reason);
          finishReject(
            new Error(`${error.message}; cleanup unconfirmed: ${reason}`, { cause: error }),
          );
        },
        (stopError) => {
          const detail = stopError instanceof Error ? stopError.message : String(stopError);
          const reason = `process group ${String(group.pid ?? "unknown")} shutdown failed (${detail}) after ${error.message}`;
          group.unconfirmedReason = reason;
          retainGroupDirs(group, reason);
          finishReject(
            new Error(`${error.message}; cleanup unconfirmed: ${reason}`, { cause: error }),
          );
        },
      );
    };

    const timeoutTimer = setTimeout(() => {
      failAndStop(new Error(`${command} timed out after ${timeoutMs}ms`), false);
    }, timeoutMs);

    const onChunk = (chunk: Buffer): void => {
      if (stopping || settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBufferBytes) {
        failAndStop(
          new Error(`${command} exceeded maxBuffer (${totalBytes} > ${maxBufferBytes} bytes)`),
          true,
        );
        return;
      }
      chunks.push(chunk);
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.once("spawn", () => {
      spawned = true;
      group.pid = child.pid;
    });

    child.on("error", (error) => {
      if (!spawned && child.pid === undefined) {
        activeGroups.delete(group);
        releaseGroupDirs(group);
        finishReject(new Error(`${command} failed to spawn: ${String(error)}`, { cause: error }));
        return;
      }
      failAndStop(
        new Error(`${command} child process error: ${String(error)}`, { cause: error }),
        false,
      );
    });

    const settleAfterClose = (): void => {
      if (settled || stopping) return;
      if (interruptedSignal !== undefined) {
        const signal = interruptedSignal;
        stopping = true;
        clearTimeout(timeoutTimer);
        if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
        void (group.stopPromise ?? Promise.resolve(true)).then(
          (confirmed) => {
            const primary = new Error(`${command} interrupted by ${signal}`);
            if (confirmed) {
              releaseGroupDirs(group);
              finishReject(primary);
              return;
            }
            const reason =
              group.unconfirmedReason ??
              `process group ${String(group.pid ?? "unknown")} shutdown unconfirmed after ${signal}`;
            group.unconfirmedReason = reason;
            retainGroupDirs(group, reason);
            finishReject(
              new Error(`${primary.message}; cleanup unconfirmed: ${reason}`, { cause: primary }),
            );
          },
          (stopError) => {
            const detail = stopError instanceof Error ? stopError.message : String(stopError);
            const primary = new Error(`${command} interrupted by ${signal}`);
            const reason = `process group ${String(group.pid ?? "unknown")} shutdown failed (${detail}) after ${signal}`;
            group.unconfirmedReason = reason;
            retainGroupDirs(group, reason);
            finishReject(
              new Error(`${primary.message}; cleanup unconfirmed: ${reason}`, { cause: primary }),
            );
          },
        );
        return;
      }
      try {
        const exitCode = checkedSpawnExitCode(command, {
          status: closeCode,
          signal: closeSignal,
          error: undefined,
        });
        finishResolve({ exitCode, output: Buffer.concat(chunks).toString("utf8") });
      } catch (error) {
        activeGroups.delete(group);
        releaseGroupDirs(group);
        finishReject(error);
      }
    };

    child.once("close", (code, signal) => {
      closeObserved = true;
      closeCode = code;
      closeSignal = signal;
      if (stopping || settled) return;
      if (group.stopPromise !== undefined || interruptedSignal !== undefined) {
        settleAfterClose();
        return;
      }
      if (!isGroupAlive(group)) {
        group.confirmedGone = true;
        settleAfterClose();
        return;
      }
      lingeringPoll = setInterval(() => {
        if (stopping || settled) {
          if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
          return;
        }
        if (closeObserved && !isGroupAlive(group)) {
          group.confirmedGone = true;
          settleAfterClose();
        }
      }, 20);
    });

    limits.onChild?.(child);
  });
}

export function spawnAsyncSplit(
  argv: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  command: string,
  limits: GoldenSpawnLimits = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  if (interruptedSignal !== undefined) {
    const error = new Error(`${command} interrupted by ${interruptedSignal}`);
    const barrier = pendingBeforeTemporaryDirRemoval();
    return barrier === undefined
      ? Promise.reject(error)
      : barrier.then(() => Promise.reject(error));
  }
  const timeoutMs = limits.timeoutMs ?? GOLDEN_TIMEOUT_MS;
  const graceMs = limits.graceMs ?? GOLDEN_STOP_GRACE_MS;
  const killConfirmMs = limits.killConfirmMs ?? GOLDEN_KILL_CONFIRM_MS;
  const maxBufferBytes = limits.maxBufferBytes ?? MAX_OUTPUT_BYTES;
  const detached = process.platform !== "win32";

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(BUN_RUNTIME, [...argv], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
    });
    const destroyPipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const group: TrackedChildGroup = {
      child,
      pid: child.pid,
      detached,
      home: limits.home,
      retainedDirs: collectRetainedDirs(limits),
      retainedFiles: collectRetainedFiles(limits),
      retentionOwner: Symbol("golden-split"),
      destroyPipes,
      notifyInterrupted: (signal, unconfirmedReason) => {
        const primary = new Error(`${command} interrupted by ${signal}`);
        if (unconfirmedReason === undefined) {
          finishReject(primary);
          return;
        }
        finishReject(
          new Error(`${primary.message}; cleanup unconfirmed: ${unconfirmedReason}`, {
            cause: primary,
          }),
        );
      },
      probeGroupAlive: limits.probeGroupAlive,
      killSent: false,
      confirmedGone: false,
    };
    activeGroups.add(group);

    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let stopping = false;
    let spawned = child.pid !== undefined;
    let closeObserved = false;
    let closeCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let lingeringPoll: NodeJS.Timeout | undefined;

    const finishReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
      const barrier = pendingBeforeTemporaryDirRemoval();
      if (barrier === undefined) {
        rejectPromise(error);
        return;
      }
      void barrier.then(() => rejectPromise(error));
    };

    const finishResolve = (value: {
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
    }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
      activeGroups.delete(group);
      releaseGroupDirs(group);
      const barrier = pendingBeforeTemporaryDirRemoval();
      if (barrier === undefined) {
        resolvePromise(value);
        return;
      }
      void barrier.then(() => resolvePromise(value));
    };

    const failAndStop = (error: Error, immediateKill: boolean): void => {
      if (stopping || settled) return;
      stopping = true;
      clearTimeout(timeoutTimer);
      if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
      destroyPipes();
      retainGroupDirs(
        group,
        `process group ${String(group.pid ?? "unknown")} shutdown in progress after ${error.message}`,
      );
      void stopChildGroup(group, { graceMs, killConfirmMs, immediateKill }).then(
        (confirmed) => {
          if (confirmed) {
            releaseGroupDirs(group);
            finishReject(error);
            return;
          }
          const reason = `process group ${String(group.pid ?? "unknown")} shutdown unconfirmed after ${error.message}`;
          group.unconfirmedReason = reason;
          retainGroupDirs(group, reason);
          finishReject(
            new Error(`${error.message}; cleanup unconfirmed: ${reason}`, { cause: error }),
          );
        },
        (stopError) => {
          const detail = stopError instanceof Error ? stopError.message : String(stopError);
          const reason = `process group ${String(group.pid ?? "unknown")} shutdown failed (${detail}) after ${error.message}`;
          group.unconfirmedReason = reason;
          retainGroupDirs(group, reason);
          finishReject(
            new Error(`${error.message}; cleanup unconfirmed: ${reason}`, { cause: error }),
          );
        },
      );
    };

    const timeoutTimer = setTimeout(() => {
      failAndStop(new Error(`${command} timed out after ${timeoutMs}ms`), false);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stopping || settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBufferBytes) {
        failAndStop(
          new Error(`${command} exceeded maxBuffer (${stdoutBytes} > ${maxBufferBytes} bytes)`),
          true,
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stopping || settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxBufferBytes) {
        failAndStop(
          new Error(`${command} exceeded maxBuffer (${stderrBytes} > ${maxBufferBytes} bytes)`),
          true,
        );
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once("spawn", () => {
      spawned = true;
      group.pid = child.pid;
    });

    child.on("error", (error) => {
      if (!spawned && child.pid === undefined) {
        activeGroups.delete(group);
        releaseGroupDirs(group);
        finishReject(new Error(`${command} failed to spawn: ${String(error)}`, { cause: error }));
        return;
      }
      failAndStop(
        new Error(`${command} child process error: ${String(error)}`, { cause: error }),
        false,
      );
    });

    const settleAfterClose = (): void => {
      if (settled || stopping) return;
      if (interruptedSignal !== undefined) {
        const signal = interruptedSignal;
        stopping = true;
        clearTimeout(timeoutTimer);
        if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
        void (group.stopPromise ?? Promise.resolve(true)).then(
          (confirmed) => {
            const primary = new Error(`${command} interrupted by ${signal}`);
            if (confirmed) {
              releaseGroupDirs(group);
              finishReject(primary);
              return;
            }
            const reason =
              group.unconfirmedReason ??
              `process group ${String(group.pid ?? "unknown")} shutdown unconfirmed after ${signal}`;
            group.unconfirmedReason = reason;
            retainGroupDirs(group, reason);
            finishReject(
              new Error(`${primary.message}; cleanup unconfirmed: ${reason}`, { cause: primary }),
            );
          },
          (stopError) => {
            const detail = stopError instanceof Error ? stopError.message : String(stopError);
            const primary = new Error(`${command} interrupted by ${signal}`);
            const reason = `process group ${String(group.pid ?? "unknown")} shutdown failed (${detail}) after ${signal}`;
            group.unconfirmedReason = reason;
            retainGroupDirs(group, reason);
            finishReject(
              new Error(`${primary.message}; cleanup unconfirmed: ${reason}`, { cause: primary }),
            );
          },
        );
        return;
      }
      try {
        const exitCode = checkedSpawnExitCode(command, {
          status: closeCode,
          signal: closeSignal,
          error: undefined,
        });
        finishResolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      } catch (error) {
        activeGroups.delete(group);
        releaseGroupDirs(group);
        finishReject(error);
      }
    };

    child.once("close", (code, signal) => {
      closeObserved = true;
      closeCode = code;
      closeSignal = signal;
      if (stopping || settled) return;
      if (group.stopPromise !== undefined || interruptedSignal !== undefined) {
        settleAfterClose();
        return;
      }
      if (!isGroupAlive(group)) {
        group.confirmedGone = true;
        settleAfterClose();
        return;
      }
      lingeringPoll = setInterval(() => {
        if (stopping || settled) {
          if (lingeringPoll !== undefined) clearInterval(lingeringPoll);
          return;
        }
        if (closeObserved && !isGroupAlive(group)) {
          group.confirmedGone = true;
          settleAfterClose();
        }
      }, 20);
    });

    limits.onChild?.(child);
  });
}

export async function runEngineAsync(
  args: ReadonlyArray<string>,
  fixture: string,
  stubDir: string,
  opts: RunOpts = {},
): Promise<EngineRun> {
  requirePairedStubHost(stubDir, opts);
  const home = materializeHome("native", fixture, opts.reuseHome);
  if (opts.seed !== undefined) writeSeededTree(home, opts.seed);
  const argvLog = join(home, ".golden-argv.log");
  writeFileSync(argvLog, "");

  const entry = testEntry(GOLDEN_ENGINE_SOURCE);
  const argv = childArgv(entry, args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const { env, sharedDirs } = buildRunEnv(home, stubDir, argvLog, opts);
  const result = await spawnAsyncMerged(argv, opts.cwd ?? REPO_DIR, env, command, {
    home,
    sharedDirs,
    sharedFiles: [entry],
  });
  const output = normalizeOutput(result.output, home, stubDir);
  return {
    exitCode: result.exitCode,
    output,
    stdout: output,
    home,
    argvLog,
  };
}

export async function runEngineSplitAsync(
  args: ReadonlyArray<string>,
  fixture: string,
  stubDir: string,
  opts: RunOpts = {},
): Promise<SplitRun> {
  requirePairedStubHost(stubDir, opts);
  const home = materializeHome("native", fixture, opts.reuseHome);
  const argvLog = join(home, ".golden-argv.log");
  writeFileSync(argvLog, "");
  const entry = testEntry(GOLDEN_ENGINE_SOURCE);
  const argv = childArgv(entry, args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const { env, sharedDirs } = buildRunEnv(home, stubDir, argvLog, opts);
  const result = await spawnAsyncSplit(argv, opts.cwd ?? REPO_DIR, env, command, {
    home,
    sharedDirs,
    sharedFiles: [entry],
  });
  return {
    exitCode: result.exitCode,
    stdout: normalizeOutput(result.stdout, home, stubDir),
    stderr: normalizeOutput(result.stderr, home, stubDir),
    home,
  };
}

export async function runPublicCliAsync(
  args: ReadonlyArray<string>,
  fixture: string,
  stubDir: string,
  opts: RunOpts = {},
): Promise<SplitRun> {
  requirePairedStubHost(stubDir, opts);
  const home = materializeHome("cli", fixture, opts.reuseHome);
  const argvLog = join(home, ".golden-argv.log");
  writeFileSync(argvLog, "");
  const entry = cliEntry();
  const argv = childArgv(entry, args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const { env, sharedDirs } = buildRunEnv(home, stubDir, argvLog, opts);
  const result = await spawnAsyncSplit(argv, opts.cwd ?? REPO_DIR, env, command, {
    home,
    sharedDirs,
    sharedFiles: [entry],
  });
  return {
    exitCode: result.exitCode,
    stdout: normalizeOutput(result.stdout, home, stubDir),
    stderr: normalizeOutput(result.stderr, home, stubDir),
    home,
  };
}

/**
 * The argv log with the per-run home spelled `<HOME>`, in its native and
 * forward-slash forms. `omp plugin link` names a path under that home.
 */
export function readArgvLog(run: EngineRun): string {
  const log = readFileSync(run.argvLog, "utf8");
  return log.replaceAll(run.home, "<HOME>").replaceAll(run.home.replaceAll("\\", "/"), "<HOME>");
}

/**
 * Remove the home of each run with `goldenResources.ts removeTree`, which
 * repairs folder permissions after a removal error that a missing folder
 * permission can cause. Returns one problem line for each home that stays, so
 * a case keeps its result and reports the problem; it never throws.
 */
export function cleanupProblems(runs: ReadonlyArray<Pick<EngineRun, "home">>): Array<string> {
  const problems: Array<string> = [];
  for (const run of runs) {
    if (isTemporaryDirRetained(run.home)) {
      problems.push(
        `  the run home ${run.home} was retained: ${retainedTemporaryDirReason(run.home) ?? "cleanup unconfirmed"}`,
      );
      continue;
    }
    const problem = removeTree(run.home);
    if (problem !== undefined)
      problems.push(`  the run home ${run.home} cannot be removed: ${problem}`);
  }
  return problems;
}

/** `cleanupProblems`, for a caller without a case result: a problem throws. */
export function cleanup(runs: ReadonlyArray<Pick<EngineRun, "home">>): void {
  const problems = cleanupProblems(runs);
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

export function checkedSpawnExitCode(
  command: string,
  result: Pick<SpawnSyncReturns<string>, "status" | "signal" | "error">,
): number {
  if (result.error !== undefined) {
    const code = "code" in result.error ? result.error.code : undefined;
    if (code === "ETIMEDOUT") throw new Error(`${command} timed out: ${String(result.error)}`);
    throw new Error(`${command} failed to spawn: ${String(result.error)}`);
  }
  if (typeof result.status === "number") return result.status;
  if (result.signal !== null) throw new Error(`${command} terminated by signal ${result.signal}`);
  throw new Error(`${command} completed without status or signal`);
}
