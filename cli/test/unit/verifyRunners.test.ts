import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BUN_RUNTIME } from "../lib/cliEntry";
import {
  compareCase,
  probeProcessGroup as parityProbeProcessGroup,
  runAsync as runParityAsync,
  runParityMain,
  runPool,
  UnconfirmedTerminationError as ParityUnconfirmedTerminationError,
  VerifierController as ParityController,
  VerifierStopped as ParityStopped,
  waitUntil as parityWaitUntil,
} from "../../../.agents/skills/verify/scripts/bun-parity.ts";
import {
  fetchAttestationJson,
  loadBaseSdkFiles,
  probeProcessGroup as sdkLockProbeProcessGroup,
  runAsync as runSdkLockAsync,
  runSdkLockMain,
  UnconfirmedTerminationError as SdkLockUnconfirmedTerminationError,
  VerifierController as SdkLockController,
  VerifierStopped as SdkLockStopped,
  waitUntil as sdkLockWaitUntil,
} from "../../../.agents/skills/verify/scripts/sdk-lock-verify.ts";

const REPO = resolve(import.meta.dirname, "../../..");
const BUN_PARITY_SCRIPT = join(REPO, ".agents/skills/verify/scripts/bun-parity.ts");
const SDK_LOCK_SCRIPT = join(REPO, ".agents/skills/verify/scripts/sdk-lock-verify.ts");

interface LivenessReport {
  readonly elapsedMs: number;
  readonly errorMessage: string;
  readonly confirmed: boolean;
  readonly activeCount: number;
  readonly shutdown: {
    readonly outcome: string;
    readonly confirmed: boolean;
    readonly terminated: boolean;
  };
}

function readLivenessReport(file: string): LivenessReport {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`expected object report in ${file}`);
  }
  const elapsedMs: unknown = Reflect.get(parsed, "elapsedMs");
  const errorMessage: unknown = Reflect.get(parsed, "errorMessage");
  const confirmed: unknown = Reflect.get(parsed, "confirmed");
  const activeCount: unknown = Reflect.get(parsed, "activeCount");
  const shutdown: unknown = Reflect.get(parsed, "shutdown");
  if (typeof shutdown !== "object" || shutdown === null) {
    throw new Error(`expected shutdown object in ${file}`);
  }
  const outcome: unknown = Reflect.get(shutdown, "outcome");
  const shutdownConfirmed: unknown = Reflect.get(shutdown, "confirmed");
  const terminated: unknown = Reflect.get(shutdown, "terminated");
  if (
    typeof elapsedMs !== "number" ||
    typeof errorMessage !== "string" ||
    typeof confirmed !== "boolean" ||
    typeof activeCount !== "number" ||
    typeof outcome !== "string" ||
    typeof shutdownConfirmed !== "boolean" ||
    typeof terminated !== "boolean"
  ) {
    throw new Error(`invalid report shape in ${file}`);
  }
  return {
    elapsedMs,
    errorMessage,
    confirmed,
    activeCount,
    shutdown: {
      outcome,
      confirmed: shutdownConfirmed,
      terminated,
    },
  };
}

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function tempFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "verify-runners-"));
  folders.push(dir);
  return dir;
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function isLinuxZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    return closeParen !== -1 && stat.slice(closeParen + 2, closeParen + 3) === "Z";
  } catch {
    return false;
  }
}

async function waitForFiles(
  dir: string,
  count: number,
  getDetail?: () => string,
  timeoutMs = 5_000,
): Promise<Array<string>> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const entries = existsSync(dir) ? readdirSync(dir) : [];
    if (entries.length >= count) return entries;
    await new Promise((done) => setTimeout(done, 20));
  }
  const detail = getDetail?.() ?? "";
  throw new Error(`timed out waiting for ${count} file(s) in ${dir}${detail ? `\n${detail}` : ""}`);
}

function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return new Promise((done, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => done({ code, signal }));
  });
}

async function reapChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((done) => {
    child.once("close", () => done());
    child.once("error", () => done());
  });
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  await closed;
}

describe("bun-parity async runner and settlement", () => {
  it("reports source output validation errors before later candidate rejections while waiting for all siblings", async () => {
    const source = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const bundle = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const native = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    let nativeFinished = false;
    let cleanedUp = false;
    const settledBeforeCleanup: Array<boolean> = [];

    const candidates = [
      ["source", "bun", ["src"]],
      ["bundle", "bun", ["dist"]],
      ["native", "native", []],
    ] as const;

    const run = (async () => {
      try {
        await runPool([0], async () => {
          await compareCase(
            [["--version"], 0, "1.2.3"],
            candidates,
            ([name]) => {
              if (name === "source") return source.promise;
              if (name === "bundle") return bundle.promise;
              return native.promise.finally(() => {
                nativeFinished = true;
              });
            },
            "1.2.3",
          );
        });
      } finally {
        settledBeforeCleanup.push(nativeFinished);
        cleanedUp = true;
      }
    })();

    bundle.reject(new Error("bundle --version: exit 22, expected exit 0"));
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    source.resolve({ stdout: Buffer.from("9.9.9\n"), stderr: Buffer.alloc(0) });
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    native.resolve({ stdout: Buffer.from("1.2.3\n"), stderr: Buffer.alloc(0) });
    const error = await run.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    if (error instanceof Error) {
      expect(error.message).toContain("source --version");
      expect(error.message).not.toContain("exit 22");
    }
    expect(settledBeforeCleanup).toEqual([true]);
    expect(cleanedUp).toBe(true);
  });

  it("reports bundle stdout diff errors before later native execution rejections while waiting for all siblings", async () => {
    const source = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const bundle = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const native = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const installed = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    let installedFinished = false;
    let cleanedUp = false;
    const settledBeforeCleanup: Array<boolean> = [];

    const candidates = [
      ["source", "bun", ["src"]],
      ["bundle", "bun", ["dist"]],
      ["native", "native", []],
      ["installed", "bun", ["installed"]],
    ] as const;

    const run = (async () => {
      try {
        await compareCase(
          [["--help"], 0, "docks-kit <subcommand> [flags]"],
          candidates,
          ([name]) => {
            if (name === "source") return source.promise;
            if (name === "bundle") return bundle.promise;
            if (name === "native") return native.promise;
            return installed.promise.finally(() => {
              installedFinished = true;
            });
          },
          "1.2.3",
        );
      } finally {
        settledBeforeCleanup.push(installedFinished);
        cleanedUp = true;
      }
    })();

    native.reject(new Error("native --help: exit 22, expected exit 0"));
    source.resolve({
      stdout: Buffer.from("docks-kit <subcommand> [flags]\n"),
      stderr: Buffer.alloc(0),
    });
    bundle.resolve({
      stdout: Buffer.from("docks-kit <subcommand> [flags] extra\n"),
      stderr: Buffer.alloc(0),
    });
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    installed.resolve({
      stdout: Buffer.from("docks-kit <subcommand> [flags]\n"),
      stderr: Buffer.alloc(0),
    });
    await expect(run).rejects.toThrow("bundle --help: stdout differs from source");
    expect(settledBeforeCleanup).toEqual([true]);
    expect(cleanedUp).toBe(true);
  });

  it("reports source execution rejection in candidate order after all siblings settle", async () => {
    const source = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const bundle = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    const native = Promise.withResolvers<{ readonly stdout: Buffer; readonly stderr: Buffer }>();
    let nativeFinished = false;
    let cleanedUp = false;

    const candidates = [
      ["source", "bun", ["src"]],
      ["bundle", "bun", ["dist"]],
      ["native", "native", []],
    ] as const;

    const run = (async () => {
      try {
        await compareCase(
          [["--version"], 0, "1.2.3"],
          candidates,
          ([name]) => {
            if (name === "source") return source.promise;
            if (name === "bundle") return bundle.promise;
            return native.promise.finally(() => {
              nativeFinished = true;
            });
          },
          "1.2.3",
        );
      } finally {
        cleanedUp = true;
      }
    })();

    bundle.reject(new Error("bundle failed first"));
    source.reject(new Error("source failed second"));
    await new Promise((done) => setTimeout(done, 25));
    expect(cleanedUp).toBe(false);

    native.resolve({ stdout: Buffer.from("1.2.3\n"), stderr: Buffer.alloc(0) });
    await expect(run).rejects.toThrow("source failed second");
    expect(nativeFinished).toBe(true);
    expect(cleanedUp).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "settles near the timeout deadline and confirms process-group termination even when a grandchild retains stdout/stderr",
    async () => {
      const cwd = tempFolder();
      const pidFile = join(cwd, "pids");
      const markerFile = join(cwd, "marker");
      const started = performance.now();
      const err = await runParityAsync(
        "sh",
        [
          "-c",
          `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; sleep 30`,
        ],
        0,
        { cwd, env: { PATH: process.env["PATH"] ?? "" } },
        500,
      ).catch((caught: unknown) => caught);
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(err).toBeInstanceOf(Error);
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      const [grandchildPid, directPid] = pids;
      expect(pidExists(directPid)).toBe(false);
      if (isLinuxZombie(grandchildPid)) {
        expect(err).toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (err instanceof Error) {
          expect(err.message).toContain("timed out after 500 ms");
          expect(err.message).toContain("surviving process-group descendants");
        }
      } else {
        expect(err).not.toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (err instanceof Error) {
          expect(err.message).toContain("timed out after 500 ms");
        }
        expect(pidExists(grandchildPid)).toBe(false);
      }
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "enforces maxBuffer on stdout and stderr with ENOBUFS and confirms termination",
    async () => {
      const cwd = tempFolder();
      const env = { PATH: process.env["PATH"] ?? "" };
      const stdoutErr = await runParityAsync(
        process.execPath,
        ["-e", 'process.stdout.write("x".repeat(256))'],
        0,
        { cwd, env },
        5_000,
        64,
      ).catch((error: unknown) => error);
      expect(stdoutErr).toBeInstanceOf(Error);
      if (stdoutErr instanceof Error) {
        expect(stdoutErr.message).toContain("ENOBUFS");
        expect(stdoutErr.cause).toMatchObject({ code: "ENOBUFS" });
      }

      const stderrErr = await runParityAsync(
        process.execPath,
        ["-e", 'process.stderr.write("y".repeat(256))'],
        0,
        { cwd, env },
        5_000,
        64,
      ).catch((error: unknown) => error);
      expect(stderrErr).toBeInstanceOf(Error);
      if (stderrErr instanceof Error) {
        expect(stderrErr.message).toContain("ENOBUFS");
        expect(stderrErr.cause).toMatchObject({ code: "ENOBUFS" });
      }

      const pidFile = join(cwd, "overflow-pids");
      const markerFile = join(cwd, "overflow-marker");
      const stubbornErr = await runParityAsync(
        "sh",
        [
          "-c",
          `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; printf '%0256d' 0; sleep 30`,
        ],
        0,
        { cwd, env },
        5_000,
        64,
      ).catch((error: unknown) => error);
      expect(stubbornErr).toBeInstanceOf(Error);
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      const [grandchildPid, directPid] = pids;
      expect(pidExists(directPid)).toBe(false);
      if (isLinuxZombie(grandchildPid)) {
        expect(stubbornErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (stubbornErr instanceof Error) {
          expect(stubbornErr.message).toContain("ENOBUFS");
          expect(stubbornErr.message).toContain("surviving process-group descendants");
          expect(stubbornErr.cause).toBeInstanceOf(Error);
          if (stubbornErr.cause instanceof Error) {
            expect(stubbornErr.cause.cause).toMatchObject({ code: "ENOBUFS" });
          }
        }
      } else {
        expect(stubbornErr).not.toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (stubbornErr instanceof Error) {
          expect(stubbornErr.message).toContain("ENOBUFS");
          expect(stubbornErr.cause).toMatchObject({ code: "ENOBUFS" });
        }
        expect(pidExists(grandchildPid)).toBe(false);
      }
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it("maps SIGTERM to 143, distinguishes completion from termination, and blocks subsequent spawns via ParityController", async () => {
    const tmpRoot = tempFolder();
    const completedController = new ParityController();
    await runParityAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      0,
      { cwd: tmpRoot, env: process.env },
      5_000,
      undefined,
      completedController,
    );
    const completedShutdown = await completedController.shutdown();
    expect(completedShutdown).toEqual({
      outcome: "completed",
      confirmed: true,
      terminated: false,
      stoppedCount: 0,
      unconfirmed: [],
    });

    const controller = new ParityController();
    const shutdown = await controller.cancel("SIGTERM");
    expect(shutdown).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 0,
      unconfirmed: [],
    });
    expect(controller.interrupted).toBe(true);
    expect(controller.exitCode).toBe(143);
    expect(controller.reason).toBeInstanceOf(ParityStopped);
    expect(controller.activeCount).toBe(0);
    expect(controller.confirmed).toBe(true);
    await expect(
      runParityAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        0,
        { cwd: tmpRoot, env: process.env },
        5_000,
        undefined,
        controller,
      ),
    ).rejects.toBeInstanceOf(ParityStopped);
  });

  it("preserves earlier genuine case failures over later internal pool stops while keeping external interruption authoritative", async () => {
    const cwd = tempFolder();
    const internalController = new ParityController({ termGraceMs: 30, killConfirmMs: 40 });
    const case0Done = Promise.withResolvers<void>();

    const poolErr = await runPool(
      [0, 1],
      async (index) => {
        if (index === 0) {
          case0Done.resolve();
          throw new Error("case 0: bundle --version: stdout differs from source");
        }
        await case0Done.promise;
        await runParityAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          0,
          { cwd, env: process.env },
          80,
          undefined,
          internalController,
        );
      },
      internalController,
    ).catch((error: unknown) => error);

    expect(poolErr).toBeInstanceOf(Error);
    if (poolErr instanceof Error) {
      expect(poolErr.message).toBe("case 0: bundle --version: stdout differs from source");
    }
    expect(internalController.aborted).toBe(true);
    expect(internalController.interrupted).toBe(false);
    const internalShutdown = await internalController.shutdown();
    expect(internalShutdown.outcome).toBe("terminated");
    expect(internalShutdown.confirmed).toBe(true);
    expect(internalShutdown.terminated).toBe(true);
    expect(internalShutdown.unconfirmed).toEqual([]);

    const collateralController = new ParityController({ termGraceMs: 30, killConfirmMs: 40 });
    const case0Started = Promise.withResolvers<void>();
    const collateralErr = await runPool(
      [0, 1],
      async (index) => {
        if (index === 0) {
          const running = runParityAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            0,
            { cwd, env: process.env },
            5_000,
            undefined,
            collateralController,
          );
          case0Started.resolve();
          await running;
          return;
        }
        await case0Started.promise;
        collateralController.abort(new Error("later internal timeout"));
        throw new Error("case 1: genuine failure beats collateral stop");
      },
      collateralController,
    ).catch((error: unknown) => error);
    expect(collateralErr).toBeInstanceOf(Error);
    if (collateralErr instanceof Error) {
      expect(collateralErr.message).toBe("case 1: genuine failure beats collateral stop");
    }
    const collateralShutdown = await collateralController.shutdown();
    expect(collateralShutdown.outcome).toBe("terminated");
    expect(collateralShutdown.confirmed).toBe(true);

    const syntheticStopController = new ParityController();
    const syntheticErr = await runPool(
      [0, 1],
      async (index) => {
        if (index === 0) {
          throw new Error("case 0: source --version mismatch");
        }
        syntheticStopController.abort(new ParityStopped("SIGTERM", 143));
        throw new ParityStopped("SIGTERM", 143);
      },
      syntheticStopController,
    ).catch((error: unknown) => error);
    expect(syntheticErr).toBeInstanceOf(Error);
    if (syntheticErr instanceof Error) {
      expect(syntheticErr.message).toBe("case 0: source --version mismatch");
    }

    const externalController = new ParityController();
    const case0Failed = Promise.withResolvers<void>();
    const case1Gate = Promise.withResolvers<void>();
    const interruptedPool = runPool(
      [0, 1],
      async (index) => {
        if (index === 0) {
          case0Failed.resolve();
          throw new Error("case 0: genuine failure before SIGINT");
        }
        await case1Gate.promise;
      },
      externalController,
    );

    await case0Failed.promise;
    const cancelPromise = externalController.cancel("SIGINT");
    case1Gate.resolve();
    const [cancelShutdown, interruptedErr] = await Promise.all([
      cancelPromise,
      interruptedPool.catch((error: unknown) => error),
    ]);
    expect(interruptedErr).toBeInstanceOf(ParityStopped);
    if (interruptedErr instanceof ParityStopped) {
      expect(interruptedErr.signal).toBe("SIGINT");
      expect(interruptedErr.exitCode).toBe(130);
    }
    expect(cancelShutdown).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 0,
      unconfirmed: [],
    });

    const termController = new ParityController();
    const termCase0Failed = Promise.withResolvers<void>();
    const termCase1Gate = Promise.withResolvers<void>();
    const termPool = runPool(
      [0, 1],
      async (index) => {
        if (index === 0) {
          termCase0Failed.resolve();
          throw new Error("case 0: genuine failure before SIGTERM");
        }
        await termCase1Gate.promise;
      },
      termController,
    );
    await termCase0Failed.promise;
    const termCancel = termController.cancel("SIGTERM");
    termCase1Gate.resolve();
    const [, termErr] = await Promise.all([termCancel, termPool.catch((error: unknown) => error)]);
    expect(termErr).toBeInstanceOf(ParityStopped);
    if (termErr instanceof ParityStopped) {
      expect(termErr.signal).toBe("SIGTERM");
      expect(termErr.exitCode).toBe(143);
    }
  });

  it("bounds failed stops and hung settlements as unconfirmed and clears shutdown timers on early settle", async () => {
    const controller = new ParityController({ stopTimeoutMs: 60, settleTimeoutMs: 60 });
    const neverSettled = new Promise<void>(() => {});
    const neverStop = new Promise<boolean>(() => {});

    controller.register({
      pid: 1001,
      label: "sync-throw-stop",
      settled: neverSettled,
      stop: () => {
        throw new Error("sync stop explosion");
      },
    });
    controller.register({
      pid: 1002,
      label: "rejected-stop",
      settled: neverSettled,
      stop: () => Promise.reject(new Error("async stop rejection")),
    });
    controller.register({
      pid: 1003,
      label: "hung-stop",
      settled: neverSettled,
      stop: () => neverStop,
    });
    controller.register({
      pid: 1004,
      label: "hung-settlement",
      settled: neverSettled,
      stop: async () => true,
    });

    const started = performance.now();
    const shutdown = await controller.shutdown();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(shutdown.outcome).toBe("unconfirmed");
    expect(shutdown.confirmed).toBe(false);
    expect(shutdown.terminated).toBe(false);
    expect(shutdown.stoppedCount).toBe(4);
    expect(shutdown.unconfirmed).toHaveLength(4);
    expect(shutdown.unconfirmed.some((msg) => msg.includes("sync stop explosion"))).toBe(true);
    expect(shutdown.unconfirmed.some((msg) => msg.includes("async stop rejection"))).toBe(true);
    expect(
      shutdown.unconfirmed.some(
        (msg) => msg.includes("hung-stop") && msg.includes("stop timed out"),
      ),
    ).toBe(true);
    expect(
      shutdown.unconfirmed.some(
        (msg) => msg.includes("hung-settlement") && msg.includes("settlement timed out"),
      ),
    ).toBe(true);
    expect(controller.activeCount).toBe(4);
    expect(controller.confirmed).toBe(false);

    const cleanController = new ParityController({
      stopTimeoutMs: 10_000,
      settleTimeoutMs: 10_000,
    });
    const settledGate = Promise.withResolvers<void>();
    const unregisterClean = cleanController.register({
      pid: 2001,
      label: "fast-stop",
      settled: settledGate.promise,
      stop: async () => {
        unregisterClean();
        settledGate.resolve();
        return true;
      },
    });
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const fastStarted = performance.now();
    try {
      const cleanShutdown = await cleanController.shutdown();
      expect(performance.now() - fastStarted).toBeLessThan(5_000);
      expect(cleanShutdown).toEqual({
        outcome: "terminated",
        confirmed: true,
        terminated: true,
        stoppedCount: 1,
        unconfirmed: [],
      });
      expect(clearSpy.mock.calls.length).toBeGreaterThanOrEqual(setSpy.mock.calls.length);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")(
    "bounds a throwing POSIX group probe during stop as unconfirmed",
    async () => {
      const cwd = tempFolder();
      let capturedChild: ChildProcess | undefined;
      const probeThrowController = new ParityController({
        termGraceMs: 30,
        killConfirmMs: 40,
        signalOps: {
          isGroupAlive: () => {
            throw new Error("group probe failed");
          },
          killChild: (child) => {
            capturedChild = child;
            return false;
          },
        },
      });
      try {
        const probeErr = await runParityAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          0,
          { cwd, env: process.env },
          50,
          undefined,
          probeThrowController,
        ).catch((error: unknown) => error);
        expect(probeErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (probeErr instanceof Error) {
          expect(probeErr.message).toContain("stop failed: group probe failed");
        }
        expect(probeThrowController.confirmed).toBe(false);
      } finally {
        await reapChild(capturedChild);
      }
    },
  );

  it("keeps the event loop alive when waitUntil is the sole ref on the event loop", async () => {
    expect(await parityWaitUntil(() => true, undefined, 50)).toBe(true);
    expect(await sdkLockWaitUntil(() => true, undefined, 50)).toBe(true);
    const dir = tempFolder();
    const runSoleRef = async (
      scriptPath: string,
      mode: "resolve" | "timeout",
      outFile: string,
    ): Promise<{ readonly done: boolean; readonly elapsedMs: number }> => {
      const inline =
        mode === "resolve"
          ? `import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { waitUntil } from ${JSON.stringify(scriptPath)};
const started = performance.now();
void waitUntil(() => performance.now() - started >= 110, undefined, 500).then((done) => {
  writeFileSync(process.env["OUT_FILE"]!, JSON.stringify({ done, elapsedMs: performance.now() - started }));
});`
          : `import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { waitUntil } from ${JSON.stringify(scriptPath)};
const started = performance.now();
void waitUntil(() => false, undefined, 90).then((done) => {
  writeFileSync(process.env["OUT_FILE"]!, JSON.stringify({ done, elapsedMs: performance.now() - started }));
});`;
      const proc = spawn(BUN_RUNTIME, ["--no-env-file", "--no-install", "-e", inline], {
        cwd: dir,
        env: { ...process.env, OUT_FILE: outFile },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      proc.stdout.resume();
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      onTestFinished(() => {
        void reapChild(proc);
      });
      const exited = await waitForExit(proc);
      expect(exited, stderr).toEqual({ code: 0, signal: null });
      expect(existsSync(outFile), stderr).toBe(true);
      const parsed: unknown = JSON.parse(readFileSync(outFile, "utf8"));
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error(`invalid sole-ref report in ${outFile}`);
      }
      const done: unknown = Reflect.get(parsed, "done");
      const elapsedMs: unknown = Reflect.get(parsed, "elapsedMs");
      if (typeof done !== "boolean" || typeof elapsedMs !== "number") {
        throw new Error(`invalid sole-ref fields in ${outFile}`);
      }
      return { done, elapsedMs };
    };

    const parityResolve = await runSoleRef(
      BUN_PARITY_SCRIPT,
      "resolve",
      join(dir, "parity-resolve.json"),
    );
    expect(parityResolve.done).toBe(true);
    expect(parityResolve.elapsedMs).toBeGreaterThanOrEqual(100);

    const parityTimeout = await runSoleRef(
      BUN_PARITY_SCRIPT,
      "timeout",
      join(dir, "parity-timeout.json"),
    );
    expect(parityTimeout.done).toBe(false);
    expect(parityTimeout.elapsedMs).toBeGreaterThanOrEqual(80);

    const sdkResolve = await runSoleRef(SDK_LOCK_SCRIPT, "resolve", join(dir, "sdk-resolve.json"));
    expect(sdkResolve.done).toBe(true);
    expect(sdkResolve.elapsedMs).toBeGreaterThanOrEqual(100);

    const sdkTimeout = await runSoleRef(SDK_LOCK_SCRIPT, "timeout", join(dir, "sdk-timeout.json"));
    expect(sdkTimeout.done).toBe(false);
    expect(sdkTimeout.elapsedMs).toBeGreaterThanOrEqual(80);
  });

  it("treats post-spawn ChildProcess error events on simulated Windows as unconfirmed while child runs and confirms spawn ENOENT", async () => {
    const cwd = tempFolder();

    const spawnFailController = new ParityController();
    const spawnErr = await runParityAsync(
      join(cwd, "missing-executable-binary"),
      [],
      0,
      { cwd, env: process.env },
      5_000,
      undefined,
      spawnFailController,
    ).catch((caught: unknown) => caught);
    expect(spawnErr).toBeInstanceOf(Error);
    expect(spawnErr).not.toBeInstanceOf(ParityUnconfirmedTerminationError);
    expect(spawnFailController.confirmed).toBe(true);
    expect(spawnFailController.activeCount).toBe(0);

    let winParityChild: ChildProcess | undefined;
    const winParityController = new ParityController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        platform: "win32",
        onSpawn: (child) => {
          winParityChild = child;
          child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
        },
        killChild: (child) => {
          winParityChild = child;
          return false;
        },
      },
    });
    try {
      const err = await runParityAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        0,
        { cwd, env: process.env },
        5_000,
        undefined,
        winParityController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(ParityUnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("kill EPERM");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(winParityController.confirmed).toBe(false);
      expect(winParityController.activeCount).toBe(1);
      expect(winParityChild?.pid).toBeDefined();
      expect(pidExists(winParityChild!.pid!)).toBe(true);
      const shutdown = await winParityController.shutdown();
      expect(shutdown.confirmed).toBe(false);
      expect(shutdown.outcome).toBe("unconfirmed");
      expect(shutdown.stoppedCount).toBe(1);
    } finally {
      await reapChild(winParityChild);
    }

    let winStopErrorChild: ChildProcess | undefined;
    const winStopErrorController = new ParityController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        platform: "win32",
        killChild: (child) => {
          winStopErrorChild = child;
          child.emit("error", Object.assign(new Error("signal EPERM"), { code: "EPERM" }));
          return false;
        },
      },
    });
    try {
      const err = await runParityAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        0,
        { cwd, env: process.env },
        50,
        undefined,
        winStopErrorController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(ParityUnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("signal EPERM");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(winStopErrorController.confirmed).toBe(false);
      expect(winStopErrorChild?.pid).toBeDefined();
      expect(pidExists(winStopErrorChild!.pid!)).toBe(true);
    } finally {
      await reapChild(winStopErrorChild);
    }

    let winSdkChild: ChildProcess | undefined;
    const winSdkController = new SdkLockController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        platform: "win32",
        onSpawn: (child) => {
          winSdkChild = child;
          child.emit("error", Object.assign(new Error("sdk kill EPERM"), { code: "EPERM" }));
        },
        killChild: (child) => {
          winSdkChild = child;
          return false;
        },
      },
    });
    try {
      const err = await runSdkLockAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        5_000,
        undefined,
        winSdkController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("sdk kill EPERM");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(winSdkController.confirmed).toBe(false);
      expect(winSdkController.activeCount).toBe(1);
      expect(winSdkChild?.pid).toBeDefined();
      expect(pidExists(winSdkChild!.pid!)).toBe(true);
    } finally {
      await reapChild(winSdkChild);
    }
  });

  it.skipIf(process.platform === "win32")(
    "retains parity fixture on post-spawn POSIX ChildProcess error when child keeps running",
    async () => {
      const tmpRoot = tempFolder();
      let capturedChild: ChildProcess | undefined;
      let capturedRoot: string | undefined;
      const controller = new ParityController({
        termGraceMs: 30,
        killConfirmMs: 40,
        signalOps: {
          onSpawn: (child) => {
            capturedChild = child;
            child.emit("error", Object.assign(new Error("posix signal EPERM"), { code: "EPERM" }));
          },
          killProcessGroup: () => {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
          killChild: (child) => {
            capturedChild = child;
            return false;
          },
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const caught = await runParityMain(
          async (root, ctrl) => {
            capturedRoot = root;
            await runParityAsync(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              0,
              { cwd: root, env: process.env },
              5_000,
              undefined,
              ctrl,
            );
          },
          { tmpRoot, controller },
        ).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(ParityUnconfirmedTerminationError);
        expect(capturedRoot).toBeDefined();
        expect(existsSync(capturedRoot!)).toBe(true);
        if (caught instanceof Error) {
          expect(caught.message).toContain("posix signal EPERM");
          expect(caught.message).toContain(capturedRoot!);
        }
        expect(controller.confirmed).toBe(false);
        expect(capturedChild?.pid).toBeDefined();
        expect(pidExists(capturedChild!.pid!)).toBe(true);
      } finally {
        errorSpy.mockRestore();
        await reapChild(capturedChild);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "stops surviving POSIX descendants after normal close before fixture cleanup and retains fixture when unconfirmed",
    async () => {
      const tmpRoot = tempFolder();
      const pidFile = join(tmpRoot, "descendant.pid");
      const markerFile = join(tmpRoot, "descendant.marker");
      let cleanedRoot: string | undefined;
      const parityDescendantController = new ParityController();
      const liveParityErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let liveParityCode: number | undefined;
      let liveParityError: unknown;
      try {
        liveParityCode = await runParityMain(
          async (root, ctrl) => {
            cleanedRoot = root;
            await runParityAsync(
              "sh",
              [
                "-c",
                `(trap '' TERM; sleep 10; echo leaked > "${markerFile}") </dev/null >/dev/null 2>&1 & echo $! > "${pidFile}"; exit 0`,
              ],
              0,
              { cwd: root, env: { PATH: process.env["PATH"] ?? "" } },
              5_000,
              undefined,
              ctrl,
            );
          },
          { tmpRoot, controller: parityDescendantController },
        );
      } catch (error) {
        liveParityError = error;
      } finally {
        liveParityErrorSpy.mockRestore();
      }
      expect(cleanedRoot).toBeDefined();
      const descendantPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
      const parityShutdown = await parityDescendantController.shutdown();
      expect(parityShutdown.stoppedCount).toBe(1);
      if (isLinuxZombie(descendantPid)) {
        expect(liveParityError).toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (liveParityError instanceof Error) {
          expect(liveParityError.message).toContain(
            "surviving process-group descendants after close",
          );
          expect(liveParityError.message).not.toContain("process-group probe unavailable");
        }
        expect(existsSync(cleanedRoot!)).toBe(true);
        expect(parityShutdown.outcome).toBe("unconfirmed");
        expect(parityShutdown.confirmed).toBe(false);
      } else {
        expect(liveParityError).toBeUndefined();
        expect(liveParityCode).toBe(0);
        expect(existsSync(cleanedRoot!)).toBe(false);
        expect(pidExists(descendantPid)).toBe(false);
        expect(parityShutdown).toEqual({
          outcome: "terminated",
          confirmed: true,
          terminated: true,
          stoppedCount: 1,
          unconfirmed: [],
        });
      }
      await new Promise((done) => setTimeout(done, 150));
      expect(existsSync(markerFile)).toBe(false);

      const sdkPidFile = join(tmpRoot, "sdk-descendant.pid");
      const sdkMarkerFile = join(tmpRoot, "sdk-descendant.marker");
      const sdkDescendantController = new SdkLockController();
      let liveSdkError: unknown;
      try {
        await runSdkLockAsync(
          "sh",
          [
            "-c",
            `(trap '' TERM; sleep 10; echo leaked > "${sdkMarkerFile}") </dev/null >/dev/null 2>&1 & echo $! > "${sdkPidFile}"; exit 0`,
          ],
          tmpRoot,
          { PATH: process.env["PATH"] ?? "" },
          5_000,
          undefined,
          sdkDescendantController,
        );
      } catch (error) {
        liveSdkError = error;
      }
      const sdkDescendantPid = Number(readFileSync(sdkPidFile, "utf8").trim());
      expect(Number.isInteger(sdkDescendantPid) && sdkDescendantPid > 0).toBe(true);
      const sdkShutdown = await sdkDescendantController.shutdown();
      expect(sdkShutdown.stoppedCount).toBe(1);
      if (isLinuxZombie(sdkDescendantPid)) {
        expect(liveSdkError).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
        if (liveSdkError instanceof Error) {
          expect(liveSdkError.message).toContain("surviving process-group descendants after close");
          expect(liveSdkError.message).not.toContain("process-group probe unavailable");
        }
        expect(sdkShutdown.outcome).toBe("unconfirmed");
        expect(sdkShutdown.confirmed).toBe(false);
      } else {
        expect(liveSdkError).toBeUndefined();
        expect(pidExists(sdkDescendantPid)).toBe(false);
        expect(sdkShutdown).toEqual({
          outcome: "terminated",
          confirmed: true,
          terminated: true,
          stoppedCount: 1,
          unconfirmed: [],
        });
      }
      await new Promise((done) => setTimeout(done, 150));
      expect(existsSync(sdkMarkerFile)).toBe(false);

      const stuckPidFile = join(tmpRoot, "stuck-descendant.pid");
      let retainedRoot: string | undefined;
      let stuckGroupPid: number | undefined;
      const stuckController = new ParityController({
        termGraceMs: 30,
        killConfirmMs: 40,
        signalOps: {
          killProcessGroup: (pid, signal) => {
            stuckGroupPid = pid;
            if (signal === 0) {
              process.kill(-pid, 0);
              return;
            }
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
          killChild: () => false,
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const caught = await runParityMain(
          async (root, ctrl) => {
            retainedRoot = root;
            await runParityAsync(
              "sh",
              ["-c", `(sleep 10) </dev/null >/dev/null 2>&1 & echo $! > "${stuckPidFile}"; exit 0`],
              0,
              { cwd: root, env: { PATH: process.env["PATH"] ?? "" } },
              5_000,
              undefined,
              ctrl,
            );
          },
          { tmpRoot, controller: stuckController },
        ).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(ParityUnconfirmedTerminationError);
        expect(retainedRoot).toBeDefined();
        expect(existsSync(retainedRoot!)).toBe(true);
        expect(stuckController.confirmed).toBe(false);
        expect(stuckController.activeCount).toBe(1);
        expect(
          errorSpy.mock.calls.some(
            ([line]) =>
              typeof line === "string" &&
              line.includes("retaining temporary fixture directory") &&
              line.includes(retainedRoot!),
          ),
        ).toBe(true);
      } finally {
        errorSpy.mockRestore();
        if (stuckGroupPid !== undefined) {
          try {
            process.kill(-stuckGroupPid, "SIGKILL");
          } catch {}
        }
        if (existsSync(stuckPidFile)) {
          const pid = Number(readFileSync(stuckPidFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves 130/143 and genuine parity errors when fixture removal throws EACCES",
    async () => {
      const tmpRoot = tempFolder();
      const eacces = () =>
        Object.assign(new Error("EACCES: permission denied, rmdir"), { code: "EACCES" });

      for (const [signal, expectedCode] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const) {
        const controller = new ParityController();
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const code = await runParityMain(
            async (_root, ctrl) => {
              await ctrl.cancel(signal);
              ctrl.throwIfInterrupted();
            },
            {
              tmpRoot,
              controller,
              removeFixture: () => {
                throw eacces();
              },
            },
          );
          expect(code).toBe(expectedCode);
          expect(
            errorSpy.mock.calls.some(
              ([line]) =>
                typeof line === "string" &&
                line.includes("failed to remove temporary fixture directory") &&
                line.includes("EACCES"),
            ),
          ).toBe(true);
        } finally {
          errorSpy.mockRestore();
        }
      }

      const failSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          runParityMain(
            async () => {
              throw new Error("bundle --version: stdout differs from source");
            },
            {
              tmpRoot,
              removeFixture: () => {
                throw eacces();
              },
            },
          ),
        ).rejects.toThrow("bundle --version: stdout differs from source");
        expect(
          failSpy.mock.calls.some(
            ([line]) =>
              typeof line === "string" &&
              line.includes("failed to remove temporary fixture directory") &&
              line.includes("EACCES"),
          ),
        ).toBe(true);
      } finally {
        failSpy.mockRestore();
      }

      const cleanSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          runParityMain(async () => {}, {
            tmpRoot,
            removeFixture: () => {
              throw eacces();
            },
          }),
        ).rejects.toMatchObject({ code: "EACCES" });
        expect(
          cleanSpy.mock.calls.some(
            ([line]) =>
              typeof line === "string" &&
              line.includes("failed to remove temporary fixture directory") &&
              line.includes("EACCES"),
          ),
        ).toBe(true);
      } finally {
        cleanSpy.mockRestore();
      }
    },
  );

  it("preserves initiating genuine pool failure alongside collateral unconfirmed stop and retains parity fixture", async () => {
    const cwd = tempFolder();

    for (const genuineFirst of [true, false]) {
      let capturedChild: ChildProcess | undefined;
      const controller = new ParityController({
        termGraceMs: 30,
        killConfirmMs: 40,
        signalOps: {
          killProcessGroup: () => {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
          killChild: (child) => {
            capturedChild = child;
            return false;
          },
        },
      });
      const childStarted = Promise.withResolvers<void>();
      try {
        const poolErr = await runPool(
          [0, 1],
          async (index) => {
            const isGenuine = genuineFirst ? index === 0 : index === 1;
            if (isGenuine) {
              await childStarted.promise;
              controller.abort(new Error("later internal timeout"));
              throw new Error(`case ${index}: bundle --version: stdout differs from source`);
            }
            const running = runParityAsync(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              0,
              { cwd, env: process.env },
              5_000,
              undefined,
              controller,
            );
            childStarted.resolve();
            await running;
          },
          controller,
        ).catch((error: unknown) => error);

        const expectedIndex = genuineFirst ? 0 : 1;
        expect(poolErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (poolErr instanceof Error) {
          expect(poolErr.message).toContain(
            `case ${expectedIndex}: bundle --version: stdout differs from source`,
          );
          expect(poolErr.message).toContain("child termination unconfirmed");
          expect(poolErr.cause).toBeInstanceOf(Error);
          if (poolErr.cause instanceof Error) {
            expect(poolErr.cause.message).toBe(
              `case ${expectedIndex}: bundle --version: stdout differs from source`,
            );
          }
        }
        expect(controller.confirmed).toBe(false);
        const shutdown = await controller.shutdown();
        expect(shutdown.confirmed).toBe(false);
      } finally {
        await reapChild(capturedChild);
      }
    }

    if (process.platform !== "win32") {
      const tmpRoot = tempFolder();
      let capturedChild: ChildProcess | undefined;
      let capturedRoot: string | undefined;
      const controller = new ParityController({
        termGraceMs: 30,
        killConfirmMs: 40,
        signalOps: {
          killProcessGroup: () => {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
          killChild: (child) => {
            capturedChild = child;
            return false;
          },
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const childStarted = Promise.withResolvers<void>();
      try {
        const caught = await runParityMain(
          async (root, ctrl) => {
            capturedRoot = root;
            await runPool(
              [0, 1],
              async (index) => {
                if (index === 0) {
                  await childStarted.promise;
                  ctrl.abort(new Error("collateral stop trigger"));
                  throw new Error("case 0: source --version mismatch");
                }
                const running = runParityAsync(
                  process.execPath,
                  ["-e", "setInterval(() => {}, 1000)"],
                  0,
                  { cwd: root, env: process.env },
                  5_000,
                  undefined,
                  ctrl,
                );
                childStarted.resolve();
                await running;
              },
              ctrl,
            );
          },
          { tmpRoot, controller },
        ).catch((error: unknown) => error);

        expect(caught).toBeInstanceOf(ParityUnconfirmedTerminationError);
        expect(capturedRoot).toBeDefined();
        expect(existsSync(capturedRoot!)).toBe(true);
        if (caught instanceof Error) {
          expect(caught.message).toContain("case 0: source --version mismatch");
          expect(caught.message).toContain("child termination unconfirmed");
          expect(caught.message).toContain(capturedRoot!);
          expect(caught.cause).toBeInstanceOf(Error);
          if (caught.cause instanceof Error) {
            expect(caught.cause.message).toBe("case 0: source --version mismatch");
          }
        }
        expect(controller.confirmed).toBe(false);
      } finally {
        errorSpy.mockRestore();
        await reapChild(capturedChild);
      }
    }
  });

  it("keeps the event loop alive during active confirmation polling until settled or bounded deadline expires", async () => {
    const dir = tempFolder();
    const settledOut = join(dir, "settled.json");
    const timeoutOut = join(dir, "timeout.json");
    const driver = join(dir, "confirm-liveness.ts");

    writeFileSync(
      driver,
      `import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { runAsync, VerifierController } from ${JSON.stringify(BUN_PARITY_SCRIPT)};

const mode = process.argv[2];
const outFile = process.argv[3];
const cwd = process.argv[4];
const started = performance.now();
let stopStartedAt = 0;

const controller = new VerifierController({
  termGraceMs: 25,
  killConfirmMs: mode === "settle" ? 500 : 90,
  signalOps: {
    isGroupAlive: () => {
      if (stopStartedAt === 0) stopStartedAt = performance.now();
      if (mode === "settle") {
        return performance.now() - stopStartedAt < 120;
      }
      return true;
    },
  },
});

const err = await runAsync(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000)"],
  0,
  { cwd, env: process.env },
  40,
  undefined,
  controller,
).catch((caught: unknown) => caught);

const elapsedMs = performance.now() - started;
const shutdown = await controller.shutdown();
writeFileSync(
  outFile,
  JSON.stringify({
    elapsedMs,
    errorName: err instanceof Error ? err.name : typeof err,
    errorMessage: err instanceof Error ? err.message : String(err),
    confirmed: controller.confirmed,
    activeCount: controller.activeCount,
    shutdown,
  }),
);
`,
    );

    const runDriver = async (mode: "settle" | "timeout", outFile: string) => {
      const proc = spawn(
        BUN_RUNTIME,
        ["--no-env-file", "--no-install", driver, mode, outFile, dir],
        {
          cwd: dir,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      proc.stdout.resume();
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      onTestFinished(() => {
        void reapChild(proc);
      });
      const started = performance.now();
      const exited = await waitForExit(proc);
      expect(exited, stderr).toEqual({ code: 0, signal: null });
      expect(performance.now() - started).toBeLessThan(12_000);
      expect(existsSync(outFile)).toBe(true);
      return readLivenessReport(outFile);
    };

    const settledResult = await runDriver("settle", settledOut);
    expect(settledResult.elapsedMs).toBeGreaterThanOrEqual(110);
    expect(settledResult.confirmed).toBe(true);
    expect(settledResult.activeCount).toBe(0);
    expect(settledResult.errorMessage).toContain("timed out after 40 ms");
    expect(settledResult.errorMessage).not.toContain("child termination unconfirmed");
    expect(settledResult.shutdown.outcome).toBe("terminated");
    expect(settledResult.shutdown.confirmed).toBe(true);
    expect(settledResult.shutdown.terminated).toBe(true);

    const timeoutResult = await runDriver("timeout", timeoutOut);
    expect(timeoutResult.elapsedMs).toBeGreaterThanOrEqual(90);
    expect(timeoutResult.confirmed).toBe(false);
    expect(timeoutResult.activeCount).toBe(1);
    expect(timeoutResult.errorMessage).toContain("child termination unconfirmed");
    expect(timeoutResult.shutdown.outcome).toBe("unconfirmed");
    expect(timeoutResult.shutdown.confirmed).toBe(false);
    expect(timeoutResult.shutdown.terminated).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "removes signal listeners on completion and setup failure in runParityMain",
    async () => {
      const tmpRoot = tempFolder();
      const beforeInt = process.listenerCount("SIGINT");
      const beforeTerm = process.listenerCount("SIGTERM");
      const code = await runParityMain(async () => {}, { tmpRoot });
      expect(code).toBe(0);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);

      const colonRoot = join(tmpRoot, "bad:path");
      mkdirSync(colonRoot, { recursive: true });
      await expect(runParityMain(async () => {}, { tmpRoot: colonRoot })).rejects.toThrow(
        'Set TMPDIR to a folder without the PATH delimiter ":"',
      );
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    },
  );

  it("surfaces unconfirmed termination on SIGKILL failure and blocks subsequent spawns on timeout and maxBuffer overflow", async () => {
    const cwd = tempFolder();
    const env = process.env;
    let capturedChild: ChildProcess | undefined;
    const signals: Array<NodeJS.Signals> = [];
    const failingController = new ParityController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        killProcessGroup: () => {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        },
        killChild: (child, signal) => {
          capturedChild = child;
          signals.push(signal);
          return false;
        },
      },
    });
    try {
      const err = await runParityAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        0,
        { cwd, env },
        60,
        undefined,
        failingController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(ParityUnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("timed out after 60 ms");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(failingController.aborted).toBe(true);
      expect(failingController.activeCount).toBe(1);
      expect(failingController.confirmed).toBe(false);
      expect(failingController.unconfirmed).toHaveLength(1);

      const shutdown = await failingController.shutdown();
      expect(shutdown.confirmed).toBe(false);
      expect(shutdown.unconfirmed).toHaveLength(1);
      expect(failingController.activeCount).toBe(1);

      const marker = join(cwd, "blocked-after-timeout");
      await expect(
        runParityAsync(
          process.execPath,
          ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
          0,
          { cwd, env },
          5_000,
          undefined,
          failingController,
        ),
      ).rejects.toThrow("timed out after 60 ms");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await reapChild(capturedChild);
    }

    const overflowController = new ParityController();
    const overflowErr = await runParityAsync(
      process.execPath,
      ["-e", 'process.stdout.write("x".repeat(256))'],
      0,
      { cwd, env },
      5_000,
      64,
      overflowController,
    ).catch((caught: unknown) => caught);
    expect(overflowErr).toBeInstanceOf(Error);
    if (overflowErr instanceof Error) {
      expect(overflowErr.message).toContain("ENOBUFS");
    }
    expect(overflowController.aborted).toBe(true);
    expect(overflowController.activeCount).toBe(0);
    expect(overflowController.confirmed).toBe(true);
    const overflowMarker = join(cwd, "blocked-after-overflow");
    await expect(
      runParityAsync(
        process.execPath,
        ["-e", `require("node:fs").writeFileSync(${JSON.stringify(overflowMarker)}, "ran")`],
        0,
        { cwd, env },
        5_000,
        undefined,
        overflowController,
      ),
    ).rejects.toThrow("ENOBUFS");
    expect(existsSync(overflowMarker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "retains the parity fixture directory and surfaces an error when child termination cannot be confirmed",
    async () => {
      const tmpRoot = tempFolder();
      const env = { PATH: process.env["PATH"] ?? "" };
      let capturedChild: ChildProcess | undefined;
      let capturedRoot: string | undefined;
      const beforeInt = process.listenerCount("SIGINT");
      const beforeTerm = process.listenerCount("SIGTERM");
      const controller = new ParityController({
        termGraceMs: 30,
        killConfirmMs: 40,
        signalOps: {
          killProcessGroup: () => {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
          killChild: (child) => {
            capturedChild = child;
            return false;
          },
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const caught = await runParityMain(
          async (root, ctrl) => {
            capturedRoot = root;
            await runParityAsync(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              0,
              { cwd: root, env },
              60,
              undefined,
              ctrl,
            );
          },
          { tmpRoot, controller },
        ).catch((error: unknown) => error);

        expect(caught).toBeInstanceOf(ParityUnconfirmedTerminationError);
        expect(capturedRoot).toBeDefined();
        expect(existsSync(capturedRoot!)).toBe(true);
        if (caught instanceof Error) {
          expect(caught.message).toContain("child termination unconfirmed");
          expect(caught.message).toContain(capturedRoot!);
        }
        expect(controller.activeCount).toBe(1);
        expect(controller.confirmed).toBe(false);
        expect(controller.unconfirmed).toHaveLength(1);
        expect(
          errorSpy.mock.calls.some(
            ([line]) =>
              typeof line === "string" &&
              line.includes("retaining temporary fixture directory") &&
              line.includes(capturedRoot!),
          ),
        ).toBe(true);
        expect(process.listenerCount("SIGINT")).toBe(beforeInt);
        expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
      } finally {
        errorSpy.mockRestore();
        await reapChild(capturedChild);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "retains the parity fixture directory within a bounded deadline when handle stop throws or settlement hangs",
    async () => {
      const tmpRoot = tempFolder();
      let capturedRoot: string | undefined;
      const beforeInt = process.listenerCount("SIGINT");
      const beforeTerm = process.listenerCount("SIGTERM");
      const controller = new ParityController({ stopTimeoutMs: 60, settleTimeoutMs: 60 });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const started = performance.now();
      try {
        const caught = await runParityMain(
          async (root, ctrl) => {
            capturedRoot = root;
            ctrl.register({
              pid: 4242,
              label: "throwing-stop-handle",
              settled: new Promise<void>(() => {}),
              stop: () => {
                throw new Error("cannot stop child");
              },
            });
            ctrl.register({
              pid: 4243,
              label: "hanging-stop-handle",
              settled: new Promise<void>(() => {}),
              stop: () => new Promise<boolean>(() => {}),
            });
            throw new Error("work failed before shutdown");
          },
          { tmpRoot, controller },
        ).catch((error: unknown) => error);

        expect(performance.now() - started).toBeLessThan(5_000);
        expect(caught).toBeInstanceOf(ParityUnconfirmedTerminationError);
        expect(capturedRoot).toBeDefined();
        expect(existsSync(capturedRoot!)).toBe(true);
        if (caught instanceof Error) {
          expect(caught.message).toContain("cannot stop child");
          expect(caught.message).toContain("stop timed out");
          expect(caught.message).toContain(capturedRoot!);
          expect(caught.cause).toBeInstanceOf(Error);
        }
        expect(controller.activeCount).toBe(2);
        expect(controller.confirmed).toBe(false);
        expect(
          errorSpy.mock.calls.some(
            ([line]) =>
              typeof line === "string" &&
              line.includes("retaining temporary fixture directory") &&
              line.includes(capturedRoot!),
          ),
        ).toBe(true);
        expect(process.listenerCount("SIGINT")).toBe(beforeInt);
        expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "drains child output during graceful SIGTERM stop without blocking on full pipes",
    async () => {
      const cwd = tempFolder();
      const readyDir = join(cwd, "ready");
      mkdirSync(readyDir, { recursive: true });
      const readyFile = join(readyDir, "ready");
      const doneFile = join(cwd, "graceful-done");
      const env = { PATH: process.env["PATH"] ?? "" };
      const controller = new ParityController({ termGraceMs: 6_000, killConfirmMs: 500 });
      const running = runParityAsync(
        process.execPath,
        [
          "-e",
          `const fs = require("node:fs");
process.on("SIGTERM", () => {
  const chunk = "a".repeat(256 * 1024);
  process.stdout.write(chunk, () => {
    process.stderr.write(chunk, () => {
      fs.writeFileSync(${JSON.stringify(doneFile)}, "drained");
      process.exit(0);
    });
  });
});
fs.writeFileSync(${JSON.stringify(readyFile)}, "ready");
setInterval(() => {}, 1000);`,
        ],
        0,
        { cwd, env },
        10_000,
        undefined,
        controller,
      );
      await waitForFiles(readyDir, 1);
      const started = performance.now();
      const cancelPromise = controller.cancel("SIGTERM");
      await expect(running).rejects.toBeInstanceOf(ParityStopped);
      const shutdown = await cancelPromise;
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(shutdown.outcome).toBe("terminated");
      expect(shutdown.confirmed).toBe(true);
      expect(existsSync(doneFile)).toBe(true);
      expect(readFileSync(doneFile, "utf8")).toBe("drained");
      expect(controller.activeCount).toBe(0);
      expect(controller.confirmed).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "handles SIGINT on bun-parity process group with exit 130, zero surviving children, and cleanup strictly after termination",
    async () => {
      const dir = tempFolder();
      const tmpRoot = join(dir, "tmp");
      const readyDir = join(dir, "ready");
      const pidsDir = join(dir, "pids");
      const markersDir = join(dir, "markers");
      const obsFile = join(dir, "obs.txt");
      const rootFile = join(dir, "root.txt");
      for (const folder of [tmpRoot, readyDir, pidsDir, markersDir]) {
        mkdirSync(folder, { recursive: true });
      }

      const driver = join(dir, "parity-driver.ts");
      writeFileSync(
        driver,
        `import { writeFileSync } from "node:fs";
import { runAsync, runParityMain, runPool } from ${JSON.stringify(BUN_PARITY_SCRIPT)};

const readyDir = process.env["READY_DIR"]!;
const pidsDir = process.env["PIDS_DIR"]!;
const markersDir = process.env["MARKERS_DIR"]!;
const obsFile = process.env["OBS_FILE"]!;
const rootFile = process.env["ROOT_FILE"]!;
const tmpRoot = process.env["TEST_TMP_ROOT"]!;

const code = await runParityMain(
  async (root, controller) => {
    writeFileSync(rootFile, root);
    const graceful = \`
      trap '
        if [ -d "$PARITY_ROOT" ]; then echo before:exists >> "$OBS_FILE"; else echo before:missing >> "$OBS_FILE"; fi
        sleep 0.12
        if [ -d "$PARITY_ROOT" ]; then echo after:exists >> "$OBS_FILE"; else echo after:missing >> "$OBS_FILE"; fi
        exit 0
      ' TERM
      echo $$ > "$PIDS_DIR/graceful"
      echo ready > "$READY_DIR/graceful"
      sleep 2
      echo done > "$MARKERS_DIR/graceful"
    \`;
    const stubborn = \`
      trap '' TERM
      (sleep 2; echo done > "$MARKERS_DIR/grandchild") &
      echo $! > "$PIDS_DIR/grandchild"
      echo $$ > "$PIDS_DIR/stubborn"
      echo ready > "$READY_DIR/stubborn"
      sleep 2
      echo done > "$MARKERS_DIR/stubborn"
    \`;
    await runPool(
      [graceful, stubborn],
      async (script) => {
        await runAsync(
          "sh",
          ["-c", script],
          0,
          {
            cwd: root,
            env: {
              PATH: process.env["PATH"] ?? "",
              PARITY_ROOT: root,
              READY_DIR: readyDir,
              PIDS_DIR: pidsDir,
              MARKERS_DIR: markersDir,
              OBS_FILE: obsFile,
            },
          },
          10_000,
          undefined,
          controller,
        );
      },
      controller,
    );
  },
  { tmpRoot },
);
process.exit(code);
`,
      );

      const verifier = spawn(BUN_RUNTIME, ["--no-env-file", "--no-install", driver], {
        cwd: dir,
        env: {
          ...process.env,
          READY_DIR: readyDir,
          PIDS_DIR: pidsDir,
          MARKERS_DIR: markersDir,
          OBS_FILE: obsFile,
          ROOT_FILE: rootFile,
          TEST_TMP_ROOT: tmpRoot,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let stderr = "";
      verifier.stdout.resume();
      verifier.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      onTestFinished(() => {
        if (
          verifier.exitCode === null &&
          verifier.signalCode === null &&
          verifier.pid !== undefined
        ) {
          try {
            process.kill(-verifier.pid, "SIGKILL");
          } catch {}
        }
      });
      const exitPromise = waitForExit(verifier);
      expect(verifier.pid).toBeDefined();

      await waitForFiles(readyDir, 2, () => stderr);
      const started = performance.now();
      process.kill(-verifier.pid!, "SIGINT");
      const exited = await exitPromise;

      expect(performance.now() - started).toBeLessThan(8_000);
      expect(exited).toEqual({ code: 130, signal: null });

      const parityRoot = readFileSync(rootFile, "utf8").trim();
      expect(parityRoot.startsWith(tmpRoot)).toBe(true);
      expect(readFileSync(obsFile, "utf8")).toBe("before:exists\nafter:exists\n");

      const pidFiles = readdirSync(pidsDir);
      expect(pidFiles.length).toBe(3);
      const grandchildPid = Number(readFileSync(join(pidsDir, "grandchild"), "utf8").trim());
      for (const file of pidFiles) {
        if (file === "grandchild") continue;
        const pid = Number(readFileSync(join(pidsDir, file), "utf8").trim());
        expect(pidExists(pid)).toBe(false);
      }
      if (isLinuxZombie(grandchildPid)) {
        expect(existsSync(parityRoot)).toBe(true);
        expect(stderr).toContain("retaining temporary fixture directory");
      } else {
        expect(existsSync(parityRoot)).toBe(false);
        expect(pidExists(grandchildPid)).toBe(false);
      }

      await new Promise((done) => setTimeout(done, 250));
      expect(readdirSync(markersDir)).toEqual([]);
    },
  );

  it("treats non-ESRCH group probe errors such as EIO conservatively as unconfirmed and retains parity fixture", async () => {
    const cwd = tempFolder();
    const eio = () => Object.assign(new Error("kill EIO"), { code: "EIO" });

    const parityNormalController = new ParityController({
      termGraceMs: 25,
      killConfirmMs: 35,
      signalOps: {
        platform: "linux",
        killProcessGroup: (_pid, signal) => {
          if (signal === 0) throw eio();
        },
      },
    });
    const parityNormalErr = await runParityAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      0,
      { cwd, env: process.env },
      5_000,
      undefined,
      parityNormalController,
    ).catch((caught: unknown) => caught);
    expect(parityNormalErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
    if (parityNormalErr instanceof Error) {
      expect(parityNormalErr.message).toContain("process-group probe unavailable");
      expect(parityNormalErr.message).toContain("kill EIO");
      expect(parityNormalErr.message).not.toContain("surviving process-group descendants");
    }
    expect(parityNormalController.confirmed).toBe(false);
    const parityNormalShutdown = await parityNormalController.shutdown();
    expect(parityNormalShutdown.outcome).toBe("unconfirmed");
    expect(parityNormalShutdown.confirmed).toBe(false);
    expect(parityNormalShutdown.stoppedCount).toBe(1);
    expect(parityNormalShutdown.unconfirmed[0]).toContain("process-group probe unavailable");
    expect(parityNormalShutdown.unconfirmed[0]).toContain("kill EIO");

    const sdkNormalController = new SdkLockController({
      termGraceMs: 25,
      killConfirmMs: 35,
      signalOps: {
        platform: "linux",
        killProcessGroup: (_pid, signal) => {
          if (signal === 0) throw eio();
        },
      },
    });
    const sdkNormalErr = await runSdkLockAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      cwd,
      process.env,
      5_000,
      undefined,
      sdkNormalController,
    ).catch((caught: unknown) => caught);
    expect(sdkNormalErr).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
    if (sdkNormalErr instanceof Error) {
      expect(sdkNormalErr.message).toContain("process-group probe unavailable");
      expect(sdkNormalErr.message).toContain("kill EIO");
      expect(sdkNormalErr.message).not.toContain("surviving process-group descendants");
    }
    expect(sdkNormalController.confirmed).toBe(false);
    const sdkNormalShutdown = await sdkNormalController.shutdown();
    expect(sdkNormalShutdown.outcome).toBe("unconfirmed");
    expect(sdkNormalShutdown.confirmed).toBe(false);
    expect(sdkNormalShutdown.stoppedCount).toBe(1);
    expect(sdkNormalShutdown.unconfirmed[0]).toContain("process-group probe unavailable");
    expect(sdkNormalShutdown.unconfirmed[0]).toContain("kill EIO");

    let capturedSdkStopChild: ChildProcess | undefined;
    const sdkStopController = new SdkLockController({
      termGraceMs: 25,
      killConfirmMs: 35,
      signalOps: {
        platform: "linux",
        onSpawn: (child) => {
          capturedSdkStopChild = child;
        },
        killProcessGroup: (_pid, signal) => {
          if (signal === 0) throw eio();
          capturedSdkStopChild?.kill(signal);
        },
      },
    });
    try {
      const sdkStopErr = await runSdkLockAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        50,
        undefined,
        sdkStopController,
      ).catch((caught: unknown) => caught);
      expect(sdkStopErr).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
      if (sdkStopErr instanceof Error) {
        expect(sdkStopErr.message).toContain("process-group probe unavailable: kill EIO");
        expect(sdkStopErr.message).not.toContain("surviving process-group descendants");
      }
      expect(sdkStopController.confirmed).toBe(false);
      const sdkStopShutdown = await sdkStopController.shutdown();
      expect(sdkStopShutdown.outcome).toBe("unconfirmed");
      expect(sdkStopShutdown.confirmed).toBe(false);
      expect(sdkStopShutdown.stoppedCount).toBe(1);
      expect(sdkStopShutdown.unconfirmed[0]).toContain("process-group probe unavailable: kill EIO");
    } finally {
      await reapChild(capturedSdkStopChild);
    }

    if (process.platform !== "win32") {
      const tmpRoot = tempFolder();
      let capturedRoot: string | undefined;
      const parityMainController = new ParityController({
        termGraceMs: 25,
        killConfirmMs: 35,
        signalOps: {
          platform: "linux",
          killProcessGroup: (_pid, signal) => {
            if (signal === 0) throw eio();
          },
        },
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const caught = await runParityMain(
          async (root, ctrl) => {
            capturedRoot = root;
            await runParityAsync(
              process.execPath,
              ["-e", "process.exit(0)"],
              0,
              { cwd: root, env: process.env },
              5_000,
              undefined,
              ctrl,
            );
          },
          { tmpRoot, controller: parityMainController },
        ).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (caught instanceof Error) {
          expect(caught.message).toContain("process-group probe unavailable");
          expect(caught.message).toContain("kill EIO");
          expect(caught.message).not.toContain("surviving process-group descendants");
        }
        expect(capturedRoot).toBeDefined();
        expect(existsSync(capturedRoot!)).toBe(true);
        expect(parityMainController.confirmed).toBe(false);
        const mainShutdown = await parityMainController.shutdown();
        expect(mainShutdown.outcome).toBe("unconfirmed");
        expect(mainShutdown.confirmed).toBe(false);
        expect(mainShutdown.stoppedCount).toBe(1);
      } finally {
        errorSpy.mockRestore();
      }
    }
  });

  it("distinguishes unavailable group probes from surviving descendants and surfaces probe error details in both runners", async () => {
    const cwd = tempFolder();
    const esrch = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    const eperm = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const eio = Object.assign(new Error("input/output error"), { code: "EIO" });
    const unexpected = new Error("unexpected kernel status");

    for (const probe of [parityProbeProcessGroup, sdkLockProbeProcessGroup]) {
      expect(
        probe(12345, {
          platform: "linux",
          killProcessGroup: () => {
            throw esrch;
          },
        }),
      ).toEqual({ status: "gone" });
      expect(
        probe(12345, {
          platform: "linux",
          killProcessGroup: () => {},
        }),
      ).toEqual({ status: "alive" });
      expect(
        probe(12345, {
          platform: "linux",
          killProcessGroup: () => {
            throw eperm;
          },
        }),
      ).toEqual({ status: "unavailable", error: eperm });
      expect(
        probe(12345, {
          platform: "linux",
          killProcessGroup: () => {
            throw eio;
          },
        }),
      ).toEqual({ status: "unavailable", error: eio });
      expect(
        probe(12345, {
          platform: "linux",
          killProcessGroup: () => {
            throw unexpected;
          },
        }),
      ).toEqual({ status: "unavailable", error: unexpected });
      expect(
        probe(12345, {
          platform: "win32",
          killProcessGroup: () => {
            throw eperm;
          },
        }),
      ).toEqual({ status: "gone" });
    }

    for (const [probeError, expectedFragment] of [
      [eperm, "EPERM: operation not permitted"],
      [unexpected, "unexpected kernel status"],
    ] as const) {
      const parityCloseController = new ParityController({
        termGraceMs: 20,
        killConfirmMs: 30,
        signalOps: {
          platform: "linux",
          killProcessGroup: (_pid, signal) => {
            if (signal === 0) throw probeError;
          },
        },
      });
      const parityCloseErr = await runParityAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        0,
        { cwd, env: process.env },
        5_000,
        undefined,
        parityCloseController,
      ).catch((caught: unknown) => caught);
      expect(parityCloseErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
      if (parityCloseErr instanceof Error) {
        expect(parityCloseErr.message).toContain(
          `process-group probe unavailable: ${expectedFragment}`,
        );
        expect(parityCloseErr.message).not.toContain("surviving process-group descendants");
        expect(parityCloseErr.cause).toBeInstanceOf(Error);
        if (parityCloseErr.cause instanceof Error) {
          expect(parityCloseErr.cause.cause).toBe(probeError);
        }
      }
      expect(parityCloseController.confirmed).toBe(false);
      expect(parityCloseController.unconfirmed[0]).toContain(
        `process-group probe unavailable: ${expectedFragment}`,
      );

      let parityTimeoutChild: ChildProcess | undefined;
      const parityTimeoutController = new ParityController({
        termGraceMs: 20,
        killConfirmMs: 30,
        signalOps: {
          platform: "linux",
          onSpawn: (child) => {
            parityTimeoutChild = child;
          },
          killProcessGroup: (_pid, signal) => {
            if (signal === 0) throw probeError;
            parityTimeoutChild?.kill(signal);
          },
        },
      });
      try {
        const parityTimeoutErr = await runParityAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          0,
          { cwd, env: process.env },
          50,
          undefined,
          parityTimeoutController,
        ).catch((caught: unknown) => caught);
        expect(parityTimeoutErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
        if (parityTimeoutErr instanceof Error) {
          expect(parityTimeoutErr.message).toContain("timed out after 50 ms");
          expect(parityTimeoutErr.message).toContain(
            `process-group probe unavailable: ${expectedFragment}`,
          );
          expect(parityTimeoutErr.message).not.toContain("surviving process-group descendants");
        }
        expect(parityTimeoutController.confirmed).toBe(false);
        expect(parityTimeoutController.unconfirmed[0]).toContain(
          `process-group probe unavailable: ${expectedFragment}`,
        );
      } finally {
        await reapChild(parityTimeoutChild);
      }

      const sdkCloseController = new SdkLockController({
        termGraceMs: 20,
        killConfirmMs: 30,
        signalOps: {
          platform: "linux",
          killProcessGroup: (_pid, signal) => {
            if (signal === 0) throw probeError;
          },
        },
      });
      const sdkCloseErr = await runSdkLockAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        cwd,
        process.env,
        5_000,
        undefined,
        sdkCloseController,
      ).catch((caught: unknown) => caught);
      expect(sdkCloseErr).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
      if (sdkCloseErr instanceof Error) {
        expect(sdkCloseErr.message).toContain(
          `process-group probe unavailable: ${expectedFragment}`,
        );
        expect(sdkCloseErr.message).not.toContain("surviving process-group descendants");
        expect(sdkCloseErr.cause).toBeInstanceOf(Error);
        if (sdkCloseErr.cause instanceof Error) {
          expect(sdkCloseErr.cause.cause).toBe(probeError);
        }
      }
      expect(sdkCloseController.confirmed).toBe(false);
      expect(sdkCloseController.unconfirmed[0]).toContain(
        `process-group probe unavailable: ${expectedFragment}`,
      );
    }

    const parityAliveController = new ParityController({
      termGraceMs: 20,
      killConfirmMs: 30,
      signalOps: {
        platform: "linux",
        killProcessGroup: () => {},
      },
    });
    const parityAliveErr = await runParityAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      0,
      { cwd, env: process.env },
      5_000,
      undefined,
      parityAliveController,
    ).catch((caught: unknown) => caught);
    expect(parityAliveErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
    if (parityAliveErr instanceof Error) {
      expect(parityAliveErr.message).toContain("surviving process-group descendants after close");
      expect(parityAliveErr.message).not.toContain("process-group probe unavailable");
    }

    let sdkAliveTimeoutChild: ChildProcess | undefined;
    const sdkAliveTimeoutController = new SdkLockController({
      termGraceMs: 20,
      killConfirmMs: 30,
      signalOps: {
        platform: "linux",
        onSpawn: (child) => {
          sdkAliveTimeoutChild = child;
        },
        killProcessGroup: (_pid, signal) => {
          if (signal === 0) return;
          sdkAliveTimeoutChild?.kill(signal);
        },
      },
    });
    try {
      const sdkAliveTimeoutErr = await runSdkLockAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        50,
        undefined,
        sdkAliveTimeoutController,
      ).catch((caught: unknown) => caught);
      expect(sdkAliveTimeoutErr).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
      if (sdkAliveTimeoutErr instanceof Error) {
        expect(sdkAliveTimeoutErr.message).toContain("surviving process-group descendants");
        expect(sdkAliveTimeoutErr.message).not.toContain("process-group probe unavailable");
      }
    } finally {
      await reapChild(sdkAliveTimeoutChild);
    }

    let transientSawKill = false;
    const transientParityController = new ParityController({
      termGraceMs: 20,
      killConfirmMs: 60,
      signalOps: {
        platform: "linux",
        killProcessGroup: (_pid, signal) => {
          if (signal === 0) {
            if (transientSawKill) throw esrch;
            throw eio;
          }
          if (signal === "SIGKILL") transientSawKill = true;
        },
      },
    });
    const recoveredOut = await runParityAsync(
      process.execPath,
      ["-e", 'process.stdout.write("recovered")'],
      0,
      { cwd, env: process.env },
      5_000,
      undefined,
      transientParityController,
    );
    expect(recoveredOut.stdout.toString()).toBe("recovered");
    expect(await transientParityController.shutdown()).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 1,
      unconfirmed: [],
    });
  });

  it("accounts for runner-initiated normal-close descendant kills and post-spawn error kills in both runners", async () => {
    const cwd = tempFolder();

    let parityAlive = true;
    const parityCloseController = new ParityController({
      termGraceMs: 25,
      killConfirmMs: 60,
      signalOps: {
        platform: "linux",
        isGroupAlive: () => parityAlive,
        killProcessGroup: (_pid, signal) => {
          if (signal === "SIGKILL") parityAlive = false;
        },
      },
    });
    const parityOut = await runParityAsync(
      process.execPath,
      ["-e", 'process.stdout.write("ok\\n")'],
      0,
      { cwd, env: process.env },
      5_000,
      undefined,
      parityCloseController,
    );
    expect(parityOut.stdout.toString()).toBe("ok\n");
    expect(await parityCloseController.shutdown()).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 1,
      unconfirmed: [],
    });

    let sdkAlive = true;
    const sdkCloseController = new SdkLockController({
      termGraceMs: 25,
      killConfirmMs: 60,
      signalOps: {
        platform: "linux",
        isGroupAlive: () => sdkAlive,
        killProcessGroup: (_pid, signal) => {
          if (signal === "SIGKILL") sdkAlive = false;
        },
      },
    });
    const sdkOut = await runSdkLockAsync(
      process.execPath,
      ["-e", 'process.stdout.write("sdk-ok")'],
      cwd,
      process.env,
      5_000,
      undefined,
      sdkCloseController,
    );
    expect(sdkOut).toBe("sdk-ok");
    expect(await sdkCloseController.shutdown()).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 1,
      unconfirmed: [],
    });

    const parityZombieController = new ParityController({
      termGraceMs: 20,
      killConfirmMs: 30,
      signalOps: {
        platform: "linux",
        isGroupAlive: () => true,
        killProcessGroup: () => {},
      },
    });
    const parityZombieErr = await runParityAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      0,
      { cwd, env: process.env },
      5_000,
      undefined,
      parityZombieController,
    ).catch((caught: unknown) => caught);
    expect(parityZombieErr).toBeInstanceOf(ParityUnconfirmedTerminationError);
    const parityZombieShutdown = await parityZombieController.shutdown();
    expect(parityZombieShutdown.outcome).toBe("unconfirmed");
    expect(parityZombieShutdown.confirmed).toBe(false);
    expect(parityZombieShutdown.stoppedCount).toBe(1);

    let parityPostSpawnChild: ChildProcess | undefined;
    const parityErrorController = new ParityController({
      termGraceMs: 30,
      killConfirmMs: 200,
      signalOps: {
        onSpawn: (child) => {
          parityPostSpawnChild = child;
          child.emit("error", Object.assign(new Error("post-spawn EPIPE"), { code: "EPIPE" }));
        },
      },
    });
    try {
      const parityPostSpawnErr = await runParityAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        0,
        { cwd, env: process.env },
        5_000,
        undefined,
        parityErrorController,
      ).catch((caught: unknown) => caught);
      expect(parityPostSpawnErr).toBeInstanceOf(Error);
      expect(parityPostSpawnErr).not.toBeInstanceOf(ParityUnconfirmedTerminationError);
      if (parityPostSpawnErr instanceof Error) {
        expect(parityPostSpawnErr.message).toContain("post-spawn EPIPE");
      }
      expect(parityErrorController.confirmed).toBe(true);
      expect(parityErrorController.activeCount).toBe(0);
      expect(await parityErrorController.shutdown()).toEqual({
        outcome: "terminated",
        confirmed: true,
        terminated: true,
        stoppedCount: 1,
        unconfirmed: [],
      });
    } finally {
      await reapChild(parityPostSpawnChild);
    }

    let sdkPostSpawnChild: ChildProcess | undefined;
    const sdkErrorController = new SdkLockController({
      termGraceMs: 30,
      killConfirmMs: 200,
      signalOps: {
        onSpawn: (child) => {
          sdkPostSpawnChild = child;
          child.emit("error", Object.assign(new Error("sdk post-spawn EPIPE"), { code: "EPIPE" }));
        },
      },
    });
    try {
      const sdkPostSpawnErr = await runSdkLockAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        5_000,
        undefined,
        sdkErrorController,
      ).catch((caught: unknown) => caught);
      expect(sdkPostSpawnErr).toBeInstanceOf(Error);
      expect(sdkPostSpawnErr).not.toBeInstanceOf(SdkLockUnconfirmedTerminationError);
      if (sdkPostSpawnErr instanceof Error) {
        expect(sdkPostSpawnErr.message).toContain("sdk post-spawn EPIPE");
      }
      expect(sdkErrorController.confirmed).toBe(true);
      expect(sdkErrorController.activeCount).toBe(0);
      expect(await sdkErrorController.shutdown()).toEqual({
        outcome: "terminated",
        confirmed: true,
        terminated: true,
        stoppedCount: 1,
        unconfirmed: [],
      });
    } finally {
      await reapChild(sdkPostSpawnChild);
    }
  });

  it("preserves case A genuine native failure inside compareCase when source is collaterally stopped by case B timeout", async () => {
    const cwd = tempFolder();
    const controller = new ParityController({ termGraceMs: 30, killConfirmMs: 200 });
    const sourceSpawned = Promise.withResolvers<void>();
    const nativeFailed = Promise.withResolvers<void>();

    const candidates = [
      ["source", process.execPath, ["-e", "setInterval(() => {}, 1000)"]],
      ["native", process.execPath, ["-e", "process.exit(7)"]],
    ] as const;

    const cases = [
      [["--case-a"], 0, "1.2.3"],
      [["--case-b"], 0, "1.2.3"],
    ] as const;

    const poolErr = await runPool(
      cases,
      async (parityCase) => {
        if (parityCase[0][0] === "--case-a") {
          await compareCase(
            parityCase,
            candidates,
            ([name, command, prefix], _args, expected) => {
              if (name === "source") {
                const running = runParityAsync(
                  command,
                  prefix,
                  expected,
                  { cwd, env: process.env },
                  5_000,
                  undefined,
                  controller,
                );
                sourceSpawned.resolve();
                return running;
              }
              return runParityAsync(
                command,
                prefix,
                expected,
                { cwd, env: process.env },
                5_000,
                undefined,
                controller,
              ).finally(() => {
                nativeFailed.resolve();
              });
            },
            "1.2.3",
          );
          return;
        }
        await Promise.all([sourceSpawned.promise, nativeFailed.promise]);
        await runParityAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          0,
          { cwd, env: process.env },
          60,
          undefined,
          controller,
        );
      },
      controller,
    ).catch((caught: unknown) => caught);

    expect(poolErr).toBeInstanceOf(Error);
    if (poolErr instanceof Error) {
      expect(poolErr.message).toContain("exit 7, expected exit 0");
      expect(poolErr.message).not.toContain("timed out");
    }
    const shutdown = await controller.shutdown();
    expect(shutdown.outcome).toBe("terminated");
    expect(shutdown.confirmed).toBe(true);
    expect(shutdown.stoppedCount).toBeGreaterThanOrEqual(2);

    const diffController = new ParityController();
    diffController.abort(new Error("other case timeout"));
    await expect(
      compareCase(
        [["--help"], 0, "docks-kit <subcommand> [flags]"],
        [
          ["source", "bun", ["src"]],
          ["bundle", "bun", ["dist"]],
          ["native", "native", []],
        ],
        ([name]) => {
          if (name === "source") {
            return Promise.resolve({
              stdout: Buffer.from("docks-kit <subcommand> [flags]\n"),
              stderr: Buffer.alloc(0),
            });
          }
          if (name === "bundle") {
            return runParityAsync(
              process.execPath,
              ["-e", "process.exit(0)"],
              0,
              { cwd, env: process.env },
              5_000,
              undefined,
              diffController,
            );
          }
          return Promise.resolve({
            stdout: Buffer.from("docks-kit <subcommand> [flags] mismatch\n"),
            stderr: Buffer.alloc(0),
          });
        },
        "1.2.3",
      ),
    ).rejects.toThrow("native --help: stdout differs from source");
  });
});

describe("sdk-lock-verify async runner and base file loading", () => {
  it.skipIf(process.platform === "win32")(
    "settles near the timeout deadline and confirms process-group termination even when a grandchild retains stdout/stderr",
    async () => {
      const cwd = tempFolder();
      const pidFile = join(cwd, "pids");
      const markerFile = join(cwd, "marker");
      const started = performance.now();
      const err = await runSdkLockAsync(
        "sh",
        [
          "-c",
          `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; sleep 30`,
        ],
        cwd,
        { PATH: process.env["PATH"] ?? "" },
        500,
      ).catch((caught: unknown) => caught);
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(err).toBeInstanceOf(Error);
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      const [grandchildPid, directPid] = pids;
      expect(pidExists(directPid)).toBe(false);
      if (isLinuxZombie(grandchildPid)) {
        expect(err).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
        if (err instanceof Error) {
          expect(err.message).toContain("did not end within 0.5 s");
          expect(err.message).toContain("surviving process-group descendants");
        }
      } else {
        expect(err).not.toBeInstanceOf(SdkLockUnconfirmedTerminationError);
        if (err instanceof Error) {
          expect(err.message).toContain("did not end within 0.5 s");
        }
        expect(pidExists(grandchildPid)).toBe(false);
      }
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "enforces maxBuffer on stdout and stderr with ENOBUFS",
    async () => {
      const cwd = tempFolder();
      const env = { PATH: process.env["PATH"] ?? "" };
      await expect(
        runSdkLockAsync(
          process.execPath,
          ["-e", 'process.stdout.write("x".repeat(256))'],
          cwd,
          env,
          5_000,
          64,
        ),
      ).rejects.toMatchObject({ code: "ENOBUFS" });

      await expect(
        runSdkLockAsync(
          process.execPath,
          ["-e", 'process.stderr.write("y".repeat(256))'],
          cwd,
          env,
          5_000,
          64,
        ),
      ).rejects.toMatchObject({ code: "ENOBUFS" });

      const pidFile = join(cwd, "overflow-pids");
      const markerFile = join(cwd, "overflow-marker");
      const stubbornErr = await runSdkLockAsync(
        "sh",
        [
          "-c",
          `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; printf '%0256d' 0; sleep 30`,
        ],
        cwd,
        env,
        5_000,
        64,
      ).catch((caught: unknown) => caught);
      const pids = readFileSync(pidFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number(line));
      expect(pids.length).toBe(2);
      const [grandchildPid, directPid] = pids;
      expect(pidExists(directPid)).toBe(false);
      if (isLinuxZombie(grandchildPid)) {
        expect(stubbornErr).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
        if (stubbornErr instanceof Error) {
          expect(stubbornErr.message).toContain("ENOBUFS");
          expect(stubbornErr.message).toContain("surviving process-group descendants");
          expect(stubbornErr.cause).toMatchObject({ code: "ENOBUFS" });
        }
      } else {
        expect(stubbornErr).not.toBeInstanceOf(SdkLockUnconfirmedTerminationError);
        expect(stubbornErr).toMatchObject({ code: "ENOBUFS" });
        expect(pidExists(grandchildPid)).toBe(false);
      }
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it("reports manifest read and validation failures before lock read failures", async () => {
    const manifestRead = Promise.withResolvers<string>();
    const lockRead = Promise.withResolvers<string>();
    const reading = loadBaseSdkFiles(
      () => manifestRead.promise,
      () => lockRead.promise,
      "@oh-my-pi/",
      "20.0.0",
    );
    lockRead.reject(new Error("lock missing"));
    manifestRead.reject(new Error("manifest missing"));
    await expect(reading).rejects.toThrow("manifest missing");

    await expect(
      loadBaseSdkFiles(
        () => Promise.resolve("not-json"),
        () => Promise.reject(new Error("lock missing")),
        "@oh-my-pi/",
        "20.0.0",
      ),
    ).rejects.toBeInstanceOf(SyntaxError);

    await expect(
      loadBaseSdkFiles(
        () => Promise.resolve("null"),
        () => Promise.reject(new Error("lock missing")),
        "@oh-my-pi/",
        "20.0.0",
      ),
    ).rejects.toThrow("the base cli/sdk-check/package.json is null");

    await expect(
      loadBaseSdkFiles(
        () => Promise.resolve('{"devDependencies":{"@oh-my-pi/pi-ai":"19.0.0"}}'),
        () => Promise.reject(new Error("lock missing")),
        "@oh-my-pi/",
        "20.0.0",
      ),
    ).rejects.toThrow("lock missing");

    const ok = await loadBaseSdkFiles(
      () => Promise.resolve('{"devDependencies":{"@oh-my-pi/pi-ai":"19.0.0","zod":"4.0.0"}}'),
      () => Promise.resolve("{}"),
      "@oh-my-pi/",
      "20.0.0",
    );
    expect(ok).toEqual({
      manifest: { devDependencies: { "@oh-my-pi/pi-ai": "20.0.0", zod: "4.0.0" } },
      lock: "{}",
    });
  });

  it("removes signal listeners on completion and maps SIGTERM to 143", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");

    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const completedController = new SdkLockController();
    let code: number;
    try {
      code = await runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          out,
        ],
        {
          cwd: dir,
          controller: completedController,
          run: async (command, args) => {
            throw new Error(`${command} ${args.join(" ")} exited 1`);
          },
        },
      );
    } finally {
      logSpy.mockRestore();
    }
    expect(code).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    const completedShutdown = await completedController.shutdown();
    expect(completedShutdown).toEqual({
      outcome: "completed",
      confirmed: true,
      terminated: false,
      stoppedCount: 0,
      unconfirmed: [],
    });

    const controller = new SdkLockController();
    const shutdown = await controller.cancel("SIGTERM");
    expect(shutdown).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 0,
      unconfirmed: [],
    });
    expect(controller.exitCode).toBe(143);
    expect(controller.reason).toBeInstanceOf(SdkLockStopped);
    expect(controller.activeCount).toBe(0);
    await expect(
      runSdkLockAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        dir,
        process.env,
        5_000,
        undefined,
        controller,
      ),
    ).rejects.toBeInstanceOf(SdkLockStopped);
  });

  it("cancels non-success and aborted HTTP response bodies in fetchAttestationJson", async () => {
    for (const status of [404, 500]) {
      const controller = new SdkLockController();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("error body"));
        },
        cancel() {
          cancelled = true;
        },
      });
      const result = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        controller,
        async () => new Response(body, { status }),
      );
      expect(result).toEqual({ ok: false, status, body: undefined });
      expect(cancelled).toBe(true);
    }

    const abortController = new SdkLockController();
    let abortedBodyCancelled = false;
    const abortedBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        abortedBodyCancelled = true;
      },
    });
    await expect(
      fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        abortController,
        async () => {
          void abortController.cancel("SIGINT");
          return new Response(abortedBody, { status: 200 });
        },
      ),
    ).rejects.toBeInstanceOf(SdkLockStopped);
    expect(abortedBodyCancelled).toBe(true);

    const hungStatusController = new SdkLockController();
    const activeAbortListeners = new Set<EventListenerOrEventListenerObject>();
    const origAdd = hungStatusController.signal.addEventListener.bind(hungStatusController.signal);
    const origRemove = hungStatusController.signal.removeEventListener.bind(
      hungStatusController.signal,
    );
    const addSpy = vi
      .spyOn(hungStatusController.signal, "addEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort" && listener !== null) activeAbortListeners.add(listener);
        origAdd(type, listener, options);
      });
    const removeSpy = vi
      .spyOn(hungStatusController.signal, "removeEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "abort" && listener !== null) activeAbortListeners.delete(listener);
        origRemove(type, listener, options);
      });
    try {
      const hungStatusBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("hung"));
        },
        cancel() {
          return new Promise<void>(() => {});
        },
      });
      const statusStarted = performance.now();
      const hungStatusResult = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        80,
        hungStatusController,
        async () => new Response(hungStatusBody, { status: 404 }),
      );
      expect(performance.now() - statusStarted).toBeLessThan(5_000);
      expect(hungStatusResult).toEqual({ ok: false, status: 404, body: undefined });
      expect(addSpy.mock.calls.some(([type]) => type === "abort")).toBe(true);
      expect(activeAbortListeners.size).toBe(0);

      const resolvingBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("done"));
        },
        cancel() {
          return Promise.resolve();
        },
      });
      const resolvedResult = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        hungStatusController,
        async () => new Response(resolvingBody, { status: 500 }),
      );
      expect(resolvedResult).toEqual({ ok: false, status: 500, body: undefined });
      expect(activeAbortListeners.size).toBe(0);

      const abortMidCancelBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("hung"));
        },
        cancel() {
          void hungStatusController.cancel("SIGINT");
          return new Promise<void>(() => {});
        },
      });
      const midAbortResult = await fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        5_000,
        hungStatusController,
        async () => new Response(abortMidCancelBody, { status: 404 }),
      );
      expect(midAbortResult).toEqual({ ok: false, status: 404, body: undefined });
      expect(activeAbortListeners.size).toBe(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }

    const hungAbortController = new SdkLockController({ closeConfirmMs: 40 });
    const hungAbortBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        return new Promise<void>(() => {});
      },
    });
    const abortStarted = performance.now();
    await expect(
      fetchAttestationJson(
        "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0",
        10_000,
        hungAbortController,
        async () => {
          void hungAbortController.cancel("SIGINT");
          return new Response(hungAbortBody, { status: 200 });
        },
      ),
    ).rejects.toBeInstanceOf(SdkLockStopped);
    expect(performance.now() - abortStarted).toBeLessThan(5_000);
  });

  it("preserves entry A genuine pack failure when entry B times out and marks collaterally stopped entries incomplete", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const controller = new SdkLockController({ termGraceMs: 30, killConfirmMs: 40 });
    const baseManifest = JSON.stringify({
      name: "sdk-check",
      dependencies: {
        "@test/a": "0.9.0",
        "@test/b": "0.9.0",
        "@test/c": "0.9.0",
        "@test/d": "0.9.0",
        "@test/e": "0.9.0",
        "@test/f": "0.9.0",
        "@test/g": "0.9.0",
      },
    });
    const baseLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@0.9.0", "", {}, "sha512-old"],
        "@test/b": ["@test/b@0.9.0", "", {}, "sha512-old"],
        "@test/c": ["@test/c@0.9.0", "", {}, "sha512-old"],
        "@test/d": ["@test/d@0.9.0", "", {}, "sha512-old"],
        "@test/e": ["@test/e@0.9.0", "", {}, "sha512-old"],
        "@test/f": ["@test/f@0.9.0", "", {}, "sha512-old"],
        "@test/g": ["@test/g@0.9.0", "", {}, "sha512-old"],
      },
    });
    const updatedLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@1.0.0", "", {}, "sha512-new"],
        "@test/b": ["@test/b@1.0.0", "", {}, "sha512-new"],
        "@test/c": ["@test/c@1.0.0", "", {}, "sha512-new"],
        "@test/d": ["@test/d@1.0.0", "", {}, "sha512-new"],
        "@test/e": ["@test/e@1.0.0", "", {}, "sha512-new"],
        "@test/f": ["@test/f@1.0.0", "", {}, "sha512-new"],
        "@test/g": ["@test/g@1.0.0", "", {}, "sha512-new"],
      },
    });

    const aPackFailed = Promise.withResolvers<void>();
    const logs: Array<string> = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });

    const mockRun = async (
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
    ): Promise<string> => {
      if (command === "git" && args[1]?.endsWith("package.json")) return baseManifest;
      if (command === "git" && args[1]?.endsWith("bun.lock")) return baseLock;
      if (args[0] === "install") {
        writeFileSync(join(cwd, "bun.lock"), updatedLock);
        return "";
      }
      if (command === "npm" && args[0] === "pack") {
        const spec = args[1] ?? "";
        if (spec === "@test/a@1.0.0") {
          aPackFailed.resolve();
          throw new Error("npm pack @test/a@1.0.0 exited 1: npm error code E404");
        }
        if (spec === "@test/b@1.0.0") {
          await aPackFailed.promise;
          return runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            80,
            undefined,
            controller,
          );
        }
        return runSdkLockAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          cwd,
          process.env,
          5_000,
          undefined,
          controller,
        );
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const mockFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null) return;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });

    let code: number;
    try {
      code = await runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          out,
        ],
        { cwd: dir, controller, run: mockRun, fetch: mockFetch },
      );
    } finally {
      logSpy.mockRestore();
    }

    expect(code).toBe(1);
    expect(controller.confirmed).toBe(true);
    expect(controller.activeCount).toBe(0);
    const lineA = logs.find((line) => line.includes("@test/a@1.0.0"));
    const lineB = logs.find((line) => line.includes("@test/b@1.0.0"));
    const lineC = logs.find((line) => line.includes("@test/c@1.0.0"));
    const lineG = logs.find((line) => line.includes("@test/g@1.0.0"));
    const summary = logs.find((line) => line.startsWith("sdk lock: aborted ("));
    expect(lineA).toBe(
      "FAIL entry @test/a@1.0.0: npm pack @test/a@1.0.0 exited 1: npm error code E404",
    );
    expect(lineB).toContain("FAIL entry @test/b@1.0.0:");
    expect(lineB).toContain("did not end within");
    expect(lineC).toBe("incomplete entry @test/c@1.0.0: stopped before completion");
    expect(lineG).toBeUndefined();
    expect(summary).toContain("2 failed");
    expect(summary).toContain("4 incomplete");
    expect(summary).toContain("1 unattempted");
  });

  it.skipIf(process.platform === "win32")(
    "handles SIGINT on sdk-lock-verify process group with exit 130 and zero surviving children",
    async () => {
      const dir = tempFolder();
      const bin = join(dir, "bin");
      const out = join(dir, "out");
      const readyDir = join(dir, "ready");
      const pidsDir = join(dir, "pids");
      const markersDir = join(dir, "markers");
      const obsFile = join(dir, "obs.txt");
      for (const folder of [bin, readyDir, pidsDir, markersDir]) {
        mkdirSync(folder, { recursive: true });
      }

      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
set -eu
case "$*" in
  *package.json)
    trap '
      if [ -d "$OUT_DIR" ]; then echo before:exists >> "$OBS_FILE"; else echo before:missing >> "$OBS_FILE"; fi
      sleep 0.12
      if [ -d "$OUT_DIR" ]; then echo after:exists >> "$OBS_FILE"; else echo after:missing >> "$OBS_FILE"; fi
      exit 0
    ' TERM
    echo $$ > "$PIDS_DIR/manifest"
    echo ready > "$READY_DIR/manifest"
    sleep 2
    echo done > "$MARKERS_DIR/manifest"
    ;;
  *bun.lock)
    trap '' TERM
    (sleep 2; echo done > "$MARKERS_DIR/grandchild") &
    echo $! > "$PIDS_DIR/grandchild"
    echo $$ > "$PIDS_DIR/lock"
    echo ready > "$READY_DIR/lock"
    sleep 2
    echo done > "$MARKERS_DIR/lock"
    ;;
  *)
    exit 1
    ;;
esac
`,
        { mode: 0o755 },
      );

      const verifier = spawn(
        BUN_RUNTIME,
        [
          "--no-env-file",
          "--no-install",
          SDK_LOCK_SCRIPT,
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          out,
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
            OUT_DIR: out,
            READY_DIR: readyDir,
            PIDS_DIR: pidsDir,
            MARKERS_DIR: markersDir,
            OBS_FILE: obsFile,
          },
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        },
      );
      let stderr = "";
      verifier.stdout.resume();
      verifier.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      onTestFinished(() => {
        if (
          verifier.exitCode === null &&
          verifier.signalCode === null &&
          verifier.pid !== undefined
        ) {
          try {
            process.kill(-verifier.pid, "SIGKILL");
          } catch {}
        }
      });
      const exitPromise = waitForExit(verifier);
      expect(verifier.pid).toBeDefined();

      await waitForFiles(readyDir, 2, () => stderr);
      const started = performance.now();
      process.kill(-verifier.pid!, "SIGINT");
      const exited = await exitPromise;

      expect(performance.now() - started).toBeLessThan(8_000);
      expect(exited).toEqual({ code: 130, signal: null });
      expect(readFileSync(obsFile, "utf8")).toBe("before:exists\nafter:exists\n");

      const pidFiles = readdirSync(pidsDir);
      expect(pidFiles.length).toBe(3);
      const grandchildPid = Number(readFileSync(join(pidsDir, "grandchild"), "utf8").trim());
      for (const file of pidFiles) {
        if (file === "grandchild") continue;
        const pid = Number(readFileSync(join(pidsDir, file), "utf8").trim());
        expect(pidExists(pid)).toBe(false);
      }
      if (isLinuxZombie(grandchildPid)) {
        expect(stderr).toContain("child termination could not be confirmed");
      } else {
        expect(pidExists(grandchildPid)).toBe(false);
      }

      await new Promise((done) => setTimeout(done, 250));
      expect(readdirSync(markersDir)).toEqual([]);
    },
  );

  it("aborts the underlying fetch AbortSignal when sdk-lock-verify is cancelled", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const controller = new SdkLockController();
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");

    const fetchStarted = Promise.withResolvers<void>();
    let capturedSignal: AbortSignal | undefined;
    let capturedUrl: string | undefined;

    const baseManifest = JSON.stringify({
      name: "sdk-check",
      dependencies: { "@test/pkg": "0.9.0" },
    });
    const baseLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/pkg": ["@test/pkg@0.9.0", "", {}, "sha512-old"],
      },
    });
    const updatedLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/pkg": ["@test/pkg@1.0.0", "", {}, "sha512-new"],
      },
    });

    const mockRun = async (
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
    ): Promise<string> => {
      if (command === "git" && args[1]?.endsWith("package.json")) return baseManifest;
      if (command === "git" && args[1]?.endsWith("bun.lock")) return baseLock;
      if (args[0] === "install") {
        writeFileSync(join(cwd, "bun.lock"), updatedLock);
        return "";
      }
      if (command === "npm" && args[0] === "pack") {
        await new Promise<void>((_, reject) => {
          controller.signal.addEventListener(
            "abort",
            () => reject(controller.reason ?? new SdkLockStopped("SIGINT", 130)),
            { once: true },
          );
        });
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const mockFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      capturedSignal = init?.signal ?? undefined;
      fetchStarted.resolve();
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null) return;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };

    const running = runSdkLockMain(
      [
        "--base",
        "HEAD",
        "--version",
        "1.0.0",
        "--scope",
        "@test/",
        "--repo",
        "o/r",
        "--workflow",
        "w.yml",
        "--source-ref",
        "refs/heads/main",
        "--commit",
        "deadbeef",
        "--out",
        out,
      ],
      { cwd: dir, controller, run: mockRun, fetch: mockFetch },
    );

    await fetchStarted.promise;
    expect(capturedUrl).toBe("https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0");
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    void controller.cancel("SIGINT");
    expect(capturedSignal!.aborted).toBe(true);

    const code = await running;
    expect(code).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);

    const timeoutController = new SdkLockController();
    await expect(
      fetchAttestationJson(
        "https://example.invalid/attest",
        50,
        timeoutController,
        (_input, init) => {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          });
        },
      ),
    ).rejects.toThrow("https://example.invalid/attest did not answer within 0.05 s");
  });

  it("restores SIGINT and SIGTERM listeners when sdk-lock-verify output setup fails", async () => {
    const dir = tempFolder();
    const blockedOut = join(dir, "blocked-out");
    writeFileSync(blockedOut, "file-not-directory");
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");

    await expect(
      runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          blockedOut,
        ],
        { cwd: dir },
      ),
    ).rejects.toThrow();

    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
  });

  it("surfaces unconfirmed termination on SIGKILL failure and blocks subsequent spawns on timeout and maxBuffer overflow", async () => {
    const cwd = tempFolder();
    const env = process.env;
    let capturedChild: ChildProcess | undefined;
    const signals: Array<NodeJS.Signals> = [];
    const failingController = new SdkLockController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        killProcessGroup: () => {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        },
        killChild: (child, signal) => {
          capturedChild = child;
          signals.push(signal);
          return false;
        },
      },
    });
    try {
      const err = await runSdkLockAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        env,
        60,
        undefined,
        failingController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(SdkLockUnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("did not end within 0.06 s");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(failingController.aborted).toBe(true);
      expect(failingController.activeCount).toBe(1);
      expect(failingController.confirmed).toBe(false);
      expect(failingController.unconfirmed).toHaveLength(1);

      const shutdown = await failingController.shutdown();
      expect(shutdown.confirmed).toBe(false);
      expect(shutdown.unconfirmed).toHaveLength(1);
      expect(failingController.activeCount).toBe(1);

      const marker = join(cwd, "sdk-blocked-after-timeout");
      await expect(
        runSdkLockAsync(
          process.execPath,
          ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
          cwd,
          env,
          5_000,
          undefined,
          failingController,
        ),
      ).rejects.toThrow("did not end within 0.06 s");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await reapChild(capturedChild);
    }

    const overflowController = new SdkLockController();
    await expect(
      runSdkLockAsync(
        process.execPath,
        ["-e", 'process.stdout.write("x".repeat(256))'],
        cwd,
        env,
        5_000,
        64,
        overflowController,
      ),
    ).rejects.toMatchObject({ code: "ENOBUFS" });
    expect(overflowController.aborted).toBe(true);
    expect(overflowController.activeCount).toBe(0);
    expect(overflowController.confirmed).toBe(true);
    const overflowMarker = join(cwd, "sdk-blocked-after-overflow");
    await expect(
      runSdkLockAsync(
        process.execPath,
        ["-e", `require("node:fs").writeFileSync(${JSON.stringify(overflowMarker)}, "ran")`],
        cwd,
        env,
        5_000,
        undefined,
        overflowController,
      ),
    ).rejects.toMatchObject({ code: "ENOBUFS" });
    expect(existsSync(overflowMarker)).toBe(false);

    const out = join(cwd, "unconfirmed-main-out");
    const mainController = new SdkLockController();
    const settledGate = Promise.withResolvers<void>();
    mainController.register({
      pid: 999_999,
      label: "stubborn-handle",
      settled: settledGate.promise,
      stop: async () => {
        settledGate.resolve();
        return false;
      },
    });
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          out,
        ],
        {
          cwd,
          controller: mainController,
          run: async () => {
            throw new Error("simulated lock failure");
          },
        },
      );
      expect(code).toBe(1);
      expect(mainController.activeCount).toBe(1);
      expect(mainController.confirmed).toBe(false);
      expect(
        errorSpy.mock.calls.some(
          ([line]) =>
            typeof line === "string" &&
            line.includes("child termination could not be confirmed") &&
            line.includes("stubborn-handle"),
        ),
      ).toBe(true);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    } finally {
      errorSpy.mockRestore();
    }

    const hungOut = join(cwd, "hung-main-out");
    const hungController = new SdkLockController({ stopTimeoutMs: 60, settleTimeoutMs: 60 });
    hungController.register({
      pid: 999_998,
      label: "throwing-sdk-handle",
      settled: new Promise<void>(() => {}),
      stop: () => {
        throw new Error("sdk stop threw");
      },
    });
    hungController.register({
      pid: 999_997,
      label: "hanging-sdk-handle",
      settled: new Promise<void>(() => {}),
      stop: () => new Promise<boolean>(() => {}),
    });
    const hungErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hungLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const hungStarted = performance.now();
    try {
      const hungCode = await runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          hungOut,
        ],
        {
          cwd,
          controller: hungController,
          run: async () => {
            throw new Error("simulated lock failure");
          },
        },
      );
      expect(performance.now() - hungStarted).toBeLessThan(5_000);
      expect(hungCode).toBe(1);
      expect(hungController.activeCount).toBe(2);
      expect(hungController.confirmed).toBe(false);
      expect(
        hungErrorSpy.mock.calls.some(
          ([line]) =>
            typeof line === "string" &&
            line.includes("sdk stop threw") &&
            line.includes("stop timed out"),
        ),
      ).toBe(true);
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    } finally {
      hungErrorSpy.mockRestore();
      hungLogSpy.mockRestore();
    }
  });

  it("keeps the event loop alive during sdk-lock-verify confirmation polling until settled or bounded deadline expires", async () => {
    const dir = tempFolder();
    const outFile = join(dir, "sdk-confirm.json");
    const driver = join(dir, "sdk-confirm-liveness.ts");

    writeFileSync(
      driver,
      `import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { runAsync, VerifierController } from ${JSON.stringify(SDK_LOCK_SCRIPT)};

const outFile = process.argv[2];
const cwd = process.argv[3];
const started = performance.now();
let stopStartedAt = 0;

const controller = new VerifierController({
  termGraceMs: 25,
  killConfirmMs: 500,
  signalOps: {
    isGroupAlive: () => {
      if (stopStartedAt === 0) stopStartedAt = performance.now();
      return performance.now() - stopStartedAt < 120;
    },
  },
});

const err = await runAsync(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000)"],
  cwd,
  process.env,
  40,
  undefined,
  controller,
).catch((caught: unknown) => caught);

const elapsedMs = performance.now() - started;
const shutdown = await controller.shutdown();
writeFileSync(
  outFile,
  JSON.stringify({
    elapsedMs,
    errorMessage: err instanceof Error ? err.message : String(err),
    confirmed: controller.confirmed,
    activeCount: controller.activeCount,
    shutdown,
  }),
);
`,
    );

    const proc = spawn(BUN_RUNTIME, ["--no-env-file", "--no-install", driver, outFile, dir], {
      cwd: dir,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stdout.resume();
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    onTestFinished(() => {
      void reapChild(proc);
    });
    const started = performance.now();
    const exited = await waitForExit(proc);
    expect(exited, stderr).toEqual({ code: 0, signal: null });
    expect(performance.now() - started).toBeLessThan(12_000);
    expect(existsSync(outFile)).toBe(true);

    const result = readLivenessReport(outFile);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(110);
    expect(result.confirmed).toBe(true);
    expect(result.activeCount).toBe(0);
    expect(result.errorMessage).toContain("did not end within 0.04 s");
    expect(result.shutdown.outcome).toBe("terminated");
    expect(result.shutdown.confirmed).toBe(true);
    expect(result.shutdown.terminated).toBe(true);
  });

  it("flushes completed SDK ok, FAIL, incomplete, and unattempted diagnostics on external SIGINT and SIGTERM while exiting 130 and 143", async () => {
    for (const [signal, expectedCode] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const dir = tempFolder();
      const out = join(dir, "out");
      const controller = new SdkLockController({ termGraceMs: 30, killConfirmMs: 100 });
      const okBytes = Buffer.from("verified-tarball-bytes");
      const okIntegrity = `sha512-${createHash("sha512").update(okBytes).digest("base64")}`;
      const okHex = createHash("sha512").update(okBytes).digest("hex");

      const baseManifest = JSON.stringify({
        name: "sdk-check",
        dependencies: {
          "@test/ok": "0.9.0",
          "@test/a": "0.9.0",
          "@test/b": "0.9.0",
          "@test/c": "0.9.0",
          "@test/d": "0.9.0",
          "@test/e": "0.9.0",
          "@test/f": "0.9.0",
          "@test/g": "0.9.0",
          "@test/h": "0.9.0",
        },
      });
      const baseLock = JSON.stringify({
        lockfileVersion: 1,
        packages: {
          "@test/ok": ["@test/ok@0.9.0", "", {}, "sha512-old"],
          "@test/a": ["@test/a@0.9.0", "", {}, "sha512-old"],
          "@test/b": ["@test/b@0.9.0", "", {}, "sha512-old"],
          "@test/c": ["@test/c@0.9.0", "", {}, "sha512-old"],
          "@test/d": ["@test/d@0.9.0", "", {}, "sha512-old"],
          "@test/e": ["@test/e@0.9.0", "", {}, "sha512-old"],
          "@test/f": ["@test/f@0.9.0", "", {}, "sha512-old"],
          "@test/g": ["@test/g@0.9.0", "", {}, "sha512-old"],
          "@test/h": ["@test/h@0.9.0", "", {}, "sha512-old"],
        },
      });
      const updatedLock = JSON.stringify({
        lockfileVersion: 1,
        packages: {
          "@test/ok": ["@test/ok@1.0.0", "", {}, okIntegrity],
          "@test/a": ["@test/a@1.0.0", "", {}, "sha512-new"],
          "@test/b": ["@test/b@1.0.0", "", {}, "sha512-new"],
          "@test/c": ["@test/c@1.0.0", "", {}, "sha512-new"],
          "@test/d": ["@test/d@1.0.0", "", {}, "sha512-new"],
          "@test/e": ["@test/e@1.0.0", "", {}, "sha512-new"],
          "@test/f": ["@test/f@1.0.0", "", {}, "sha512-new"],
          "@test/g": ["@test/g@1.0.0", "", {}, "sha512-new"],
          "@test/h": ["@test/h@1.0.0", "", {}, "sha512-new"],
        },
      });

      const okFinished = Promise.withResolvers<void>();
      const aFailed = Promise.withResolvers<void>();
      const inflightStarted = Promise.withResolvers<void>();
      let startedInflight = 0;

      const logs: Array<string> = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
        logs.push(args.map((arg) => String(arg)).join(" "));
      });

      const mockRun = async (
        command: string,
        args: ReadonlyArray<string>,
        cwd: string,
      ): Promise<string> => {
        if (command === "git" && args[1]?.endsWith("package.json")) return baseManifest;
        if (command === "git" && args[1]?.endsWith("bun.lock")) return baseLock;
        if (args[0] === "install") {
          writeFileSync(join(cwd, "bun.lock"), updatedLock);
          return "";
        }
        if (command === "npm" && args[0] === "pack") {
          const spec = args[1] ?? "";
          if (spec === "@test/ok@1.0.0") {
            const tgzDir = args[args.indexOf("--pack-destination") + 1] ?? cwd;
            writeFileSync(join(tgzDir, "ok.tgz"), okBytes);
            return JSON.stringify([{ filename: "ok.tgz" }]);
          }
          if (spec === "@test/a@1.0.0") {
            aFailed.resolve();
            throw new Error("npm pack @test/a@1.0.0 exited 1: npm error code E404");
          }
          startedInflight += 1;
          if (startedInflight >= 6) inflightStarted.resolve();
          return runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            5_000,
            undefined,
            controller,
          );
        }
        if (command === "gh" && args[0] === "attestation") {
          okFinished.resolve();
          return JSON.stringify([
            {
              verificationResult: {
                statement: {
                  subject: [{ name: "pkg:npm/%40test/ok@1.0.0", digest: { sha512: okHex } }],
                },
              },
            },
          ]);
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      };

      const mockFetch = async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/@test/ok@1.0.0")) {
          return new Response(
            JSON.stringify({
              attestations: [
                { predicateType: "https://slsa.dev/provenance/v1", bundle: { mock: true } },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/@test/a@1.0.0")) {
          return new Response("not found", { status: 404 });
        }
        return new Promise<Response>((_resolve, reject) => {
          const abortSignal = init?.signal;
          if (abortSignal === undefined || abortSignal === null) return;
          if (abortSignal.aborted) {
            reject(abortSignal.reason);
            return;
          }
          abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
        });
      };

      let code: number;
      try {
        const running = runSdkLockMain(
          [
            "--base",
            "HEAD",
            "--version",
            "1.0.0",
            "--scope",
            "@test/",
            "--repo",
            "o/r",
            "--workflow",
            "w.yml",
            "--source-ref",
            "refs/heads/main",
            "--commit",
            "deadbeef",
            "--out",
            out,
          ],
          { cwd: dir, controller, run: mockRun, fetch: mockFetch },
        );
        await Promise.all([okFinished.promise, aFailed.promise, inflightStarted.promise]);
        await new Promise((done) => setTimeout(done, 25));
        void controller.cancel(signal);
        code = await running;
      } finally {
        logSpy.mockRestore();
      }

      expect(code).toBe(expectedCode);
      expect(controller.confirmed).toBe(true);
      expect(controller.activeCount).toBe(0);
      expect(logs).toContain("ok entry @test/ok@1.0.0");
      expect(logs).toContain(
        "FAIL entry @test/a@1.0.0: npm pack @test/a@1.0.0 exited 1: npm error code E404",
      );
      expect(
        logs.some((line) => line.startsWith("incomplete entry @test/") && line.includes("stopped")),
      ).toBe(true);
      expect(logs.find((line) => line.includes("@test/h@1.0.0"))).toBeUndefined();
      const summary = logs.find((line) =>
        line.startsWith(`sdk lock: aborted (stopped by ${signal}`),
      );
      expect(summary).toBeDefined();
      expect(summary).toContain("1 ok");
      expect(summary).toContain("1 failed");
      expect(summary).toContain("6 incomplete");
      expect(summary).toContain("1 unattempted");
    }
  });

  it("classifies an SDK entry as failed when HTTP fetch fails genuinely and its paired pack is collaterally stopped", async () => {
    const dir = tempFolder();
    const out = join(dir, "out");
    const controller = new SdkLockController({ termGraceMs: 30, killConfirmMs: 100 });
    const baseManifest = JSON.stringify({
      name: "sdk-check",
      dependencies: {
        "@test/a": "0.9.0",
        "@test/b": "0.9.0",
        "@test/c": "0.9.0",
      },
    });
    const baseLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@0.9.0", "", {}, "sha512-old"],
        "@test/b": ["@test/b@0.9.0", "", {}, "sha512-old"],
        "@test/c": ["@test/c@0.9.0", "", {}, "sha512-old"],
      },
    });
    const updatedLock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        "@test/a": ["@test/a@1.0.0", "", {}, "sha512-new"],
        "@test/b": ["@test/b@1.0.0", "", {}, "sha512-new"],
        "@test/c": ["@test/c@1.0.0", "", {}, "sha512-new"],
      },
    });

    const packAStarted = Promise.withResolvers<void>();
    const packBStarted = Promise.withResolvers<void>();
    const fetchADone = Promise.withResolvers<void>();
    const fetchBDone = Promise.withResolvers<void>();
    const logs: Array<string> = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });

    const mockRun = async (
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
    ): Promise<string> => {
      if (command === "git" && args[1]?.endsWith("package.json")) return baseManifest;
      if (command === "git" && args[1]?.endsWith("bun.lock")) return baseLock;
      if (args[0] === "install") {
        writeFileSync(join(cwd, "bun.lock"), updatedLock);
        return "";
      }
      if (command === "npm" && args[0] === "pack") {
        const spec = args[1] ?? "";
        if (spec === "@test/a@1.0.0") {
          const running = runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            5_000,
            undefined,
            controller,
          );
          packAStarted.resolve();
          return running;
        }
        if (spec === "@test/b@1.0.0") {
          const running = runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            5_000,
            undefined,
            controller,
          );
          packBStarted.resolve();
          return running;
        }
        if (spec === "@test/c@1.0.0") {
          await Promise.all([
            packAStarted.promise,
            packBStarted.promise,
            fetchADone.promise,
            fetchBDone.promise,
          ]);
          return runSdkLockAsync(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            cwd,
            process.env,
            60,
            undefined,
            controller,
          );
        }
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const mockFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/@test/a@1.0.0")) {
        fetchADone.resolve();
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        });
      }
      if (url.endsWith("/@test/b@1.0.0")) {
        fetchBDone.resolve();
        return new Response("not found", { status: 404 });
      }
      return new Promise<Response>((_resolve, reject) => {
        const abortSignal = init?.signal;
        if (abortSignal === undefined || abortSignal === null) return;
        if (abortSignal.aborted) {
          reject(abortSignal.reason);
          return;
        }
        abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
      });
    };

    let code: number;
    try {
      code = await runSdkLockMain(
        [
          "--base",
          "HEAD",
          "--version",
          "1.0.0",
          "--scope",
          "@test/",
          "--repo",
          "o/r",
          "--workflow",
          "w.yml",
          "--source-ref",
          "refs/heads/main",
          "--commit",
          "deadbeef",
          "--out",
          out,
        ],
        { cwd: dir, controller, run: mockRun, fetch: mockFetch },
      );
    } finally {
      logSpy.mockRestore();
    }

    expect(code).toBe(1);
    expect(controller.confirmed).toBe(true);
    expect(controller.activeCount).toBe(0);
    expect(logs).toContain("FAIL entry @test/a@1.0.0: connect ECONNREFUSED 127.0.0.1:443");
    expect(logs).toContain("FAIL entry @test/b@1.0.0: attestations HTTP 404");
    const lineC = logs.find((line) => line.includes("@test/c@1.0.0"));
    expect(lineC).toContain("FAIL entry @test/c@1.0.0:");
    expect(lineC).toContain("did not end within");
    const summary = logs.find((line) => line.startsWith("sdk lock: aborted ("));
    expect(summary).toBeDefined();
    expect(summary).toContain("3 failed");
    expect(summary).not.toContain("incomplete");
  });

  it("attributes generic abort exceptions to the first combined-signal reason in fetchAttestationJson", async () => {
    const url = "https://registry.npmjs.org/-/npm/v1/attestations/@test/pkg@1.0.0";
    const genericAborts = [
      () => new DOMException("The operation was aborted", "AbortError"),
      () => Object.assign(new Error("aborted"), { code: "ABORT_ERR" }),
    ] as const;

    for (const makeAbortError of genericAborts) {
      const timeoutFirstAbortController = new SdkLockController();
      const timeoutFirstAbortErr = await fetchAttestationJson(
        url,
        25,
        timeoutFirstAbortController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                timeoutFirstAbortController.abort(new Error("later sibling failure"));
                reject(makeAbortError());
              },
              { once: true },
            );
          }),
      ).catch((caught: unknown) => caught);
      expect(timeoutFirstAbortErr).toBeInstanceOf(Error);
      expect(timeoutFirstAbortErr).not.toBeInstanceOf(SdkLockStopped);
      if (timeoutFirstAbortErr instanceof Error) {
        expect(timeoutFirstAbortErr.message).toBe(`${url} did not answer within 0.025 s`);
        expect(timeoutFirstAbortErr.cause).toBeInstanceOf(Error);
      }

      const timeoutFirstInterruptController = new SdkLockController();
      const timeoutFirstInterruptErr = await fetchAttestationJson(
        url,
        25,
        timeoutFirstInterruptController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                void timeoutFirstInterruptController.cancel("SIGINT");
                reject(makeAbortError());
              },
              { once: true },
            );
          }),
      ).catch((caught: unknown) => caught);
      expect(timeoutFirstInterruptErr).toBeInstanceOf(Error);
      expect(timeoutFirstInterruptErr).not.toBeInstanceOf(SdkLockStopped);
      if (timeoutFirstInterruptErr instanceof Error) {
        expect(timeoutFirstInterruptErr.message).toBe(`${url} did not answer within 0.025 s`);
      }
      expect(timeoutFirstInterruptController.interrupted).toBe(true);
      expect(timeoutFirstInterruptController.exitCode).toBe(130);
      expect(await timeoutFirstInterruptController.shutdown()).toEqual({
        outcome: "terminated",
        confirmed: true,
        terminated: true,
        stoppedCount: 0,
        unconfirmed: [],
      });

      const controllerFirstAbortController = new SdkLockController();
      const controllerFirstAbortErr = await fetchAttestationJson(
        url,
        25,
        controllerFirstAbortController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => reject(makeAbortError()), 45);
              },
              { once: true },
            );
            controllerFirstAbortController.abort(new Error("earlier sibling failure"));
          }),
      ).catch((caught: unknown) => caught);
      expect(controllerFirstAbortErr).toBeInstanceOf(Error);
      expect(controllerFirstAbortErr).not.toBeInstanceOf(SdkLockStopped);
      if (controllerFirstAbortErr instanceof Error) {
        expect(controllerFirstAbortErr.message).toBe("earlier sibling failure");
        expect(controllerFirstAbortErr.message).not.toContain("did not answer within");
      }

      const controllerFirstInterruptController = new SdkLockController();
      const controllerFirstInterruptErr = await fetchAttestationJson(
        url,
        25,
        controllerFirstInterruptController,
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => reject(makeAbortError()), 45);
              },
              { once: true },
            );
            void controllerFirstInterruptController.cancel("SIGTERM");
          }),
      ).catch((caught: unknown) => caught);
      expect(controllerFirstInterruptErr).toBeInstanceOf(SdkLockStopped);
      if (controllerFirstInterruptErr instanceof SdkLockStopped) {
        expect(controllerFirstInterruptErr.signal).toBe("SIGTERM");
        expect(controllerFirstInterruptErr.exitCode).toBe(143);
      }
    }

    const networkErrController = new SdkLockController();
    const networkErr = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const caughtNetworkErr = await fetchAttestationJson(
      url,
      25,
      networkErrController,
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              void networkErrController.cancel("SIGINT");
              reject(networkErr);
            },
            { once: true },
          );
        }),
    ).catch((caught: unknown) => caught);
    expect(caughtNetworkErr).toBe(networkErr);
  });
});
