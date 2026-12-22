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
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

import { errnoCode } from "../../src/engine-native/errorText";
import { hostOs } from "../../src/engine-native/os";

import { BUN_RUNTIME, GOLDEN_ENGINE_SOURCE, cliEntry, testEntry } from "./cliEntry";
import {
  FIXTURES_DIR,
  REPO_DIR,
  childHostId,
  readStubHost,
  registerBeforeTemporaryDirRemoval,
  removeTree,
  temporaryDir,
} from "./goldenResources";
import { normalizeOutput, writeSeededTree, type SeededTree } from "./goldenSnapshot";

const GOLDEN_TIMEOUT_MS = 120_000;
const GOLDEN_STOP_GRACE_MS = 2_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
export const GOLDEN_CONCURRENCY = 4;

const activeChildren = new Set<ChildProcess>();

function stopChildGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if (errnoCode(error) === "ESRCH") return;
    }
  }
  try {
    child.kill(signal);
  } catch (error) {
    if (errnoCode(error) !== "ESRCH") throw error;
  }
}

registerBeforeTemporaryDirRemoval(async () => {
  for (const child of activeChildren) stopChildGroup(child, "SIGKILL");
});

export async function runBounded<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<R>> {
  const results: Array<PromiseSettledResult<R> | undefined> = Array.from({ length: items.length });
  let next = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  const lanes = Array.from({ length: count }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      try {
        const value = await worker(items[index], index);
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(lanes);
  const values: Array<R> = [];
  for (const settled of results) {
    if (settled === undefined) throw new Error("bounded worker exited without settling a slot");
    if (settled.status === "rejected") throw settled.reason;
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
function maskedPath(names: ReadonlyArray<string>): string {
  const dirs = (process.env["PATH"] ?? "").split(delimiter);
  if (names.length === 0) return dirs.join(delimiter);
  const blockedNames = names.flatMap((name) =>
    hostOs().executableSuffixes.map((suffix) => `${name}${suffix}`.toLowerCase()),
  );
  const blocked = new Set(blockedNames);
  const holdsMasked = (dir: string): boolean =>
    dir !== "" && blockedNames.some((name) => existsSync(join(dir, name)));
  return dirs.map((dir) => (holdsMasked(dir) ? shadowDir(dir, blocked) : dir)).join(delimiter);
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

function runEnv(
  home: string,
  stubDir: string,
  argvLog: string,
  opts: RunOpts,
): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: `${stubDir}${delimiter}${maskedPath(opts.maskTools ?? [])}`,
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

export function runEngineSplit(
  args: ReadonlyArray<string>,
  fixture: string,
  stubDir: string,
  opts: RunOpts = {},
): SplitRun {
  requirePairedStubHost(stubDir, opts);
  const home = materializeHome("native", fixture, opts.reuseHome);
  const argvLog = join(home, ".golden-argv.log");
  writeFileSync(argvLog, "");
  const argv = childArgv(testEntry(GOLDEN_ENGINE_SOURCE), args, opts);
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

function spawnAsyncMerged(
  argv: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string>,
  command: string,
  mergedOutputPath: string,
): Promise<{ readonly exitCode: number; readonly output: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const mergedOutputFd = openSync(mergedOutputPath, "w");
    let child: ChildProcess;
    try {
      child = spawn(BUN_RUNTIME, [...argv], {
        cwd,
        env,
        stdio: ["ignore", mergedOutputFd, mergedOutputFd],
        detached: process.platform !== "win32",
      });
    } finally {
      closeSync(mergedOutputFd);
    }
    activeChildren.add(child);
    let timedOut = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopChildGroup(child, "SIGTERM");
      graceTimer = setTimeout(() => stopChildGroup(child, "SIGKILL"), GOLDEN_STOP_GRACE_MS);
    }, GOLDEN_TIMEOUT_MS);

    const clearTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      activeChildren.delete(child);
    };

    child.once("error", (error) => {
      clearTimers();
      rmSync(mergedOutputPath, { force: true });
      rejectPromise(new Error(`${command} failed to spawn: ${String(error)}`));
    });

    child.once("close", (code, signal) => {
      clearTimers();
      try {
        if (timedOut) {
          rejectPromise(new Error(`${command} timed out after ${GOLDEN_TIMEOUT_MS}ms`));
          return;
        }
        const exitCode = checkedSpawnExitCode(command, {
          status: code,
          signal,
          error: undefined,
        });
        const size = statSync(mergedOutputPath).size;
        if (size > MAX_OUTPUT_BYTES) {
          rejectPromise(
            new Error(`${command} exceeded maxBuffer (${size} > ${MAX_OUTPUT_BYTES} bytes)`),
          );
          return;
        }
        const output = readFileSync(mergedOutputPath, "utf8");
        resolvePromise({ exitCode, output });
      } catch (error) {
        rejectPromise(error);
      } finally {
        rmSync(mergedOutputPath, { force: true });
      }
    });
  });
}

function spawnAsyncSplit(
  argv: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string>,
  command: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(BUN_RUNTIME, [...argv], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    activeChildren.add(child);
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflow = false;
    let timedOut = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      stopChildGroup(child, "SIGTERM");
      graceTimer = setTimeout(() => stopChildGroup(child, "SIGKILL"), GOLDEN_STOP_GRACE_MS);
    }, GOLDEN_TIMEOUT_MS);

    const clearTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      activeChildren.delete(child);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        overflow = true;
        stopChildGroup(child, "SIGKILL");
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_OUTPUT_BYTES) {
        overflow = true;
        stopChildGroup(child, "SIGKILL");
        return;
      }
      stderrChunks.push(chunk);
    });

    child.once("error", (error) => {
      clearTimers();
      rejectPromise(new Error(`${command} failed to spawn: ${String(error)}`));
    });

    child.once("close", (code, signal) => {
      clearTimers();
      if (overflow) {
        rejectPromise(new Error(`${command} exceeded maxBuffer (${MAX_OUTPUT_BYTES} bytes)`));
        return;
      }
      if (timedOut) {
        rejectPromise(new Error(`${command} timed out after ${GOLDEN_TIMEOUT_MS}ms`));
        return;
      }
      try {
        const exitCode = checkedSpawnExitCode(command, {
          status: code,
          signal,
          error: undefined,
        });
        resolvePromise({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      } catch (error) {
        rejectPromise(error);
      }
    });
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

  const argv = childArgv(testEntry(GOLDEN_ENGINE_SOURCE), args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const mergedOutputPath = join(home, ".golden-merged-output");
  const result = await spawnAsyncMerged(
    argv,
    opts.cwd ?? REPO_DIR,
    runEnv(home, stubDir, argvLog, opts),
    command,
    mergedOutputPath,
  );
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
  const argv = childArgv(testEntry(GOLDEN_ENGINE_SOURCE), args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const result = await spawnAsyncSplit(
    argv,
    opts.cwd ?? REPO_DIR,
    runEnv(home, stubDir, argvLog, opts),
    command,
  );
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
  const argv = childArgv(cliEntry(), args, opts);
  const command = [BUN_RUNTIME, ...argv].join(" ");
  const result = await spawnAsyncSplit(
    argv,
    opts.cwd ?? REPO_DIR,
    runEnv(home, stubDir, argvLog, opts),
    command,
  );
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
