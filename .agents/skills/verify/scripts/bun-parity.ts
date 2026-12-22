import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { bin as packageBin, version } from "../../../../package.json" with { type: "json" };

const REPO = realpathSync(join(import.meta.dirname, "../../../.."));
const BUNDLE = join(REPO, "cli/dist/docks-kit.js");
const SOURCE = join(REPO, "cli/src/main.ts");
const RUN_FLAGS = ["--no-env-file", "--no-install"];
const HELP = "docks-kit <subcommand> [flags]";
const CASES = [
  [["--version"], 0, version],
  [["-v"], 0, version],
  [["--", "--version"], 0, version],
  [["--", "--", "--version"], 1, 'Unexpected positional argument: "--version"', HELP],
  [["docs", "--", "--version"], 2, "Unknown topic '--version'"],
  [["--ultrafast", "--version", "--fast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["--version", "--fast", "--ultrafast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["-v", "--fast", "--ultrafast"], 2, "Pass either --fast or --ultrafast, not both"],
  [["--help"], 0, HELP],
  [["docs", "install"], 0, "# Installing docks-kit"],
  [["sync", "--dry-run"], 0, "--- Sync complete ---"],
  [
    ["toolchain", "ensure", "bun", "--dry-run"],
    0,
    `[dry-run] bun present (${process.versions["bun"] ?? ""})`,
  ],
  [["sync", "omp", "--dry-run"], 1, 'Unexpected positional argument: "omp"'],
  [["sync", "--dry-run", "--prune"], 2, "unknown flag --prune for 'sync'"],
] as const;

type Candidate = readonly [name: string, command: string, prefix: readonly string[]];

const PARALLELISM = Math.max(2, Math.min(8, availableParallelism()));
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const DEFAULT_TERM_GRACE_MS = 200;
const DEFAULT_KILL_CONFIRM_MS = 1_000;
const DEFAULT_CLOSE_CONFIRM_MS = 100;
const DEFAULT_STOP_OVERHEAD_MS = 200;
const DEFAULT_SETTLE_TIMEOUT_MS = 200;
const POLL_INTERVAL_MS = 15;

type VerifierSignal = "SIGINT" | "SIGTERM";

interface RunOutput {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export interface ProcessSignalOps {
  readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly killChild?: (child: ChildProcess, signal: NodeJS.Signals) => boolean;
  readonly isGroupAlive?: (pid: number) => boolean;
  readonly platform?: NodeJS.Platform;
  readonly onSpawn?: (child: ChildProcess) => void;
}

export interface ActiveChildHandle {
  readonly pid: number | undefined;
  readonly label?: string;
  readonly settled: Promise<void>;
  readonly stop: () => Promise<boolean>;
}

export interface ShutdownResult {
  readonly outcome: "completed" | "terminated" | "unconfirmed";
  readonly confirmed: boolean;
  readonly terminated: boolean;
  readonly stoppedCount: number;
  readonly unconfirmed: ReadonlyArray<string>;
}

interface VerifierControllerOptions {
  readonly termGraceMs?: number;
  readonly killConfirmMs?: number;
  readonly closeConfirmMs?: number;
  readonly stopTimeoutMs?: number;
  readonly settleTimeoutMs?: number;
  readonly signalOps?: ProcessSignalOps;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatProbeError(error: unknown): string {
  const message = formatErrorMessage(error);
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code !== ""
  ) {
    if (message === "") return error.code;
    return message.includes(error.code) ? message : `${error.code}: ${message}`;
  }
  return message;
}

class InternalStopError extends Error {
  readonly code?: string;
  constructor(reason: unknown) {
    super(formatErrorMessage(reason), reason === undefined ? undefined : { cause: reason });
    if (reason instanceof Error && "code" in reason && typeof reason.code === "string") {
      this.code = reason.code;
    }
  }
}

function isCollateralStopError(error: unknown): boolean {
  if (error instanceof InternalStopError || error instanceof VerifierStopped) return true;
  if (error instanceof UnconfirmedTerminationError) {
    return error.cause instanceof InternalStopError || error.cause instanceof VerifierStopped;
  }
  return false;
}

async function raceWithDeadline<T>(
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<
  | { readonly status: "resolved"; readonly value: T }
  | { readonly status: "rejected"; readonly reason: unknown }
  | { readonly status: "timeout" }
> {
  let promise: Promise<T>;
  try {
    promise = Promise.resolve(work());
  } catch (reason) {
    return { status: "rejected", reason };
  }
  const outcome = promise.then(
    (value) => ({ status: "resolved" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      outcome,
      new Promise<{ readonly status: "timeout" }>((done) => {
        timer = setTimeout(() => done({ status: "timeout" }), Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class VerifierStopped extends Error {
  constructor(
    readonly signal: VerifierSignal,
    readonly exitCode: number,
  ) {
    super(`stopped by ${signal}`);
  }
}

export class UnconfirmedTerminationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

export class VerifierController {
  readonly termGraceMs: number;
  readonly killConfirmMs: number;
  readonly closeConfirmMs: number;
  readonly stopTimeoutMs: number;
  readonly settleTimeoutMs: number;
  readonly signalOps: ProcessSignalOps | undefined;
  private readonly abortController = new AbortController();
  private readonly children = new Set<ActiveChildHandle>();
  private readonly stopTracked = new Set<ActiveChildHandle>();
  private readonly stopAttempts = new WeakMap<ActiveChildHandle, Promise<boolean>>();
  private readonly stopInitiated = new WeakSet<ActiveChildHandle>();
  private readonly unconfirmedDetails = new Map<ActiveChildHandle, string>();
  private stoppedError: VerifierStopped | undefined;
  private abortReason: unknown;
  private hasAbortReason = false;
  private stoppedCountValue = 0;
  private drainPromise: Promise<void> | undefined;

  constructor(options: VerifierControllerOptions = {}) {
    this.termGraceMs = options.termGraceMs ?? DEFAULT_TERM_GRACE_MS;
    this.killConfirmMs = options.killConfirmMs ?? DEFAULT_KILL_CONFIRM_MS;
    this.closeConfirmMs =
      options.closeConfirmMs ??
      Math.min(DEFAULT_CLOSE_CONFIRM_MS, Math.max(20, this.killConfirmMs));
    this.stopTimeoutMs =
      options.stopTimeoutMs ??
      this.termGraceMs +
        this.killConfirmMs +
        this.closeConfirmMs +
        Math.min(DEFAULT_STOP_OVERHEAD_MS, Math.max(50, this.killConfirmMs));
    this.settleTimeoutMs =
      options.settleTimeoutMs ??
      Math.min(DEFAULT_SETTLE_TIMEOUT_MS, Math.max(50, this.killConfirmMs));
    this.signalOps = options.signalOps;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get aborted(): boolean {
    return this.abortController.signal.aborted;
  }

  get interrupted(): boolean {
    return this.stoppedError !== undefined;
  }

  get exitCode(): number | undefined {
    return this.stoppedError?.exitCode;
  }

  get reason(): unknown {
    return this.stoppedError ?? (this.hasAbortReason ? this.abortReason : undefined);
  }

  get activeCount(): number {
    return this.children.size;
  }

  get confirmed(): boolean {
    return this.unconfirmedDetails.size === 0;
  }

  get unconfirmed(): ReadonlyArray<string> {
    return [...this.unconfirmedDetails.values()];
  }

  throwIfInterrupted(): void {
    if (this.stoppedError !== undefined) throw this.stoppedError;
  }

  throwIfAborted(): void {
    if (this.stoppedError !== undefined) throw this.stoppedError;
    if (this.hasAbortReason) throw this.abortReason;
  }

  private startStop(handle: ActiveChildHandle): Promise<boolean> {
    const existing = this.stopAttempts.get(handle);
    if (existing !== undefined) return existing;
    if (!this.stopInitiated.has(handle)) {
      this.stopInitiated.add(handle);
      this.stoppedCountValue += 1;
    }
    this.stopTracked.add(handle);
    let attempt: Promise<boolean>;
    try {
      attempt = Promise.resolve(handle.stop());
    } catch (error) {
      attempt = Promise.reject(error);
    }
    attempt.catch(() => {});
    this.stopAttempts.set(handle, attempt);
    return attempt;
  }

  recordStop(handle: ActiveChildHandle, attempt: Promise<boolean>): void {
    if (this.stopInitiated.has(handle)) return;
    this.stopInitiated.add(handle);
    this.stoppedCountValue += 1;
    this.stopTracked.add(handle);
    const tracked = Promise.resolve(attempt);
    tracked.catch(() => {});
    this.stopAttempts.set(handle, tracked);
  }

  register(handle: ActiveChildHandle): () => void {
    this.children.add(handle);
    if (this.aborted) {
      void this.startStop(handle);
    }
    return () => {
      this.children.delete(handle);
    };
  }

  markUnconfirmed(handle: ActiveChildHandle, detail: string): void {
    this.children.add(handle);
    if (!this.unconfirmedDetails.has(handle)) {
      this.unconfirmedDetails.set(handle, detail);
    }
  }

  abort(reason: unknown): void {
    if (!this.hasAbortReason) {
      this.abortReason = reason;
      this.hasAbortReason = true;
    }
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(reason);
    }
    for (const handle of Array.from(this.children)) {
      if (!this.unconfirmedDetails.has(handle)) {
        void this.startStop(handle);
      }
    }
  }

  cancel(signal: VerifierSignal): Promise<ShutdownResult> {
    if (this.stoppedError === undefined) {
      const exitCode = signal === "SIGINT" ? 130 : 143;
      this.stoppedError = new VerifierStopped(signal, exitCode);
      if (!this.abortController.signal.aborted) {
        this.abortController.abort(this.stoppedError);
      }
    }
    return this.shutdown();
  }

  async shutdown(): Promise<ShutdownResult> {
    if (this.drainPromise !== undefined) {
      await this.drainPromise;
    }
    const run = (async () => {
      const attempted = new Set<ActiveChildHandle>();
      while (true) {
        const snapshot = new Set<ActiveChildHandle>();
        for (const handle of this.children) {
          if (!this.unconfirmedDetails.has(handle) && !attempted.has(handle)) {
            snapshot.add(handle);
          }
        }
        for (const handle of this.stopTracked) {
          if (!this.unconfirmedDetails.has(handle) && !attempted.has(handle)) {
            snapshot.add(handle);
          }
        }
        if (snapshot.size === 0) break;
        for (const handle of snapshot) attempted.add(handle);
        await Promise.allSettled(
          [...snapshot].map(async (handle) => {
            const stopOutcome = await raceWithDeadline(
              () => this.startStop(handle),
              this.stopTimeoutMs,
            );
            const settledOutcome = await raceWithDeadline(
              () => handle.settled,
              this.settleTimeoutMs,
            );
            const confirmed =
              stopOutcome.status === "resolved" &&
              stopOutcome.value &&
              settledOutcome.status === "resolved" &&
              !this.children.has(handle);
            this.stopTracked.delete(handle);
            if (confirmed) return;
            const reasons: Array<string> = [];
            if (stopOutcome.status === "rejected") {
              reasons.push(`stop failed: ${formatErrorMessage(stopOutcome.reason)}`);
            } else if (stopOutcome.status === "timeout") {
              reasons.push(`stop timed out after ${this.stopTimeoutMs} ms`);
            } else if (!stopOutcome.value) {
              reasons.push("stop did not confirm termination");
            }
            if (settledOutcome.status === "rejected") {
              reasons.push(`settlement failed: ${formatErrorMessage(settledOutcome.reason)}`);
            } else if (settledOutcome.status === "timeout") {
              reasons.push(`settlement timed out after ${this.settleTimeoutMs} ms`);
            } else if (this.children.has(handle)) {
              reasons.push("handle remained registered after settlement");
            }
            const suffix = reasons.length > 0 ? ` (${reasons.join("; ")})` : "";
            const fallback = `child termination unconfirmed${handle.label ? ` for ${handle.label}` : ""}${handle.pid !== undefined ? ` (pid ${handle.pid})` : ""}${suffix}`;
            this.markUnconfirmed(handle, this.unconfirmedDetails.get(handle) ?? fallback);
          }),
        );
      }
    })();
    this.drainPromise = run;
    try {
      await run;
    } finally {
      if (this.drainPromise === run) {
        this.drainPromise = undefined;
      }
    }
    const unconfirmed = [...this.unconfirmedDetails.values()];
    const confirmed = unconfirmed.length === 0 && this.children.size === 0;
    const terminated = confirmed && (this.aborted || this.stoppedCountValue > 0);
    const outcome = !confirmed ? "unconfirmed" : terminated ? "terminated" : "completed";
    return {
      outcome,
      confirmed,
      terminated,
      stoppedCount: this.stoppedCountValue,
      unconfirmed,
    };
  }

  installSignalHandlers(onSignal?: (signal: VerifierSignal) => void): () => void {
    const listeners = new Map<VerifierSignal, () => void>();
    const remove = (): void => {
      for (const [signal, listener] of listeners) {
        process.off(signal, listener);
      }
      listeners.clear();
    };
    try {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        const listener = () => {
          void this.cancel(signal);
          onSignal?.(signal);
        };
        listeners.set(signal, listener);
        process.on(signal, listener);
      }
    } catch (error) {
      remove();
      throw error;
    }
    return remove;
  }
}

type ProcessGroupProbeResult =
  | { readonly status: "gone" }
  | { readonly status: "alive" }
  | { readonly status: "unavailable"; readonly error: unknown };

export function probeProcessGroup(pid: number, ops?: ProcessSignalOps): ProcessGroupProbeResult {
  if (ops?.platform === "win32") return { status: "gone" };
  if (ops?.isGroupAlive !== undefined) {
    return ops.isGroupAlive(pid) ? { status: "alive" } : { status: "gone" };
  }
  if ((ops?.platform ?? process.platform) === "win32") return { status: "gone" };
  try {
    if (ops?.killProcessGroup !== undefined) {
      ops.killProcessGroup(pid, 0);
    } else {
      process.kill(-pid, 0);
    }
    return { status: "alive" };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return { status: "gone" };
    }
    return { status: "unavailable", error };
  }
}

function sendGroupSignal(
  child: ChildProcess,
  signal: NodeJS.Signals,
  ops?: ProcessSignalOps,
): boolean {
  const platform = ops?.platform ?? process.platform;
  if (platform !== "win32" && child.pid !== undefined) {
    try {
      if (ops?.killProcessGroup !== undefined) {
        ops.killProcessGroup(child.pid, signal);
      } else {
        process.kill(-child.pid, signal);
      }
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") {
        return true;
      }
    }
  }
  try {
    return ops?.killChild !== undefined ? ops.killChild(child, signal) : child.kill(signal);
  } catch {
    return false;
  }
}

export async function waitUntil(
  check: () => boolean,
  waitEvent: Promise<void> | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (check()) return true;
  if (timeoutMs <= 0) return check();
  const deadline = performance.now() + timeoutMs;
  let eventPending = waitEvent !== undefined;
  if (waitEvent !== undefined) {
    void waitEvent.then(
      () => {
        eventPending = false;
      },
      () => {
        eventPending = false;
      },
    );
  }
  while (true) {
    if (check()) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return check();
    const step = Math.min(POLL_INTERVAL_MS, remaining);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((done) => {
        let finished = false;
        const onDone = (): void => {
          if (finished) return;
          finished = true;
          done();
        };
        timer = setTimeout(onDone, step);
        if (eventPending && waitEvent !== undefined) {
          void waitEvent.then(onDone, onDone);
        }
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export function runAsync(
  command: string,
  args: readonly string[],
  expected: number,
  { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv },
  timeout = 15_000,
  maxBuffer = DEFAULT_MAX_BUFFER,
  controller?: VerifierController,
): Promise<RunOutput> {
  if (controller?.aborted) {
    if (controller.interrupted) {
      return Promise.reject(controller.reason ?? new VerifierStopped("SIGTERM", 143));
    }
    return Promise.reject(new InternalStopError(controller.reason ?? "verifier aborted"));
  }
  const { promise, resolve, reject } = Promise.withResolvers<RunOutput>();
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });
  const signalOps = controller?.signalOps;
  const effectivePlatform = signalOps?.platform ?? process.platform;
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let settled = false;
  let terminating = false;
  let postCloseStopping = false;
  let terminationReason: unknown;
  let terminationConfirmed = true;
  let stopFailure: unknown;
  let hasStopFailure = false;
  let lastGroupProbe: ProcessGroupProbeResult | undefined;
  let spawned = child.pid !== undefined;
  let exited = false;
  let closed = false;
  const exitGate = Promise.withResolvers<void>();
  const closeGate = Promise.withResolvers<void>();
  const settledGate = Promise.withResolvers<void>();
  let stopPromise: Promise<boolean> | undefined;
  const call = `${command} ${args.join(" ")} in ${cwd}`;

  const checkGroupGone = (): boolean => {
    if (child.pid === undefined) {
      lastGroupProbe = { status: "gone" };
      return true;
    }
    const probe = probeProcessGroup(child.pid, signalOps);
    lastGroupProbe = probe;
    return probe.status === "gone";
  };

  const isGone = (): boolean => exited && checkGroupGone();

  const probeUnconfirmedDetail = (
    probe: ProcessGroupProbeResult | undefined,
  ): string | undefined => {
    if (probe === undefined) return undefined;
    if (probe.status === "unavailable") {
      return `process-group probe unavailable: ${formatProbeError(probe.error)}`;
    }
    if (probe.status === "alive") {
      return "surviving process-group descendants";
    }
    return undefined;
  };

  const stopChild = (): Promise<boolean> => {
    if (stopPromise !== undefined) return stopPromise;
    stopPromise = (async () => {
      const termGraceMs = controller?.termGraceMs ?? DEFAULT_TERM_GRACE_MS;
      const killConfirmMs = controller?.killConfirmMs ?? DEFAULT_KILL_CONFIRM_MS;
      const closeConfirmMs = controller?.closeConfirmMs ?? DEFAULT_CLOSE_CONFIRM_MS;
      try {
        if (!isGone()) {
          sendGroupSignal(child, "SIGTERM", signalOps);
          await waitUntil(isGone, exited ? undefined : exitGate.promise, termGraceMs);
        }
        let confirmed = isGone();
        if (!confirmed) {
          sendGroupSignal(child, "SIGKILL", signalOps);
          child.stdout?.destroy();
          child.stderr?.destroy();
          confirmed = await waitUntil(isGone, exited ? undefined : exitGate.promise, killConfirmMs);
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (confirmed && !closed) {
          await waitUntil(() => closed, closeGate.promise, closeConfirmMs);
        }
        terminationConfirmed = confirmed;
        return confirmed;
      } catch (error) {
        stopFailure = error;
        hasStopFailure = true;
        terminationConfirmed = false;
        return false;
      } finally {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    })();
    return stopPromise;
  };

  const finishReject = (reason: unknown, confirmed = true, unconfirmedDetail?: string): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    let finalReason = reason;
    if (confirmed) {
      unregister?.();
    } else {
      const baseDetail = `child termination unconfirmed for ${call}${child.pid !== undefined ? ` (pid ${child.pid})` : ""}`;
      const detail =
        unconfirmedDetail !== undefined ? `${baseDetail} (${unconfirmedDetail})` : baseDetail;
      controller?.markUnconfirmed(handle, detail);
      const baseMessage = formatErrorMessage(reason);
      finalReason = new UnconfirmedTerminationError(`${baseMessage}; ${detail}`, reason);
    }
    settledGate.resolve();
    reject(finalReason);
  };

  const triggerStop = (reason: unknown, abortOnTrigger = false): Promise<boolean> => {
    if (settled) return stopPromise ?? Promise.resolve(terminationConfirmed);
    if (postCloseStopping && !controller?.interrupted) {
      return stopChild();
    }
    if (terminationReason === undefined) {
      terminationReason = reason;
    }
    const firstTrigger = !terminating;
    terminating = true;
    clearTimeout(timer);
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    child.stdout?.resume();
    child.stderr?.resume();
    const stopping = stopChild();
    controller?.recordStop(handle, stopping);
    if (firstTrigger) {
      if (abortOnTrigger) {
        controller?.abort(reason);
      }
      const stopBudgetMs =
        controller?.stopTimeoutMs ??
        DEFAULT_TERM_GRACE_MS +
          DEFAULT_KILL_CONFIRM_MS +
          DEFAULT_CLOSE_CONFIRM_MS +
          DEFAULT_STOP_OVERHEAD_MS;
      void raceWithDeadline(() => stopping, stopBudgetMs).then((outcome) => {
        if (outcome.status === "resolved") {
          const detail = !outcome.value
            ? hasStopFailure
              ? `stop failed: ${formatErrorMessage(stopFailure)}`
              : probeUnconfirmedDetail(lastGroupProbe)
            : undefined;
          finishReject(terminationReason, outcome.value, detail);
          return;
        }
        const detail =
          outcome.status === "rejected"
            ? `stop failed: ${formatErrorMessage(outcome.reason)}`
            : `stop timed out after ${stopBudgetMs} ms`;
        finishReject(terminationReason, false, detail);
      });
    }
    return stopping;
  };

  const timer = setTimeout(() => {
    if (settled || terminating) return;
    void triggerStop(new Error(`${call}: timed out after ${timeout} ms`), true);
  }, timeout);

  const handle: ActiveChildHandle = {
    pid: child.pid,
    label: call,
    settled: settledGate.promise,
    stop: () => {
      const reason = controller?.interrupted
        ? (controller.reason ?? new VerifierStopped("SIGTERM", 143))
        : new InternalStopError(controller?.reason ?? "verifier aborted");
      return triggerStop(reason);
    },
  };
  const unregister = controller?.register(handle);

  const failOverflow = (): void => {
    if (settled || terminating) return;
    const overflow = Object.assign(new Error(`spawn ${command} ENOBUFS`), { code: "ENOBUFS" });
    void triggerStop(new Error(`${call}: ${overflow.message}`, { cause: overflow }), true);
  };

  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stdout.on("data", (chunk: Buffer) => {
    if (settled || terminating) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxBuffer) {
      failOverflow();
      return;
    }
    stdoutChunks.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (settled || terminating) return;
    stderrBytes += chunk.length;
    if (stderrBytes > maxBuffer) {
      failOverflow();
      return;
    }
    stderrChunks.push(chunk);
  });
  child.once("spawn", () => {
    spawned = true;
    signalOps?.onSpawn?.(child);
  });
  child.on("exit", () => {
    exited = true;
    exitGate.resolve();
  });
  child.on("error", (error) => {
    if (!spawned) {
      exited = true;
      closed = true;
      exitGate.resolve();
      closeGate.resolve();
      if (terminating) return;
      finishReject(new Error(`${call}: ${error.message}`, { cause: error }));
      return;
    }
    if (terminating || postCloseStopping) {
      if (!hasStopFailure) {
        stopFailure = error;
        hasStopFailure = true;
      }
      return;
    }
    if (settled) return;
    void triggerStop(new Error(`${call}: ${error.message}`, { cause: error }));
  });
  child.on("close", (status, signal) => {
    exited = true;
    closed = true;
    exitGate.resolve();
    closeGate.resolve();
    if (settled || terminating || postCloseStopping) return;
    clearTimeout(timer);
    const stdout = Buffer.concat(stdoutChunks);
    const stderr = Buffer.concat(stderrChunks);
    const normalError =
      signal === null && status === expected
        ? undefined
        : new Error(
            `${call}: ${signal ? `signal ${signal}` : `exit ${status}`}, expected exit ${expected}\n${stdout.toString()}${stderr.toString()}`,
          );
    const finishNormal = (): void => {
      if (settled) return;
      settled = true;
      unregister?.();
      settledGate.resolve();
      if (normalError === undefined) {
        resolve({ stdout, stderr });
      } else {
        reject(normalError);
      }
    };
    const pid = child.pid;
    const shouldCheckGroup =
      pid !== undefined &&
      (signalOps?.platform === "win32"
        ? false
        : signalOps?.isGroupAlive !== undefined || effectivePlatform !== "win32");
    if (!shouldCheckGroup) {
      finishNormal();
      return;
    }
    let initialProbe: ProcessGroupProbeResult;
    try {
      initialProbe = probeProcessGroup(pid, signalOps);
    } catch (error) {
      const baseReason =
        normalError ??
        new Error(`${call}: failed to verify process-group cleanup`, { cause: error });
      finishReject(baseReason, false, `stop failed: ${formatErrorMessage(error)}`);
      return;
    }
    lastGroupProbe = initialProbe;
    if (initialProbe.status === "gone") {
      finishNormal();
      return;
    }
    postCloseStopping = true;
    const stopping = stopChild();
    controller?.recordStop(handle, stopping);
    const stopBudgetMs =
      controller?.stopTimeoutMs ??
      DEFAULT_TERM_GRACE_MS +
        DEFAULT_KILL_CONFIRM_MS +
        DEFAULT_CLOSE_CONFIRM_MS +
        DEFAULT_STOP_OVERHEAD_MS;
    void raceWithDeadline(() => stopping, stopBudgetMs).then((outcome) => {
      if (settled) return;
      if (outcome.status === "resolved" && outcome.value) {
        if (controller?.interrupted) {
          finishReject(controller.reason ?? new VerifierStopped("SIGTERM", 143), true);
          return;
        }
        finishNormal();
        return;
      }
      const finalProbe = lastGroupProbe ?? initialProbe;
      const probeUnavailable = finalProbe.status === "unavailable";
      const probeErrorDetail = probeUnavailable ? formatProbeError(finalProbe.error) : undefined;
      const baseReason =
        normalError ??
        (probeUnavailable
          ? new Error(
              `${call}: process-group probe unavailable after close (${probeErrorDetail})`,
              {
                cause: finalProbe.error,
              },
            )
          : new Error(`${call}: surviving process-group descendants after close`));
      const detail =
        outcome.status === "rejected"
          ? `stop failed: ${formatErrorMessage(outcome.reason)}`
          : outcome.status === "timeout"
            ? `stop timed out after ${stopBudgetMs} ms`
            : hasStopFailure
              ? `stop failed: ${formatErrorMessage(stopFailure)}`
              : probeUnavailable
                ? `process-group probe unavailable: ${probeErrorDetail}`
                : "surviving process-group descendants after close";
      finishReject(baseReason, false, detail);
    });
  });
  return promise;
}

export async function compareCase(
  [args, status, marker, help]:
    | readonly [readonly string[], number, string]
    | readonly [readonly string[], number, string, string],
  candidates: readonly [Candidate, ...Candidate[]],
  exec: (candidate: Candidate, args: readonly string[], status: number) => Promise<RunOutput>,
  expectedVersion = version,
): Promise<void> {
  const start = (candidate: Candidate): Promise<RunOutput> => {
    try {
      return exec(candidate, args, status);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const [sourceSettled, ...otherSettled] = await Promise.allSettled(candidates.map(start));
  if (sourceSettled.status === "rejected") {
    if (!isCollateralStopError(sourceSettled.reason)) throw sourceSettled.reason;
    let firstUnconfirmed: UnconfirmedTerminationError | undefined =
      sourceSettled.reason instanceof UnconfirmedTerminationError
        ? sourceSettled.reason
        : undefined;
    for (const entry of otherSettled) {
      if (entry.status !== "rejected") continue;
      if (!isCollateralStopError(entry.reason)) throw entry.reason;
      if (firstUnconfirmed === undefined && entry.reason instanceof UnconfirmedTerminationError) {
        firstUnconfirmed = entry.reason;
      }
    }
    throw firstUnconfirmed ?? sourceSettled.reason;
  }
  const source = sourceSettled.value;
  const output = status === 0 ? "stdout" : "stderr";
  const label = `${candidates[0][0]} ${args.join(" ")}`;
  if (marker === expectedVersion) {
    assert.equal(source.stdout.toString(), `${expectedVersion}\n`, label);
    assert.equal(source.stderr.length, 0, label);
  } else if (!source[output].includes(marker)) {
    throw new Error(`${label}: missing ${JSON.stringify(marker)} on ${output}`);
  }
  if (help !== undefined) assert.ok(source.stdout.includes(help), label);
  let firstCollateral: unknown;
  let hasCollateral = false;
  let firstUnconfirmedCollateral: UnconfirmedTerminationError | undefined;
  for (let index = 0; index < otherSettled.length; index += 1) {
    const [name] = candidates[index + 1];
    const entry = otherSettled[index];
    if (entry.status === "rejected") {
      if (!isCollateralStopError(entry.reason)) throw entry.reason;
      if (!hasCollateral) {
        firstCollateral = entry.reason;
        hasCollateral = true;
      }
      if (
        firstUnconfirmedCollateral === undefined &&
        entry.reason instanceof UnconfirmedTerminationError
      ) {
        firstUnconfirmedCollateral = entry.reason;
      }
      continue;
    }
    const result = entry.value;
    for (const stream of ["stdout", "stderr"] as const) {
      if (!source[stream].equals(result[stream])) {
        throw new Error(`${name} ${args.join(" ")}: ${stream} differs from source`);
      }
    }
  }
  if (firstUnconfirmedCollateral !== undefined) throw firstUnconfirmedCollateral;
  if (hasCollateral) throw firstCollateral;
}

export async function runPool<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
  controller?: VerifierController,
): Promise<void> {
  const errors: Array<unknown> = Array.from({ length: items.length });
  const hasError: Array<boolean> = Array.from({ length: items.length }, () => false);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLELISM, items.length) }, async () => {
      while (next < items.length) {
        if (controller?.aborted) break;
        const index = next++;
        try {
          await work(items[index]);
        } catch (error) {
          errors[index] = error;
          hasError[index] = true;
        }
      }
    }),
  );
  controller?.throwIfInterrupted();
  let firstGenuineError: unknown;
  let hasGenuineError = false;
  let firstUnconfirmedError: UnconfirmedTerminationError | undefined;
  let firstAnyError: unknown;
  let hasAnyError = false;
  for (let index = 0; index < items.length; index += 1) {
    if (!hasError[index]) continue;
    const error = errors[index];
    if (!hasAnyError) {
      firstAnyError = error;
      hasAnyError = true;
    }
    if (firstUnconfirmedError === undefined && error instanceof UnconfirmedTerminationError) {
      firstUnconfirmedError = error;
    }
    if (!hasGenuineError && !isCollateralStopError(error)) {
      firstGenuineError = error;
      hasGenuineError = true;
    }
  }
  const hasUnconfirmed =
    firstUnconfirmedError !== undefined || (controller !== undefined && !controller.confirmed);
  if (hasGenuineError) {
    if (!hasUnconfirmed) throw firstGenuineError;
    const detail =
      controller !== undefined && controller.unconfirmed.length > 0
        ? `child termination unconfirmed (${controller.unconfirmed.join("; ")})`
        : firstUnconfirmedError !== undefined
          ? firstUnconfirmedError.message
          : "child termination unconfirmed";
    const baseMessage = formatErrorMessage(firstGenuineError);
    const message = baseMessage.includes(detail) ? baseMessage : `${baseMessage}; ${detail}`;
    throw new UnconfirmedTerminationError(message, firstGenuineError);
  }
  if (firstUnconfirmedError !== undefined) throw firstUnconfirmedError;
  if (hasAnyError) throw firstAnyError;
  controller?.throwIfAborted();
}

const CHECKOUTS = [
  ["changed", "sync", 0],
  ["changed", "sync", 37],
  ["changed", "--no-sync", 0],
  ["changed", "plugin-only", 0],
  ["changed", "stale-lock", 1],
  ["current", "--no-sync", 0],
  ["current", "plugin-only", 0],
  ["changed", "missing-bun", 1],
  ["current", "missing-bun", 1],
  ["changed", "missing-bun", 1, "symlink"],
  ["current", "missing-bun", 1, "symlink"],
  ["changed", "missing-bun", 1, "hardlink"],
  ["current", "missing-bun", 1, "hardlink"],
  ["current", "entry-alias", 1],
  ["changed", "pulled-alias", 1],
  ["source-only", "pulled-alias", 1],
  ["changed", "unlaunchable-bun", 1],
] as const;

const GIT = `#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  if [ -e "$EVENTS" ]; then echo recursive >> "$EVENTS"; exit 1; fi
  echo update >> "$EVENTS"
  exit 0
fi
[ "$1" = -C ] && [ "$2" = "$DOCKS_KIT_HOME" ] || exit 1
shift 2
cd "$DOCKS_KIT_HOME"
before=1111111111111111111111111111111111111111
after=2222222222222222222222222222222222222222
case "$# $*" in
  "6 --no-optional-locks status --porcelain=v2 --branch --untracked-files=normal --ignore-submodules=none")
    if [ -f .git/next.ts ]; then oid="$before"; else oid="$after"; fi
    printf '# branch.oid %s\\n# branch.head main\\n# branch.upstream origin/main\\n# branch.ab +0 -0\\n' "$oid" ;;
  "4 config --get -- branch.main.remote") echo origin ;;
  "4 config --get-all -- branch.main.merge") echo refs/heads/main ;;
  "4 fetch -- origin +refs/heads/main:refs/docks-kit/update-"*) echo pull >> "$EVENTS" ;;
  "3 rev-parse --verify refs/docks-kit/update-"*"^{commit}") echo "$after" ;;
  "3 update-ref -d refs/docks-kit/update-"*) ;;
  "3 symbolic-ref --quiet HEAD") echo refs/heads/main ;;
  "4 rev-list --left-right --count $before...$after") printf '0\\t1\\n' ;;
  "7 diff --name-only $before $after -- bun.lock package.json")
    if [ ! -f .git/source-only ]; then echo package.json; fi ;;
  "3 merge --ff-only $after")
    if [ -f .git/next.json ]; then /bin/mv .git/next.json package.json; fi
    if [ -f .git/next.ts ]; then /bin/mv .git/next.ts cli/src/main.ts; fi ;;
  "2 rev-parse HEAD")
    if [ -f .git/next.ts ]; then echo "$before"; else echo "$after"; fi ;;
  *) echo unexpected-git >> "$EVENTS"; exit 1 ;;
esac
`;

const EXTERNAL_BUN = `#!/bin/sh
set -eu
if [ "$#" -eq 2 ] && [ "$1" = install ] && [ "$2" = --frozen-lockfile ] && [ "$(pwd)" = "$DOCKS_KIT_HOME" ]; then
  echo frozen >> "$EVENTS"
elif [ "$#" -eq 2 ] && [ "$1" = "$DOCKS_KIT_HOME/cli/src/main.ts" ] && [ "$2" = sync ]; then
  echo source >> "$EVENTS"
else
  echo unexpected-bun >> "$EVENTS"
  exit 1
fi
exec "$PARITY_RUNTIME" "$@"
`;

const UNLAUNCHABLE_BUN = '#!/no-docks-kit-interpreter\necho unexpected-bun >> "$EVENTS"\nexit 1\n';

function syncEntry(phase: string, status: number): string {
  return `import { appendFileSync } from "node:fs";
appendFileSync(process.env.EVENTS, JSON.stringify(["${phase}", process.cwd(), ...process.argv.slice(1)]) + "\\n");
process.exit(${status});
`;
}

function writeExecutableEntry(entry: string): void {
  writeFileSync(entry, `#!${process.execPath}\n${syncEntry("current", 37)}`, { mode: 0o755 });
}

function recordFullSync(home: string): void {
  const configRoot = join(home, ".omp");
  const agentDir = join(configRoot, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, ".docks-kit-full-sync.json"),
    JSON.stringify({ version: 1, agentDir, configRoot, dataRoot: configRoot }),
  );
}

function assertBunRecovery(stdout: Buffer, stderr: Buffer, label: string): void {
  assert.match(stderr.toString(), /Bun.*PATH|PATH.*Bun/, label);
  assert.doesNotMatch(stdout.toString(), /unknown command/i, label);
  assert.doesNotMatch(stderr.toString(), /unknown command/i, label);
}

async function checkCheckout(
  root: string,
  [name, command, prefix]: Candidate,
  [head, mode, status, alias]: (typeof CHECKOUTS)[number],
  controller?: VerifierController,
): Promise<void> {
  const label = `${name}-${head}-${mode}-${status}${alias ? `-${alias}` : ""}`;
  const dir = mkdtempSync(join(root, `${label}-`));
  const cwd = join(dir, "unrelated");
  const home = join(dir, "home");
  const kit = join(dir, "kit checkout");
  const bin = join(dir, "bin");
  const entry = join(kit, "cli/src/main.ts");
  const events = join(dir, "events");
  const env = {
    HOME: home,
    DOCKS_KIT_HOME: kit,
    PATH: bin,
    TMPDIR: dir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    EVENTS: events,
  };
  for (const folder of [cwd, home, bin, join(kit, ".git"), join(kit, "cli/src")]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(join(bin, "git"), GIT, { mode: 0o755 });
  symlinkSync("/bin/sh", join(bin, "sh"));
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho unexpected-npm >> "$EVENTS"\nexit 1\n', {
    mode: 0o755,
  });
  if (mode !== "plugin-only") recordFullSync(home);

  const manifest = { name: "docks-kit", version: "1.0.0" };
  if (mode === "entry-alias") {
    writeExecutableEntry(entry);
    linkSync(entry, join(bin, "bun"));
  } else {
    writeFileSync(entry, syncEntry("before", 19));
  }
  const expected = ["update", "pull"];
  const bun = join(bin, "bun");
  const external = name === "native" && head === "changed" && mode !== "missing-bun";
  if (mode === "pulled-alias") {
    writeFileSync(bun, '#!/bin/sh\necho unexpected-bun >> "$EVENTS"\nexit 1\n', { mode: 0o755 });
    symlinkSync(bun, join(kit, ".git/next.ts"));
    if (head === "source-only") writeFileSync(join(kit, ".git/source-only"), "");
  } else if (mode === "unlaunchable-bun") {
    writeFileSync(bun, UNLAUNCHABLE_BUN, { mode: 0o755 });
  } else if (external) {
    writeFileSync(bun, EXTERNAL_BUN, { mode: 0o755 });
    expected.push("frozen");
  }
  if (head === "changed") {
    const dependencies: Record<string, string> = {};
    const dependency = (pkg: string) => {
      mkdirSync(join(kit, pkg));
      writeFileSync(join(kit, pkg, "package.json"), JSON.stringify({ ...manifest, name: pkg }));
      dependencies[pkg] = `file:./${pkg}`;
    };
    dependency("local");
    writeFileSync(join(kit, "package.json"), JSON.stringify({ ...manifest, dependencies }));
    await runAsync(
      process.execPath,
      ["install", "--lockfile-only", "--ignore-scripts"],
      0,
      {
        cwd: kit,
        env,
      },
      15_000,
      DEFAULT_MAX_BUFFER,
      controller,
    );
    if (mode === "stale-lock") dependency("extra");
    writeFileSync(
      join(kit, ".git/next.json"),
      JSON.stringify({
        ...manifest,
        version: "1.0.1",
        dependencies,
        scripts: { postinstall: 'echo install >> "$EVENTS"' },
      }),
    );
    if (mode !== "pulled-alias")
      writeFileSync(join(kit, ".git/next.ts"), syncEntry("after", status));
    if (status !== 1) expected.push("install");
  } else {
    writeFileSync(join(kit, "package.json"), JSON.stringify(manifest));
  }
  if (mode === "sync") {
    if (external) expected.push("source");
    expected.push(JSON.stringify(["after", cwd, entry, "sync"]));
  }

  if (alias === "symlink") symlinkSync(command, join(bin, "bun"));
  if (alias === "hardlink") linkSync(command, join(bin, "bun"));
  const args = [...prefix, "update"];
  if (mode === "--no-sync") args.push(mode);
  const { stdout, stderr } = await runAsync(
    command,
    args,
    status,
    {
      cwd,
      env: external ? { ...env, PARITY_RUNTIME: process.execPath } : env,
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  assert.equal(readFileSync(events, "utf8"), `${expected.join("\n")}\n`, label);
  if (mode === "unlaunchable-bun") {
    assert.match(stderr.toString(), /ENOENT|no such file/i, label);
    assert.ok(stderr.includes("bun install --frozen-lockfile"), label);
    assert.ok(stderr.includes(kit), label);
  }
  if (mode === "missing-bun" || mode === "entry-alias" || mode === "pulled-alias") {
    assertBunRecovery(stdout, stderr, label);
    if (mode === "pulled-alias") assert.ok(stderr.includes(entry), label);
    if (head === "changed") {
      if (mode === "missing-bun") {
        assert.ok(stderr.includes("update aborted before merge:"), label);
        assert.ok(stderr.includes("'docks-kit update'"), label);
      } else {
        assert.ok(stderr.includes("bun install --frozen-lockfile"), label);
        assert.ok(stderr.includes(kit), label);
      }
    } else {
      assert.ok(stderr.includes("'docks-kit sync'"), label);
    }
  }
  if (mode === "stale-lock")
    assert.ok(stderr.includes("bun install --frozen-lockfile' failed"), label);
  if (mode === "--no-sync") assert.ok(stdout.includes("Run: docks-kit sync"), label);
  if (mode === "plugin-only") assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
}

const PACKAGE_UPDATES = [
  ["npm", "sync", 0],
  ["npm", "sync", 37],
  ["npm", "--no-sync", 0],
  ["npm", "plugin-only", 0],
  ["npm", "directory-entry", 1],
  ["bun", "sync", 0],
  ["bun", "sync", 37],
  ["bun", "--no-sync", 0],
  ["npm", "retargeted-bun", 1],
  ["npm", "renamed-bun", 1],
  ["npm", "rewritten-bun", 1],
  ["npm", "unlaunchable-bun", 1],
  ["npm", "retained-entry", 1],
  ["npm", "previous-entry", 1],
  ["npm", "changed-bin", 1],
  ["npm", "selected-entry", 1],
  ["npm", "removed-home", 37],
] as const;

const CURRENT_PACKAGES = [
  ["npm", "direct", "sync", 1],
  ["npm", "symlink", "sync", 1],
  ["npm", "hardlink", "sync", 1],
  ["npm", "external", "sync", 37],
  ["npm", "symlink", "--no-sync", 0],
  ["npm", "hardlink", "plugin-only", 0],
  ["bun", "direct", "sync", 1],
  ["bun", "symlink", "sync", 1],
  ["bun", "hardlink", "sync", 1],
  ["bun", "symlink", "--no-sync", 1],
  ["bun", "image", "sync", 1],
  ["bun", "retargeted-entry", "sync", 1],
  ["bun", "relative", "sync", 1],
  ["bun", "unlaunchable", "sync", 1],
  ["bun", "unlaunchable", "--no-sync", 1],
  ["bun", "manager-exit", "sync", 1],
  ["bun", "external", "sync", 37],
] as const;

const GLOBAL_MANAGER = `#!/bin/sh
set -eu
manager=\${0##*/}
case "$manager $# $*" in
  "npm 4 install -g --prefer-online docks-kit@latest"|"bun 4 add -g --no-cache docks-kit@latest")
    echo "$manager update" >> "$EVENTS"
    if [ "$DOCKS_KIT_HOME" = "$PARITY_GLOBAL/node_modules/docks-kit" ]; then
      if [ -f "$DOCKS_KIT_HOME/next.json" ]; then
        /bin/mv "$DOCKS_KIT_HOME/next.json" "$DOCKS_KIT_HOME/package.json"
        echo retargeted-entry >> "$EVENTS"
      fi
      exit 0
    fi
    if [ -f "$DOCKS_KIT_HOME/remove-home" ]; then
      /bin/mv "$DOCKS_KIT_HOME" "$DOCKS_KIT_HOME.old"
      exit 0
    fi
    /bin/mv "$DOCKS_KIT_HOME/docks-kit" "$DOCKS_KIT_HOME/previous"
    if [ -f "$DOCKS_KIT_HOME/next.json" ]; then
      /bin/mv "$DOCKS_KIT_HOME/next.json" "$DOCKS_KIT_HOME/package.json"
      echo changed-bin >> "$EVENTS"
    fi
    if [ -f "$DOCKS_KIT_HOME/replacement" ]; then
      /bin/mv "$DOCKS_KIT_HOME/replacement" "$DOCKS_KIT_HOME/docks-kit"
      echo replaced >> "$EVENTS"
    elif [ -f "$DOCKS_KIT_HOME/renamed-bun" ]; then
      /bin/mv "$DOCKS_KIT_HOME/renamed-bun" "$PARITY_BUN"
      echo renamed-bun >> "$EVENTS"
    elif [ -f "$DOCKS_KIT_HOME/rewritten-bun" ]; then
      /bin/cat "$DOCKS_KIT_HOME/rewritten-bun" > "$PARITY_BUN"
      echo rewritten-bun >> "$EVENTS"
    fi ;;
  "npm 2 root -g")
    echo "npm root" >> "$EVENTS"
    printf '%s/node_modules\\n' "$PARITY_GLOBAL" ;;
  "bun 3 pm -g ls")
    echo "bun root" >> "$EVENTS"
    printf '%s node_modules (1)\\n' "$PARITY_GLOBAL" ;;
  "bun 2 $PARITY_ENTRY sync")
    echo runtime >> "$EVENTS"
    exec "$PARITY_RUNTIME" "$@" ;;
  *) echo "unexpected $manager $*" >> "$EVENTS"; exit 1 ;;
esac
`;

function packageFixture(root: string, manager: "npm" | "bun", label: string) {
  const dir = mkdtempSync(join(root, `${label}-`));
  const cwd = join(dir, "unrelated");
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const bun = join(bin, "bun");
  const globalDir = join(dir, manager === "bun" ? ".bun" : "npm");
  const kit = join(globalDir, "node_modules/docks-kit");
  const events = join(dir, "events");
  for (const folder of [cwd, home, bin, kit]) mkdirSync(folder, { recursive: true });
  symlinkSync("/bin/sh", join(bin, "sh"));
  writeFileSync(join(bin, "npm"), GLOBAL_MANAGER, { mode: 0o755 });
  const env = {
    HOME: home,
    DOCKS_KIT_HOME: kit,
    PATH: bin,
    TMPDIR: dir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    EVENTS: events,
    PARITY_GLOBAL: globalDir,
  };
  return { dir, cwd, kit, bin, bun, events, env };
}

async function checkCurrentPackage(
  root: string,
  native: string,
  [manager, target, mode, status]: (typeof CURRENT_PACKAGES)[number],
  controller?: VerifierController,
): Promise<void> {
  const label = `native-${manager}-current-${target}-${mode}`;
  const { dir, cwd, kit, bin, bun, events, env } = packageFixture(root, manager, label);
  if (mode !== "plugin-only") recordFullSync(env.HOME);
  const file = target === "direct" ? "bun" : "current entry.js";
  const entry = join(kit, file);
  const manifest = (path: string) =>
    JSON.stringify({ name: "docks-kit", version: "1.0.0", bin: { "docks-kit": path } });
  writeFileSync(join(kit, "package.json"), manifest(file));
  writeExecutableEntry(entry);
  writeFileSync(events, "");
  const expected: string[] = [];
  if (target === "direct") env.PATH = `${kit}:${bin}`;
  if (target === "symlink") symlinkSync(entry, bun);
  if (target === "hardlink") linkSync(entry, bun);
  if (target === "image") linkSync(native, bun);
  if (target === "relative") {
    writeFileSync(bun, '#!/bin/sh\necho unexpected-bun >> "$EVENTS"\nexit 1\n', { mode: 0o755 });
    env.PATH = "../bin";
  }
  if (target === "unlaunchable") {
    writeFileSync(bun, "#!/no-docks-kit-interpreter\nexit 1\n", { mode: 0o755 });
  }
  if (target === "manager-exit") {
    writeFileSync(bun, '#!/bin/sh\necho manager >> "$EVENTS"\nexit 41\n', { mode: 0o755 });
    expected.push("manager");
  }
  if (target === "external" || target === "retargeted-entry") {
    const runtime = join(dir, "bun");
    writeFileSync(runtime, GLOBAL_MANAGER, { mode: 0o755 });
    symlinkSync(runtime, bun);
    if (target === "retargeted-entry") {
      symlinkSync(runtime, join(kit, "manager"));
      writeFileSync(join(kit, "next.json"), manifest("manager"));
      expected.push("bun update", "retargeted-entry");
    }
  }
  if (manager === "npm" || target === "external") {
    expected.push(`${manager} update`, `${manager} root`);
  }
  if (target === "external") {
    expected.push("runtime", JSON.stringify(["current", cwd, entry, "sync"]));
  }

  const args = mode === "--no-sync" ? ["update", mode] : ["update"];
  const { stdout, stderr } = await runAsync(
    native,
    args,
    status,
    {
      cwd,
      env: {
        ...env,
        PARITY_ENTRY: entry,
        PARITY_RUNTIME: target === "external" ? process.execPath : undefined,
      },
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  assert.equal(
    readFileSync(events, "utf8"),
    expected.length ? `${expected.join("\n")}\n` : "",
    label,
  );
  if (target === "manager-exit") {
    assert.ok(
      stderr.includes("global package update failed (bun add -g --no-cache docks-kit@latest)"),
      label,
    );
    assert.ok(!stderr.includes("PATH"), label);
  } else if (status === 1) {
    assertBunRecovery(stdout, stderr, label);
    const retry = mode === "--no-sync" ? "'docks-kit update --no-sync'" : "'docks-kit update'";
    assert.ok(stderr.includes(manager === "npm" ? "'docks-kit sync'" : retry), label);
    if (target === "relative") assert.ok(stderr.includes("absolute"), label);
    if (target === "unlaunchable") {
      assert.ok(stderr.includes(bun), label);
      assert.match(stderr.toString(), /ENOENT|no such file/i, label);
    }
  }
  if (manager === "npm") assert.ok(stdout.includes("Already at the latest version"), label);
  if (mode === "--no-sync" && status === 0)
    assert.ok(stdout.includes("Run: docks-kit sync"), label);
  if (mode === "plugin-only") assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
}

async function checkPackageUpdate(
  root: string,
  native: string,
  [manager, mode, status]: (typeof PACKAGE_UPDATES)[number],
  controller?: VerifierController,
): Promise<void> {
  const label = `native-${manager}-${mode}-${status}`;
  const { dir, cwd, kit, bin, bun, events, env } = packageFixture(root, manager, label);
  if (mode !== "plugin-only") recordFullSync(env.HOME);
  const command = join(kit, "docks-kit");
  const globalDir = join(dir, "selected global");
  const updated = join(globalDir, "node_modules/docks-kit");
  const file = "fresh entry.js";
  const entry = join(updated, file);
  mkdirSync(updated, { recursive: true });
  linkSync(native, command);
  const oldManifest = (script: string) =>
    JSON.stringify({ name: "docks-kit", version: "1.0.0", bin: script });
  const original = "original entry.js";
  const retained = mode === "retained-entry" || mode === "previous-entry";
  writeFileSync(join(kit, "package.json"), oldManifest(retained ? original : "docks-kit"));
  writeFileSync(
    join(updated, "package.json"),
    JSON.stringify({ name: "docks-kit", version: "1.0.1", bin: { "docks-kit": file } }),
  );
  if (mode === "removed-home" || mode === "unlaunchable-bun")
    writeFileSync(join(kit, "remove-home"), "");
  const expected = [`${manager} update`];
  if (mode === "directory-entry") {
    mkdirSync(entry);
  } else if (mode === "selected-entry") {
    writeExecutableEntry(entry);
    symlinkSync(entry, bun);
  } else {
    writeFileSync(
      entry,
      `if (process.env.DOCKS_KIT_HOME !== import.meta.dirname) throw new Error("stale kit home");\n${syncEntry("after", status)}`,
    );
  }
  if (retained || mode === "changed-bin") {
    const previous = join(kit, original);
    writeExecutableEntry(previous);
    symlinkSync(previous, bun);
    if (mode !== "retained-entry") {
      writeFileSync(
        join(kit, "next.json"),
        oldManifest(mode === "previous-entry" ? "previous" : original),
      );
      expected.push("changed-bin");
    }
  } else if (mode === "retargeted-bun") {
    symlinkSync(command, bun);
    writeFileSync(join(kit, "replacement"), '#!/bin/sh\necho replacement >> "$EVENTS"\nexit 1\n', {
      mode: 0o755,
    });
    expected.push("replaced");
  } else if (mode === "renamed-bun" || mode === "rewritten-bun") {
    const shim = (phase: "original" | "replaced") =>
      `#!/bin/sh\necho ${phase} >> "$EVENTS"\nexit 1\n`;
    writeFileSync(bun, shim("original"), { mode: 0o755 });
    writeFileSync(join(kit, mode), shim("replaced"), { mode: 0o755 });
    if (mode === "rewritten-bun") {
      const old = new Date("2000-01-01T00:00:00Z");
      utimesSync(bun, old, old);
    }
    expected.push(mode);
  } else if (mode === "unlaunchable-bun") {
    writeFileSync(bun, UNLAUNCHABLE_BUN, { mode: 0o755 });
  } else if (mode !== "selected-entry") {
    linkSync(join(bin, "npm"), bun);
  }
  expected.push(`${manager} root`);
  const beforeRewrite = mode === "rewritten-bun" ? statSync(bun) : undefined;

  const args = mode === "--no-sync" ? ["update", mode] : ["update"];
  const { stdout, stderr } = await runAsync(
    command,
    args,
    status,
    {
      cwd,
      env: {
        ...env,
        PARITY_GLOBAL: globalDir,
        PARITY_ENTRY: entry,
        PARITY_BUN: bun,
        PARITY_RUNTIME: mode === "sync" || mode === "removed-home" ? process.execPath : undefined,
      },
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  if (mode === "sync" || mode === "removed-home") {
    expected.push("runtime", JSON.stringify(["after", cwd, entry, "sync"]));
  } else {
    assert.ok(stdout.includes("Installed 1.0.1 in the selected global package root."), label);
    if (mode === "--no-sync") assert.ok(stdout.includes("Run: docks-kit sync"), label);
    if (mode === "plugin-only")
      assert.ok(stdout.includes("omp plugin upgrade docks-kit-omp"), label);
    const advice = status === 1 ? stderr : stdout;
    assert.ok(advice.includes("DOCKS_KIT_HOME"), label);
    assert.ok(advice.includes(updated), label);
    assert.match(advice.toString(), /this package's docks-kit launcher first on PATH/, label);
    assert.ok(advice.includes("docks-kit sync"), label);
  }
  assert.equal(readFileSync(events, "utf8"), `${expected.join("\n")}\n`, label);
  if (beforeRewrite) {
    const after = statSync(bun);
    assert.equal(after.ino, beforeRewrite.ino, label);
    assert.equal(after.size, beforeRewrite.size, label);
    assert.notEqual(after.mtimeMs, beforeRewrite.mtimeMs, label);
  }
  if (status !== 1) return;
  const message = stderr.toString();
  if (mode === "directory-entry") {
    assert.ok(message.includes(entry), label);
    assert.ok(message.includes("Restore the file"), label);
    return;
  }
  assert.match(message, /\bBun\b/, label);
  if (mode === "unlaunchable-bun") {
    assert.ok(message.includes(bun), label);
    return;
  }
  assert.match(message, /\bPATH\b/, label);
  if (mode === "selected-entry") {
    assert.ok(message.includes(entry), label);
  } else if (retained || mode === "changed-bin") {
    assert.ok(message.includes(join(kit, original)), label);
  } else if (mode === "retargeted-bun") {
    assert.ok(message.includes("docks-kit"), label);
    assert.doesNotMatch(message, /Bun not found/, label);
  } else {
    assert.match(message, /\bchanged\b/, label);
  }
}

async function compare(root: string, controller: VerifierController): Promise<void> {
  const cwd = join(root, "unrelated");
  const home = join(root, "home");
  const kit = join(root, "kit");
  const native = join(root, "docks-kit");
  const bun = process.execPath;
  for (const dir of [cwd, home, kit]) mkdirSync(dir);
  copyFileSync(join(REPO, "package.json"), join(kit, "package.json"));
  symlinkSync(bun, join(root, "bun"));
  const env = { HOME: home, DOCKS_KIT_HOME: kit, PATH: `${root}:/usr/bin:/bin`, TMPDIR: root };
  const context = { cwd, env };

  for (const args of [
    [...RUN_FLAGS, join(REPO, "cli/scripts/build-bundle.ts")],
    ["compile", "--no-script", BUNDLE, "--outfile", native],
  ]) {
    controller.throwIfAborted();
    const { stderr } = await runAsync(
      bun,
      args,
      0,
      context,
      180_000,
      DEFAULT_MAX_BUFFER,
      controller,
    );
    if (stderr.length > 0) process.stderr.write(stderr);
  }

  controller.throwIfAborted();
  const installed = join(kit, packageBin["docks-kit"]);
  mkdirSync(join(kit, "cli/dist"), { recursive: true, mode: 0o700 });
  copyFileSync(join(REPO, packageBin["docks-kit"]), installed);
  copyFileSync(BUNDLE, join(kit, "cli/dist/docks-kit.js"));
  const traced = await runAsync(
    bun,
    [...RUN_FLAGS, installed, "--version"],
    0,
    {
      cwd,
      env: { ...env, DOCKS_KIT_NATIVE: "trace" },
    },
    15_000,
    DEFAULT_MAX_BUFFER,
    controller,
  );
  assert.equal(traced.stderr.toString(), "docks-kit: compiled\n");
  const candidates: readonly [Candidate, ...Candidate[]] = [
    ["source", bun, [...RUN_FLAGS, SOURCE]],
    ["bundle", bun, [...RUN_FLAGS, BUNDLE]],
    ["native", native, []],
    ["installed", bun, [...RUN_FLAGS, installed]],
  ];
  await runPool(
    CASES,
    (parityCase) =>
      compareCase(parityCase, candidates, ([, command, prefix], args, status) =>
        runAsync(
          command,
          [...prefix, ...args],
          status,
          context,
          15_000,
          DEFAULT_MAX_BUFFER,
          controller,
        ),
      ),
    controller,
  );
  const checkoutTasks: Array<readonly [Candidate, (typeof CHECKOUTS)[number]]> = [];
  for (const candidate of candidates) {
    for (const scenario of CHECKOUTS) {
      if (
        candidate[0] !== "native" &&
        (scenario[1] === "missing-bun" ||
          scenario[1] === "entry-alias" ||
          scenario[1] === "pulled-alias" ||
          scenario[1] === "unlaunchable-bun")
      ) {
        continue;
      }
      checkoutTasks.push([candidate, scenario]);
    }
  }
  await runPool(
    checkoutTasks,
    ([candidate, scenario]) => checkCheckout(root, candidate, scenario, controller),
    controller,
  );
  await runPool(
    PACKAGE_UPDATES,
    (scenario) => checkPackageUpdate(root, native, scenario, controller),
    controller,
  );
  await runPool(
    CURRENT_PACKAGES,
    (scenario) => checkCurrentPackage(root, native, scenario, controller),
    controller,
  );
}

export async function runParityMain(
  work: (root: string, controller: VerifierController) => Promise<void> = compare,
  options: {
    readonly tmpRoot?: string;
    readonly controller?: VerifierController;
    readonly removeFixture?: (path: string) => void;
  } = {},
): Promise<number> {
  const controller = options.controller ?? new VerifierController();
  const removeFixture =
    options.removeFixture ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));
  let removeSignals: (() => void) | undefined;
  let root: string | undefined;
  let failed: unknown;
  let hasFailed = false;
  let cleanupError: unknown;
  let hasCleanupError = false;
  let shutdownResult: ShutdownResult = {
    outcome: "completed",
    confirmed: true,
    terminated: false,
    stoppedCount: 0,
    unconfirmed: [],
  };
  try {
    removeSignals = controller.installSignalHandlers();
    const tmp = realpathSync(options.tmpRoot ?? tmpdir());
    if (tmp.includes(":")) {
      throw new Error('Set TMPDIR to a folder without the PATH delimiter ":"');
    }
    if (tmp.endsWith("/.bun") || tmp.includes("/.bun/")) {
      throw new Error("Set TMPDIR outside .bun so the updater recognizes the npm fixtures");
    }
    if (tmp === REPO || tmp.startsWith(`${REPO}/`)) {
      throw new Error("Set TMPDIR to a folder outside the checkout");
    }
    root = mkdtempSync(join(tmp, "docks-kit-bun-parity-"));
    try {
      await work(root, controller);
    } catch (error) {
      if (controller.exitCode === undefined) {
        failed = error;
        hasFailed = true;
      }
    } finally {
      shutdownResult = await controller.shutdown();
      if (shutdownResult.confirmed) {
        try {
          removeFixture(root);
        } catch (error) {
          cleanupError = error;
          hasCleanupError = true;
          console.error(
            `bun-parity: failed to remove temporary fixture directory ${root}: ${formatErrorMessage(error)}`,
          );
        }
      } else {
        console.error(
          `bun-parity: retaining temporary fixture directory ${root} because child termination could not be confirmed (${shutdownResult.unconfirmed.join("; ")})`,
        );
      }
    }
  } finally {
    removeSignals?.();
  }
  if (controller.exitCode !== undefined) {
    return controller.exitCode;
  }
  if (!shutdownResult.confirmed) {
    const detail = `child termination unconfirmed (${shutdownResult.unconfirmed.join("; ")}); retained fixture directory ${root ?? "<none>"}`;
    if (hasFailed) {
      const rootCause =
        failed instanceof UnconfirmedTerminationError && failed.cause !== undefined
          ? failed.cause
          : failed;
      const base = formatErrorMessage(rootCause);
      const message = base.includes(detail) ? base : `${base}; ${detail}`;
      throw new UnconfirmedTerminationError(message, rootCause);
    }
    throw new UnconfirmedTerminationError(detail);
  }
  if (hasFailed) throw failed;
  if (controller.aborted) {
    throw controller.reason ?? new Error("bun-parity aborted");
  }
  if (hasCleanupError) throw cleanupError;
  return 0;
}

if (import.meta.main) {
  if (process.argv.length > 2) {
    const usage = "Usage (macOS or Linux): bun .agents/skills/verify/scripts/bun-parity.ts";
    if (process.argv.length === 3 && process.argv[2] === "--help") {
      console.log(usage);
      process.exit(0);
    }
    console.error(usage);
    process.exit(2);
  }

  const code = await runParityMain();
  if (code !== 0) process.exit(code);
  console.log(
    `bun-parity: source, bundle, native and installed match (${CASES.length} cases + checkout updates). Native package updates: ${PACKAGE_UPDATES.length + CURRENT_PACKAGES.length} passed.`,
  );
}
