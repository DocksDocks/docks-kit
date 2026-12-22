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
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, describe, expect, it } from "vitest";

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
  childHostId,
  cleanupTemporaryDirs,
  isTemporaryDirRetained,
  makeStubDir,
  processIsAlive,
  readStubHost,
  releaseRetainedTemporaryDir,
  removeTemporaryDirs,
  temporaryDir,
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
});
