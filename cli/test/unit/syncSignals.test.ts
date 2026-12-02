/**
 * Signals during a sync (plan #294, Research: Signals). A bridged pass cannot
 * stop an `omp` child until #297, so while an engine run is active a SIGINT
 * or SIGTERM to the CLI process ends it at once, as before the Effect seam:
 * exit 130 for both on the public channel, and 143 for SIGTERM and 130 for
 * SIGINT on the raw channel. The OS releases the sync lock with the process,
 * so the next sync of the same home runs to its end.
 *
 * The test sends no signal to any pid. It writes the signal that it wants
 * into a request file of the fixture folder; the waiting `omp` stub, a child
 * of the blocked CLI, sends it to its own parent, and the listener-order
 * entry raises it on itself. Each CLI runs under
 * `cli/test/lib/signalSupervisor.ts`, which leads a private process group;
 * the teardown closes the control pipe, and the supervisor ends its group.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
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
  registerBeforeTemporaryDirRemoval,
  temporaryDir,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const SUPERVISOR = join(REPO_DIR, "cli", "test", "lib", "signalSupervisor.ts");
const ENGINE_ENTRY = join(REPO_DIR, "cli", "test", "lib", "signalEngineEntry.ts");

/** The environment keys of the stub marker file and of the signal request file. */
const MARKER_FILE = "SYNC_SIGNAL_STUB_MARKER";
const REQUEST_FILE = "SIGNAL_REQUEST_FILE";

/** The hard maximum lifetime of the waiting stub, past the timeout of any case. */
const STUB_MAX_LIFETIME_MS = 90_000;

/**
 * The `omp` stub: `plugin list`, the first `omp` child of a sync pass, waits,
 * so the bridged plugin pass of the sync never settles. It records its parent
 * and arms its watch first, then writes its pid as the readiness marker.
 *
 * - When the request file holds `SIGTERM` or `SIGINT` and its parent is still
 *   the CLI that it recorded, it sends that signal to that parent, once. The
 *   CLI waits for this stub, so it cannot have exited and left its pid.
 * - It exits when its CLI is gone.
 * - It fails after a hard maximum lifetime. After the inventory stub fails,
 *   the plugin pass warns that the inventory is unavailable, and it can still
 *   run `omp plugin link`.
 *
 * Every other command answers as the golden stub does.
 */
const WAITING_OMP = `if (args[0] === "plugin" && args[1] === "list") {
  // The body goes inside the switch of the generated runner, which takes no other static import.
  const { existsSync, readFileSync, writeFileSync } = await import("node:fs")
  const parent = process.ppid
  const request = process.env["${REQUEST_FILE}"] ?? ""
  let signalled = false
  const parentGone = () => {
    if (process.ppid !== parent) return true
    try {
      process.kill(parent, 0)
      return false
    } catch {
      return true
    }
  }
  // A watch, not a test delay: it answers a signal request and ends with its CLI.
  setInterval(() => {
    if (parentGone()) process.exit(0)
    if (signalled || request === "" || !existsSync(request)) return
    const signal = readFileSync(request, "utf8").trim()
    if ((signal === "SIGTERM" || signal === "SIGINT") && process.ppid === parent) {
      signalled = true
      process.kill(parent, signal)
    }
  }, 20)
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
  /** Settles once, from launch, with the end of the CLI or of its supervisor. */
  readonly ended: Promise<Ending>;
  /** Settles when the supervisor closes, also after a failed spawn. */
  readonly closed: Promise<void>;
  /** End the control input; the supervisor then ends its group. */
  readonly stop: () => void;
}

/** The supervisors that still run; the teardown and the signal path stop them. */
const supervisors = new Set<Supervised>();

/** Close the control pipe of each running supervisor and wait until each one closes. */
async function stopSupervisors(): Promise<void> {
  const running = [...supervisors];
  for (const supervised of running) supervised.stop();
  await Promise.all(running.map((supervised) => supervised.closed));
}

// A cancelled worker stops the supervisors before it removes their folders.
registerBeforeTemporaryDirRemoval(stopSupervisors);
afterEach(stopSupervisors);
afterAll(cleanupTemporaryDirs);

/** Run `command` under a new supervisor with `env`, and follow what it reports. */
function supervise(command: ReadonlyArray<string>, env: Record<string, string>): Supervised {
  const supervisor = spawn(BUN_RUNTIME, [SUPERVISOR, ...command], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
    // The supervisor leads its own process group, which holds the CLI and its children.
    detached: true,
  });
  const ended = Promise.withResolvers<Ending>();
  const closed = Promise.withResolvers<void>();
  let buffered = "";
  supervisor.stdout?.setEncoding("utf8");
  supervisor.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const event = JSON.parse(buffered.slice(0, newline)) as {
        exit?: { code: number | null; signal: string | null };
        error?: string;
      };
      buffered = buffered.slice(newline + 1);
      if (event.exit !== undefined) ended.resolve({ kind: "exit", ...event.exit });
      if (event.error !== undefined) ended.resolve({ kind: "error", error: event.error });
    }
  });
  supervisor.once("error", (error) => {
    ended.resolve({ kind: "error", error: `the supervisor did not start: ${error.message}` });
  });
  const supervised: Supervised = {
    ended: ended.promise,
    closed: closed.promise,
    stop: () => supervisor.stdin?.end(),
  };
  supervisor.once("close", (code, signal) => {
    supervisors.delete(supervised);
    ended.resolve({
      kind: "error",
      error: `the supervisor closed (code ${String(code)}, signal ${String(signal)})`,
    });
    closed.resolve();
  });
  supervisors.add(supervised);
  return supervised;
}

/**
 * The environment of a run in `home`: PATH holds only the stub folder and the
 * folder of the Bun binary, so no real `omp` can run.
 */
function runEnv(
  home: string,
  stubs: string,
  extra: Record<string, string>,
): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: `${stubs}${delimiter}${dirname(BUN_RUNTIME)}`,
    LC_ALL: "C",
    TERM: "dumb",
    BUN_INSTALL_CACHE_DIR: temporaryDir("sync-signals-bun-cache-"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: temporaryDir("sync-signals-bun-transpiler-"),
    ...extra,
  };
}

/** The files of one case: the readiness marker and the signal request. */
interface Fixture {
  readonly home: string;
  readonly marker: string;
  readonly request: string;
}

function makeFixture(markerName: string): Fixture {
  const folder = temporaryDir("sync-signals-fixture-");
  return {
    home: temporaryDir("sync-signals-home-"),
    marker: join(folder, markerName),
    request: join(folder, "signal-request"),
  };
}

/** Ask the fixture process for `signal`: the request file appears whole, by rename. */
function requestSignal(fixture: Fixture, signal: "SIGTERM" | "SIGINT"): void {
  const pending = `${fixture.request}.pending`;
  writeFileSync(pending, signal);
  renameSync(pending, fixture.request);
}

/** Start `docks-kit sync` on `channel` for the home of `fixture` under a supervisor. */
function launchSync(channel: "public" | "raw", fixture: Fixture, stubs: string): Supervised {
  return supervise(
    [BUN_RUNTIME, cliEntry(), "sync"],
    runEnv(fixture.home, stubs, {
      [MARKER_FILE]: fixture.marker,
      [REQUEST_FILE]: fixture.request,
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

/** True when `path` holds a positive integer, the pid that a ready process writes. */
function markerReady(path: string): boolean {
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8").trim();
  return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) > 0;
}

/**
 * Wait until `marker` holds a valid pid; fail at once when the run ends
 * first, and at `deadline` (`performance.now()` time). The marker is the only
 * readiness signal, so the wait polls the file.
 */
async function waitForMarker(run: Supervised, marker: string, deadline: number): Promise<void> {
  let ending: Ending | undefined;
  void run.ended.then((value) => {
    ending = value;
  });
  while (!markerReady(marker)) {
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
  "signals during a sync (skipped on Windows: process.kill force-terminates the process there instead of delivering the signal, and the supervisor needs POSIX process groups)",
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
          const fixture = makeFixture("omp.pid");
          const waiting = launchSync(
            channel,
            fixture,
            makeStubDir({ omp: WAITING_OMP }, nativeHost),
          );
          await waitForMarker(waiting, fixture.marker, deadline);
          // The sync holds its lock while the plugin pass waits for the stub.
          expect(syncLockFree(fixture.home)).toBe(false);

          // The stub sends the signal to its parent CLI, and to nothing else.
          requestSignal(fixture, signal);

          expect(
            described(
              await endingWithin(waiting, Math.min(EXIT_BOUND_MS, deadline - performance.now())),
            ),
          ).toBe(`exit code ${code}, signal null`);

          // The next sync of the same home takes the lock and runs to its end.
          const next = launchSync(channel, fixture, makeStubDir({}, nativeHost));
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
          const fixture = makeFixture("sleep.pid");
          // A held sync lock keeps the run at the interruptible poll sleep.
          const held: KitLock | undefined = tryAcquireKitLock(syncLockPath(fixture.home), {
            privateDirectory: true,
          });
          if (held === undefined) throw new Error(`expected a free lock in ${fixture.home}`);
          try {
            const run = supervise(
              [BUN_RUNTIME, ENGINE_ENTRY, "sync"],
              runEnv(fixture.home, makeStubDir({}, { nativeHost: true }), {
                DOCKS_KIT_SYNC_LOCK_WAIT_MS: String(CASE_TIMEOUT_MS),
                SIGNAL_ENTRY_SLEEP_MARKER: fixture.marker,
                [REQUEST_FILE]: fixture.request,
              }),
            );
            await waitForMarker(run, fixture.marker, deadline);

            // The entry raises the signal on itself at its next poll sleep.
            requestSignal(fixture, signal);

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
