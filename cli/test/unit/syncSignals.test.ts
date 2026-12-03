/**
 * Signals during a sync (plans #294 and #297). A SIGINT or SIGTERM to the CLI
 * process interrupts the engine run: the process service stops a running
 * `omp` child with SIGTERM, kills its group after the grace period when a
 * process of it stays, and waits until the group is gone; only then do the
 * locks go. The exit code is the recorded one: 130 for both on the public
 * channel, and 143 for SIGTERM and 130 for SIGINT on the raw channel, also
 * when a finalizer fails after the signal. The next sync of the same home
 * runs to its end. A signal that comes inside a started mutation, such as a
 * deploy write and its chmod (plan #296), ends the process with the same code
 * once the mutation settled.
 *
 * No process of these cases signals another process. The test writes the
 * signal that it wants into the request file of a launch, or names the file
 * whose chmod raises it; the CLI raises it on itself through
 * `cli/test/lib/signalSelfPreload.ts`, and the listener-order entry
 * `cli/test/lib/signalEngineEntry.ts` raises it on itself at its poll sleep.
 * Each CLI runs under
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
 *
 * The fault cases of the fixture itself own their teardown: each uses a
 * short supervisor shutdown bound, waits until the supervisor, the CLI or its
 * stand-in, and the stubs have ended, and then removes its root.
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";

import { releaseKitLock, tryAcquireKitLock } from "../../src/engine-native/kitLock";
import { folderSyncLockPath, syncLockPath } from "../../src/engine-native/scratch";
import { payloadText } from "../../src/payload";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import {
  REPO_DIR,
  makeStubDir,
  ompStubBody,
  processIsAlive,
  registerBeforeTemporaryDirRemoval,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";
import {
  CLI_PID,
  LAUNCHES_DIR,
  PID_RECORD_ENV,
  PID_RECORD_FAILED_EXIT,
  SHUTDOWN_CONFIRMED,
  SIGNAL_REQUEST,
  STUB_EXITED_SUFFIX,
  STUB_STARTED_SUFFIX,
  SUPERVISOR_PID,
  TICKETS_DIR,
  launchConfirmed,
  launches,
  supervisedStubFolders,
} from "../lib/supervisedRun";

const LIB = join(REPO_DIR, "cli", "test", "lib");
const SUPERVISOR = join(LIB, "signalSupervisor.ts");
const PRELOAD = join(LIB, "signalSelfPreload.ts");
const ENGINE_ENTRY = join(LIB, "signalEngineEntry.ts");
const SUPERVISED_RUN = join(LIB, "supervisedRun.ts");

/** The environment key of the readiness marker of the waiting `omp` stub. */
const MARKER_FILE = "SYNC_SIGNAL_STUB_MARKER";
/** The environment key of the file where the waiting stub acknowledges the stop of its CLI. */
const STOPPED_FILE = "SYNC_SIGNAL_STUB_STOPPED";
/** The environment key of the test barrier: the stopped stub exits once this file exists. */
const BARRIER_FILE = "SYNC_SIGNAL_STUB_BARRIER";
/**
 * The environment key of the wrapper mode: when set, the waiting stub starts
 * a writer child that ignores `SIGTERM` and writes its pid into this file,
 * and the stub itself exits on the first `SIGTERM`.
 */
const WRITER_FILE = "SYNC_SIGNAL_STUB_WRITER";

/** The environment key that `signalSelfPreload.ts` reads: `<signal>:<path>` of the chmod that raises it. */
const SIGNAL_AT_CHMOD = "SIGNAL_AT_CHMOD";

/** The hard maximum lifetime of the waiting stub, past the timeout of any case. */
const STUB_MAX_LIFETIME_MS = 90_000;

/**
 * The `omp` stub: `plugin list`, the first `omp` child of a sync pass, waits,
 * so the bridged plugin pass of the sync never settles. It reads the pid
 * record of its CLI once: the CLI published it before its entry ran, so
 * before it could start this stub; without a valid record the stub fails at
 * once. It arms its watch first, then writes its pid as the readiness marker.
 * It exits when that CLI is gone or is no longer its parent, also when the
 * CLI ended before the stub ran, and fails after a hard maximum lifetime: the
 * plugin pass then warns that the inventory is unavailable, and it can still
 * run `omp plugin link`. On the `SIGTERM` with which the CLI stops its group,
 * it writes its pid as the acknowledgment and waits until the test opens the
 * barrier, then exits. In the wrapper mode it starts a writer child in its
 * group that ignores `SIGTERM`, and it exits on the first `SIGTERM` itself.
 * It signals nothing; a liveness check only reads. Every other command
 * answers as the golden stub does.
 */
const WAITING_OMP = `if (args[0] === "plugin" && args[1] === "list") {
  // The body goes inside the switch of the generated runner, which takes no other static import.
  const { existsSync, readFileSync, writeFileSync } = await import("node:fs")
  const { spawn } = await import("node:child_process")
  setTimeout(() => process.exit(1), ${STUB_MAX_LIFETIME_MS})
  const writerFile = process.env["${WRITER_FILE}"]
  if (writerFile !== undefined && writerFile !== "") {
    // The writer ignores SIGTERM, so only the SIGKILL of the group ends it, or its lifetime.
    spawn(process.execPath, ["-e", [
      "process.on('SIGTERM', () => {});",
      \`require('node:fs').writeFileSync(\${JSON.stringify(writerFile)}, String(process.pid));\`,
      "setTimeout(() => process.exit(1), ${STUB_MAX_LIFETIME_MS});",
    ].join(" ")], { stdio: "ignore" })
    process.on("SIGTERM", () => process.exit(0))
  } else {
    process.on("SIGTERM", () => {
      writeFileSync(process.env["${STOPPED_FILE}"], String(process.pid))
      // A watch, not a delay: the stub waits at the barrier that the test opens.
      setInterval(() => {
        if (!existsSync(process.env["${BARRIER_FILE}"])) return
        // The record that the stub saw the barrier before it ended.
        writeFileSync(\`\${process.env["${BARRIER_FILE}"]}.seen\`, String(process.pid))
        process.exit(0)
      }, 20)
    })
  }
  let cli
  try {
    const text = readFileSync(process.env["${PID_RECORD_ENV}"], "utf8").trim()
    if (/^\\d+$/.test(text) && Number(text) > 0) cli = Number(text)
  } catch (error) {
    process.stderr.write(\`waiting omp stub: \${String(error)}\\n\`)
  }
  if (cli === undefined) {
    process.stderr.write("waiting omp stub: no valid pid record of its CLI\\n")
    process.exit(1)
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

/**
 * A test preload of the CLI, after the self-signal preload: it never sends a
 * `SIGKILL` to a process group while that group runs, also after the barrier
 * opened, and records each held kill in `<barrier>.kill-held`. A kill to a
 * group that is gone goes on and gives `ESRCH`. The process service then goes
 * on to check the group, with no deadline, so a stopped stub always ends at
 * the barrier, also when the case takes longer than the grace period of the
 * stop. The live grace period stays as it is; a case that tests the
 * escalation does not use this preload.
 */
const HOLD_GROUP_KILL_PRELOAD = `import { createRequire } from "node:module"
const { writeFileSync } = createRequire(import.meta.url)("node:fs")
const barrier = process.env["${BARRIER_FILE}"]
const kill = process.kill.bind(process)
const groupRuns = (pid) => {
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH"
  }
}
process.kill = (pid, signal) => {
  if (typeof pid === "number" && pid < 0 && (signal === "SIGKILL" || signal === 9) && groupRuns(pid)) {
    writeFileSync(\`\${barrier}.kill-held\`, "")
    return true
  }
  return kill(pid, signal)
}
`;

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
/** The supervisor shutdown bound of a fault case of the fixture, which owns its teardown. */
const FAULT_SHUTDOWN_MS = 2_000;
/** How long a fault case waits for its own processes before it removes its root. */
const FAULT_TEARDOWN_BOUND_MS = 15_000;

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
  /**
   * Set by the teardown path whose non-recursive `rmdir` of the ticket folder
   * succeeded, and only then; both teardown paths read it.
   */
  closed: boolean;
}

interface Launch {
  /** The record folder of this launch, with its empty request file. */
  readonly folder: string;
  readonly request: string;
  /** Settles once, from launch, with the end of the CLI or of its supervisor. */
  readonly ended: Promise<Ending>;
  /** Settles only when the supervisor reports the exit of the CLI or its failed start. */
  readonly cliExited: Promise<Ending>;
  /** Settles when the supervisor process has closed, with its exit code or signal. */
  readonly supervisorClosed: Promise<{
    readonly code: number | null;
    readonly signal: string | null;
  }>;
  /** The `diagnostic` events of the supervisor, in order. */
  readonly diagnostics: Array<string>;
  /** The `shutdown` events: the time from shutdown start to exit decision on its clock. */
  readonly shutdowns: Array<{ readonly elapsedMs: number; readonly confirmed: boolean }>;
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
 * once it succeeds, no stub can start its body in the root, and the path that
 * closed it sets `closed` on the fixture. A root goes only then. A missing
 * ticket folder counts as closed only when `closed` is set; otherwise the root
 * stays as unconfirmed. Return one line for each root that does not get
 * there: it stays on disk, leaves the tracking, and no sweep removes it. A
 * root that the other teardown path has taken over meanwhile (it left the
 * tracking) is done here, with no line. It sends no signal.
 */
async function stopAndRemove(
  scope: ReadonlySet<Fixture>,
  budgetMs: number,
): Promise<Array<string>> {
  const deadline = performance.now() + budgetMs;
  const pending = [...scope].filter((fixture) => fixtures.has(fixture));
  for (const fixture of pending) {
    // The teardown owns each barrier: a case that failed before it opened its
    // barrier leaves a stopped stub waiting there, with the locks of its CLI held.
    for (const folder of launches(fixture.root)) {
      try {
        writeFileSync(join(folder, "barrier"), "");
      } catch {
        // The launch folder is gone; its stub has no barrier to wait at.
      }
    }
    for (const run of fixture.running) run.stop();
  }
  const unconfirmed = (fixture: Fixture): Array<string> =>
    launches(fixture.root).filter((folder) => !launchConfirmed(folder));
  /** Roots whose ticket folder is gone although no teardown closed it. */
  const lost = new Set<Fixture>();
  const settled = (): boolean =>
    pending.every((fixture) => fixture.closed || lost.has(fixture) || !fixtures.has(fixture));
  for (;;) {
    for (const fixture of pending) {
      if (
        fixture.closed ||
        lost.has(fixture) ||
        !fixtures.has(fixture) ||
        unconfirmed(fixture).length > 0
      ) {
        continue;
      }
      try {
        // It fails while a stub holds a ticket; after it, no ticket can be created.
        rmdirSync(join(fixture.root, TICKETS_DIR));
        fixture.closed = true;
      } catch (error) {
        // Any other error: a stub still holds a ticket, and the next round tries again.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") lost.add(fixture);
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
    if (!fixture.closed) {
      const open = unconfirmed(fixture);
      if (open.length > 0) {
        for (const folder of open) {
          problems.push(`launch ${folder} has no shutdown confirmation; its root stays`);
        }
      } else if (lost.has(fixture)) {
        problems.push(
          `the ticket folder of ${fixture.root} is gone, but no teardown closed it; the root stays unconfirmed`,
        );
      } else {
        problems.push(`a stub of ${fixture.root} still holds a ticket; the root stays`);
      }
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

/**
 * A new fixture root. `tracking` `case` gives it to the teardown of the case
 * and of a cancelled worker; `teardown` only to `stopAndRemove`, which the
 * case calls itself; `none` leaves its whole teardown to the case.
 */
function makeFixture(tracking: "case" | "teardown" | "none" = "case"): Fixture {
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
    closed: false,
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
  if (tracking !== "none") fixtures.add(fixture);
  if (tracking === "case") caseFixtures.add(fixture);
  return fixture;
}

/** The options of one supervised launch. */
interface LaunchOptions {
  /** Extra environment of the CLI, such as the chmod that raises a signal. */
  readonly cliEnv?: Record<string, string>;
  /** Extra environment of the supervisor, such as its shutdown bound. */
  readonly supervisorEnv?: Record<string, string>;
  /** Runs on the new launch folder before the supervisor starts. */
  readonly prepare?: (folder: string) => void;
  /** Test preloads of `launchSync` after the self-signal preload, such as `HOLD_GROUP_KILL_PRELOAD`. */
  readonly preloads?: ReadonlyArray<string>;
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
  options: LaunchOptions = {},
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
  options.prepare?.(folder);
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
    ...options.cliEnv,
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
      ...options.supervisorEnv,
    },
    stdio: ["pipe", "pipe", "ignore"],
    // Outside the process group of the worker, so a signal to that group leaves its shutdown to run.
    detached: true,
  });
  const ended = Promise.withResolvers<Ending>();
  const cliExited = Promise.withResolvers<Ending>();
  const supervisorClosed = Promise.withResolvers<{
    readonly code: number | null;
    readonly signal: string | null;
  }>();
  const diagnostics: Array<string> = [];
  const shutdowns: Array<{ readonly elapsedMs: number; readonly confirmed: boolean }> = [];
  let buffered = "";
  supervisor.stdout?.setEncoding("utf8");
  supervisor.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const event = JSON.parse(buffered.slice(0, newline)) as {
        exit?: { code: number | null; signal: string | null };
        error?: string;
        diagnostic?: string;
        shutdown?: { elapsedMs: number; confirmed: boolean };
      };
      buffered = buffered.slice(newline + 1);
      if (event.exit !== undefined) {
        ended.resolve({ kind: "exit", ...event.exit });
        cliExited.resolve({ kind: "exit", ...event.exit });
      }
      if (event.error !== undefined) {
        ended.resolve({ kind: "error", error: event.error });
        cliExited.resolve({ kind: "error", error: event.error });
      }
      if (event.diagnostic !== undefined) diagnostics.push(event.diagnostic);
      if (event.shutdown !== undefined) shutdowns.push(event.shutdown);
    }
  });
  supervisor.once("error", (error) => {
    ended.resolve({ kind: "error", error: `the supervisor did not start: ${error.message}` });
  });
  const started: Launch = {
    folder,
    request,
    ended: ended.promise,
    cliExited: cliExited.promise,
    supervisorClosed: supervisorClosed.promise,
    diagnostics,
    shutdowns,
    stop: () => supervisor.stdin?.end(),
  };
  supervisor.once("close", (code, signal) => {
    fixture.running.delete(started);
    ended.resolve({
      kind: "error",
      error: `the supervisor closed (code ${String(code)}, signal ${String(signal)})`,
    });
    supervisorClosed.resolve({ code, signal });
  });
  fixture.running.add(started);
  return started;
}

/** Start `docks-kit sync` on `channel` in the home of `fixture`, with the self-signal preload. */
function launchSync(
  channel: "public" | "raw",
  fixture: Fixture,
  stubOverrides: Record<string, string>,
  options: LaunchOptions = {},
): Launch {
  // The entry may come relative from DOCKS_KIT_TEST_CLI_ENTRY; the CLI runs in the fixture folder.
  const entry = resolve(cliEntry());
  return launch(
    fixture,
    [
      BUN_RUNTIME,
      "--no-env-file",
      "--preload",
      PRELOAD,
      ...(options.preloads ?? []).flatMap((preload) => ["--preload", preload]),
      entry,
      "sync",
    ],
    stubOverrides,
    (folder) => ({
      [MARKER_FILE]: join(folder, "ready"),
      [STOPPED_FILE]: join(folder, "stopped"),
      [BARRIER_FILE]: join(folder, "barrier"),
      ...(channel === "raw" ? { DOCKS_KIT_ENGINE: "native-raw" } : {}),
    }),
    options,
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

/** The supervisor environment of a fault case: its short shutdown bound. */
function faultSupervisor(shutdownMs = FAULT_SHUTDOWN_MS): LaunchOptions["supervisorEnv"] {
  return { SIGNAL_SUPERVISOR_SHUTDOWN_MS: String(shutdownMs) };
}

/** Wait until `path` exists; fail at `deadline` (`performance.now()` time). */
async function fileAppears(path: string, deadline: number): Promise<void> {
  while (!existsSync(path)) {
    if (performance.now() > deadline) throw new Error(`${path} did not appear`);
    await sleep(20);
  }
}

/**
 * Wait until the process that the pid record `record` names has exited, by
 * operating-system evidence: `kill(pid, 0)` gives `ESRCH`. A zombie or a
 * reused pid reads as alive, so the root then stays. Reading a pid sends no
 * signal. Fail at `deadline` (`performance.now()` time).
 */
async function processEnds(record: string, deadline: number): Promise<void> {
  await fileAppears(record, deadline);
  while (!markerReady(record)) {
    if (performance.now() > deadline) throw new Error(`${record} got no valid pid`);
    await sleep(20);
  }
  const pid = Number(readFileSync(record, "utf8"));
  while (processIsAlive(pid)) {
    if (performance.now() > deadline) {
      throw new Error(`the recorded process ${pid} did not end; the root stays`);
    }
    await sleep(20);
  }
}

/**
 * True when no stub of `root` can still run: each ticket that stays names a
 * process that has exited, and, while the record folder is a folder, each
 * recorded start has its exit record. A ticket that cannot be read counts as
 * ended only when its exit record proves the release. Reading a pid sends no
 * signal.
 */
function stubsGone(root: string): boolean {
  const { tickets, records } = supervisedStubFolders(root);
  const recordFolder = existsSync(records) && statSync(records).isDirectory();
  for (const name of existsSync(tickets) ? readdirSync(tickets) : []) {
    let text: string;
    try {
      text = readFileSync(join(tickets, name), "utf8");
    } catch {
      // The stub renamed its ticket to its exit record meanwhile, or the read failed.
      if (recordFolder && existsSync(join(records, `${name}${STUB_EXITED_SUFFIX}`))) continue;
      return false;
    }
    const pid = Number.parseInt(text, 10);
    // A ticket without its pid yet belongs to a stub that is starting.
    if (!(pid > 0) || processIsAlive(pid)) return false;
  }
  if (!recordFolder) return true;
  const names = new Set(readdirSync(records));
  return [...names]
    .filter((name) => name.endsWith(STUB_STARTED_SUFFIX))
    .every((name) =>
      names.has(`${name.slice(0, -STUB_STARTED_SUFFIX.length)}${STUB_EXITED_SUFFIX}`),
    );
}

/**
 * The teardown of a fault case that owns its root. `ended` holds the evidence
 * that each process of the case exited on its own: the supervisor close, and
 * the exit report of the CLI or the exit of its recorded stand-in
 * (`processEnds`), never the supervisor close in their place. Then every stub
 * must be gone (`stubsGone`). Only then does the root go; otherwise it stays
 * and the case fails.
 */
async function removeOwnedRoot(
  fixture: Fixture,
  ended: ReadonlyArray<Promise<unknown>>,
): Promise<void> {
  const deadline = performance.now() + FAULT_TEARDOWN_BOUND_MS;
  const { promise, resolve: timeOut } = Promise.withResolvers<"timed out">();
  const timer = setTimeout(() => timeOut("timed out"), FAULT_TEARDOWN_BOUND_MS);
  try {
    if ((await Promise.race([Promise.all(ended), promise])) === "timed out") {
      throw new Error(`a process of ${fixture.root} did not end; the root stays`);
    }
  } finally {
    clearTimeout(timer);
  }
  while (!stubsGone(fixture.root)) {
    if (performance.now() > deadline) {
      throw new Error(`a stub of ${fixture.root} may still run; the root stays`);
    }
    await sleep(20);
  }
  fixtures.delete(fixture);
  rmSync(fixture.root, { recursive: true, force: true });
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

          // The CLI raises the signal on itself and stops its omp child with SIGTERM.
          requestSignal(waiting, signal);
          const stopped = join(waiting.folder, "stopped");
          await waitForMarker(waiting, stopped, deadline);
          // The CLI waits for its child, with its lock held.
          expect(syncLockFree(fixture.home)).toBe(false);
          writeFileSync(join(waiting.folder, "barrier"), "");

          expect(
            described(
              await endingWithin(waiting, Math.min(EXIT_BOUND_MS, deadline - performance.now())),
            ),
          ).toBe(`exit code ${code}, signal null`);
          expect(processIsAlive(Number(readFileSync(stopped, "utf8")))).toBe(false);

          // The next sync of the same home, with its own launch and request file, runs to its end.
          const next = launchSync(channel, fixture, {});
          expect(described(await endingWithin(next, deadline - performance.now()))).toBe(
            "exit code 0, signal null",
          );
        },
        CASE_TIMEOUT_MS,
      );
    }

    /**
     * The three locks of a writing sync whose agent folder and data root are
     * different folders: the sync lock of the home, the folder lock of the
     * agent folder, and the folder lock of the XDG data root. Each probe
     * takes the lock as a competing sync would, and gives it back at once.
     */
    const syncLocks = (fixture: Fixture, dataRoot: string) => ({
      home: syncLockPath(fixture.home),
      agent: folderSyncLockPath(join(fixture.home, ".omp", "agent")),
      data: folderSyncLockPath(dataRoot),
    });
    const lockFree = (path: string): boolean => {
      const lock = tryAcquireKitLock(path, { privateDirectory: false });
      if (lock === undefined) return false;
      releaseKitLock(lock);
      return true;
    };
    /**
     * The preload of a competing sync, after the self-signal preload: it
     * copies every stdout and stderr write of the CLI into the file that
     * `COMPETITOR_OUTPUT` names (the supervisor gives the CLI no pipes),
     * records that the process is ready, then holds the entry until the go
     * file exists, so the competitor starts its sync at once when the case
     * opens it. It signals nothing.
     */
    const COMPETITOR_PRELOAD = `import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
const output = process.env["COMPETITOR_OUTPUT"]
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream)
  stream.write = (chunk, ...rest) => {
    appendFileSync(output, typeof chunk === "string" ? chunk : Buffer.from(chunk))
    return write(chunk, ...rest)
  }
}
writeFileSync(process.env["COMPETITOR_READY"], String(process.pid))
while (!existsSync(process.env["COMPETITOR_GO"])) await sleep(20)
`;

    /** A competing sync: its supervised launch, its readiness marker, and its output file. */
    interface Competitor {
      readonly run: Launch;
      readonly ready: string;
      readonly output: string;
    }

    /**
     * Start a competing `docks-kit sync` under the fixture supervisor, with
     * one lock try (`DOCKS_KIT_SYNC_LOCK_WAIT_MS=0`), the supervised golden
     * stubs of its launch, and `env` over the home of the fixture. It waits in
     * its preload until the file `go` exists. The teardown of the case stops
     * it and waits for it and its stubs, as for every launch.
     */
    const startCompetitor = (
      fixture: Fixture,
      env: Record<string, string>,
      go: string,
    ): Competitor => {
      const preload = join(fixture.root, "competitor-preload.mjs");
      writeFileSync(preload, COMPETITOR_PRELOAD);
      if (env["HOME"] !== undefined) mkdirSync(env["HOME"], { recursive: true });
      let ready = "";
      let output = "";
      const run = launch(
        fixture,
        [
          BUN_RUNTIME,
          "--no-env-file",
          "--preload",
          PRELOAD,
          "--preload",
          preload,
          resolve(cliEntry()),
          "sync",
        ],
        {},
        (folder) => {
          ready = join(folder, "competitor-ready");
          output = join(folder, "competitor-output");
          return { COMPETITOR_READY: ready, COMPETITOR_OUTPUT: output, COMPETITOR_GO: go };
        },
        { cliEnv: { DOCKS_KIT_SYNC_LOCK_WAIT_MS: "0", ...env } },
      );
      return { run, ready, output };
    };

    /** The exit code and the output of each of `competitors`; fail when one runs past `deadline`. */
    const competitorEndings = async (
      competitors: ReadonlyArray<Competitor>,
      deadline: number,
    ): Promise<Array<{ readonly code: number | null; readonly output: string }>> =>
      Promise.all(
        competitors.map(async (competitor) => {
          const ending = await endingWithin(competitor.run, deadline - performance.now());
          if (ending === "timed out" || ending.kind !== "exit") {
            throw new Error(`a competing sync did not end: ${described(ending)}`);
          }
          const output = existsSync(competitor.output)
            ? readFileSync(competitor.output, "utf8")
            : "";
          return { code: ending.code, output };
        }),
      );

    /** Wait until each competitor is ready in its preload; fail at `deadline`. */
    const competitorsReady = async (competitors: ReadonlyArray<Competitor>, deadline: number) => {
      for (const competitor of competitors) await fileAppears(competitor.ready, deadline);
    };

    /** The held line of a sync that finds the lock `path` held. */
    const heldAt = (path: string) =>
      `another docks-kit sync holds ${path}; run sync again after it ends`;

    /** A data root at `$XDG_DATA_HOME/omp` that exists before the sync, apart from the agent folder. */
    const xdgDataRoot = (fixture: Fixture) => {
      const xdg = join(fixture.root, "xdg");
      mkdirSync(join(xdg, "omp"), { recursive: true });
      return { env: { XDG_DATA_HOME: xdg }, dataRoot: join(xdg, "omp") };
    };

    for (const [channel, code] of [
      ["public", 130],
      ["raw", 143],
    ] as const) {
      it(
        `keeps every lock of the ${channel} sync until its stopped omp child ends, then exits ${code}`,
        async () => {
          const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
          const fixture = makeFixture();
          const { env, dataRoot } = xdgDataRoot(fixture);
          const locks = syncLocks(fixture, dataRoot);
          // The kill after the grace period waits for the barrier, so the stopped child ends
          // there. The wrapper case below keeps the escalation of the production stop.
          const holdKill = join(fixture.root, "hold-group-kill.mjs");
          writeFileSync(holdKill, HOLD_GROUP_KILL_PRELOAD);
          const waiting = launchSync(
            channel,
            fixture,
            { omp: WAITING_OMP },
            { cliEnv: env, preloads: [holdKill] },
          );
          await waitForMarker(waiting, join(waiting.folder, "ready"), deadline);

          const agentFolder = join(fixture.home, ".omp", "agent");
          const names = ["home", "agent", "data"] as const;
          const otherHome = (name: string) => {
            const home = join(fixture.root, `competitor-${name}`);
            return { HOME: home, USERPROFILE: home };
          };
          const competitorEnv = {
            home: env,
            agent: { ...otherHome("agent"), PI_CODING_AGENT_DIR: agentFolder },
            data: { ...otherHome("data"), ...env },
          };
          const held = {
            home: heldAt(locks.home),
            agent: heldAt(folderSyncLockPath(realpathSync.native(agentFolder))),
            data: heldAt(folderSyncLockPath(realpathSync.native(dataRoot))),
          };

          // The competitors start before the shutdown and wait in their preload.
          const firstGo = join(fixture.root, "competitors-go-1");
          const first = names.map((name) => startCompetitor(fixture, competitorEnv[name], firstGo));
          await competitorsReady(first, deadline);

          requestSignal(waiting, "SIGTERM");
          // The CLI stops its child with a catchable signal; the child acknowledges it.
          const stopped = join(waiting.folder, "stopped");
          await waitForMarker(waiting, stopped, deadline);

          // While the child shuts down, each competitor finds its own lock held: a
          // same-home sync the home lock, a sync of another home that shares the
          // agent folder the agent-folder lock, and a sync of another home that
          // shares the data root the data-root lock.
          writeFileSync(firstGo, "");
          const refusals = await competitorEndings(first, deadline);
          names.forEach((name, index) => {
            const refused = refusals[index]!;
            expect(refused.code, refused.output).toBe(1);
            expect(refused.output).toContain(held[name]);
            for (const other of names) {
              if (other !== name) expect(refused.output).not.toContain(held[other]);
            }
          });

          const barrier = join(waiting.folder, "barrier");
          writeFileSync(barrier, "");
          expect(
            described(
              await endingWithin(waiting, Math.min(EXIT_BOUND_MS, deadline - performance.now())),
            ),
          ).toBe(`exit code ${code}, signal null`);
          // The child ended at the barrier, which it saw before it exited.
          expect(existsSync(`${barrier}.seen`)).toBe(true);
          expect(processIsAlive(Number(readFileSync(stopped, "utf8")))).toBe(false);

          // After the shutdown, each competitor in turn takes its lock and runs to its end;
          // they share folders, so they run one after the other.
          const laterGo = join(fixture.root, "competitors-go-2");
          writeFileSync(laterGo, "");
          for (const name of names) {
            const [ending] = await competitorEndings(
              [startCompetitor(fixture, competitorEnv[name], laterGo)],
              deadline,
            );
            expect(ending?.code, ending?.output).toBe(0);
          }
        },
        CASE_TIMEOUT_MS,
      );

      it(
        `keeps every lock of the ${channel} sync until the group of a wrapper child is gone, then exits ${code}`,
        async () => {
          const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
          const fixture = makeFixture();
          const { env, dataRoot } = xdgDataRoot(fixture);
          const locks = syncLocks(fixture, dataRoot);
          const writerFile = join(fixture.root, "writer");
          const waiting = launchSync(
            channel,
            fixture,
            { omp: WAITING_OMP },
            { cliEnv: { ...env, [WRITER_FILE]: writerFile } },
          );
          await waitForMarker(waiting, join(waiting.folder, "ready"), deadline);
          await waitForMarker(waiting, writerFile, deadline);
          const writer = Number(readFileSync(writerFile, "utf8"));

          // The wrapper exits on the SIGTERM; its writer ignores it until the SIGKILL of the group.
          requestSignal(waiting, "SIGTERM");
          let ending: Ending | undefined;
          void waiting.ended.then((value) => {
            ending = value;
          });
          // No lock is free while a process of the group runs; the test helps nothing end.
          while (processIsAlive(writer)) {
            expect(ending).toBeUndefined();
            expect(lockFree(locks.home)).toBe(false);
            expect(lockFree(locks.agent)).toBe(false);
            expect(lockFree(locks.data)).toBe(false);
            if (performance.now() > deadline) throw new Error("the writer of the group still runs");
            await sleep(50);
          }

          expect(
            described(
              await endingWithin(waiting, Math.min(EXIT_BOUND_MS, deadline - performance.now())),
            ),
          ).toBe(`exit code ${code}, signal null`);
          expect([lockFree(locks.home), lockFree(locks.agent), lockFree(locks.data)]).toEqual([
            true,
            true,
            true,
          ]);
        },
        CASE_TIMEOUT_MS,
      );
    }

    for (const [channel, signal, code] of [
      ["public", "SIGTERM", 130],
      ["public", "SIGINT", 130],
      ["raw", "SIGTERM", 143],
      ["raw", "SIGINT", 130],
    ] as const) {
      it(
        `exits ${code} on a ${signal} between a deploy write and its chmod of the ${channel} sync, after the chmod`,
        async () => {
          const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
          const fixture = makeFixture();
          const agents = join(fixture.home, ".omp", "agent", "AGENTS.md");
          mkdirSync(dirname(agents), { recursive: true });
          // Other bytes and a wider mode: the sync rewrites the file, then sets 0600.
          writeFileSync(agents, "user text\n");
          chmodSync(agents, 0o644);

          // The chmod of the rewritten AGENTS.md raises the signal on the CLI, before it runs.
          const run = launchSync(
            channel,
            fixture,
            {},
            { cliEnv: { [SIGNAL_AT_CHMOD]: `${signal}:${agents}` } },
          );

          expect(described(await endingWithin(run, deadline - performance.now()))).toBe(
            `exit code ${code}, signal null`,
          );
          expect(readFileSync(agents, "utf8")).toBe(payloadText("SoT/.omp/AGENTS.md"));
          expect(statSync(agents).mode & 0o777).toBe(0o600);
          // The signal ended the run once the write settled, before the next file.
          expect(existsSync(join(dirname(agents), "mcp.json"))).toBe(false);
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

            // The default teardown would end the run through the failing finalizer with exit 1.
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

    it(
      "exits 130 on a SIGTERM that comes before the engine starts, also when the logger finalizer fails",
      async () => {
        const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
        const fixture = makeFixture();
        const run = launch(
          fixture,
          [BUN_RUNTIME, "--no-env-file", ENGINE_ENTRY, "sync"],
          {},
          (folder) => ({
            SIGNAL_ENTRY_BEFORE_ENGINE: "1",
            SIGNAL_ENTRY_SLEEP_MARKER: join(folder, "ready"),
          }),
        );
        await waitForMarker(run, join(run.folder, "ready"), deadline);

        // The signal comes in the sleep before the engine, as in the update nudge of sync.
        requestSignal(run, "SIGTERM");

        // A record inside the engine only would miss it, and the failing finalizer would give 1.
        expect(
          described(await endingWithin(run, Math.min(EXIT_BOUND_MS, deadline - performance.now()))),
        ).toBe("exit code 130, signal null");
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "keeps the ticket and the root when a stub cannot publish its exit record",
      async () => {
        const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
        const fixture = makeFixture("teardown");
        const { tickets, records } = supervisedStubFolders(fixture.root);
        // A file in place of the record folder: the start record and the exit-record rename fail.
        rmdirSync(records);
        writeFileSync(records, "");
        const run = launchSync("public", fixture, {}, { supervisorEnv: faultSupervisor() });
        try {
          const ending = await endingWithin(run, deadline - performance.now());
          expect(ending !== "timed out" && ending.kind).toBe("exit");
          const held = readdirSync(tickets);
          expect(held.length).toBeGreaterThan(0);

          // The teardown of every other case keeps the root of an unreleased ticket.
          expect(await stopAndRemove(new Set([fixture]), FAULT_SHUTDOWN_MS + 2_000)).toEqual([
            `launch ${run.folder} has no shutdown confirmation; its root stays`,
          ]);
          expect(readdirSync(tickets)).toEqual(held);
          expect(existsSync(join(run.folder, SHUTDOWN_CONFIRMED))).toBe(false);
          expect(await run.supervisorClosed).toEqual({ code: 1, signal: null });
        } finally {
          run.stop();
          // The exit report of the CLI, and the pids of the tickets that stay.
          await removeOwnedRoot(fixture, [run.cliExited, run.supervisorClosed]);
        }
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "ends a CLI whose pid record cannot be written before its entry runs, and the supervisor exits 1 without a confirmation",
      async () => {
        const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
        const shutdownMs = 20_000;
        const fixture = makeFixture("none");
        const entered = join(fixture.root, "entry-ran");
        const entry = join(fixture.root, "bounded-entry.mjs");
        // The entry ends at once; it only shows whether it ran.
        writeFileSync(
          entry,
          `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(entered)}, "")\n`,
        );
        const launchedAt = performance.now();
        const run = launch(
          fixture,
          [BUN_RUNTIME, "--no-env-file", "--preload", PRELOAD, entry],
          {},
          () => ({}),
          {
            supervisorEnv: faultSupervisor(shutdownMs),
            // A folder in place of the pending record: the write of the pid record fails.
            prepare: (folder) => mkdirSync(join(folder, `${CLI_PID}.pending`)),
          },
        );
        try {
          expect(described(await endingWithin(run, deadline - performance.now()))).toBe(
            `exit code ${PID_RECORD_FAILED_EXIT}, signal null`,
          );
          // The supervisor ends on its own: no stop request, and no wait for the bound.
          expect(await run.supervisorClosed).toEqual({ code: 1, signal: null });
          // Its shutdown starts after the launch, so this bounds its exit after the report wait.
          expect(performance.now() - launchedAt, "supervisor exit bound").toBeLessThan(shutdownMs);
          expect(run.shutdowns).toHaveLength(1);
          expect(run.shutdowns[0]!.confirmed).toBe(false);
          expect(run.diagnostics).toEqual([
            `the CLI ended without its pid record ${join(run.folder, CLI_PID)}`,
          ]);
          expect(existsSync(entered)).toBe(false);
          expect(existsSync(join(run.folder, SHUTDOWN_CONFIRMED))).toBe(false);
        } finally {
          run.stop();
          // The entry starts no stub; the exit report of the CLI and the supervisor close remain.
          await removeOwnedRoot(fixture, [run.cliExited, run.supervisorClosed]);
        }
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "reports a stop request that cannot be written and keeps the bounded shutdown wait of a CLI that still runs",
      async () => {
        const deadline = performance.now() + CASE_TIMEOUT_MS - CASE_REPORT_MARGIN_MS;
        const fixture = makeFixture("none");
        const standIn = join(fixture.root, "stand-in-cli.ts");
        const standInEnded = join(fixture.root, "stand-in-ended");
        // Past the shutdown bound and within the case timeout: the stand-in ends on its own.
        const lifetimeMs = FAULT_SHUTDOWN_MS + 8_000;
        writeFileSync(
          standIn,
          `import { writeFileSync } from "node:fs"
import { publishPidRecordOrExit } from ${JSON.stringify(SUPERVISED_RUN)}
publishPidRecordOrExit("stand-in CLI")
// The end marker comes before the exit; the hold keeps the process alive after it.
process.on("exit", () => {
  writeFileSync(${JSON.stringify(standInEnded)}, "")
  Bun.sleepSync(1_000)
})
// A hard lifetime, not a test delay: no stop request and no teardown ends this process.
setTimeout(() => process.exit(0), ${lifetimeMs})
`,
        );
        const run = launch(fixture, [BUN_RUNTIME, "--no-env-file", standIn], {}, () => ({}), {
          supervisorEnv: faultSupervisor(),
          // A folder in place of the pending request: the stop request cannot be written.
          prepare: (folder) => mkdirSync(join(folder, `${SIGNAL_REQUEST}.pending`)),
        });
        let supervisorClosed = false;
        void run.supervisorClosed.then(() => {
          supervisorClosed = true;
        });
        let standInPid = 0;
        try {
          await waitForMarker(run, join(run.folder, CLI_PID), deadline);
          standInPid = Number(readFileSync(join(run.folder, CLI_PID), "utf8"));
          const stoppedAt = performance.now();
          run.stop();
          while (run.diagnostics.length === 0) {
            if (supervisorClosed || performance.now() > deadline) {
              throw new Error("the supervisor reported no failed stop request");
            }
            await sleep(20);
          }
          const prefix = `cannot write the stop request ${run.request}: `;
          expect(run.diagnostics).toHaveLength(1);
          expect(run.diagnostics[0]!.slice(0, prefix.length)).toBe(prefix);
          // The CLI still runs, and the supervisor still waits for it.
          expect(existsSync(standInEnded)).toBe(false);
          expect(supervisorClosed).toBe(false);

          expect(await run.supervisorClosed).toEqual({ code: 1, signal: null });
          expect(performance.now() - stoppedAt).toBeGreaterThanOrEqual(FAULT_SHUTDOWN_MS);
          expect(run.shutdowns).toHaveLength(1);
          expect(run.shutdowns[0]!.confirmed).toBe(false);
          expect(run.shutdowns[0]!.elapsedMs).toBeGreaterThanOrEqual(FAULT_SHUTDOWN_MS);
          // The stand-in was alive through the whole bound.
          expect(existsSync(standInEnded)).toBe(false);
          expect(existsSync(join(run.folder, SHUTDOWN_CONFIRMED))).toBe(false);
        } finally {
          run.stop();
          await removeOwnedRoot(fixture, [
            run.supervisorClosed,
            processEnds(join(run.folder, CLI_PID), performance.now() + FAULT_TEARDOWN_BOUND_MS),
          ]);
          // The root goes only after the recorded stand-in has exited.
          if (standInPid > 0) expect(processIsAlive(standInPid), "stand-in exit").toBe(false);
        }
      },
      CASE_TIMEOUT_MS,
    );

    it("keeps a root whose ticket folder is gone although no teardown closed it", async () => {
      const fixture = makeFixture("teardown");
      try {
        // A confirmed launch with no process left: only the ticket folder decides.
        const folder = join(fixture.root, LAUNCHES_DIR, "1");
        mkdirSync(folder, { recursive: true });
        for (const record of [SUPERVISOR_PID, CLI_PID, SHUTDOWN_CONFIRMED]) {
          writeFileSync(join(folder, record), "");
        }
        renameSync(join(fixture.root, TICKETS_DIR), join(fixture.root, "moved-tickets"));

        expect(await stopAndRemove(new Set([fixture]), 1_000)).toEqual([
          `the ticket folder of ${fixture.root} is gone, but no teardown closed it; the root stays unconfirmed`,
        ]);
        expect(existsSync(fixture.root)).toBe(true);
      } finally {
        // No process ever ran in this root.
        fixtures.delete(fixture);
        rmSync(fixture.root, { recursive: true, force: true });
      }
    });

    it("counts an unreadable ticket as a running stub unless its exit record exists", () => {
      const fixture = makeFixture("none");
      try {
        const { tickets, records } = supervisedStubFolders(fixture.root);
        // A folder in place of the ticket: its read fails, as for a ticket that cannot be read.
        mkdirSync(join(tickets, "t1"));
        expect(stubsGone(fixture.root)).toBe(false);
        writeFileSync(join(records, `t1${STUB_EXITED_SUFFIX}`), "");
        expect(stubsGone(fixture.root)).toBe(true);
      } finally {
        // No process ever ran in this root.
        rmSync(fixture.root, { recursive: true, force: true });
      }
    });
  },
);
