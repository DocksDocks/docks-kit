import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { isObject, isObjectOrArray } from "effect/Predicate";

const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const SLSA_V1 = "https://slsa.dev/provenance/v1";
const CHILD_TIMEOUT_MS = 300_000;
const FETCH_TIMEOUT_MS = 60_000;
const VERIFY_CONCURRENCY = 6;
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const DEFAULT_TERM_GRACE_MS = 200;
const DEFAULT_KILL_CONFIRM_MS = 1_000;
const DEFAULT_CLOSE_CONFIRM_MS = 100;
const DEFAULT_STOP_OVERHEAD_MS = 200;
const DEFAULT_SETTLE_TIMEOUT_MS = 200;
const POLL_INTERVAL_MS = 15;

type VerifierSignal = "SIGINT" | "SIGTERM";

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

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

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

function isGenericAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || ("code" in error && error.code === "ABORT_ERR");
}

function isControllerAbortError(
  error: unknown,
  controller: VerifierController,
  signal: AbortSignal,
): boolean {
  if (controller.signal.aborted && error === controller.signal.reason) return true;
  if (controller.reason !== undefined && error === controller.reason) return true;
  if (error instanceof VerifierStopped || error instanceof InternalStopError) return true;
  if (
    controller.signal.aborted &&
    signal.aborted &&
    signal.reason === controller.signal.reason &&
    (error === signal.reason || isGenericAbortError(error))
  ) {
    return true;
  }
  return false;
}

function isTimeoutAbortError(
  error: unknown,
  timeoutSignal: AbortSignal,
  signal: AbortSignal,
): boolean {
  if (!timeoutSignal.aborted) return false;
  if (error === timeoutSignal.reason) return true;
  if (error instanceof Error && error.name === "TimeoutError") return true;
  if (
    signal.aborted &&
    signal.reason === timeoutSignal.reason &&
    (error === signal.reason || isGenericAbortError(error))
  ) {
    return true;
  }
  return false;
}

async function cancelBodyBounded(
  response: Response,
  budgetMs: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  const body = response.body;
  if (body === null || body === undefined) return;
  if (abortSignal?.aborted) {
    await raceWithDeadline(
      () => body.cancel().catch(() => {}),
      Math.min(Math.max(0, budgetMs), DEFAULT_CLOSE_CONFIRM_MS),
    );
    return;
  }
  if (abortSignal === undefined) {
    await raceWithDeadline(() => body.cancel().catch(() => {}), budgetMs);
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await raceWithDeadline(() => {
      const cancelling = Promise.resolve()
        .then(() => body.cancel())
        .catch(() => {});
      return new Promise<void>((done) => {
        onAbort = () => done();
        abortSignal.addEventListener("abort", onAbort, { once: true });
        void cancelling.finally(() => done());
      });
    }, budgetMs);
  } finally {
    if (onAbort !== undefined) {
      abortSignal.removeEventListener("abort", onAbort);
    }
  }
}

export async function fetchAttestationJson(
  url: string,
  timeoutMs: number,
  controller: VerifierController,
  fetchImpl: FetchLike = fetch,
): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }> {
  controller.throwIfInterrupted();
  if (controller.aborted) {
    throw new InternalStopError(controller.reason ?? "verifier aborted");
  }
  const deadline = performance.now() + Math.max(0, timeoutMs);
  const remainingMs = (): number => Math.max(0, deadline - performance.now());
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeoutSignal]);
  try {
    const response = await fetchImpl(url, { signal });
    if (!response.ok) {
      await cancelBodyBounded(
        response,
        controller.aborted ? Math.min(remainingMs(), controller.closeConfirmMs) : remainingMs(),
        controller.signal,
      );
      return { ok: false, status: response.status, body: undefined };
    }
    if (controller.aborted) {
      await cancelBodyBounded(response, Math.min(remainingMs(), controller.closeConfirmMs));
      controller.throwIfInterrupted();
      throw new InternalStopError(controller.reason ?? "verifier aborted");
    }
    return { ok: true, status: response.status, body: await response.json() };
  } catch (error) {
    if (controller.interrupted && isControllerAbortError(error, controller, signal)) {
      throw controller.reason ?? new VerifierStopped("SIGTERM", 143);
    }
    if (controller.aborted && isControllerAbortError(error, controller, signal)) {
      throw new InternalStopError(controller.reason ?? "verifier aborted");
    }
    if (isTimeoutAbortError(error, timeoutSignal, signal)) {
      throw new Error(`${url} did not answer within ${timeoutMs / 1000} s`, { cause: error });
    }
    throw error;
  }
}

interface LockEntry {
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
}

export function runAsync(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = CHILD_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  controller?: VerifierController,
): Promise<string> {
  if (controller?.aborted) {
    if (controller.interrupted) {
      return Promise.reject(controller.reason ?? new VerifierStopped("SIGTERM", 143));
    }
    return Promise.reject(new InternalStopError(controller.reason ?? "verifier aborted"));
  }
  const { promise, resolve: done, reject } = Promise.withResolvers<string>();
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
  const call = `${command} ${args.join(" ")}`;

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
    void triggerStop(new Error(`${call} did not end within ${timeoutMs / 1000} s`), true);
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
    void triggerStop(
      Object.assign(new Error(`spawn ${command} ENOBUFS`), { code: "ENOBUFS" }),
      true,
    );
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
      finishReject(error);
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
    void triggerStop(error);
  });
  child.on("close", (status) => {
    exited = true;
    closed = true;
    exitGate.resolve();
    closeGate.resolve();
    if (settled || terminating || postCloseStopping) return;
    clearTimeout(timer);
    const stdout = Buffer.concat(stdoutChunks).toString("utf8");
    const stderr = Buffer.concat(stderrChunks).toString("utf8");
    const normalError =
      status !== 0 ? new Error(`${call} exited ${status}: ${stderr.trim()}`) : undefined;
    const finishNormal = (): void => {
      if (settled) return;
      settled = true;
      unregister?.();
      settledGate.resolve();
      if (normalError === undefined) {
        done(stdout);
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

function lockEntries(text: string): ReadonlyMap<string, LockEntry> {
  const lock: unknown = typeof Bun === "undefined" ? JSON.parse(text) : Bun.JSONC.parse(text);
  const packages = isObject(lock) ? lock["packages"] : undefined;
  const entries = new Map<string, LockEntry>();
  if (!isObjectOrArray(packages)) return entries;
  for (const [key, value] of Object.entries(packages)) {
    if (!Array.isArray(value)) continue;
    const [ident, , , integrity]: readonly unknown[] = value;
    if (typeof ident !== "string") continue;
    const at = ident.lastIndexOf("@");
    entries.set(key, {
      key,
      name: ident.slice(0, at),
      version: ident.slice(at + 1),
      integrity: typeof integrity === "string" ? integrity : "",
    });
  }
  return entries;
}

export async function loadBaseSdkFiles(
  readManifest: () => Promise<string>,
  readLock: () => Promise<string>,
  targetScope: string,
  targetVersion: string,
): Promise<{ readonly manifest: unknown; readonly lock: string }> {
  const [manifestSettled, lockSettled] = await Promise.allSettled([readManifest(), readLock()]);
  if (manifestSettled.status === "rejected") {
    if (
      isCollateralStopError(manifestSettled.reason) &&
      lockSettled.status === "rejected" &&
      !isCollateralStopError(lockSettled.reason)
    ) {
      throw lockSettled.reason;
    }
    throw manifestSettled.reason;
  }
  const baseManifest: unknown = JSON.parse(manifestSettled.value);
  if (baseManifest === null) throw new TypeError("the base cli/sdk-check/package.json is null");
  if (isObject(baseManifest)) {
    for (const section of ["dependencies", "devDependencies"]) {
      const deps = baseManifest[section];
      if (!isObjectOrArray(deps)) continue;
      for (const name of Object.keys(deps)) {
        if (name.startsWith(targetScope)) Reflect.set(deps, name, targetVersion);
      }
    }
  }
  if (lockSettled.status === "rejected") throw lockSettled.reason;
  return { manifest: baseManifest, lock: lockSettled.value };
}

export async function runSdkLockMain(
  argv: ReadonlyArray<string> = process.argv.slice(2),
  options: {
    readonly controller?: VerifierController;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetch?: FetchLike;
    readonly run?: (
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
      env?: Record<string, string> | "inherit",
    ) => Promise<string>;
  } = {},
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      base: { type: "string" },
      version: { type: "string" },
      scope: { type: "string" },
      repo: { type: "string" },
      workflow: { type: "string" },
      "source-ref": { type: "string" },
      commit: { type: "string" },
      out: { type: "string" },
    },
    strict: true,
  });

  function required(name: keyof typeof values): string | undefined {
    const value = values[name];
    if (typeof value !== "string" || value === "") {
      console.error(`sdk-lock-verify: --${name} is required`);
      return undefined;
    }
    return value;
  }

  const baseArg = required("base");
  const versionArg = baseArg === undefined ? undefined : required("version");
  const scopeArg = versionArg === undefined ? undefined : required("scope");
  const repoArg = scopeArg === undefined ? undefined : required("repo");
  const workflowArg = repoArg === undefined ? undefined : required("workflow");
  const sourceRefArg = workflowArg === undefined ? undefined : required("source-ref");
  const commitArg = sourceRefArg === undefined ? undefined : required("commit");
  const outArg = commitArg === undefined ? undefined : required("out");
  if (
    baseArg === undefined ||
    versionArg === undefined ||
    scopeArg === undefined ||
    repoArg === undefined ||
    workflowArg === undefined ||
    sourceRefArg === undefined ||
    commitArg === undefined ||
    outArg === undefined
  ) {
    return 2;
  }

  const base: string = baseArg;
  const version: string = versionArg;
  const scope: string = scopeArg;
  const repo: string = repoArg;
  const workflow: string = workflowArg;
  const sourceRef: string = sourceRefArg;
  const commit: string = commitArg;
  const out = resolve(outArg);
  const checkout = options.cwd ?? process.cwd();
  const baseEnv = options.env ?? process.env;
  const controller = options.controller ?? new VerifierController();
  const fetchImpl = options.fetch ?? fetch;

  let exitCode = 0;
  let removeSignals: (() => void) | undefined;
  try {
    removeSignals = controller.installSignalHandlers();

    const sdk = join(out, "sdk");
    const tgz = join(out, "tgz");
    const cache = join(out, "cache");
    const npmrc = join(out, "npmrc");
    for (const dir of [sdk, tgz, cache]) mkdirSync(dir, { recursive: true });
    writeFileSync(npmrc, "");
    const childEnv: Record<string, string> = {
      PATH: baseEnv["PATH"] ?? "",
      BUN_INSTALL_CACHE_DIR: cache,
      npm_config_cache: join(cache, "npm"),
      npm_config_userconfig: npmrc,
    };

    const run = (
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
      env: Record<string, string> | "inherit" = childEnv,
    ): Promise<string> =>
      options.run !== undefined
        ? options.run(command, args, cwd, env)
        : runAsync(
            command,
            args,
            cwd,
            env === "inherit" ? baseEnv : env,
            CHILD_TIMEOUT_MS,
            DEFAULT_MAX_BUFFER,
            controller,
          );

    async function changedEntries(): Promise<Array<LockEntry>> {
      const { manifest: baseManifest, lock: baseLock } = await loadBaseSdkFiles(
        () => run("git", ["show", `${base}:cli/sdk-check/package.json`], checkout, "inherit"),
        () => run("git", ["show", `${base}:cli/sdk-check/bun.lock`], checkout, "inherit"),
        scope,
        version,
      );
      controller.throwIfAborted();
      writeFileSync(join(sdk, "package.json"), `${JSON.stringify(baseManifest, null, 2)}\n`);
      writeFileSync(join(sdk, "bun.lock"), baseLock);
      await run(process.execPath, ["install", "--ignore-scripts", "--lockfile-only"], sdk);

      const before = lockEntries(baseLock);
      return [...lockEntries(readFileSync(join(sdk, "bun.lock"), "utf8")).values()].filter(
        (entry) => {
          const old = before.get(entry.key);
          return (
            old === undefined ||
            old.name !== entry.name ||
            old.version !== entry.version ||
            old.integrity !== entry.integrity
          );
        },
      );
    }

    function inspectAttestationResponse(response: {
      readonly ok: boolean;
      readonly status: number;
      readonly body: unknown;
    }): { readonly problem?: string; readonly bundle?: unknown } {
      if (!response.ok) return { problem: `attestations HTTP ${response.status}` };
      if (response.body === null || response.body === undefined)
        throw new TypeError("the npm registry returned no attestations response body");
      const attestations = isObject(response.body) ? response.body["attestations"] : undefined;
      if (attestations === undefined || attestations === null)
        return { problem: "no SLSA v1 provenance" };
      if (!Array.isArray(attestations))
        throw new TypeError("the npm registry returned a non-array attestations field");
      const slsa: unknown = attestations.find((item: unknown) => {
        if (item === null) throw new TypeError("the npm registry returned a null attestation");
        return isObject(item) && item["predicateType"] === SLSA_V1;
      });
      if (!isObject(slsa) || slsa["bundle"] === undefined)
        return { problem: "no SLSA v1 provenance" };
      return { bundle: slsa["bundle"] };
    }

    async function verify(entry: LockEntry): Promise<string | undefined> {
      controller.throwIfInterrupted();
      if (controller.aborted) {
        throw new InternalStopError(controller.reason ?? "verifier aborted");
      }
      if (!entry.name.startsWith(scope)) return `outside ${scope}`;
      if (entry.version !== version) return `version ${entry.version}, not ${version}`;
      const spec = `${entry.name}@${entry.version}`;
      const [packSettled, attestSettled] = await Promise.allSettled([
        run("npm", ["pack", spec, "--ignore-scripts", "--json", "--pack-destination", tgz], out),
        fetchAttestationJson(
          `https://registry.npmjs.org/-/npm/v1/attestations/${spec}`,
          FETCH_TIMEOUT_MS,
          controller,
          fetchImpl,
        ),
      ]);
      if (packSettled.status === "rejected") {
        if (!isCollateralStopError(packSettled.reason)) throw packSettled.reason;
        if (attestSettled.status === "rejected") {
          if (!isCollateralStopError(attestSettled.reason)) throw attestSettled.reason;
          throw packSettled.reason;
        }
        const inspected = inspectAttestationResponse(attestSettled.value);
        if (inspected.problem !== undefined) return inspected.problem;
        throw packSettled.reason;
      }
      const packed: unknown = JSON.parse(packSettled.value);
      if (packed === null) throw new TypeError("npm pack returned null");
      const first = isObjectOrArray(packed) ? packed[0] : undefined;
      const filename = isObject(first) ? first["filename"] : undefined;
      if (filename !== undefined && filename !== null && typeof filename !== "string")
        throw new TypeError("npm pack returned a non-string filename");
      const file = join(tgz, filename ?? "");
      const bytes = readFileSync(file);
      const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
      if (integrity !== entry.integrity) return `tarball ${integrity}, lock ${entry.integrity}`;
      if (attestSettled.status === "rejected") throw attestSettled.reason;
      const inspected = inspectAttestationResponse(attestSettled.value);
      if (inspected.problem !== undefined) return inspected.problem;
      controller.throwIfInterrupted();
      if (controller.aborted) {
        throw new InternalStopError(controller.reason ?? "verifier aborted");
      }
      const bundle = `${file}.sigstore.json`;
      writeFileSync(bundle, JSON.stringify(inspected.bundle));
      const verified: unknown = JSON.parse(
        await run(
          "gh",
          [
            "attestation",
            "verify",
            file,
            "--bundle",
            bundle,
            "--format",
            "json",
            "--hostname",
            "github.com",
            "--digest-alg",
            "sha512",
            "--repo",
            repo,
            "--signer-workflow",
            `${repo}/${workflow}`,
            "--source-ref",
            sourceRef,
            "--source-digest",
            commit,
            "--cert-oidc-issuer",
            OIDC_ISSUER,
            "--deny-self-hosted-runners",
          ],
          out,
          "inherit",
        ),
      );
      if (!Array.isArray(verified)) throw new TypeError("gh attestation verify returned no array");
      const subjects = verified.flatMap((result: unknown): unknown => {
        if (result === null) throw new TypeError("gh attestation verify returned a null result");
        const verification = isObject(result) ? result["verificationResult"] : undefined;
        const statement = isObject(verification) ? verification["statement"] : undefined;
        return isObject(statement) ? (statement["subject"] ?? []) : [];
      });
      const purl = `pkg:npm/${entry.name.replace("@", "%40")}@${entry.version}`;
      const hex = createHash("sha512").update(bytes).digest("hex");
      const [only] = subjects;
      const digest = isObject(only) ? only["digest"] : undefined;
      if (
        subjects.length !== 1 ||
        !isObject(only) ||
        only["name"] !== purl ||
        !isObject(digest) ||
        digest["sha512"] !== hex
      ) {
        const names = subjects.map((subject) => {
          if (subject === null)
            throw new TypeError("gh attestation verify returned a null subject");
          return isObject(subject) ? subject["name"] : undefined;
        });
        return `verified subjects ${JSON.stringify(names)}, not ${purl} with the tarball SHA-512`;
      }
      return undefined;
    }

    try {
      let changed: Array<LockEntry> | undefined;
      try {
        changed = await changedEntries();
      } catch (error) {
        if (controller.exitCode !== undefined || error instanceof VerifierStopped) {
          if (!isCollateralStopError(error)) {
            console.log(`FAIL lock: ${formatErrorMessage(error)}`);
          }
          exitCode =
            controller.exitCode ?? (error instanceof VerifierStopped ? error.exitCode : 130);
        } else {
          console.log(`FAIL lock: ${formatErrorMessage(error)}`);
          exitCode = 1;
        }
      }

      if (changed !== undefined && !controller.aborted) {
        type EntryOutcome =
          | { readonly status: "unattempted" }
          | { readonly status: "ok" }
          | { readonly status: "failed"; readonly message: string }
          | { readonly status: "incomplete"; readonly reason: string };
        const outcomes: Array<EntryOutcome> = Array.from({ length: changed.length }, () => ({
          status: "unattempted",
        }));
        let nextEntry = 0;
        await Promise.all(
          Array.from({ length: Math.min(VERIFY_CONCURRENCY, changed.length) }, async () => {
            while (nextEntry < changed.length) {
              if (controller.aborted) break;
              const index = nextEntry++;
              try {
                const problem = await verify(changed[index]);
                outcomes[index] =
                  problem === undefined ? { status: "ok" } : { status: "failed", message: problem };
              } catch (error) {
                if (isCollateralStopError(error)) {
                  outcomes[index] = {
                    status: "incomplete",
                    reason: formatErrorMessage(error),
                  };
                  if (controller.interrupted || error instanceof VerifierStopped) break;
                  continue;
                }
                outcomes[index] = {
                  status: "failed",
                  message: formatErrorMessage(error),
                };
                if (controller.interrupted) break;
              }
            }
          }),
        );

        let failed = 0;
        let verifiedCount = 0;
        let incomplete = 0;
        let unattempted = 0;
        for (let index = 0; index < changed.length; index += 1) {
          const entry = changed[index];
          const outcome = outcomes[index];
          if (outcome.status === "ok") {
            verifiedCount += 1;
            console.log(`ok entry ${entry.name}@${entry.version}`);
          } else if (outcome.status === "failed") {
            failed += 1;
            console.log(`FAIL entry ${entry.name}@${entry.version}: ${outcome.message}`);
          } else if (outcome.status === "incomplete") {
            incomplete += 1;
            console.log(
              `incomplete entry ${entry.name}@${entry.version}: stopped before completion`,
            );
          } else {
            unattempted += 1;
          }
        }
        if (controller.aborted) {
          const detail =
            controller.reason instanceof Error
              ? controller.reason.message
              : typeof controller.reason === "string"
                ? controller.reason
                : "aborted";
          const summaryParts: Array<string> = [];
          if (verifiedCount > 0) summaryParts.push(`${verifiedCount} ok`);
          if (failed > 0) summaryParts.push(`${failed} failed`);
          if (incomplete > 0) summaryParts.push(`${incomplete} incomplete`);
          if (unattempted > 0) summaryParts.push(`${unattempted} unattempted`);
          const counts = summaryParts.length > 0 ? `; ${summaryParts.join(", ")}` : "";
          console.log(`sdk lock: aborted (${detail}${counts})`);
          exitCode = 1;
        } else if (failed > 0 || verifiedCount === 0) {
          console.log(`sdk lock: ${failed} of ${changed.length} changed entries failed`);
          exitCode = 1;
        } else {
          console.log(`sdk lock: ${changed.length} changed entries verified`);
        }
      }
    } finally {
      const shutdown = await controller.shutdown();
      if (!shutdown.confirmed) {
        console.error(
          `sdk-lock-verify: child termination could not be confirmed (${shutdown.unconfirmed.join("; ")})`,
        );
        if (exitCode === 0) exitCode = 1;
      }
    }
  } finally {
    removeSignals?.();
  }
  return controller.exitCode ?? exitCode;
}

if (import.meta.main) {
  const code = await runSdkLockMain();
  if (code !== 0) process.exit(code);
}
