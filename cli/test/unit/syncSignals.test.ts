/**
 * Signals during a sync (plan #294, Research: Signals). A bridged pass cannot
 * stop an `omp` child until #297, so while an engine run is active a SIGINT
 * or SIGTERM to the CLI process ends it at once, as before the Effect seam:
 * exit 130 for both on the public channel, and 143 for SIGTERM and 130 for
 * SIGINT on the raw channel. The OS releases the sync lock with the process,
 * so the next sync of the same home runs to its end.
 *
 * Each CLI runs in its own process group, and the `omp` stub that it starts
 * stays in that group, so the teardown ends the whole group by the CLI pid.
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
  temporaryDir,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

/** The environment key that names the marker file of the waiting `omp` stub. */
const MARKER_FILE = "SYNC_SIGNAL_STUB_MARKER";

/** The hard maximum lifetime of the waiting stub, past the timeout of any case. */
const STUB_MAX_LIFETIME_MS = 90_000;

/**
 * The `omp` stub: `plugin list`, the first `omp` child of a sync pass, writes
 * its pid as a marker and then waits, so the bridged plugin pass of the sync
 * never settles. It exits by itself when the CLI that started it is gone and
 * after a hard maximum lifetime, so a cancelled test run leaves no stub that
 * keeps its CLI waiting. Every other command answers as the golden stub does.
 */
const WAITING_OMP = `if (args[0] === "plugin" && args[1] === "list") {
  // The body goes inside the switch of the generated runner, which takes no other static import.
  const { writeFileSync } = await import("node:fs")
  writeFileSync(process.env["${MARKER_FILE}"], String(process.pid))
  const parent = process.ppid
  const started = Date.now()
  const parentGone = () => {
    if (process.ppid !== parent) return true
    try {
      process.kill(parent, 0)
      return false
    } catch {
      return true
    }
  }
  // A watch, not a test delay: the stub waits until its CLI ends or the lifetime passes.
  setInterval(() => {
    if (parentGone() || Date.now() - started > ${STUB_MAX_LIFETIME_MS}) process.exit(0)
  }, 100)
} else {
${ompStubBody()}
}`;

/** The timeout of one case; its phases share one deadline inside it. */
const CASE_TIMEOUT_MS = SPAWN_TIMEOUT_MS;

/** The time a case keeps after its last phase, to report a phase that ran out. */
const CASE_REPORT_MARGIN_MS = 1_000;

/** How long a signalled CLI may take to exit; a wait for the stub would never end. */
const EXIT_BOUND_MS = 10_000;

/** The way a launched CLI ended: its exit code or signal, or the spawn error. */
type Ending =
  | { readonly kind: "exit"; readonly code: number | null; readonly signal: string | null }
  | { readonly kind: "error"; readonly error: Error };

interface Launched {
  readonly child: ChildProcess;
  /** Settles once, from launch, with the first `exit` or `error` of the child. */
  readonly ended: Promise<Ending>;
}

/** A CLI process group that a case started, with whether its leader has ended. */
interface Group {
  readonly pid: number;
  readonly leaderEnded: () => boolean;
}

const groups: Array<Group> = [];

afterEach(() => {
  for (const group of groups.splice(0)) {
    // Only a live leader keeps its pid, and so the group id, from reuse. After
    // it ends, the stub of its group exits by itself.
    if (group.leaderEnded()) continue;
    try {
      // The negative pid names the group that the CLI leads, the `omp` stub included.
      process.kill(-group.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
});
afterAll(cleanupTemporaryDirs);

/** Start `docks-kit sync` on `channel` for `home`, with the stubs of `stubs` first on PATH. */
function launchSync(
  channel: "public" | "raw",
  home: string,
  stubs: string,
  marker: string,
): Launched {
  const child = spawn(BUN_RUNTIME, [cliEntry(), "sync"], {
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: `${stubs}${delimiter}${process.env["PATH"] ?? ""}`,
      LC_ALL: "C",
      TERM: "dumb",
      BUN_INSTALL_CACHE_DIR: temporaryDir("sync-signals-bun-cache-"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: temporaryDir("sync-signals-bun-transpiler-"),
      [MARKER_FILE]: marker,
      ...(channel === "raw" ? { DOCKS_KIT_ENGINE: "native-raw" } : {}),
    },
    stdio: ["ignore", "ignore", "ignore"],
    // Its own process group, which the teardown can end as a whole.
    detached: true,
  });
  let ended = false;
  const { promise, resolve } = Promise.withResolvers<Ending>();
  child.once("exit", (code, signal) => {
    ended = true;
    resolve({ kind: "exit", code, signal });
  });
  child.once("error", (error) => {
    ended = true;
    resolve({ kind: "error", error });
  });
  if (child.pid !== undefined) groups.push({ pid: child.pid, leaderEnded: () => ended });
  return { child, ended: promise };
}

/** A description of `ending` for a failure message. */
function described(ending: Ending): string {
  return ending.kind === "error"
    ? `spawn error: ${ending.error.message}`
    : `exit code ${String(ending.code)}, signal ${String(ending.signal)}`;
}

/** The pid in `path` when it holds a positive integer, else undefined. */
function markerPid(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8").trim();
  if (!/^\d+$/.test(text)) return undefined;
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * Wait until the stub writes a valid marker, so its sync waits in the plugin
 * pass; fail at once when the CLI ends first, and at `deadline`. The stub
 * gives no other signal, so the wait polls the file.
 */
async function waitForStub(launched: Launched, marker: string, deadline: number): Promise<void> {
  let ending: Ending | undefined;
  void launched.ended.then((value) => {
    ending = value;
  });
  while (markerPid(marker) === undefined) {
    if (ending !== undefined) {
      throw new Error(`the sync ended before its omp stub ran: ${described(ending)}`);
    }
    if (Date.now() > deadline) throw new Error(`${marker} got no valid pid`);
    await sleep(20);
  }
}

/** The ending of `launched`, or `timed out` when it runs past `boundMs`. */
async function endingWithin(launched: Launched, boundMs: number): Promise<Ending | "timed out"> {
  const { promise, resolve } = Promise.withResolvers<"timed out">();
  // The bound only caps a CLI that waits for the stub; a prompt exit resolves first.
  const timer = setTimeout(() => resolve("timed out"), Math.max(0, boundMs));
  try {
    return await Promise.race([launched.ended, promise]);
  } finally {
    clearTimeout(timer);
  }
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
        `exits ${code} on one ${signal} while an omp child of the ${channel} sync waits, and the next sync runs to its end`,
        async () => {
          // One deadline for every phase of the case, inside the case timeout.
          const deadline = Date.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
          const nativeHost = { nativeHost: true } as const;
          const home = temporaryDir("sync-signals-home-");
          const marker = join(temporaryDir("sync-signals-marker-"), "omp.pid");
          const waiting = launchSync(
            channel,
            home,
            makeStubDir({ omp: WAITING_OMP }, nativeHost),
            marker,
          );
          await waitForStub(waiting, marker, deadline);
          // The sync holds its lock while the plugin pass waits for the stub.
          expect(syncLockFree(home)).toBe(false);

          // The signal goes to the CLI process only, not to its process group.
          waiting.child.kill(signal);

          expect(
            await endingWithin(waiting, Math.min(EXIT_BOUND_MS, deadline - Date.now())),
          ).toEqual({ kind: "exit", code, signal: null });

          // The next sync of the same home takes the lock and runs to its end.
          const next = launchSync(channel, home, makeStubDir({}, nativeHost), marker);
          const ending = await endingWithin(next, deadline - Date.now());
          expect(ending === "timed out" ? ending : described(ending)).toBe(
            "exit code 0, signal null",
          );
        },
        CASE_TIMEOUT_MS,
      );
    }
  },
);
