import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  compareCase,
  runAsync as runParityAsync,
  runParityMain,
  runPool,
} from "../../../.agents/skills/verify/scripts/bun-parity.ts";
import {
  UnconfirmedTerminationError,
  VerifierController,
  VerifierStopped,
} from "../../../.agents/skills/verify/scripts/verifyRunner.ts";

const REPO = resolve(import.meta.dirname, "../../..");
const BUN_PARITY_SCRIPT = join(REPO, ".agents/skills/verify/scripts/bun-parity.ts");

const { tempFolder, cleanup } = createTempFolderTracker();
afterEach(cleanup);

describe("bun-parity async runner and settlement", () => {
  it("returns stdout and stderr on success and formats timeout, maxBuffer overflow, exit mismatch, and signal death in runParityAsync", async () => {
    const cwd = tempFolder();
    const env = { PATH: process.env["PATH"] ?? "" };

    const ok = await runParityAsync(
      process.execPath,
      ["-e", 'process.stdout.write("parity-out\\n"); process.stderr.write("parity-err\\n")'],
      0,
      { cwd, env },
      5_000,
    );
    expect(ok.stdout).toEqual(Buffer.from("parity-out\n"));
    expect(ok.stderr).toEqual(Buffer.from("parity-err\n"));

    const timeoutErr = await runParityAsync(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      0,
      { cwd, env },
      50,
    ).catch((caught: unknown) => caught);
    expect(timeoutErr).toBeInstanceOf(Error);
    if (timeoutErr instanceof Error) {
      expect(timeoutErr.message).toContain(`in ${cwd}: timed out after 50 ms`);
    }

    const overflowErr = await runParityAsync(
      process.execPath,
      ["-e", 'process.stdout.write("x".repeat(256))'],
      0,
      { cwd, env },
      5_000,
      64,
    ).catch((caught: unknown) => caught);
    expect(overflowErr).toBeInstanceOf(Error);
    if (overflowErr instanceof Error) {
      expect(overflowErr.message).toContain(`in ${cwd}: spawn`);
      expect(overflowErr.message).toContain("ENOBUFS");
      expect(overflowErr.cause).toMatchObject({ code: "ENOBUFS" });
    }

    const exitErr = await runParityAsync(
      process.execPath,
      ["-e", 'process.stderr.write("bad\\n"); process.exit(7)'],
      0,
      { cwd, env },
      5_000,
    ).catch((caught: unknown) => caught);
    expect(exitErr).toBeInstanceOf(Error);
    if (exitErr instanceof Error) {
      expect(exitErr.message).toContain(`in ${cwd}: exit 7, expected exit 0`);
      expect(exitErr.message).toContain("bad");
    }

    if (process.platform !== "win32") {
      const sigErr = await runParityAsync(
        process.execPath,
        ["-e", 'require("node:fs").writeSync(2, "fatal\\n"); process.kill(process.pid, "SIGKILL")'],
        0,
        { cwd, env },
        5_000,
      ).catch((caught: unknown) => caught);
      expect(sigErr).toBeInstanceOf(Error);
      if (sigErr instanceof Error) {
        expect(sigErr.message).toContain(`in ${cwd}: signal SIGKILL, expected exit 0`);
        expect(sigErr.message).toContain("fatal");
      }
    }
  });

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

  it("preserves earlier genuine case failures over later internal pool stops while keeping external interruption authoritative", async () => {
    const cwd = tempFolder();
    const internalController = new VerifierController({ termGraceMs: 30, killConfirmMs: 40 });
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

    const collateralController = new VerifierController({ termGraceMs: 30, killConfirmMs: 40 });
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

    const syntheticStopController = new VerifierController();
    const syntheticErr = await runPool(
      [0, 1],
      async (index) => {
        if (index === 0) {
          throw new Error("case 0: source --version mismatch");
        }
        syntheticStopController.abort(new VerifierStopped("SIGTERM", 143));
        throw new VerifierStopped("SIGTERM", 143);
      },
      syntheticStopController,
    ).catch((error: unknown) => error);
    expect(syntheticErr).toBeInstanceOf(Error);
    if (syntheticErr instanceof Error) {
      expect(syntheticErr.message).toBe("case 0: source --version mismatch");
    }

    const externalController = new VerifierController();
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
    expect(interruptedErr).toBeInstanceOf(VerifierStopped);
    if (interruptedErr instanceof VerifierStopped) {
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

    const termController = new VerifierController();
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
    expect(termErr).toBeInstanceOf(VerifierStopped);
    if (termErr instanceof VerifierStopped) {
      expect(termErr.signal).toBe("SIGTERM");
      expect(termErr.exitCode).toBe(143);
    }
  });

  it.skipIf(process.platform === "win32")(
    "retains parity fixture on post-spawn POSIX ChildProcess error when child keeps running",
    async () => {
      const tmpRoot = tempFolder();
      let capturedChild: ChildProcess | undefined;
      let capturedRoot: string | undefined;
      const controller = new VerifierController({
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
        expect(caught).toBeInstanceOf(UnconfirmedTerminationError);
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
      const parityDescendantController = new VerifierController();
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
        expect(liveParityError).toBeInstanceOf(UnconfirmedTerminationError);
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

      const stuckPidFile = join(tmpRoot, "stuck-descendant.pid");
      let retainedRoot: string | undefined;
      let stuckGroupPid: number | undefined;
      const stuckController = new VerifierController({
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
        expect(caught).toBeInstanceOf(UnconfirmedTerminationError);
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
        const controller = new VerifierController();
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
      const controller = new VerifierController({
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
        expect(poolErr).toBeInstanceOf(UnconfirmedTerminationError);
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
      const controller = new VerifierController({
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

        expect(caught).toBeInstanceOf(UnconfirmedTerminationError);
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

  it("rejects win32 in runParityMain before installing signal handlers, creating fixtures, or invoking work", async () => {
    const tmpRoot = tempFolder();
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const controller = new VerifierController();
    const installSpy = vi.spyOn(controller, "installSignalHandlers");
    const work = vi.fn(async () => {});

    await expect(runParityMain(work, { platform: "win32", tmpRoot, controller })).rejects.toThrow(
      /macOS or Linux/,
    );

    expect(work).not.toHaveBeenCalled();
    expect(installSpy).not.toHaveBeenCalled();
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    expect(readdirSync(tmpRoot)).toEqual([]);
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
      const controller = new VerifierController({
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

        expect(caught).toBeInstanceOf(UnconfirmedTerminationError);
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
      const controller = new VerifierController({ stopTimeoutMs: 60, settleTimeoutMs: 60 });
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
        expect(caught).toBeInstanceOf(UnconfirmedTerminationError);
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
import { VerifierController } from ${JSON.stringify(VERIFY_RUNNER_SCRIPT)};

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
      sleep 10
      echo done > "$MARKERS_DIR/graceful"
    \`;
    const stubborn = \`
      trap '' TERM
      (sleep 10; echo done > "$MARKERS_DIR/grandchild") &
      echo $! > "$PIDS_DIR/grandchild"
      echo $$ > "$PIDS_DIR/stubborn"
      echo ready > "$READY_DIR/stubborn"
      sleep 10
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
  { tmpRoot, controller: new VerifierController({ termGraceMs: 2_000 }) },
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

  it.skipIf(process.platform === "win32")(
    "retains parity fixture when group probe returns non-ESRCH error such as EIO",
    async () => {
      const tmpRoot = tempFolder();
      const eio = () => Object.assign(new Error("kill EIO"), { code: "EIO" });
      let capturedRoot: string | undefined;
      const parityMainController = new VerifierController({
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
        expect(caught).toBeInstanceOf(UnconfirmedTerminationError);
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
    },
  );

  it("preserves case A genuine native failure inside compareCase when source is collaterally stopped by case B timeout", async () => {
    const cwd = tempFolder();
    const controller = new VerifierController({ termGraceMs: 30, killConfirmMs: 200 });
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

    const diffController = new VerifierController();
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
