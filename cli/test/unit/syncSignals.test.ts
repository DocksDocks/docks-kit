/**
 * Signals during a sync (plan #294, Research: Signals). A bridged pass cannot
 * stop an `omp` child until #297, so while an engine run is active a SIGINT
 * or SIGTERM to the CLI process ends it at once, as before the Effect seam:
 * exit 130 for both on the public channel, and 143 for SIGTERM and 130 for
 * SIGINT on the raw channel. The OS releases the sync lock with the process,
 * so the next sync of the same home runs to its end.
 *
 * No process of these cases signals another process. The test writes the
 * signal that it wants into the request file of a launch; the CLI raises it
 * on itself through `cli/test/lib/signalSelfPreload.ts`, and the
 * listener-order entry `cli/test/lib/signalEngineEntry.ts` raises it on
 * itself at its poll sleep. Each CLI runs under
 * `cli/test/lib/signalSupervisor.ts`, which on teardown asks the CLI the same
 * way to end, waits for it and its stubs, and confirms the shutdown.
 *
 * One fixture root per case, directly in the system temporary folder, holds
 * everything that its processes use. The teardown removes it only when every
 * launch of the case confirmed its shutdown and the ticket folder of the
 * stubs could be closed (`supervisedRun.ts`); otherwise it keeps the root and
 * reports why. No sweep of `goldenResources.ts` matches its name. The stubs
 * get a PATH with only their own folder, HOME is inside the root, and every
 * process works in a root folder without a `.env` file.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";

import { releaseKitLock, tryAcquireKitLock } from "../../src/engine-native/kitLock";
import { syncLockPath } from "../../src/engine-native/scratch";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import {
  REPO_DIR,
  makeStubDir,
  ompStubBody,
  registerBeforeTemporaryDirRemoval,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";
import {
  LAUNCHES_DIR,
  SIGNAL_REQUEST,
  CLI_PID,
  TICKETS_DIR,
  launchConfirmed,
  launches,
  supervisedStubFolders,
} from "../lib/supervisedRun";

const LIB = join(REPO_DIR, "cli", "test", "lib");
const SUPERVISOR = join(LIB, "signalSupervisor.ts");
const PRELOAD = join(LIB, "signalSelfPreload.ts");
const ENGINE_ENTRY = join(LIB, "signalEngineEntry.ts");

/** The environment key of the readiness marker of the waiting `omp` stub. */
const MARKER_FILE = "SYNC_SIGNAL_STUB_MARKER";

/** The hard maximum lifetime of the waiting stub, past the timeout of any case. */
const STUB_MAX_LIFETIME_MS = 90_000;

/** The environment key of the CLI pid record of the launch, which the waiting stub watches. */
const CLI_PID_FILE = "SYNC_SIGNAL_CLI_PID_FILE";

/**
 * The `omp` stub: `plugin list`, the first `omp` child of a sync pass, waits,
 * so the bridged plugin pass of the sync never settles. It reads the CLI pid
 * that the supervisor recorded and arms its watch first, then writes its pid
 * as the readiness marker. It exits when that CLI is gone or is no longer its
 * parent, also when the CLI ended before the stub ran, and fails after a hard
 * maximum lifetime: the plugin pass then warns that the inventory is
 * unavailable, and it can still run `omp plugin link`. It signals nothing; a
 * liveness check only reads. Every other command answers as the golden stub
 * does.
 */
const WAITING_OMP = `if (args[0] === "plugin" && args[1] === "list") {
  // The body goes inside the switch of the generated runner, which takes no other static import.
  const { readFileSync, writeFileSync } = await import("node:fs")
  setTimeout(() => process.exit(1), ${STUB_MAX_LIFETIME_MS})
  // The supervisor publishes the record by rename, possibly after the CLI started this stub.
  const startParent = process.ppid
  const recordedCli = () => {
    try {
      const text = readFileSync(process.env["${CLI_PID_FILE}"], "utf8").trim()
      return /^\\d+$/.test(text) && Number(text) > 0 ? Number(text) : undefined
    } catch {
      return undefined
    }
  }
  let cli = recordedCli()
  while (cli === undefined) {
    // A record that never comes must not keep a stub whose CLI has ended.
    if (process.ppid !== startParent) process.exit(0)
    await new Promise((settle) => setTimeout(settle, 20))
    cli = recordedCli()
  }
  const parentGone = () => {
    if (process.ppid !== cli) return true
    try {
      process.kill(cli, 0)
      return false
    } catch {
      return true
    }
  }
  if (parentGone()) process.exit(0)
  // A watch, not a test delay: the stub waits until its CLI ends.
  setInterval(() => {
    if (parentGone()) process.exit(0)
  }, 100)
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
/** How long the teardown waits for every shutdown confirmation, within its hook timeout. */
const TEARDOWN_BUDGET_MS = 10_000;
const TEARDOWN_HOOK_TIMEOUT_MS = TEARDOWN_BUDGET_MS + 5_000;
/** How long the signal path of a cancelled worker waits, within its own two-second bound. */
const SIGNAL_PATH_BUDGET_MS = 1_500;

/** The way a supervised CLI ended: its exit code or signal, or the error that ended its run. */
type Ending =
  | { readonly kind: "exit"; readonly code: number | null; readonly signal: string | null }
  | { readonly kind: "error"; readonly error: string };

/** One fixture root: the working folder, the home, the caches, the stubs, and the launches. */
interface Fixture {
  readonly root: string;
  readonly work: string;
  readonly home: string;
  readonly bunCache: string;
  readonly transpilerCache: string;
  /** The launches of this root whose supervisor has not closed. */
  readonly running: Set<Launch>;
  launchCount: number;
}

interface Launch {
  /** The record folder of this launch, with its empty request file. */
  readonly folder: string;
  readonly request: string;
  /** Settles once, from launch, with the end of the CLI or of its supervisor. */
  readonly ended: Promise<Ending>;
  /** End the control input; the supervisor then asks the CLI to end. */
  readonly stop: () => void;
}

/** Every root that is still tracked: not removed, and not reported as kept. */
const fixtures = new Set<Fixture>();
/** The roots of the current case. */
const caseFixtures = new Set<Fixture>();

/**
 * Stop the supervisors of `scope` and wait within `budgetMs` until each
 * launch confirmed its shutdown. Then close the ticket folder of the root
 * with a non-recursive `rmdir`, retried while a stub still holds a ticket;
 * once it succeeds, no stub can start its body in the root. A root goes only
 * then. Return one line for each root that does not get there: it stays on
 * disk, leaves the tracking, and no sweep removes it. A root that the other
 * teardown path has taken over meanwhile (it left the tracking) is done here,
 * with no line. It sends no signal.
 */
async function stopAndRemove(
  scope: ReadonlySet<Fixture>,
  budgetMs: number,
): Promise<Array<string>> {
  const deadline = performance.now() + budgetMs;
  const pending = [...scope].filter((fixture) => fixtures.has(fixture));
  for (const fixture of pending) for (const run of fixture.running) run.stop();
  const unconfirmed = (fixture: Fixture): Array<string> =>
    launches(fixture.root).filter((folder) => !launchConfirmed(folder));
  const closed = new Set<Fixture>();
  const settled = (): boolean =>
    pending.every((fixture) => closed.has(fixture) || !fixtures.has(fixture));
  for (;;) {
    for (const fixture of pending) {
      if (closed.has(fixture) || !fixtures.has(fixture) || unconfirmed(fixture).length > 0) {
        continue;
      }
      try {
        // It fails while a stub holds a ticket; after it, no ticket can be created.
        rmdirSync(join(fixture.root, TICKETS_DIR));
        closed.add(fixture);
      } catch (error) {
        // The other teardown path closed it already; otherwise a stub still holds a ticket.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") closed.add(fixture);
      }
    }
    if (settled() || performance.now() >= deadline) break;
    await sleep(20);
  }
  const problems: Array<string> = [];
  for (const fixture of pending) {
    // The other teardown path removed or reported it already.
    if (!fixtures.has(fixture)) continue;
    fixtures.delete(fixture);
    if (!closed.has(fixture)) {
      const open = unconfirmed(fixture);
      problems.push(
        ...(open.length > 0
          ? open.map((folder) => `launch ${folder} has no shutdown confirmation; its root stays`)
          : [`a stub of ${fixture.root} still holds a ticket; the root stays`]),
      );
      continue;
    }
    try {
      rmSync(fixture.root, { recursive: true, force: true });
    } catch (error) {
      problems.push(`fixture root ${fixture.root} cannot be removed: ${String(error)}`);
    }
  }
  return problems;
}

// A cancelled worker stops the supervisors of every tracked root before its sweep, within its bound.
registerBeforeTemporaryDirRemoval(async () => {
  const problems = await stopAndRemove(fixtures, SIGNAL_PATH_BUDGET_MS);
  if (problems.length > 0) process.stderr.write(`syncSignals teardown:\n${problems.join("\n")}\n`);
});
afterEach(async () => {
  const scope = new Set(caseFixtures);
  caseFixtures.clear();
  const problems = await stopAndRemove(scope, TEARDOWN_BUDGET_MS);
  if (problems.length > 0) throw new Error(`teardown:\n${problems.join("\n")}`);
}, TEARDOWN_HOOK_TIMEOUT_MS);

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "docks-kit-signal-fixture-"));
  const fixture: Fixture = {
    root,
    // The working folder of every process: it holds no `.env` file.
    work: join(root, "work"),
    home: join(root, "home"),
    bunCache: join(root, "bun-cache"),
    transpilerCache: join(root, "bun-transpiler"),
    running: new Set(),
    launchCount: 0,
  };
  const { tickets, records } = supervisedStubFolders(root);
  try {
    for (const folder of [
      fixture.work,
      fixture.home,
      fixture.bunCache,
      fixture.transpilerCache,
      tickets,
      records,
    ]) {
      mkdirSync(folder);
    }
  } catch (error) {
    // No process has started in it yet, so the partial root goes at once.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  fixtures.add(fixture);
  caseFixtures.add(fixture);
  return fixture;
}

/**
 * Start `command` under a new supervisor, in its own launch folder of
 * `fixture`, which it records before the CLI starts. The CLI gets a PATH with
 * only its stub folder, and the stubs take their tickets in the root.
 */
function launch(
  fixture: Fixture,
  command: ReadonlyArray<string>,
  stubOverrides: Record<string, string>,
  extraEnv: (folder: string) => Record<string, string>,
): Launch {
  fixture.launchCount += 1;
  const folder = join(fixture.root, LAUNCHES_DIR, String(fixture.launchCount));
  mkdirSync(folder, { recursive: true });
  const request = join(folder, SIGNAL_REQUEST);
  writeFileSync(request, "");
  const stubs = join(fixture.root, `stubs-${fixture.launchCount}`);
  mkdirSync(stubs);
  makeStubDir(stubOverrides, {
    nativeHost: true,
    dir: stubs,
    supervised: supervisedStubFolders(fixture.root),
  });
  const cliEnv: Record<string, string> = {
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    PATH: stubs,
    LC_ALL: "C",
    TERM: "dumb",
    BUN_INSTALL_CACHE_DIR: fixture.bunCache,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: fixture.transpilerCache,
    SIGNAL_REQUEST_FILE: request,
    ...extraEnv(folder),
  };
  const supervisor = spawn(BUN_RUNTIME, ["--no-env-file", SUPERVISOR], {
    cwd: fixture.work,
    env: {
      HOME: fixture.home,
      // The supervisor starts the CLI by its absolute path and runs no tool.
      PATH: stubs,
      SIGNAL_SUPERVISOR_ROOT: fixture.root,
      SIGNAL_SUPERVISOR_LAUNCH: folder,
      SIGNAL_SUPERVISOR_COMMAND: JSON.stringify(command),
      SIGNAL_SUPERVISOR_ENV: JSON.stringify(cliEnv),
    },
    stdio: ["pipe", "pipe", "ignore"],
    // Outside the process group of the worker, so a signal to that group leaves its shutdown to run.
    detached: true,
  });
  const ended = Promise.withResolvers<Ending>();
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
  const started: Launch = {
    folder,
    request,
    ended: ended.promise,
    stop: () => supervisor.stdin?.end(),
  };
  supervisor.once("close", (code, signal) => {
    fixture.running.delete(started);
    ended.resolve({
      kind: "error",
      error: `the supervisor closed (code ${String(code)}, signal ${String(signal)})`,
    });
  });
  fixture.running.add(started);
  return started;
}

/** Start `docks-kit sync` on `channel` in the home of `fixture`, with the self-signal preload. */
function launchSync(
  channel: "public" | "raw",
  fixture: Fixture,
  stubOverrides: Record<string, string>,
): Launch {
  // The entry may come relative from DOCKS_KIT_TEST_CLI_ENTRY; the CLI runs in the fixture folder.
  const entry = resolve(cliEntry());
  return launch(
    fixture,
    [BUN_RUNTIME, "--no-env-file", "--preload", PRELOAD, entry, "sync"],
    stubOverrides,
    (folder) => ({
      [MARKER_FILE]: join(folder, "ready"),
      [CLI_PID_FILE]: join(folder, CLI_PID),
      ...(channel === "raw" ? { DOCKS_KIT_ENGINE: "native-raw" } : {}),
    }),
  );
}

/** Ask the CLI of `run` for `signal`: the request file gets it whole, by rename. */
function requestSignal(run: Launch, signal: "SIGTERM" | "SIGINT"): void {
  const pending = `${run.request}.pending`;
  writeFileSync(pending, signal);
  renameSync(pending, run.request);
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
async function waitForMarker(run: Launch, marker: string, deadline: number): Promise<void> {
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
async function endingWithin(run: Launch, boundMs: number): Promise<Ending | "timed out"> {
  const { promise, resolve: timeOut } = Promise.withResolvers<"timed out">();
  // The bound only caps a CLI that waits; a prompt exit resolves first.
  const timer = setTimeout(() => timeOut("timed out"), Math.max(0, boundMs));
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
  "signals during a sync (skipped on Windows: process.kill force-terminates the process there instead of delivering the signal)",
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
          const fixture = makeFixture();
          const waiting = launchSync(channel, fixture, { omp: WAITING_OMP });
          await waitForMarker(waiting, join(waiting.folder, "ready"), deadline);
          // The sync holds its lock while the plugin pass waits for the stub.
          expect(syncLockFree(fixture.home)).toBe(false);

          // The CLI raises the signal on itself.
          requestSignal(waiting, signal);

          expect(
            described(
              await endingWithin(waiting, Math.min(EXIT_BOUND_MS, deadline - performance.now())),
            ),
          ).toBe(`exit code ${code}, signal null`);

          // The next sync of the same home, with its own launch and request file, runs to its end.
          const next = launchSync(channel, fixture, {});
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
          const fixture = makeFixture();
          // A held sync lock keeps the run at the interruptible poll sleep.
          const held = tryAcquireKitLock(syncLockPath(fixture.home), { privateDirectory: true });
          if (held === undefined) throw new Error(`expected a free lock in ${fixture.home}`);
          try {
            const run = launch(
              fixture,
              [BUN_RUNTIME, "--no-env-file", ENGINE_ENTRY, "sync"],
              {},
              (folder) => ({
                DOCKS_KIT_SYNC_LOCK_WAIT_MS: String(CASE_TIMEOUT_MS),
                SIGNAL_ENTRY_SLEEP_MARKER: join(folder, "ready"),
              }),
            );
            await waitForMarker(run, join(run.folder, "ready"), deadline);

            // The entry raises the signal on itself at its next poll sleep.
            requestSignal(run, signal);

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
