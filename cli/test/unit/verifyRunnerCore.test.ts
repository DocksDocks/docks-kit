import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BUN_RUNTIME } from "../lib/cliEntry";
import {
  createTempFolderTracker,
  isLinuxZombie,
  pidExists,
  reapChild,
  VERIFY_RUNNER_SCRIPT,
  waitForExit,
  waitForFiles,
} from "../lib/verifyRunnerHarness";
import {
  probeProcessGroup,
  runAsync as runSharedVerifierAsync,
  UnconfirmedTerminationError,
  VerifierController,
  VerifierStopped,
  waitUntil,
} from "../../../.agents/skills/verify/scripts/verifyRunner.ts";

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

function runSharedAsync(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5_000,
  maxBuffer?: number,
  controller?: VerifierController,
): Promise<{ readonly stdout: Buffer; readonly stderr: Buffer }> {
  return runSharedVerifierAsync({
    command,
    args,
    cwd,
    env,
    timeoutMs,
    maxBuffer,
    controller,
    onClose: ({ status, signal, stdout, stderr }, call) =>
      signal === null && status === 0
        ? { ok: true, value: { stdout, stderr } }
        : {
            ok: false,
            error: new Error(
              `${call}: ${signal ? `signal ${signal}` : `exit ${status}`}\n${stdout.toString()}${stderr.toString()}`,
            ),
          },
  });
}

const { tempFolder, cleanup } = createTempFolderTracker();
afterEach(cleanup);

describe("verifyRunner shared core", () => {
  it.skipIf(process.platform === "win32")(
    "settles near the timeout deadline and confirms process-group termination even when a grandchild retains stdout/stderr",
    async () => {
      const cwd = tempFolder();
      const pidFile = join(cwd, "pids");
      const markerFile = join(cwd, "marker");
      const started = performance.now();
      const err = await runSharedAsync(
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
        expect(err).toBeInstanceOf(UnconfirmedTerminationError);
        if (err instanceof Error) {
          expect(err.message).toContain("timed out after 500 ms");
          expect(err.message).toContain("surviving process-group descendants");
        }
      } else {
        expect(err).not.toBeInstanceOf(UnconfirmedTerminationError);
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
      await expect(
        runSharedAsync(
          process.execPath,
          ["-e", 'process.stdout.write("x".repeat(256))'],
          cwd,
          env,
          5_000,
          64,
        ),
      ).rejects.toMatchObject({ code: "ENOBUFS" });

      await expect(
        runSharedAsync(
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
      const stubbornErr = await runSharedAsync(
        "sh",
        [
          "-c",
          `trap '' TERM; (sleep 2; echo done > "${markerFile}") & echo $! >> "${pidFile}"; echo $$ >> "${pidFile}"; printf '%0256d' 0; sleep 30`,
        ],
        cwd,
        env,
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
        expect(stubbornErr).toBeInstanceOf(UnconfirmedTerminationError);
        if (stubbornErr instanceof Error) {
          expect(stubbornErr.message).toContain("ENOBUFS");
          expect(stubbornErr.message).toContain("surviving process-group descendants");
          expect(stubbornErr.cause).toMatchObject({ code: "ENOBUFS" });
        }
      } else {
        expect(stubbornErr).not.toBeInstanceOf(UnconfirmedTerminationError);
        expect(stubbornErr).toMatchObject({ code: "ENOBUFS" });
        expect(pidExists(grandchildPid)).toBe(false);
      }
      await new Promise((done) => setTimeout(done, 250));
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it("maps SIGTERM to 143, distinguishes completion from termination, and blocks subsequent spawns", async () => {
    const tmpRoot = tempFolder();
    const completedController = new VerifierController();
    await runSharedAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      tmpRoot,
      process.env,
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

    const controller = new VerifierController();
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
    expect(controller.reason).toBeInstanceOf(VerifierStopped);
    expect(controller.activeCount).toBe(0);
    expect(controller.confirmed).toBe(true);
    await expect(
      runSharedAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        tmpRoot,
        process.env,
        5_000,
        undefined,
        controller,
      ),
    ).rejects.toBeInstanceOf(VerifierStopped);
  });

  it("bounds failed stops and hung settlements as unconfirmed and clears shutdown timers on early settle", async () => {
    const controller = new VerifierController({ stopTimeoutMs: 60, settleTimeoutMs: 60 });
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

    const cleanController = new VerifierController({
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
      const probeThrowController = new VerifierController({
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
        const probeErr = await runSharedAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          cwd,
          process.env,
          50,
          undefined,
          probeThrowController,
        ).catch((error: unknown) => error);
        expect(probeErr).toBeInstanceOf(UnconfirmedTerminationError);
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
    expect(await waitUntil(() => true, undefined, 50)).toBe(true);
    const dir = tempFolder();
    const runSoleRef = async (
      mode: "resolve" | "timeout",
      outFile: string,
    ): Promise<{ readonly done: boolean; readonly elapsedMs: number }> => {
      const inline =
        mode === "resolve"
          ? `import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { waitUntil } from ${JSON.stringify(VERIFY_RUNNER_SCRIPT)};
const started = performance.now();
void waitUntil(() => performance.now() - started >= 110, undefined, 500).then((done) => {
  writeFileSync(process.env["OUT_FILE"]!, JSON.stringify({ done, elapsedMs: performance.now() - started }));
});`
          : `import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { waitUntil } from ${JSON.stringify(VERIFY_RUNNER_SCRIPT)};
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

    const resolved = await runSoleRef("resolve", join(dir, "runner-resolve.json"));
    expect(resolved.done).toBe(true);
    expect(resolved.elapsedMs).toBeGreaterThanOrEqual(100);

    const timedOut = await runSoleRef("timeout", join(dir, "runner-timeout.json"));
    expect(timedOut.done).toBe(false);
    expect(timedOut.elapsedMs).toBeGreaterThanOrEqual(80);
  });

  it("treats post-spawn ChildProcess error events on simulated Windows as unconfirmed while child runs and confirms spawn ENOENT", async () => {
    const cwd = tempFolder();

    const spawnFailController = new VerifierController();
    const spawnErr = await runSharedAsync(
      join(cwd, "missing-executable-binary"),
      [],
      cwd,
      process.env,
      5_000,
      undefined,
      spawnFailController,
    ).catch((caught: unknown) => caught);
    expect(spawnErr).toBeInstanceOf(Error);
    expect(spawnErr).not.toBeInstanceOf(UnconfirmedTerminationError);
    expect(spawnFailController.confirmed).toBe(true);
    expect(spawnFailController.activeCount).toBe(0);

    let winChild: ChildProcess | undefined;
    const winController = new VerifierController({
      termGraceMs: 30,
      killConfirmMs: 40,
      signalOps: {
        platform: "win32",
        onSpawn: (child) => {
          winChild = child;
          child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
        },
        killChild: (child) => {
          winChild = child;
          return false;
        },
      },
    });
    try {
      const err = await runSharedAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        5_000,
        undefined,
        winController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(UnconfirmedTerminationError);
      if (err instanceof Error) {
        expect(err.message).toContain("kill EPERM");
        expect(err.message).toContain("child termination unconfirmed");
      }
      expect(winController.confirmed).toBe(false);
      expect(winController.activeCount).toBe(1);
      expect(winChild?.pid).toBeDefined();
      expect(pidExists(winChild!.pid!)).toBe(true);
      const shutdown = await winController.shutdown();
      expect(shutdown.confirmed).toBe(false);
      expect(shutdown.outcome).toBe("unconfirmed");
      expect(shutdown.stoppedCount).toBe(1);
    } finally {
      await reapChild(winChild);
    }

    let winStopErrorChild: ChildProcess | undefined;
    const winStopErrorController = new VerifierController({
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
      const err = await runSharedAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        50,
        undefined,
        winStopErrorController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(UnconfirmedTerminationError);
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
import { runAsync, VerifierController } from ${JSON.stringify(VERIFY_RUNNER_SCRIPT)};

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

const err = await runAsync({
  command: process.execPath,
  args: ["-e", "setInterval(() => {}, 1000)"],
  cwd,
  env: process.env,
  timeoutMs: 40,
  controller,
  onClose: ({ status, signal, stdout, stderr }, call) =>
    signal === null && status === 0
      ? { ok: true, value: { stdout, stderr } }
      : { ok: false, error: new Error(\`\${call}: \${signal ? \`signal \${signal}\` : \`exit \${status}\`}\`) },
}).catch((caught: unknown) => caught);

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

  it("surfaces unconfirmed termination on SIGKILL failure and blocks subsequent spawns on timeout and maxBuffer overflow", async () => {
    const cwd = tempFolder();
    const env = process.env;
    let capturedChild: ChildProcess | undefined;
    const signals: Array<NodeJS.Signals> = [];
    const failingController = new VerifierController({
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
      const err = await runSharedAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        env,
        60,
        undefined,
        failingController,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(UnconfirmedTerminationError);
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
        runSharedAsync(
          process.execPath,
          ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
          cwd,
          env,
          5_000,
          undefined,
          failingController,
        ),
      ).rejects.toThrow("timed out after 60 ms");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await reapChild(capturedChild);
    }

    const overflowController = new VerifierController();
    await expect(
      runSharedAsync(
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
    const overflowMarker = join(cwd, "blocked-after-overflow");
    await expect(
      runSharedAsync(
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
  });

  it.skipIf(process.platform === "win32")(
    "drains child output during graceful SIGTERM stop without blocking on full pipes",
    async () => {
      const cwd = tempFolder();
      const readyDir = join(cwd, "ready");
      mkdirSync(readyDir, { recursive: true });
      const readyFile = join(readyDir, "ready");
      const doneFile = join(cwd, "graceful-done");
      const env = { PATH: process.env["PATH"] ?? "" };
      const controller = new VerifierController({ termGraceMs: 6_000, killConfirmMs: 500 });
      const running = runSharedAsync(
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
        cwd,
        env,
        10_000,
        undefined,
        controller,
      );
      await waitForFiles(readyDir, 1);
      const started = performance.now();
      const cancelPromise = controller.cancel("SIGTERM");
      await expect(running).rejects.toBeInstanceOf(VerifierStopped);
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

  it("distinguishes unavailable group probes from surviving descendants, surfaces probe error details, and recovers on transient probe errors", async () => {
    const cwd = tempFolder();
    const esrch = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    const eperm = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const eio = Object.assign(new Error("kill EIO"), { code: "EIO" });
    const unexpected = new Error("unexpected kernel status");

    expect(
      probeProcessGroup(12345, {
        platform: "linux",
        killProcessGroup: () => {
          throw esrch;
        },
      }),
    ).toEqual({ status: "gone" });
    expect(
      probeProcessGroup(12345, {
        platform: "linux",
        killProcessGroup: () => {},
      }),
    ).toEqual({ status: "alive" });
    expect(
      probeProcessGroup(12345, {
        platform: "linux",
        killProcessGroup: () => {
          throw eperm;
        },
      }),
    ).toEqual({ status: "unavailable", error: eperm });
    expect(
      probeProcessGroup(12345, {
        platform: "linux",
        killProcessGroup: () => {
          throw eio;
        },
      }),
    ).toEqual({ status: "unavailable", error: eio });
    expect(
      probeProcessGroup(12345, {
        platform: "linux",
        killProcessGroup: () => {
          throw unexpected;
        },
      }),
    ).toEqual({ status: "unavailable", error: unexpected });
    expect(
      probeProcessGroup(12345, {
        platform: "win32",
        killProcessGroup: () => {
          throw eperm;
        },
      }),
    ).toEqual({ status: "gone" });

    for (const [probeError, expectedFragment] of [
      [eio, "kill EIO"],
      [eperm, "EPERM: operation not permitted"],
      [unexpected, "unexpected kernel status"],
    ] as const) {
      const closeController = new VerifierController({
        termGraceMs: 20,
        killConfirmMs: 30,
        signalOps: {
          platform: "linux",
          killProcessGroup: (_pid, signal) => {
            if (signal === 0) throw probeError;
          },
        },
      });
      const closeErr = await runSharedAsync(
        process.execPath,
        ["-e", "process.exit(0)"],
        cwd,
        process.env,
        5_000,
        undefined,
        closeController,
      ).catch((caught: unknown) => caught);
      expect(closeErr).toBeInstanceOf(UnconfirmedTerminationError);
      if (closeErr instanceof Error) {
        expect(closeErr.message).toContain(`process-group probe unavailable: ${expectedFragment}`);
        expect(closeErr.message).not.toContain("surviving process-group descendants");
        expect(closeErr.cause).toBeInstanceOf(Error);
        if (closeErr.cause instanceof Error) {
          expect(closeErr.cause.cause).toBe(probeError);
        }
      }
      expect(closeController.confirmed).toBe(false);
      const closeShutdown = await closeController.shutdown();
      expect(closeShutdown.outcome).toBe("unconfirmed");
      expect(closeShutdown.confirmed).toBe(false);
      expect(closeShutdown.stoppedCount).toBe(1);
      expect(closeShutdown.unconfirmed[0]).toContain(
        `process-group probe unavailable: ${expectedFragment}`,
      );

      let timeoutChild: ChildProcess | undefined;
      const timeoutController = new VerifierController({
        termGraceMs: 50,
        killConfirmMs: 300,
        signalOps: {
          platform: "linux",
          onSpawn: (child) => {
            timeoutChild = child;
          },
          killProcessGroup: (pid, signal) => {
            if (signal === 0) throw probeError;
            if (timeoutChild !== undefined) {
              timeoutChild.kill(signal);
            } else {
              process.kill(-pid, signal);
            }
          },
        },
      });
      try {
        const timeoutErr = await runSharedAsync(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          cwd,
          process.env,
          50,
          undefined,
          timeoutController,
        ).catch((caught: unknown) => caught);
        expect(timeoutErr).toBeInstanceOf(UnconfirmedTerminationError);
        if (timeoutErr instanceof Error) {
          expect(timeoutErr.message).toContain("timed out after 50 ms");
          expect(timeoutErr.message).toContain(
            `process-group probe unavailable: ${expectedFragment}`,
          );
          expect(timeoutErr.message).not.toContain("surviving process-group descendants");
        }
        expect(timeoutController.confirmed).toBe(false);
        const timeoutShutdown = await timeoutController.shutdown();
        expect(timeoutShutdown.outcome).toBe("unconfirmed");
        expect(timeoutShutdown.confirmed).toBe(false);
        expect(timeoutShutdown.stoppedCount).toBe(1);
        expect(timeoutShutdown.unconfirmed[0]).toContain(
          `process-group probe unavailable: ${expectedFragment}`,
        );
      } finally {
        await reapChild(timeoutChild);
      }
    }

    const aliveCloseController = new VerifierController({
      termGraceMs: 20,
      killConfirmMs: 30,
      signalOps: {
        platform: "linux",
        killProcessGroup: () => {},
      },
    });
    const aliveCloseErr = await runSharedAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      cwd,
      process.env,
      5_000,
      undefined,
      aliveCloseController,
    ).catch((caught: unknown) => caught);
    expect(aliveCloseErr).toBeInstanceOf(UnconfirmedTerminationError);
    if (aliveCloseErr instanceof Error) {
      expect(aliveCloseErr.message).toContain("surviving process-group descendants after close");
      expect(aliveCloseErr.message).not.toContain("process-group probe unavailable");
    }

    let aliveTimeoutChild: ChildProcess | undefined;
    const aliveTimeoutController = new VerifierController({
      termGraceMs: 50,
      killConfirmMs: 300,
      signalOps: {
        platform: "linux",
        onSpawn: (child) => {
          aliveTimeoutChild = child;
        },
        killProcessGroup: (pid, signal) => {
          if (signal === 0) return;
          if (aliveTimeoutChild !== undefined) {
            aliveTimeoutChild.kill(signal);
          } else {
            process.kill(-pid, signal);
          }
        },
      },
    });
    try {
      const aliveTimeoutErr = await runSharedAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        50,
        undefined,
        aliveTimeoutController,
      ).catch((caught: unknown) => caught);
      expect(aliveTimeoutErr).toBeInstanceOf(UnconfirmedTerminationError);
      if (aliveTimeoutErr instanceof Error) {
        expect(aliveTimeoutErr.message).toContain("surviving process-group descendants");
        expect(aliveTimeoutErr.message).not.toContain("process-group probe unavailable");
      }
    } finally {
      await reapChild(aliveTimeoutChild);
    }

    let transientSawKill = false;
    const transientController = new VerifierController({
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
    const recoveredOut = await runSharedAsync(
      process.execPath,
      ["-e", 'process.stdout.write("recovered")'],
      cwd,
      process.env,
      5_000,
      undefined,
      transientController,
    );
    expect(recoveredOut.stdout.toString()).toBe("recovered");
    expect(await transientController.shutdown()).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 1,
      unconfirmed: [],
    });
  });

  it("accounts for runner-initiated normal-close descendant kills, zombie unconfirmed close, and post-spawn error kills", async () => {
    const cwd = tempFolder();

    let alive = true;
    const closeController = new VerifierController({
      termGraceMs: 25,
      killConfirmMs: 60,
      signalOps: {
        platform: "linux",
        isGroupAlive: () => alive,
        killProcessGroup: (_pid, signal) => {
          if (signal === "SIGKILL") alive = false;
        },
      },
    });
    const out = await runSharedAsync(
      process.execPath,
      ["-e", 'process.stdout.write("ok\\n")'],
      cwd,
      process.env,
      5_000,
      undefined,
      closeController,
    );
    expect(out.stdout.toString()).toBe("ok\n");
    expect(await closeController.shutdown()).toEqual({
      outcome: "terminated",
      confirmed: true,
      terminated: true,
      stoppedCount: 1,
      unconfirmed: [],
    });

    const zombieController = new VerifierController({
      termGraceMs: 20,
      killConfirmMs: 30,
      signalOps: {
        platform: "linux",
        isGroupAlive: () => true,
        killProcessGroup: () => {},
      },
    });
    const zombieErr = await runSharedAsync(
      process.execPath,
      ["-e", "process.exit(0)"],
      cwd,
      process.env,
      5_000,
      undefined,
      zombieController,
    ).catch((caught: unknown) => caught);
    expect(zombieErr).toBeInstanceOf(UnconfirmedTerminationError);
    const zombieShutdown = await zombieController.shutdown();
    expect(zombieShutdown.outcome).toBe("unconfirmed");
    expect(zombieShutdown.confirmed).toBe(false);
    expect(zombieShutdown.stoppedCount).toBe(1);

    let postSpawnChild: ChildProcess | undefined;
    const errorController = new VerifierController({
      termGraceMs: 30,
      killConfirmMs: 200,
      signalOps: {
        onSpawn: (child) => {
          postSpawnChild = child;
          child.emit("error", Object.assign(new Error("post-spawn EPIPE"), { code: "EPIPE" }));
        },
      },
    });
    try {
      const postSpawnErr = await runSharedAsync(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        cwd,
        process.env,
        5_000,
        undefined,
        errorController,
      ).catch((caught: unknown) => caught);
      expect(postSpawnErr).toBeInstanceOf(Error);
      expect(postSpawnErr).not.toBeInstanceOf(UnconfirmedTerminationError);
      if (postSpawnErr instanceof Error) {
        expect(postSpawnErr.message).toContain("post-spawn EPIPE");
      }
      expect(errorController.confirmed).toBe(true);
      expect(errorController.activeCount).toBe(0);
      expect(await errorController.shutdown()).toEqual({
        outcome: "terminated",
        confirmed: true,
        terminated: true,
        stoppedCount: 1,
        unconfirmed: [],
      });
    } finally {
      await reapChild(postSpawnChild);
    }
  });

  it("attaches waitEvent.then at most once across poll ticks, wakes on resolve or reject, and skips attaching on immediate return", async () => {
    const createTrackedEvent = () => {
      const deferred = Promise.withResolvers<void>();
      const thenSpy = vi.spyOn(deferred.promise, "then");
      return {
        promise: deferred.promise,
        resolve: deferred.resolve,
        reject: deferred.reject,
        thenCount: () => thenSpy.mock.calls.length,
      };
    };

    const immediateTrueEvent = createTrackedEvent();
    expect(await waitUntil(() => true, immediateTrueEvent.promise, 120)).toBe(true);
    expect(immediateTrueEvent.thenCount()).toBe(0);

    const zeroTimeoutEvent = createTrackedEvent();
    expect(await waitUntil(() => false, zeroTimeoutEvent.promise, 0)).toBe(false);
    expect(zeroTimeoutEvent.thenCount()).toBe(0);

    const negativeTimeoutEvent = createTrackedEvent();
    expect(await waitUntil(() => false, negativeTimeoutEvent.promise, -10)).toBe(false);
    expect(negativeTimeoutEvent.thenCount()).toBe(0);

    const multiTickEvent = createTrackedEvent();
    let checks = 0;
    const multiTickResult = await waitUntil(
      () => {
        checks += 1;
        return checks >= 8;
      },
      multiTickEvent.promise,
      2_000,
    );
    expect(multiTickResult).toBe(true);
    expect(checks).toBeGreaterThanOrEqual(8);
    expect(multiTickEvent.thenCount()).toBe(1);

    const timeoutTicksEvent = createTrackedEvent();
    const timeoutTicksResult = await waitUntil(() => false, timeoutTicksEvent.promise, 120);
    expect(timeoutTicksResult).toBe(false);
    expect(timeoutTicksEvent.thenCount()).toBe(1);

    const resolveWakeEvent = createTrackedEvent();
    let resolveReady = false;
    const resolveStarted = performance.now();
    setTimeout(() => {
      resolveReady = true;
      resolveWakeEvent.resolve();
    }, 5);
    const resolveWoke = await waitUntil(() => resolveReady, resolveWakeEvent.promise, 5_000);
    expect(resolveWoke).toBe(true);
    expect(performance.now() - resolveStarted).toBeLessThan(2_000);
    expect(resolveWakeEvent.thenCount()).toBe(1);

    const unhandled: Array<unknown> = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const rejectWakeEvent = createTrackedEvent();
      let rejectReady = false;
      const rejectStarted = performance.now();
      setTimeout(() => {
        rejectReady = true;
        rejectWakeEvent.reject(new Error("waitEvent failed"));
      }, 5);
      const rejectWoke = await waitUntil(() => rejectReady, rejectWakeEvent.promise, 5_000);
      await new Promise((done) => setTimeout(done, 20));
      expect(rejectWoke).toBe(true);
      expect(performance.now() - rejectStarted).toBeLessThan(2_000);
      expect(rejectWakeEvent.thenCount()).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
