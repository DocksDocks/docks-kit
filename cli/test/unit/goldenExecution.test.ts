import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { BUN_RUNTIME, removeCliEntry } from "../lib/cliEntry";
import {
  checkedSpawnExitCode,
  cleanup,
  cleanupProblems,
  interruptActiveGoldenRuns,
  resetGoldenInterruption,
  runBounded,
  runEngine,
  spawnAsyncMerged,
  spawnAsyncSplit,
  type EngineRun,
} from "../lib/goldenExecution";
import {
  AGGREGATE_SHUTDOWN_OWNER,
  childHostId,
  cleanupTemporaryDirs,
  isExitFileRetained,
  isTemporaryDirRetained,
  makeStubDir,
  processIsAlive,
  readStubHost,
  registerBeforeTemporaryDirRemoval,
  releaseRetainedExitFile,
  releaseRetainedTemporaryDir,
  removeAtExit,
  removeExitFiles,
  removeTemporaryDirs,
  removeTree,
  retainExitFile,
  retainTemporaryDir,
  runBeforeTemporaryDirRemoval,
  sweepStaleTemporaryDirs,
  temporaryDir,
  type RemoveTreeOptions,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

describe("run home cleanup", () => {
  /**
   * A run home whose nonempty folders a sync left at mode 000, as `run`
   * gets it. The `finally` gives the folders back their mode when a removal
   * failed, so a failed test leaves no folder that a later removal cannot list.
   */
  function withLockedHome(run: (home: Pick<EngineRun, "home">) => void): void {
    const home = mkdtempSync(join(tmpdir(), "golden-cleanup-test-"));
    const outer = join(home, "locked", "outer");
    const inner = join(outer, "inner");
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(outer, "file.json"), "{}\n");
    writeFileSync(join(inner, "marker"), "kept\n");
    chmodSync(inner, 0o000);
    chmodSync(outer, 0o000);
    try {
      run({ home });
    } finally {
      if (existsSync(home)) {
        chmodSync(outer, 0o700);
        chmodSync(inner, 0o700);
        rmSync(home, { recursive: true, force: true });
      }
    }
  }

  // A permission does not stop root, and Windows ignores the POSIX mode.
  const lockable = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!lockable)(
    "removes a home with nonempty folders at mode 000 and reports no problem",
    () => {
      withLockedHome((run) => {
        expect(cleanupProblems([run])).toEqual([]);
        expect(existsSync(run.home)).toBe(false);
      });
    },
  );

  it.skipIf(!lockable)("lets cleanup remove such a home without a throw", () => {
    withLockedHome((run) => {
      cleanup([run]);
      expect(existsSync(run.home)).toBe(false);
    });
  });

  it("reports a home that cannot be removed as a problem line, without a throw", () => {
    // A NUL byte makes every file system call fail at once.
    expect(cleanupProblems([{ home: join(tmpdir(), "golden\0cleanup") }])).toEqual([
      expect.stringMatching(/^ {2}the run home .* cannot be removed: /),
    ]);
  });

  it("sweeps stale docks-kit-talk-build- temp dirs and sibling .owner-pid markers after owner exit", async () => {
    const exited = spawn(BUN_RUNTIME, ["-e", "0"], { stdio: "ignore" });
    const deadPid = exited.pid;
    await new Promise<void>((resolveExit, rejectExit) => {
      exited.once("error", rejectExit);
      exited.once("close", () => resolveExit());
    });
    expect(deadPid).toBeTypeOf("number");
    if (deadPid === undefined) throw new Error("expected exited child pid");
    expect(processIsAlive(deadPid)).toBe(false);

    const staleDir = mkdtempSync(join(tmpdir(), "docks-kit-talk-build-"));
    const staleMarker = `${staleDir}.owner-pid`;
    const liveDir = temporaryDir("docks-kit-talk-build-");
    const liveMarker = `${liveDir}.owner-pid`;
    try {
      writeFileSync(staleMarker, `${deadPid}\n`);
      expect(readFileSync(liveMarker, "utf8")).toBe(`${process.pid}\n`);

      sweepStaleTemporaryDirs();

      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(staleMarker)).toBe(false);
      expect(existsSync(liveDir)).toBe(true);
      expect(existsSync(liveMarker)).toBe(true);
    } finally {
      rmSync(staleDir, { recursive: true, force: true });
      rmSync(staleMarker, { force: true });
      rmSync(liveDir, { recursive: true, force: true });
      rmSync(liveMarker, { force: true });
    }
  });
});

describe("removeTree", () => {
  const errnoError = (code: string, message: string): NodeJS.ErrnoException =>
    Object.assign(new Error(message), { code });

  it.each(["EBUSY", "EPERM", "ENOTEMPTY"] as const)(
    "retries %s on win32 and succeeds when a later attempt succeeds",
    (code) => {
      let clock = 1_000;
      let attempts = 0;
      const waits: Array<number> = [];
      const options: RemoveTreeOptions = {
        platform: "win32",
        boundMs: 500,
        retryMs: 100,
        now: () => clock,
        waitMs: (ms) => {
          waits.push(ms);
          clock += ms;
        },
        remove: () => {
          attempts += 1;
          if (attempts < 3) throw errnoError(code, `${code}: resource busy`);
        },
      };

      expect(removeTree("C:\\temp\\fixture", options)).toBeUndefined();
      expect(attempts).toBe(3);
      expect(waits).toEqual([100, 100]);
    },
  );

  it("stops retrying on win32 once boundMs expires and returns the last error message", () => {
    let clock = 500;
    let attempts = 0;
    const waits: Array<number> = [];
    const options: RemoveTreeOptions = {
      platform: "win32",
      boundMs: 250,
      retryMs: 100,
      now: () => clock,
      waitMs: (ms) => {
        waits.push(ms);
        clock += ms;
      },
      remove: () => {
        attempts += 1;
        throw errnoError("EBUSY", `EBUSY attempt ${attempts}`);
      },
    };

    expect(removeTree("C:\\temp\\stuck", options)).toBe("EBUSY attempt 3");
    expect(attempts).toBe(3);
    expect(waits).toEqual([100, 100]);
  });

  it("does not retry a non-busy error on win32", () => {
    let attempts = 0;
    const waits: Array<number> = [];
    const options: RemoveTreeOptions = {
      platform: "win32",
      boundMs: 500,
      retryMs: 100,
      now: () => 0,
      waitMs: (ms) => {
        waits.push(ms);
      },
      remove: () => {
        attempts += 1;
        throw errnoError("EACCES", "EACCES: permission denied");
      },
    };

    expect(removeTree("C:\\temp\\denied", options)).toBe("EACCES: permission denied");
    expect(attempts).toBe(1);
    expect(waits).toEqual([]);
  });

  it("does not run the Windows busy-retry loop on POSIX", () => {
    let ebusyAttempts = 0;
    const ebusyWaits: Array<number> = [];
    expect(
      removeTree(join(tmpdir(), "remove-tree-posix\0ebusy"), {
        platform: "linux",
        boundMs: 500,
        retryMs: 100,
        now: () => 0,
        waitMs: (ms) => {
          ebusyWaits.push(ms);
        },
        remove: () => {
          ebusyAttempts += 1;
          throw errnoError("EBUSY", "EBUSY: resource busy");
        },
      }),
    ).toBe("EBUSY: resource busy");
    expect(ebusyAttempts).toBe(1);
    expect(ebusyWaits).toEqual([]);

    let epermAttempts = 0;
    const epermWaits: Array<number> = [];
    expect(
      removeTree(join(tmpdir(), "remove-tree-posix\0eperm"), {
        platform: "linux",
        boundMs: 500,
        retryMs: 100,
        now: () => 0,
        waitMs: (ms) => {
          epermWaits.push(ms);
        },
        remove: () => {
          epermAttempts += 1;
          throw errnoError("EPERM", `EPERM attempt ${epermAttempts}`);
        },
      }),
    ).toBe("EPERM attempt 2");
    expect(epermAttempts).toBe(2);
    expect(epermWaits).toEqual([]);
  });
});

describe("checkedSpawnExitCode", () => {
  it("classifies an ETIMEDOUT spawn error before a numeric status", () => {
    const error = Object.assign(new Error("spawnSync bash ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(() => checkedSpawnExitCode("bash", { status: 130, signal: "SIGTERM", error })).toThrow(
      "bash timed out: Error: spawnSync bash ETIMEDOUT",
    );
  });

  it("reports the killing signal when no status is available", () => {
    expect(() => checkedSpawnExitCode("bash", { status: null, signal: "SIGTERM" })).toThrow(
      "bash terminated by signal SIGTERM",
    );
  });

  it("rejects a result with neither status nor signal", () => {
    expect(() => checkedSpawnExitCode("bash", { status: null, signal: null })).toThrow(
      "bash completed without status or signal",
    );
  });
});

describe("stub host pairing", () => {
  afterAll(() => {
    cleanupTemporaryDirs();
  });

  it("records the native host so a native run pairs on any recording host", () => {
    expect(readStubHost(makeStubDir({}, { nativeHost: true }))).toBe(childHostId(true));
  });

  it("fails before spawning when the planted host is not the host the child runs as", () => {
    // Written, not recorded on a foreign machine: the canonical child is always
    // Linux, so a Windows marker is a mismatch on every runner - including a
    // Linux one, where the native and canonical hosts are the same id.
    const stubs = makeStubDir();
    writeFileSync(join(stubs, ".golden-stub-host"), "windows\n");

    expect(() => runEngine(["--version"], "home-fresh", stubs)).toThrow(
      /stub host mismatch: stubs were planted for windows but this child runs as linux/,
    );
  });
});

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8").trim();
      if (content !== "") return content;
    }
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("async golden execution hardening", () => {
  afterEach(() => {
    resetGoldenInterruption();
  });

  it.skipIf(process.platform === "win32")(
    "terminates same-group grandchildren ignoring SIGTERM after leader exit on merged and split paths",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "golden-pgrp-test-"));
      try {
        const grandchildScript =
          'trap "" TERM; printf "%s" "$$" > "$PID_FILE"; while :; do sleep 1; done';
        const waitForPidInLeader = [
          'import { existsSync, readFileSync } from "node:fs";',
          "const ready = () => existsSync(process.env.PID_FILE!) && readFileSync(process.env.PID_FILE!, 'utf8').trim() !== '';",
        ].join(" ");
        const leaderExitsCode = [
          'import { spawn } from "node:child_process";',
          waitForPidInLeader,
          `spawn("/bin/sh", ["-c", ${JSON.stringify(grandchildScript)}], { stdio: "inherit", env: process.env });`,
          "const timer = setInterval(() => { if (ready()) { clearInterval(timer); process.exit(0); } }, 10);",
        ].join(" ");
        const leaderClosesThenDiesCode = [
          'import { spawn } from "node:child_process";',
          `spawn("/bin/sh", ["-c", ${JSON.stringify(grandchildScript)}], { stdio: "ignore", env: process.env });`,
          "setInterval(() => {}, 10_000);",
        ].join(" ");

        for (const [label, code, runner] of [
          ["merged-leader-exits", leaderExitsCode, spawnAsyncMerged],
          ["split-leader-exits", leaderExitsCode, spawnAsyncSplit],
          ["merged-close-before-grace", leaderClosesThenDiesCode, spawnAsyncMerged],
          ["split-close-before-grace", leaderClosesThenDiesCode, spawnAsyncSplit],
        ] as const) {
          const pidFile = join(dir, `${label}.pid`);
          const started = performance.now();
          await expect(
            runner(["-e", code], dir, { ...process.env, PID_FILE: pidFile }, `synthetic-${label}`, {
              timeoutMs: 800,
              graceMs: 250,
              killConfirmMs: 2_000,
            }),
          ).rejects.toThrow(/timed out after 800ms/);
          const elapsed = performance.now() - started;
          expect(elapsed, label).toBeLessThan(6_000);
          const pidText = await waitForFile(pidFile, 200);
          const grandchildPid = Number(pidText);
          expect(Number.isInteger(grandchildPid) && grandchildPid > 0, label).toBe(true);
          expect(processIsAlive(grandchildPid), `${label} grandchild ${grandchildPid}`).toBe(false);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "enforces maxBuffer live during merged output execution and stops the child group",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "golden-maxbuf-test-"));
      const pidFile = join(dir, "flood.pid");
      try {
        const floodCode = [
          'import { writeFileSync } from "node:fs";',
          "writeFileSync(process.env.PID_FILE!, String(process.pid));",
          'const block = "x".repeat(4096);',
          "setInterval(() => { process.stdout.write(block); process.stderr.write(block); }, 5);",
        ].join(" ");
        const started = performance.now();
        await expect(
          spawnAsyncMerged(
            ["-e", floodCode],
            dir,
            { ...process.env, PID_FILE: pidFile },
            "synthetic-flood",
            { timeoutMs: 10_000, graceMs: 100, killConfirmMs: 2_000, maxBufferBytes: 8 * 1024 },
          ),
        ).rejects.toThrow(/exceeded maxBuffer/);
        expect(performance.now() - started).toBeLessThan(6_000);
        const childPid = Number(await waitForFile(pidFile, 200));
        expect(processIsAlive(childPid)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "stops dispatching and confirms group shutdown before fixture removal on SIGTERM, and retains on unconfirmed stop",
    async () => {
      const confirmedHome = temporaryDir("golden-home-interrupt-ok-");
      const pidFile = join(confirmedHome, "worker.pid");
      const sleeperCode = [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        "writeFileSync(process.env.PID_FILE!, String(process.pid));",
        "setInterval(() => {}, 10_000);",
      ].join(" ");
      const dispatched: Array<number> = [];

      const runPromise = runBounded([0, 1, 2, 3], 1, async (item) => {
        dispatched.push(item);
        return spawnAsyncMerged(
          ["-e", sleeperCode],
          confirmedHome,
          { ...process.env, PID_FILE: pidFile },
          `interrupt-item-${item}`,
          { timeoutMs: 10_000, graceMs: 150, killConfirmMs: 1_000, home: confirmedHome },
        );
      });

      const workerPid = Number(await waitForFile(pidFile));
      expect(processIsAlive(workerPid)).toBe(true);
      const interruptResult = await interruptActiveGoldenRuns("SIGTERM", {
        graceMs: 150,
        killConfirmMs: 1_000,
      });
      await expect(runPromise).rejects.toThrow(/interrupted by SIGTERM/);
      expect(dispatched).toEqual([0]);
      expect(interruptResult.confirmed).toBe(true);
      expect(interruptResult.retainedHomes).toEqual([]);
      expect(processIsAlive(workerPid)).toBe(false);
      expect(isTemporaryDirRetained(confirmedHome)).toBe(false);
      expect(cleanupProblems([{ home: confirmedHome }])).toEqual([]);
      expect(existsSync(confirmedHome)).toBe(false);

      resetGoldenInterruption();
      const unconfirmedHome = temporaryDir("golden-home-interrupt-unconfirmed-");
      const unconfirmedPidFile = join(unconfirmedHome, "unconfirmed.pid");
      try {
        const pending = spawnAsyncMerged(
          ["-e", sleeperCode],
          unconfirmedHome,
          { ...process.env, PID_FILE: unconfirmedPidFile },
          "unconfirmed-stop",
          {
            timeoutMs: 10_000,
            graceMs: 40,
            killConfirmMs: 60,
            home: unconfirmedHome,
            probeGroupAlive: () => true,
          },
        );
        await waitForFile(unconfirmedPidFile);
        const unconfirmedResult = await interruptActiveGoldenRuns("SIGINT", {
          graceMs: 40,
          killConfirmMs: 60,
        });
        await expect(pending).rejects.toThrow(/interrupted by SIGINT/);
        expect(unconfirmedResult.confirmed).toBe(false);
        expect(unconfirmedResult.retainedHomes.map((entry) => entry.home)).toContain(
          unconfirmedHome,
        );
        expect(isTemporaryDirRetained(unconfirmedHome)).toBe(true);
        const cleanupReport = cleanupProblems([{ home: unconfirmedHome }]);
        expect(cleanupReport).toEqual([expect.stringMatching(/was retained:/)]);
        expect(existsSync(unconfirmedHome)).toBe(true);
        const sweepProblems = removeTemporaryDirs();
        expect(sweepProblems).toContainEqual(
          expect.stringMatching(new RegExp(`retained temporary folder .*unconfirmed`)),
        );
        expect(existsSync(unconfirmedHome)).toBe(true);
      } finally {
        releaseRetainedTemporaryDir(unconfirmedHome);
        rmSync(unconfirmedHome, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("consumes settled lane results in original index order when a later lane fails faster", async () => {
    const consumed: Array<[number, string]> = [];
    const dispatched: Array<number> = [];
    await expect(
      runBounded(
        [0, 1, 2],
        2,
        async (item) => {
          dispatched.push(item);
          if (item === 0) {
            await sleep(60);
            return "earlier-diagnostic";
          }
          if (item === 1) {
            await sleep(5);
            throw new Error("later-lane-failure");
          }
          return "should-not-dispatch";
        },
        {
          onResult: (value, index) => {
            consumed.push([index, value]);
          },
        },
      ),
    ).rejects.toThrow("later-lane-failure");
    expect(consumed).toEqual([[0, "earlier-diagnostic"]]);
    expect(dispatched).toEqual([0, 1]);

    await expect(
      runBounded([0, 1], 2, async (item) => {
        if (item === 0) {
          await sleep(60);
          throw new Error("earlier-lane-failure");
        }
        await sleep(5);
        throw new Error("faster-later-lane-failure");
      }),
    ).rejects.toThrow("earlier-lane-failure");
  });

  it.each([
    ["merged", spawnAsyncMerged],
    ["split", spawnAsyncSplit],
  ] as const)(
    "retains fixtures and preserves primary failure alongside unconfirmed teardown on %s timeout and overflow",
    async (mode, runner) => {
      const sleeperCode = [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.env.PID_FILE!, String(process.pid));",
        "setInterval(() => {}, 10_000);",
      ].join(" ");
      const floodCode = [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.env.PID_FILE!, String(process.pid));",
        'const block = "x".repeat(4096);',
        "setInterval(() => { process.stdout.write(block); process.stderr.write(block); }, 5);",
      ].join(" ");

      const cases = [
        {
          kind: "timeout",
          code: sleeperCode,
          primaryRe: /timed out after 150ms/,
          limits: { timeoutMs: 150, graceMs: 40, killConfirmMs: 60 },
        },
        {
          kind: "overflow",
          code: floodCode,
          primaryRe: /exceeded maxBuffer/,
          limits: { timeoutMs: 10_000, graceMs: 40, killConfirmMs: 60, maxBufferBytes: 8 * 1024 },
        },
      ] as const;

      for (const entry of cases) {
        const home = temporaryDir(`golden-home-${mode}-${entry.kind}-unconfirmed-`);
        const sharedDir = temporaryDir(`golden-stubs-${mode}-${entry.kind}-unconfirmed-`);
        const pidFile = join(home, "worker.pid");
        try {
          let caught: unknown;
          try {
            await runner(
              ["-e", entry.code],
              home,
              { ...process.env, PID_FILE: pidFile },
              `synthetic-${mode}-${entry.kind}`,
              {
                ...entry.limits,
                home,
                sharedDirs: [sharedDir],
                probeGroupAlive: () => true,
              },
            );
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(Error);
          if (!(caught instanceof Error)) throw new Error("expected Error");
          expect(caught.message).toMatch(entry.primaryRe);
          expect(caught.message).toMatch(/cleanup unconfirmed:/);
          expect(caught.cause).toBeInstanceOf(Error);
          if (!(caught.cause instanceof Error)) throw new Error("expected Error cause");
          expect(caught.cause.message).toMatch(entry.primaryRe);
          expect(isTemporaryDirRetained(home)).toBe(true);
          expect(isTemporaryDirRetained(sharedDir)).toBe(true);
          expect(cleanupProblems([{ home }])).toEqual([
            expect.stringMatching(/was retained: .*shutdown unconfirmed/),
          ]);
          expect(existsSync(home)).toBe(true);
          const sweep = removeTemporaryDirs();
          expect(sweep).toContainEqual(
            expect.stringMatching(
              new RegExp(`retained temporary folder .*${entry.kind}-unconfirmed`),
            ),
          );
          expect(existsSync(home)).toBe(true);
          expect(existsSync(sharedDir)).toBe(true);
        } finally {
          releaseRetainedTemporaryDir(home);
          releaseRetainedTemporaryDir(sharedDir);
          rmSync(home, { recursive: true, force: true });
          rmSync(sharedDir, { recursive: true, force: true });
          resetGoldenInterruption();
        }
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    ["merged", spawnAsyncMerged],
    ["split", spawnAsyncSplit],
  ] as const)(
    "distinguishes unsuccessful spawn from post-spawn child error on %s",
    async (mode, runner) => {
      const missingHome = temporaryDir(`golden-home-${mode}-spawn-fail-`);
      try {
        await expect(
          runner(["-e", "0"], join(missingHome, "no-such-cwd"), process.env, `spawn-fail-${mode}`, {
            timeoutMs: 5_000,
            home: missingHome,
          }),
        ).rejects.toThrow(/failed to spawn:/);
        expect(isTemporaryDirRetained(missingHome)).toBe(false);
        expect(cleanupProblems([{ home: missingHome }])).toEqual([]);
        expect(existsSync(missingHome)).toBe(false);
      } finally {
        releaseRetainedTemporaryDir(missingHome);
        rmSync(missingHome, { recursive: true, force: true });
      }

      const sleeperCode = [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.env.PID_FILE!, String(process.pid));",
        "setInterval(() => {}, 10_000);",
      ].join(" ");

      const confirmedHome = temporaryDir(`golden-home-${mode}-post-spawn-ok-`);
      const confirmedPidFile = join(confirmedHome, "worker.pid");
      try {
        let caught: unknown;
        let childRef: ChildProcess | undefined;
        const pending = runner(
          ["-e", sleeperCode],
          confirmedHome,
          { ...process.env, PID_FILE: confirmedPidFile },
          `post-spawn-ok-${mode}`,
          {
            timeoutMs: 10_000,
            graceMs: 100,
            killConfirmMs: 1_000,
            home: confirmedHome,
            onChild: (child) => {
              childRef = child;
            },
          },
        );
        const pid = Number(await waitForFile(confirmedPidFile));
        expect(processIsAlive(pid)).toBe(true);
        childRef?.emit("error", new Error("post-spawn transport broken"));
        try {
          await pending;
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        if (!(caught instanceof Error)) throw new Error("expected Error");
        expect(caught.message).toMatch(/child process error: Error: post-spawn transport broken/);
        expect(caught.message).not.toMatch(/failed to spawn/);
        expect(processIsAlive(pid)).toBe(false);
        expect(isTemporaryDirRetained(confirmedHome)).toBe(false);
        expect(cleanupProblems([{ home: confirmedHome }])).toEqual([]);
        expect(existsSync(confirmedHome)).toBe(false);
      } finally {
        releaseRetainedTemporaryDir(confirmedHome);
        rmSync(confirmedHome, { recursive: true, force: true });
      }

      const unconfirmedHome = temporaryDir(`golden-home-${mode}-post-spawn-unconfirmed-`);
      const unconfirmedPidFile = join(unconfirmedHome, "worker.pid");
      try {
        let caught: unknown;
        let childRef: ChildProcess | undefined;
        const pending = runner(
          ["-e", sleeperCode],
          unconfirmedHome,
          { ...process.env, PID_FILE: unconfirmedPidFile },
          `post-spawn-unconfirmed-${mode}`,
          {
            timeoutMs: 10_000,
            graceMs: 40,
            killConfirmMs: 60,
            home: unconfirmedHome,
            probeGroupAlive: () => true,
            onChild: (child) => {
              childRef = child;
            },
          },
        );
        await waitForFile(unconfirmedPidFile);
        childRef?.emit("error", new Error("post-spawn stream reset"));
        try {
          await pending;
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        if (!(caught instanceof Error)) throw new Error("expected Error");
        expect(caught.message).toMatch(/child process error: Error: post-spawn stream reset/);
        expect(caught.message).not.toMatch(/failed to spawn/);
        expect(caught.message).toMatch(/cleanup unconfirmed:/);
        expect(isTemporaryDirRetained(unconfirmedHome)).toBe(true);
        expect(cleanupProblems([{ home: unconfirmedHome }])).toEqual([
          expect.stringMatching(/was retained:/),
        ]);
        expect(existsSync(unconfirmedHome)).toBe(true);
      } finally {
        releaseRetainedTemporaryDir(unconfirmedHome);
        rmSync(unconfirmedHome, { recursive: true, force: true });
        resetGoldenInterruption();
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "awaits all registered before-removal stop outcomes and retains shared dirs when any stop is unconfirmed or fails",
    async () => {
      const sharedDir = temporaryDir("golden-stubs-before-removal-");
      let slowCompleted = false;
      const unregisterSlow = registerBeforeTemporaryDirRemoval(async () => {
        await sleep(60);
        slowCompleted = true;
        return true;
      });
      const unregisterFail = registerBeforeTemporaryDirRemoval(async () => {
        throw new Error("stop callback failed");
      });
      let releaseHookRetentions: (() => void) | undefined;
      try {
        const result = await runBeforeTemporaryDirRemoval("SIGTERM", 1_000);
        releaseHookRetentions = result.release;
        expect(slowCompleted).toBe(true);
        expect(result.confirmed).toBe(false);
        expect(result.reasons).toContainEqual(
          expect.stringMatching(/before-removal teardown failed on SIGTERM: stop callback failed/),
        );
        expect(isTemporaryDirRetained(sharedDir)).toBe(true);
        const sweep = removeTemporaryDirs();
        expect(sweep).toContainEqual(
          expect.stringMatching(/retained temporary folder .*before-removal/),
        );
        expect(existsSync(sharedDir)).toBe(true);
      } finally {
        unregisterSlow();
        unregisterFail();
        releaseHookRetentions?.();
        releaseRetainedTemporaryDir(sharedDir);
        rmSync(sharedDir, { recursive: true, force: true });
        resetGoldenInterruption();
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps aggregate shutdown retention independent of individual group holds for temp dirs and owned exit files",
    async () => {
      const heldDir = temporaryDir("golden-home-overlap-");
      const entryRoot = mkdtempSync(join(tmpdir(), "golden-entry-overlap-"));
      const ownedEntry = join(entryRoot, "shared-entry.js");
      writeFileSync(ownedEntry, "export {};\n");
      removeAtExit(ownedEntry);

      const groupOwnerA = Symbol("group-a");
      const groupOwnerB = Symbol("group-b");
      retainTemporaryDir(heldDir, "group A shutdown in progress", groupOwnerA);
      retainExitFile(ownedEntry, "group A shutdown in progress", groupOwnerA);

      const unregisterUnconfirmed = registerBeforeTemporaryDirRemoval(async () => false);
      let releaseAggregate: (() => void) | undefined;
      try {
        const result = await runBeforeTemporaryDirRemoval("SIGTERM", 1_000);
        releaseAggregate = result.release;
        expect(result.confirmed).toBe(false);

        releaseRetainedTemporaryDir(heldDir, groupOwnerA);
        releaseRetainedExitFile(ownedEntry, groupOwnerA);

        expect(isTemporaryDirRetained(heldDir)).toBe(true);
        expect(isExitFileRetained(ownedEntry)).toBe(true);
        expect(cleanupProblems([{ home: heldDir }])).toEqual([
          expect.stringMatching(/was retained: .*before-removal teardown unconfirmed/),
        ]);
        expect(removeTemporaryDirs()).toContainEqual(
          expect.stringMatching(/retained temporary folder .*overlap-/),
        );
        expect(removeExitFiles()).toContainEqual(
          expect.stringMatching(/retained exit file .*shared-entry\.js/),
        );
        removeCliEntry(ownedEntry);
        expect(existsSync(heldDir)).toBe(true);
        expect(existsSync(ownedEntry)).toBe(true);

        retainTemporaryDir(heldDir, "group B unconfirmed", groupOwnerB);
        retainExitFile(ownedEntry, "group B unconfirmed", groupOwnerB);
        releaseRetainedTemporaryDir(heldDir, AGGREGATE_SHUTDOWN_OWNER);
        releaseRetainedExitFile(ownedEntry, AGGREGATE_SHUTDOWN_OWNER);
        releaseAggregate();
        releaseAggregate = undefined;

        expect(isTemporaryDirRetained(heldDir)).toBe(true);
        expect(isExitFileRetained(ownedEntry)).toBe(true);
        removeCliEntry(ownedEntry);
        expect(existsSync(heldDir)).toBe(true);
        expect(existsSync(ownedEntry)).toBe(true);

        releaseRetainedTemporaryDir(heldDir, groupOwnerB);
        releaseRetainedExitFile(ownedEntry, groupOwnerB);

        expect(isTemporaryDirRetained(heldDir)).toBe(false);
        expect(isExitFileRetained(ownedEntry)).toBe(false);
        expect(cleanupProblems([{ home: heldDir }])).toEqual([]);
        expect(existsSync(heldDir)).toBe(false);
        removeCliEntry(ownedEntry);
        expect(existsSync(ownedEntry)).toBe(false);
      } finally {
        unregisterUnconfirmed();
        releaseAggregate?.();
        releaseRetainedTemporaryDir(heldDir);
        releaseRetainedExitFile(ownedEntry);
        rmSync(heldDir, { recursive: true, force: true });
        rmSync(entryRoot, { recursive: true, force: true });
        resetGoldenInterruption();
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "awaits slower sibling stop hooks before cleanup or exit on real SIGINT and SIGTERM in merged and split modes",
    async () => {
      const executionPath = resolve(import.meta.dirname, "../lib/goldenExecution.ts");
      const resourcesPath = resolve(import.meta.dirname, "../lib/goldenResources.ts");
      const cases = [
        { mode: "merged", signal: "SIGTERM", siblingConfirmed: true },
        { mode: "split", signal: "SIGINT", siblingConfirmed: true },
        { mode: "merged", signal: "SIGINT", siblingConfirmed: false },
        { mode: "split", signal: "SIGTERM", siblingConfirmed: false },
      ] as const;

      for (const entry of cases) {
        const scratch = mkdtempSync(join(tmpdir(), `golden-real-sig-${entry.mode}-`));
        const pidFile = join(scratch, "inner.pid");
        const pathsFile = join(scratch, "paths.json");
        const siblingMarker = join(scratch, "sibling-done.txt");
        const ownedEntry = join(scratch, "owned-entry.js");
        writeFileSync(ownedEntry, "export {};\n");
        const runnerName = entry.mode === "merged" ? "spawnAsyncMerged" : "spawnAsyncSplit";
        const driverCode = [
          'import { writeFileSync } from "node:fs";',
          'import { setTimeout as sleep } from "node:timers/promises";',
          `import { ${runnerName}, cleanup } from ${JSON.stringify(executionPath)};`,
          `import { registerBeforeTemporaryDirRemoval, removeAtExit, temporaryDir } from ${JSON.stringify(resourcesPath)};`,
          `const home = temporaryDir(${JSON.stringify(`golden-home-realsig-${entry.mode}-`)});`,
          `const sharedDir = temporaryDir(${JSON.stringify(`golden-stubs-realsig-${entry.mode}-`)});`,
          `removeAtExit(${JSON.stringify(ownedEntry)});`,
          `writeFileSync(${JSON.stringify(pathsFile)}, \`\${home}\\n\${sharedDir}\`);`,
          "registerBeforeTemporaryDirRemoval(async (sig) => {",
          "  await sleep(250);",
          `  writeFileSync(${JSON.stringify(siblingMarker)}, sig);`,
          `  return ${String(entry.siblingConfirmed)};`,
          "});",
          `const innerCode = 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.INNER_PID_FILE!, String(process.pid)); setInterval(() => {}, 10_000);';`,
          "try {",
          `  await ${runnerName}(["-e", innerCode], home, { ...process.env, INNER_PID_FILE: ${JSON.stringify(pidFile)} }, ${JSON.stringify(`realsig-${entry.mode}`)}, {`,
          "    timeoutMs: 15_000,",
          "    graceMs: 100,",
          "    killConfirmMs: 1_000,",
          "    home,",
          "    sharedDirs: [sharedDir],",
          `    sharedFiles: [${JSON.stringify(ownedEntry)}],`,
          "  });",
          "} finally {",
          "  cleanup([{ home }]);",
          "}",
        ].join("\n");

        let recordedPaths: { readonly home: string; readonly sharedDir: string } | undefined;
        try {
          const driver = spawn(BUN_RUNTIME, ["-e", driverCode], {
            cwd: scratch,
            env: { ...process.env },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          driver.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          const closed = new Promise<{
            readonly code: number | null;
            readonly signal: NodeJS.Signals | null;
          }>((resolveClose) => {
            driver.once("close", (code, signal) => resolveClose({ code, signal }));
          });

          const innerPid = Number(await waitForFile(pidFile, 10_000));
          expect(Number.isInteger(innerPid) && innerPid > 0).toBe(true);
          const [homePath = "", sharedDirPath = ""] = (await waitForFile(pathsFile, 5_000)).split(
            "\n",
          );
          expect(homePath).not.toBe("");
          expect(sharedDirPath).not.toBe("");
          recordedPaths = { home: homePath, sharedDir: sharedDirPath };

          driver.kill(entry.signal);
          const exit = await closed;

          expect(exit.signal, `${entry.mode} ${entry.signal}: ${stderr}`).toBe(entry.signal);
          expect(exit.code, `${entry.mode} ${entry.signal}: ${stderr}`).toBeNull();
          expect(existsSync(siblingMarker), `${entry.mode} ${entry.signal} sibling marker`).toBe(
            true,
          );
          expect(readFileSync(siblingMarker, "utf8")).toBe(entry.signal);
          expect(processIsAlive(innerPid)).toBe(false);

          if (entry.siblingConfirmed) {
            expect(existsSync(recordedPaths.home)).toBe(false);
            expect(existsSync(recordedPaths.sharedDir)).toBe(false);
            expect(existsSync(ownedEntry)).toBe(false);
          } else {
            expect(existsSync(recordedPaths.home)).toBe(true);
            expect(existsSync(recordedPaths.sharedDir)).toBe(true);
            expect(existsSync(ownedEntry)).toBe(true);
            expect(stderr).toMatch(/retained temporary folder/);
            expect(stderr).toMatch(/retained exit file/);
          }
        } finally {
          if (recordedPaths !== undefined) {
            rmSync(recordedPaths.home, { recursive: true, force: true });
            rmSync(`${recordedPaths.home}.owner-pid`, { force: true });
            rmSync(recordedPaths.sharedDir, { recursive: true, force: true });
            rmSync(`${recordedPaths.sharedDir}.owner-pid`, { force: true });
          }
          rmSync(scratch, { recursive: true, force: true });
        }
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
