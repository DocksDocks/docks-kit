/**
 * Signals during a sync (plan #294, Research: Signals). A bridged pass cannot
 * stop an `omp` child until #297, so while an engine run is active a SIGINT
 * or SIGTERM to the CLI process ends it at once, as before the Effect seam:
 * exit 130 for both on the public channel, and 143 for SIGTERM and 130 for
 * SIGINT on the raw channel. The OS releases the sync lock with the process,
 * so the next sync can take it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { releaseKitLock, tryAcquireKitLock } from "../../src/engine-native/kitLock";
import { syncLockPath } from "../../src/engine-native/scratch";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import {
  cleanupTemporaryDirs,
  makeStubDir,
  ompStubBody,
  processIsAlive,
  temporaryDir,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

/** The environment key that names the pid file of the waiting `omp` stub. */
const PID_FILE = "SYNC_SIGNAL_STUB_PID";

/**
 * The `omp` stub: `plugin list`, the first `omp` child of a sync pass, writes
 * its pid and then waits until it is killed, so the bridged plugin pass of the
 * sync never settles. Every other command answers as the golden stub does.
 */
const WAITING_OMP = `if (args[0] === "plugin" && args[1] === "list") {
  // The body goes inside the switch of the generated runner, which takes no other static import.
  const { writeFileSync } = await import("node:fs")
  writeFileSync(process.env["${PID_FILE}"], String(process.pid))
  // A keep-alive, not a test delay: the stub waits until the test kills it.
  setInterval(() => {}, 1000)
} else {
${ompStubBody()}
}`;

/** How long a signalled CLI may take to exit; a wait for the stub would never end. */
const EXIT_BOUND_MS = 10_000;

const stubPidFiles: Array<string> = [];
const children: Array<ChildProcess> = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const pidFile of stubPidFiles.splice(0)) {
    if (!existsSync(pidFile)) continue;
    const pid = Number(readFileSync(pidFile, "utf8"));
    if (processIsAlive(pid)) process.kill(pid, "SIGKILL");
  }
});
afterAll(cleanupTemporaryDirs);

/** Wait until `path` exists; fail after the spawn bound. The child gives no other signal. */
async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + SPAWN_TIMEOUT_MS;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`${path} did not appear`);
    await sleep(20);
  }
}

/** The exit code of `child`, or `timed out` when it runs past `boundMs`. */
function exitWithin(child: ChildProcess, boundMs: number): Promise<number | string> {
  const { promise, resolve } = Promise.withResolvers<number | string>();
  // The bound only caps a CLI that waits for the stub; a prompt exit resolves first.
  const timer = setTimeout(() => resolve("timed out"), boundMs);
  child.once("exit", (code, signal) => {
    clearTimeout(timer);
    resolve(code ?? `signal ${String(signal)}`);
  });
  return promise;
}

/** Start `docks-kit sync` on `channel` in a fresh home, with the waiting `omp` stub first on PATH. */
function startSync(channel: "public" | "raw"): {
  child: ChildProcess;
  home: string;
  pidFile: string;
} {
  const nativeHost = { nativeHost: true } as const;
  const stubs = makeStubDir({ omp: WAITING_OMP }, nativeHost);
  const home = temporaryDir("sync-signals-home-");
  const pidFile = join(temporaryDir("sync-signals-pid-"), "omp.pid");
  stubPidFiles.push(pidFile);
  const child = spawn(BUN_RUNTIME, [cliEntry(), "sync"], {
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: `${stubs}${delimiter}${process.env["PATH"] ?? ""}`,
      LC_ALL: "C",
      TERM: "dumb",
      BUN_INSTALL_CACHE_DIR: temporaryDir("sync-signals-bun-cache-"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: temporaryDir("sync-signals-bun-transpiler-"),
      [PID_FILE]: pidFile,
      ...(channel === "raw" ? { DOCKS_KIT_ENGINE: "native-raw" } : {}),
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  children.push(child);
  return { child, home, pidFile };
}

/** True when a new run can take the sync lock of `home`; the probe gives it back at once. */
function syncLockFree(home: string): boolean {
  const lock = tryAcquireKitLock(syncLockPath(home), { privateDirectory: false });
  if (lock === undefined) return false;
  releaseKitLock(lock);
  return true;
}

describe.skipIf(process.platform === "win32")(
  "signals during a sync (skipped on Windows: Bun's ChildProcess.kill force-terminates the process there instead of delivering the signal)",
  () => {
    for (const [channel, signal, code] of [
      ["public", "SIGTERM", 130],
      ["public", "SIGINT", 130],
      ["raw", "SIGTERM", 143],
      ["raw", "SIGINT", 130],
    ] as const) {
      it(
        `exits ${code} on one ${signal} while an omp child of the ${channel} sync waits, and frees the sync lock`,
        async () => {
          const { child, home, pidFile } = startSync(channel);
          await waitForFile(pidFile);
          // The sync holds its lock while the plugin pass waits for the stub.
          expect(syncLockFree(home)).toBe(false);

          // The signal goes to the CLI process only, not to its process group.
          child.kill(signal);

          expect(await exitWithin(child, EXIT_BOUND_MS)).toBe(code);
          expect(syncLockFree(home)).toBe(true);
        },
        SPAWN_TIMEOUT_MS,
      );
    }
  },
);
