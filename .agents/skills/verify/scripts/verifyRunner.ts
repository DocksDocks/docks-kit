import { type ChildProcess, spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

export const DEFAULT_MAX_BUFFER = 1024 * 1024;
const DEFAULT_TERM_GRACE_MS = 200;
const DEFAULT_KILL_CONFIRM_MS = 1_000;
export const DEFAULT_CLOSE_CONFIRM_MS = 100;
const DEFAULT_STOP_OVERHEAD_MS = 200;
const DEFAULT_SETTLE_TIMEOUT_MS = 200;
const POLL_INTERVAL_MS = 15;

type VerifierSignal = "SIGINT" | "SIGTERM";

interface ProcessSignalOps {
  readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly killChild?: (child: ChildProcess, signal: NodeJS.Signals) => boolean;
  readonly isGroupAlive?: (pid: number) => boolean;
  readonly platform?: NodeJS.Platform;
  readonly onSpawn?: (child: ChildProcess) => void;
}

interface ActiveChildHandle {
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

type ProcessGroupProbeResult =
  | { readonly status: "gone" }
  | { readonly status: "alive" }
  | { readonly status: "unavailable"; readonly error: unknown };

interface RunAsyncCloseEvent {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

type RunAsyncCloseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: Error };

interface RunAsyncOptions<T> {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBuffer?: number;
  readonly controller?: VerifierController;
  readonly label?: string;
  readonly formatTimeoutError?: (call: string, timeoutMs: number) => Error;
  readonly wrapError?: (error: Error, call: string) => Error;
  readonly onClose: (event: RunAsyncCloseEvent, call: string) => RunAsyncCloseResult<T>;
}

export function formatErrorMessage(error: unknown): string {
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

export class InternalStopError extends Error {
  readonly code?: string;
  constructor(reason: unknown) {
    super(formatErrorMessage(reason), reason === undefined ? undefined : { cause: reason });
    if (reason instanceof Error && "code" in reason && typeof reason.code === "string") {
      this.code = reason.code;
    }
  }
}

export function isCollateralStopError(error: unknown): boolean {
  if (error instanceof InternalStopError || error instanceof VerifierStopped) return true;
  if (error instanceof UnconfirmedTerminationError) {
    return error.cause instanceof InternalStopError || error.cause instanceof VerifierStopped;
  }
  return false;
}

export async function raceWithDeadline<T>(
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
  let wake: (() => void) | undefined;
  if (waitEvent !== undefined) {
    const onEvent = (): void => {
      eventPending = false;
      const current = wake;
      wake = undefined;
      current?.();
    };
    void waitEvent.then(onEvent, onEvent);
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
          if (wake === onDone) wake = undefined;
          done();
        };
        timer = setTimeout(onDone, step);
        if (eventPending) {
          wake = onDone;
        }
      });
    } finally {
      wake = undefined;
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export function runAsync<T>(options: RunAsyncOptions<T>): Promise<T> {
  const {
    command,
    args,
    cwd,
    env,
    timeoutMs,
    maxBuffer = DEFAULT_MAX_BUFFER,
    controller,
    onClose,
  } = options;
  if (controller?.aborted) {
    if (controller.interrupted) {
      return Promise.reject(controller.reason ?? new VerifierStopped("SIGTERM", 143));
    }
    return Promise.reject(new InternalStopError(controller.reason ?? "verifier aborted"));
  }
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const child = spawn(command, [...args], {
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
  const call = options.label ?? `${command} ${args.join(" ")}`;
  const formatTimeoutError =
    options.formatTimeoutError ??
    ((label: string, ms: number) => new Error(`${label}: timed out after ${ms} ms`));
  const wrapError = options.wrapError ?? ((error: Error) => error);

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
    void triggerStop(formatTimeoutError(call, timeoutMs), true);
  }, timeoutMs);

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
    void triggerStop(wrapError(overflow, call), true);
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
      finishReject(wrapError(error, call));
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
    void triggerStop(wrapError(error, call));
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
    const closedResult = onClose({ status, signal, stdout, stderr }, call);
    const normalError = closedResult.ok ? undefined : closedResult.error;
    const finishNormal = (): void => {
      if (settled) return;
      settled = true;
      unregister?.();
      settledGate.resolve();
      if (closedResult.ok) {
        resolve(closedResult.value);
      } else {
        reject(closedResult.error);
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
