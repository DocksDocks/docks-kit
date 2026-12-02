/**
 * Signals during a sync (plan #294, Research: Signals). A bridged pass cannot
 * stop an `omp` child until #297, so while an engine run is active a SIGINT
 * or SIGTERM to the CLI process ends it at once, as before the Effect seam:
 * exit 130 for both on the public channel, and 143 for SIGTERM and 130 for
 * SIGINT on the raw channel. The OS releases the sync lock with the process,
 * so the next sync of the same home runs to its end.
 *
 * Each CLI runs under `cli/test/lib/signalSupervisor.ts`, which leads the
 * process group of the CLI and its children. The signal under test goes to
 * the CLI pid only; the teardown closes the control pipe of the supervisor,
 * which then ends its own group. The test never signals a group id.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { releaseKitLock, tryAcquireKitLock, type KitLock } from "../../src/engine-native/kitLock";
import { syncLockPath } from "../../src/engine-native/scratch";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import {
  REPO_DIR,
  cleanupTemporaryDirs,
  makeStubDir,
  ompStubBody,
  temporaryDir,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const SUPERVISOR = join(REPO_DIR, "cli", "test", "lib", "signalSupervisor.ts");
const ENGINE_ENTRY = join(REPO_DIR, "cli", "test", "lib", "signalEngineEntry.ts");

/** The environment key that names the marker file of the waiting `omp` stub. */
const MARKER_FILE = "SYNC_SIGNAL_STUB_MARKER";

/** The hard maximum lifetime of the waiting stub, past the timeout of any case. */
const STUB_MAX_LIFETIME_MS = 90_000;

/**
 * The `omp` stub: `plugin list`, the first `omp` child of a sync pass, waits,
 * so the bridged plugin pass of the sync never settles. It records its parent
 * and arms its watch first, then writes its pid as the readiness marker. It
 * exits when the CLI that started it is gone, and fails after a hard maximum
 * lifetime, so the plugin pass then reads no inventory and only warns. Every
 * other command answers as the golden stub does.
 */
const WAITING_OMP = `if (args[0] === "plugin" && args[1] === "list") {
  // The body goes inside the switch of the generated runner, which takes no other static import.
  const { writeFileSync } = await import("node:fs")
  const parent = process.ppid
  const parentGone = () => {
    if (process.ppid !== parent) return true
    try {
      process.kill(parent, 0)
      return false
    } catch {
      return true
    }
  }
  // A watch, not a test delay: the stub waits until its CLI ends.
  setInterval(() => {
    if (parentGone()) process.exit(0)
  }, 100)
  setTimeout(() => process.exit(1), ${STUB_MAX_LIFETIME_MS})
  writeFileSync(process.env["${MARKER_FILE}"], String(process.pid))
} else {
${ompStubBody()}
}`;

/** The timeout of one case; its phases share one deadline inside it. */
const CASE_TIMEOUT_MS = SPAWN_TIMEOUT_MS;

/** The time a case keeps after its last phase, to report a phase that ran out. */
const CASE_REPORT_MARGIN_MS = 1_000;

/** How long a signalled CLI may take to exit; a wait for the stub would never end. */
const EXIT_BOUND_MS = 10_000;

/** The way a supervised CLI ended: its exit code or signal, or the error that ended its run. */
type Ending =
  | { readonly kind: "exit"; readonly code: number | null; readonly signal: string | null }
  | { readonly kind: "error"; readonly error: string };

interface Supervised {
  /** The pid of the CLI, once the supervisor started it. */
  readonly cliPid: Promise<number>;
  /** Settles once, from launch, with the end of the CLI or of its supervisor. */
  readonly ended: Promise<Ending>;
}

/** The supervisors that a case started; the teardown closes their control pipes. */
const supervisors: Array<ChildProcess> = [];

afterEach(async () => {
  const closing = supervisors.splice(0).map((supervisor) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    if (supervisor.exitCode !== null || supervisor.signalCode !== null) resolve();
    else supervisor.once("exit", () => resolve());
    // End of input tells the supervisor to stop the CLI and end its group.
    supervisor.stdin?.end();
    return promise;
  });
  await Promise.all(closing);
});
afterAll(cleanupTemporaryDirs);

/** Run `command` under a new supervisor with `env`, and follow the events that it relays. */
function supervise(command: ReadonlyArray<string>, env: Record<string, string>): Supervised {
  const supervisor = spawn(BUN_RUNTIME, [SUPERVISOR, ...command], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
    // The supervisor leads its own process group, which holds the CLI and its children.
    detached: true,
  });
  supervisors.push(supervisor);
  const pid = Promise.withResolvers<number>();
  const ended = Promise.withResolvers<Ending>();
  let buffered = "";
  supervisor.stdout?.setEncoding("utf8");
  supervisor.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const event = JSON.parse(buffered.slice(0, newline)) as {
        pid?: number;
        exit?: { code: number | null; signal: string | null };
        error?: string;
      };
      buffered = buffered.slice(newline + 1);
      if (event.pid !== undefined) pid.resolve(event.pid);
      if (event.exit !== undefined) ended.resolve({ kind: "exit", ...event.exit });
      if (event.error !== undefined) ended.resolve({ kind: "error", error: event.error });
    }
  });
  supervisor.once("error", (error) => ended.resolve({ kind: "error", error: error.message }));
  supervisor.once("exit", (code, signal) => {
    const error = `the supervisor ended (code ${String(code)}, signal ${String(signal)})`;
    ended.resolve({ kind: "error", error });
    pid.reject(new Error(error));
  });
  // A case that never reads the pid must not report its rejection as unhandled.
  pid.promise.catch(() => {});
  return { cliPid: pid.promise, ended: ended.promise };
}

/** The environment of a sync in `home` with `stubs` first on PATH. */
function syncEnv(
  home: string,
  stubs: string,
  extra: Record<string, string>,
): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: `${stubs}${delimiter}${process.env["PATH"] ?? ""}`,
    LC_ALL: "C",
    TERM: "dumb",
    BUN_INSTALL_CACHE_DIR: temporaryDir("sync-signals-bun-cache-"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: temporaryDir("sync-signals-bun-transpiler-"),
    ...extra,
  };
}

/** Start `docks-kit sync` on `channel` for `home` under a supervisor. */
function launchSync(
  channel: "public" | "raw",
  home: string,
  stubs: string,
  marker: string,
): Supervised {
  return supervise(
    [BUN_RUNTIME, cliEntry(), "sync"],
    syncEnv(home, stubs, {
      [MARKER_FILE]: marker,
      ...(channel === "raw" ? { DOCKS_KIT_ENGINE: "native-raw" } : {}),
    }),
  );
}

/** A description of `ending` for a failure message. */
function described(ending: Ending | "timed out"): string {
  if (ending === "timed out") return ending;
  return ending.kind === "error"
    ? `error: ${ending.error}`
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
 * Wait until `marker` holds a valid pid; fail at once when the CLI ends
 * first, and at `deadline` (`performance.now()` time). The marker is the only
 * readiness signal, so the wait polls the file.
 */
async function waitForMarker(run: Supervised, marker: string, deadline: number): Promise<void> {
  let ending: Ending | undefined;
  void run.ended.then((value) => {
    ending = value;
  });
  while (markerPid(marker) === undefined) {
    if (ending !== undefined) {
      throw new Error(`the run ended before ${marker} appeared: ${described(ending)}`);
    }
    if (performance.now() > deadline) throw new Error(`${marker} got no valid pid`);
    await sleep(20);
  }
}

/** The ending of `run`, or `timed out` when it runs past `boundMs`. */
async function endingWithin(run: Supervised, boundMs: number): Promise<Ending | "timed out"> {
  const { promise, resolve } = Promise.withResolvers<"timed out">();
  // The bound only caps a CLI that waits; a prompt exit resolves first.
  const timer = setTimeout(() => resolve("timed out"), Math.max(0, boundMs));
  try {
    return await Promise.race([run.ended, promise]);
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
          const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
          const nativeHost = { nativeHost: true } as const;
          const home = temporaryDir("sync-signals-home-");
          const marker = join(temporaryDir("sync-signals-marker-"), "omp.pid");
          const waiting = launchSync(
            channel,
            home,
            makeStubDir({ omp: WAITING_OMP }, nativeHost),
            marker,
          );
          await waitForMarker(waiting, marker, deadline);
          // The sync holds its lock while the plugin pass waits for the stub.
          expect(syncLockFree(home)).toBe(false);

          // The signal goes to the CLI pid only, while the CLI runs.
          process.kill(await waiting.cliPid, signal);

          expect(
            described(
              await endingWithin(waiting, Math.min(EXIT_BOUND_MS, deadline - performance.now())),
            ),
          ).toBe(`exit code ${code}, signal null`);

          // The next sync of the same home takes the lock and runs to its end.
          const next = launchSync(channel, home, makeStubDir({}, nativeHost), marker);
          expect(described(await endingWithin(next, deadline - performance.now()))).toBe(
            "exit code 0, signal null",
          );
        },
        CASE_TIMEOUT_MS,
      );
    }

    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      it(
        `exits 130 on one ${signal} before runMain interrupts a public run whose logger finalizer fails`,
        async () => {
          const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
          const home = temporaryDir("sync-signals-home-");
          const marker = join(temporaryDir("sync-signals-marker-"), "sleep.pid");
          // A held sync lock keeps the run at the interruptible poll sleep.
          const held: KitLock | undefined = tryAcquireKitLock(syncLockPath(home), {
            privateDirectory: true,
          });
          if (held === undefined) throw new Error(`expected a free lock in ${home}`);
          try {
            const run = supervise(
              [BUN_RUNTIME, ENGINE_ENTRY, "sync"],
              syncEnv(home, makeStubDir({}, { nativeHost: true }), {
                DOCKS_KIT_SYNC_LOCK_WAIT_MS: String(CASE_TIMEOUT_MS),
                SIGNAL_ENTRY_SLEEP_MARKER: marker,
              }),
            );
            await waitForMarker(run, marker, deadline);

            process.kill(await run.cliPid, signal);

            // An interrupt first would end the run through the failing finalizer, with exit 1.
            expect(
              described(
                await endingWithin(run, Math.min(EXIT_BOUND_MS, deadline - performance.now())),
              ),
            ).toBe("exit code 130, signal null");
          } finally {
            releaseKitLock(held);
          }
        },
        CASE_TIMEOUT_MS,
      );
    }
  },
);
