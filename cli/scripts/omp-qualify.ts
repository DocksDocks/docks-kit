/**
 * Qualify an omp release binary against the kit without credentials, before a plan raises the verified pin.
 *
 *   bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z> [--checks <list>] [--no-talk]
 *     [--report <file>]
 *
 * Run it only on a binary whose checksum already matched (the Pin bump procedure of `.agents/skills/verify/SKILL.md`):
 * the gate runs the binary. `--omp` is a filesystem path, resolved once; the gate never searches PATH for omp.
 *
 * Check `version` runs first and needs the trimmed `<binary> --version` output to equal `omp/<x.y.z>`; when it fails,
 * no other check runs. `--checks` selects a comma-separated subset of `config`, `rules`, `discovery`, `catalog`,
 * `approval`, and `smoke`, each at most once. Each check runs omp in a disposable home in a scratch folder that the
 * checkout launcher `./docks-kit` creates and removes when the check ends, also after a setup error, with the
 * environment of verify flow V6, and decodes each output once into `pass`, `mismatch`, `unavailable`, or `invalid`
 * (missing, malformed, or unexpected output). The gate resolves the temporary root (`TMPDIR`) once, from the folder
 * where it starts, and gives that absolute path to the V6 driver and to each launcher run; omp in a disposable home
 * gets the `tmp` folder of that home as TMPDIR. Each program runs in its own
 * process group, with the run marker of this run in its environment (`processSweep.ts`). The gate never signals a
 * process group or a listed process: at its deadline, or on SIGINT or SIGTERM, it signals only the program's own
 * process, through its child handle, after a check that the process is still its child with the start time it had
 * at spawn (SIGTERM, a grace time, then SIGKILL; `stopLeader`). Then it waits up to the grace time (30 s for a smoke
 * mode, 5 s for the others) for the group to be empty; a process left makes the result invalid and keeps the folders
 * of the home. The gate removes a folder of a home only after an empty group for each program that used it and a
 * sweep that finds no process with the marker of the home or a HOME in the folder (`sweepRun`, which sends no
 * signal). For each smoke mode the gate makes the scratch folder and the private registry folder before the driver
 * starts; a started driver owns both and removes them itself, and the gate reports each one still present after the
 * driver exit. On SIGINT or SIGTERM, no new program starts, the gate does the same for each folder of the run, and it
 * exits with 130 or 143.
 *
 * The command prints one summary line per check (`PASS`, `MISMATCH`, `UNAVAILABLE`, or `INVALID`, the check name,
 * and its counts) and `launcher ./docks-kit <version>`. Printed text shows the checkout, scratch, and home paths as
 * `<checkout>`, `<scratch>`, and `<home>`; the `--report` file (mode 0600) keeps the full paths, each detail, and the
 * `effective` map of setting id to value. Exit 0 when every check passes, 1 on a mismatch or an invalid result,
 * 2 on a usage error, on Windows, or without PATH, and 3 when every other check passes and one or more are
 * unavailable.
 */
if (process.platform === "win32") {
  console.log("omp-qualify.ts runs on Linux and macOS only");
  process.exit(2);
}
// The checkout launcher installs Bun when it cannot find one on PATH, so the gate does not start without PATH.
if (!process.env["PATH"]) {
  console.log("omp-qualify.ts needs PATH: run it from a shell that sets PATH");
  process.exit(2);
}

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parse } from "yaml";

import { engineHome } from "../src/engine-native/home.ts";
import { isObject, type Json, parseJson } from "../src/engine-native/jq.ts";
import { scratchRoot } from "../src/engine-native/scratch.ts";
import type { JsonObject } from "../src/engine-native/sharedTypes";
import { approvalResult, SDK } from "./sdk-check.ts";
import { CASES, shellCalls } from "../test/lib/ompTriggerCases.ts";
import {
  TRIGGER_RULE_NAMES,
  toolArgumentText,
  type TriggerToolCall,
} from "../test/lib/ompTriggerRules.ts";
import {
  awaitGroupEmpty,
  type BoundedResult,
  LEADER_RESERVE_MS,
  type ProcessStart,
  recordStart,
  RUN_MARKER,
  runBounded,
  startBounded,
  type StopReport,
  stopLeader,
  sweepRun,
} from "../../.agents/skills/verify/scripts/processSweep.ts";
import {
  FOLDER_CHECK_MS,
  folderProblem,
  makeRegistryFolder,
  pathState,
} from "../../.agents/skills/verify/scripts/smokeFolders.ts";

// One absolute temporary root for the whole run: the V6 driver and each launcher run get it as TMPDIR, also when the
// caller gave a relative one, which a program with another working folder would resolve elsewhere. omp in a
// disposable home gets the `tmp` folder of the home instead (`withHome`).
process.env["TMPDIR"] = resolve(tmpdir());

const USAGE =
  "usage: bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z> [--checks <list>] [--no-talk] [--report <file>]";
const CHECKS = ["config", "rules", "discovery", "catalog", "approval", "smoke"] as const;
type CheckName = "version" | (typeof CHECKS)[number];
type Result = "pass" | "mismatch" | "unavailable" | "invalid";

const repo = resolve(import.meta.dirname, "..", "..");
const launcher = join(repo, "docks-kit");
const smokeScript = join(repo, ".agents", "skills", "verify", "scripts", "omp-smoke.ts");
const pluginDir = join(repo, "SoT", ".omp", "plugin");
/** The real path of the checkout; each source file that the gate reads or stages must resolve inside it. */
const realRepo = realpathSync(repo);
/** The SDK approval check of the checkout, which the `approval` check runs in a staged copy. */
const SDK_CHECK_DIR = join("cli", "sdk-check");
/** The files that the stage of the `approval` check holds, relative to the checkout; nothing else is copied. */
const SDK_STAGE_FILES = [
  join(SDK_CHECK_DIR, "package.json"),
  join(SDK_CHECK_DIR, "bun.lock"),
  join(SDK_CHECK_DIR, "tsconfig.json"),
  join(SDK_CHECK_DIR, "approval-check.ts"),
  join(SDK_CHECK_DIR, "approval-cases.ts"),
  join("SoT", ".omp", "config.yml"),
];
/** The variables that the Bun processes of the `approval` check get from the environment, beside `HOME`. */
const SDK_ENV_ALLOWLIST = ["PATH", "LANG", "TERM"];
/** The count line of the SDK approval check. */
const APPROVAL_COUNT = /^approval: (\d+) cases, (\d+) differences$/;

/** The config root name below each disposable home; omp joins PI_CONFIG_DIR to HOME. */
const CONFIG_DIR_NAME = ".omp-qualify";
/** The parent variables that omp gets, as in verify flow V6; no credential and no omp session variable. */
const ENV_ALLOWLIST = ["PATH", "USER", "LANG", "TERM"];
const COMMAND_TIMEOUT_MS = 120_000;
/** A launcher call (`scratch new`, `--version`) ends within this time; the launcher can stall, for example on an install. */
const LAUNCHER_TIMEOUT_MS = 30_000;
/** The smoke modes of V6 can each take minutes on a slow host. */
const SMOKE_TIMEOUT_MS = 1_800_000;
/** After its exit, a process gets this long to close its output pipes; a descendant can keep them open. */
const DRAIN_MS = 2_000;
/**
 * The stop grace time of a program: after SIGTERM to its own process, the time before SIGKILL; after its end, the
 * longest wait for its process group to be empty.
 */
const GRACE_MS = 5_000;
/**
 * The grace time of a smoke mode: after SIGTERM, the V6 driver stops its own processes and removes its folders
 * through the checkout launcher before it exits.
 */
const SMOKE_GRACE_MS = 30_000;
/** After SIGKILL, the gate waits at most this long for the exit report of the program. */
const KILL_WAIT_MS = 5_000;
/** The identity of a new program must be recorded within this time. */
const IDENTITY_MS = 2_000;
/** A release waits at most this long, from its start, for the processes of the run to end (the sweep cutoff). */
const SWEEP_CUTOFF_MS = 5_000;
/** The time of the removal of one folder in a release: slot k of n ends at the release budget minus (n - k) slots. */
const REMOVAL_SLOT_MS = 2_500;
/** The most output that one launcher removal may print. */
const LAUNCHER_MAX_BYTES = 1024 * 1024;
/** At most this many `ttsr test` processes run at a time. */
const RULE_PARALLELISM = 8;
/** No new `ttsr test` case of the `rules` or `discovery` check starts after this time; the rest count as not run. */
const RULE_BATCH_TIMEOUT_MS = 1_200_000;
/** The `sourceProvider` of a rule from a linked plugin in the `ttsr test` report. */
const PLUGIN_SOURCE_PROVIDER = "omp-plugins";
/** A model selector: `provider/id` with an optional thinking level. */
const SELECTOR = /^([^/]+)\/(.+?)(?::(off|minimal|low|medium|high|xhigh|max))?$/;
const SMOKE_MODES = ["load", "hooks", "agents", "talk", "talk-ui"] as const;
/**
 * A role alias of the pinned omp: the default-role alias `*` (also `*:<level>`), `@<role>`, and the legacy
 * `pi/<role>`. omp 19.4.1 defines them in `src/config/model-roles.ts` (`DEFAULT_MODEL_ROLE_ALIAS`,
 * `MODEL_ROLE_ALIAS_PREFIX`, `LEGACY_MODEL_ROLE_ALIAS_PREFIX`), and `modelRoleAliasPrefixLength` of
 * `src/config/model-resolver.ts` reads a trimmed value as an alias before it matches a concrete selector.
 */
const ROLE_ALIAS = /^(?:\*(?::\S+)?|@[^\s/@,]+|pi\/[^\s/@,]+)$/;
/** A concrete candidate that the gate does not check: `:auto`, `:inherit`, or a selector with `*`. */
const UNSUPPORTED_CANDIDATE = /\*|:(?:auto|inherit)$/;
/** One concrete candidate of a selector: `<provider>/<rest>`. */
const SELECTOR_CANDIDATE = /^[^\s/@,]+\/\S+$/;
const TALK_MODES: readonly string[] = ["talk", "talk-ui"];

function usage(message: string): never {
  console.log(`${message}\n${USAGE}`);
  process.exit(2);
}

const parsed = (() => {
  try {
    return parseArgs({
      options: {
        omp: { type: "string" },
        "omp-version": { type: "string" },
        checks: { type: "string" },
        "no-talk": { type: "boolean" },
        report: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
})();
const ompOption = parsed.omp;
const expectedVersion = parsed["omp-version"];
if (ompOption === undefined || expectedVersion === undefined)
  usage("give both --omp and --omp-version");
if (!/^\d+\.\d+\.\d+$/.test(expectedVersion))
  usage(`--omp-version ${expectedVersion} is not x.y.z`);
const selected: Array<(typeof CHECKS)[number]> = [];
for (const name of parsed.checks === undefined ? CHECKS : parsed.checks.split(",")) {
  const check = CHECKS.find((known) => known === name.trim());
  if (check === undefined) usage(`unknown check ${name}`);
  if (selected.includes(check)) usage(`--checks names ${check} more than once`);
  selected.push(check);
}
/** The candidate binary, resolved once as a filesystem path; a bare name is a file in the current folder. */
const omp = resolve(ompOption);

// ---------- processes, disposable homes, and shutdown ----------

/**
 * How a program ended: its exit code, null after a signal, `timeout` when its deadline ended it, `not-stopped` when
 * its process group still had a process after the program ended, and `not-started` when the run was interrupted
 * before it started.
 */
type ExitStatus = number | null | "timeout" | "not-stopped" | "not-started";

interface RunResult {
  readonly code: ExitStatus;
  readonly stdout: string;
  readonly stderr: string;
  /** What the gate sent to the process of the program: `no signal`, `SIGTERM`, `SIGKILL`, or both. */
  readonly sent: string;
  /** Why the gate could not stop the program, when it could not. */
  readonly stopReason?: string;
}

/**
 * A failed program, as the local report keeps it: the exit status, both output streams, and for a program of the
 * gate what the gate sent to its process and why it could not stop it, when it could not. For a launcher call,
 * `runner` gives the failure of its runner (a timeout, a stop, or a call that did not start after an interruption),
 * and `held` why the gate holds the call (a process group that was not confirmed empty, or an interruption that
 * found it in flight). In a provisioning record (`provisionFolder`) the output streams stay as the call wrote them;
 * a removal record (`removeScratch`) appends a lookup that did not confirm the removal to standard error.
 */
interface Failure {
  readonly exit: ExitStatus;
  readonly stdout: string;
  readonly stderr: string;
  readonly sent?: string;
  readonly stopReason?: string;
  readonly runner?: string;
  readonly held?: string;
}

function failure(run: RunResult): Failure {
  return {
    exit: run.code,
    stdout: run.stdout,
    stderr: run.stderr,
    sent: run.sent,
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
  };
}

/**
 * The failure record of a launcher call through `runBounded`: its exit status and output streams as the call gave
 * them, and the failure of the runner, if any, in `runner`.
 */
function launcherFailure(result: BoundedResult): Failure {
  return result.ok
    ? { exit: result.code, stdout: result.stdout, stderr: result.stderr }
    : { exit: null, stdout: result.stdout, stderr: result.stderr, runner: result.failure };
}

/**
 * The run marker of this run: each program that the gate starts gets `RUN_MARKER=<runId>-home-<n>` or, for a smoke
 * mode, `RUN_MARKER=<runId>-smoke-<mode>` in its environment, and each descendant inherits it (`processSweep.ts`).
 */
const runId = randomBytes(8).toString("hex");

/** The run marker of the programs of one home or smoke mode, and the folders that those programs use. */
interface Owner {
  readonly marker: string;
  readonly folders: readonly string[];
}

/**
 * A program that runs now and its result. `interrupt` ends the run on the same path as the deadline: the stop of its
 * process and the wait for its group, which keeps the folders of its owner when the group is not empty.
 */
interface LiveProgram {
  readonly pgid: number | undefined;
  readonly interrupt: () => void;
  readonly settled: Promise<RunResult>;
}

/**
 * A launcher call of the gate (`launcherCall`): its command (`label`), its stop (`abort`), its settlement, and the
 * folder that it printed, once it settled. `held` is set when the call ends with a process group that its runner did
 * not confirm empty (a live group, a failed probe, or a wait cut short), or when an interruption finds it in flight,
 * also when it settles later; `reason` says why. `runner` is the failure of its runner, once it settled with one. The
 * gate never removes a folder that a held call made.
 */
interface LauncherCall {
  readonly label: string;
  readonly abort: (deadline: number) => void;
  readonly settled: Promise<BoundedResult>;
  held: boolean;
  reason: string;
  runner?: string;
  folder?: string;
}

/**
 * The one owner of shutdown. `cancelled` is set on SIGINT or SIGTERM; after that, no program and no check starts.
 * `stop` is aborted at the same moment, so a setup step in flight that interleaves asynchronous and synchronous reads
 * (`makeRegistryFolder`) stops at its next step instead of reading on while the cleanup waits. `programs` holds each
 * program that runs now. `folders` holds each folder that the gate must remove: each scratch home, the plugin snapshot
 * of the smoke check, and each scratch and registry folder of a smoke mode until its driver starts, from the moment
 * the gate has its path. The one that takes a folder out of the set releases it. `held` maps each folder that the gate
 * never removes to the reason (`hold`). `pending` holds each release that runs now. `calls` holds each launcher call
 * in flight or held.
 */
const shutdown = {
  cancelled: false,
  stop: new AbortController(),
  programs: new Set<LiveProgram>(),
  folders: new Set<string>(),
  held: new Map<string, string>(),
  pending: new Set<Promise<unknown>>(),
  calls: new Set<LauncherCall>(),
};

/** Puts `folder` into `shutdown.held` with `reason`, unless it is held already; the first reason stays. */
function hold(folder: string, reason: string): void {
  if (!shutdown.held.has(folder)) shutdown.held.set(folder, reason);
}

/** Keeps `work` in `shutdown.pending` until it settles, so an interruption waits for it before the exit. */
function track<T>(work: Promise<T>): Promise<T> {
  shutdown.pending.add(work);
  const settled = (): void => {
    shutdown.pending.delete(work);
  };
  void work.then(settled, settled);
  return work;
}

/**
 * Runs one program in its own process group, with the run marker of `owner` in its environment, and records the
 * start of its process right after the spawn (`recordStart`). The run ends on one path (`end`), from the first of
 * these: the close of the output pipes, `DRAIN_MS` after the exit when a descendant keeps a pipe open, the deadline,
 * or the interruption (`LiveProgram.interrupt`). At the deadline or on the interruption, while the exit is not reported, the gate signals only
 * the process of the program after its identity check (`stopLeader`: SIGTERM, `graceMs`, SIGKILL), never its group.
 * Then it waits up to `graceMs` for the group to be empty. A group that still has a process makes the result
 * `not-stopped` and puts the folders of `owner` into `shutdown.held`. `onSpawn` runs once the process exists. `onEnd`
 * runs with the final status of a program that started, before the program leaves `shutdown.programs` and before its
 * result settles, so a hold that it sets is in place before either shutdown path releases a folder.
 */
function runProgram(
  program: string,
  argv: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    owner: Owner;
    stdin?: string;
    timeoutMs?: number;
    graceMs?: number;
    onSpawn?: () => void;
    onEnd?: (code: ExitStatus) => void;
  },
): Promise<RunResult> {
  if (shutdown.cancelled)
    return Promise.resolve({ code: "not-started", stdout: "", stderr: "", sent: "no signal" });
  const graceMs = options.graceMs ?? GRACE_MS;
  const { promise, resolve: done } = Promise.withResolvers<RunResult>();
  const child = spawn(program, argv, {
    cwd: options.cwd,
    env: { ...options.env, [RUN_MARKER]: options.owner.marker },
    detached: true,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const pgid = child.pid;
  if (pgid !== undefined) options.onSpawn?.();
  const start: Promise<ProcessStart> =
    pgid === undefined
      ? Promise.resolve({ failure: "the program did not start" })
      : recordStart(child, { deadline: Date.now() + IDENTITY_MS });
  let stopping: Promise<StopReport> | undefined;
  const stop = (): Promise<StopReport> => {
    stopping ??= start.then((recorded) =>
      stopLeader({
        child,
        start: recorded,
        signals: ["SIGTERM", "SIGKILL"],
        graceMs,
        deadline: Date.now() + graceMs + KILL_WAIT_MS,
      }),
    );
    return stopping;
  };
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let interrupted = false;
  let ending = false;
  let drain: ReturnType<typeof setTimeout> | undefined;
  const end = (code: ExitStatus): void => {
    if (ending) return;
    ending = true;
    clearTimeout(drain);
    clearTimeout(deadline);
    void (async (): Promise<void> => {
      const exitReported = child.exitCode !== null || child.signalCode !== null;
      const report = stopping !== undefined || !exitReported ? await stop() : undefined;
      const empty = pgid === undefined || (await awaitGroupEmpty(pgid, Date.now() + graceMs));
      const status: ExitStatus = !empty
        ? "not-stopped"
        : timedOut
          ? "timeout"
          : interrupted
            ? child.exitCode
            : code;
      if (!empty)
        for (const folder of options.owner.folders)
          hold(folder, "a process group that used it still had a process after its program ended");
      if (pgid !== undefined) options.onEnd?.(status);
      shutdown.programs.delete(live);
      done({
        code: status,
        stdout,
        stderr,
        sent: report?.sent ?? "no signal",
        ...(report?.reason === undefined ? {} : { stopReason: report.reason }),
      });
    })();
  };
  const live: LiveProgram = {
    pgid,
    interrupt: () => {
      interrupted = true;
      end(child.exitCode);
    },
    settled: promise,
  };
  shutdown.programs.add(live);
  const deadline = setTimeout(() => {
    timedOut = true;
    end("timeout");
  }, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("error", (error) => {
    stderr += String(error);
    end(null);
  });
  child.on("exit", (code) => {
    if (!ending) drain = setTimeout(() => end(code), DRAIN_MS);
  });
  child.on("close", (code) => end(code));
  // A program can exit before it reads its input; the decoder then judges its output, so the broken pipe is no error.
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(options.stdin);
  return promise;
}

/** The scratch folders that the run created, for the redaction of printed text. */
const scratchRoots = new Set<string>();

/**
 * The problem of a folder that stays for `reason`, or undefined when an `lstat` that settles by `cutoff` confirms it
 * gone (`pathState`). A lookup that fails with an error other than ENOENT or that does not settle by `cutoff` counts
 * as still there, and the problem names it.
 */
async function keptProblem(
  folder: string,
  reason: string,
  cutoff: number,
): Promise<ReleaseProblem | undefined> {
  const state = await pathState(folder, cutoff);
  if (state.kind === "absent") return undefined;
  return {
    folder,
    kept:
      state.kind === "unconfirmed"
        ? `${reason}; the folder cannot be looked up (${state.code})`
        : reason,
  };
}

/** The problems of `folders` that stay for `reason` (`keptProblem`), looked up together until `cutoff`. */
async function keptProblems(
  folders: readonly string[],
  reason: string,
  cutoff: number,
): Promise<ReleaseProblem[]> {
  const problems = await Promise.all(folders.map((folder) => keptProblem(folder, reason, cutoff)));
  return problems.filter((problem) => problem !== undefined);
}

/**
 * Removes a scratch folder with `./docks-kit scratch remove` through `runBounded`, which stops at `deadline`;
 * returns the failure, or undefined. Only an `lstat` that fails with ENOENT by `deadline` confirms the removal; a
 * lookup still pending then leaves the outcome of the removal unconfirmed.
 */
async function removeScratch(folder: string, deadline: number): Promise<Failure | undefined> {
  const removed = await runBounded({
    program: launcher,
    argv: ["scratch", "remove", folder],
    deadline,
    reserveMs: LEADER_RESERVE_MS,
    maxBytes: LAUNCHER_MAX_BYTES,
    stop: "leader",
  });
  const state = await pathState(folder, deadline);
  if (removed.ok && removed.code === 0 && state.kind === "absent") return undefined;
  const record = launcherFailure(removed);
  return state.kind === "unconfirmed"
    ? { ...record, stderr: `${record.stderr}the folder cannot be looked up (${state.code})` }
    : record;
}

/**
 * A problem of a release: a sweep that failed or found processes that did not end (`sweep`), a folder that stays for
 * that reason or because a process group that used it still had a process (`kept`), or a folder that the launcher
 * did not remove (`removal`).
 */
type ReleaseProblem =
  | { readonly sweep: string }
  | { readonly folder: string; readonly kept: string }
  | { readonly folder: string; readonly removal: Failure };

/**
 * Removes the folders `folders` of the run. Only the caller that takes a folder out of `shutdown.folders` releases
 * it, and a folder counts as removed only when an `lstat` that settles in time fails with ENOENT. A folder in
 * `shutdown.held` stays, with its reason as the problem. For the others, a sweep (`sweepRun`, which sends no signal)
 * waits up to the sweep cutoff, `SWEEP_CUTOFF_MS` after the start, for each process with a marker of `markers` or a
 * HOME in one of the folders to end. When it fails, the failure is a problem also when no folder is left, and each
 * folder that exists stays. Otherwise `./docks-kit scratch remove` removes each one in its slot: the budget of the
 * release is the cutoff plus `REMOVAL_SLOT_MS` for each folder, and slot k of n ends n - k slots before the end of
 * the budget. The stop of a `ps` list that runs past the cutoff takes its time from the slots, so the budget holds.
 * Each lookup races its cutoff (`pathState`). A lookup before a removal that does not settle while the removal could
 * still start keeps that folder and each folder after it, and no removal starts; a removal that fails, that cannot
 * start, or whose result or lookup comes late leaves its folder unconfirmed (it may be partly or wholly gone) and
 * keeps each folder after it. Returns the problems.
 */
function releaseFolders(
  folders: readonly string[],
  markers: readonly string[],
): Promise<ReleaseProblem[]> {
  const taken = folders.filter((folder) => shutdown.folders.delete(folder));
  if (taken.length === 0) return Promise.resolve([]);
  return track(
    (async (): Promise<ReleaseProblem[]> => {
      const started = Date.now();
      const sweepCutoff = started + SWEEP_CUTOFF_MS;
      const problems: ReleaseProblem[] = (
        await Promise.all(
          taken.map((folder) => {
            const reason = shutdown.held.get(folder);
            return reason === undefined ? undefined : keptProblem(folder, reason, sweepCutoff);
          }),
        )
      ).filter((problem) => problem !== undefined);
      const free = taken.filter((folder) => !shutdown.held.has(folder));
      if (free.length === 0) return problems;
      const budget = sweepCutoff + free.length * REMOVAL_SLOT_MS;
      const sweep = await sweepRun({ markers, folders: free }, sweepCutoff);
      if (sweep !== undefined)
        return [...problems, { sweep }, ...(await keptProblems(free, sweep, budget))];
      for (const [index, folder] of free.entries()) {
        const slotEnd = budget - (free.length - 1 - index) * REMOVAL_SLOT_MS;
        // The lookup must settle while the removal could still start; a late one starts no removal.
        const state = await pathState(folder, slotEnd - LEADER_RESERVE_MS);
        if (state.kind === "absent") continue;
        if (state.kind === "unconfirmed" && state.late) {
          problems.push(
            { folder, kept: `the folder cannot be looked up (${state.code})` },
            ...(await keptProblems(
              free.slice(index + 1),
              "an earlier lookup of the release did not end in time",
              budget,
            )),
          );
          break;
        }
        const removal = await removeScratch(folder, slotEnd);
        if (removal === undefined) continue;
        problems.push(
          { folder, removal },
          ...(await keptProblems(
            free.slice(index + 1),
            "an earlier removal of the release failed",
            budget,
          )),
        );
        break;
      }
      return problems;
    })(),
  );
}

/**
 * Runs one setup call of the launcher (`scratch new`, `--version`) through `startBounded` until `LAUNCHER_TIMEOUT_MS`.
 * The call is in `shutdown.calls` from before its start until `onSettle` has recorded its result, and after that while
 * it is held, so an interruption stops it (`abort`) and waits for it before it releases the folders of the run. Once
 * an interruption began (`shutdown.cancelled`), no setup call starts: the call fails at once and makes nothing. The
 * removals of the cleanup (`removeScratch`, `scratch remove`) do not run through this function and still run.
 */
function launcherCall(
  argv: readonly string[],
  onSettle: (result: BoundedResult, call: LauncherCall) => void = () => undefined,
): Promise<BoundedResult> {
  if (shutdown.cancelled)
    return Promise.resolve({
      ok: false,
      pid: undefined,
      failure: "not started: the run was interrupted",
      stdout: "",
      stderr: "",
      groupEmpty: true,
    });
  const run = startBounded({
    program: launcher,
    argv,
    deadline: Date.now() + LAUNCHER_TIMEOUT_MS,
    reserveMs: LEADER_RESERVE_MS,
    maxBytes: LAUNCHER_MAX_BYTES,
    stop: "leader",
  });
  const call: LauncherCall = {
    label: argv.join(" "),
    abort: run.abort,
    held: false,
    reason: "",
    settled: run.settled.then((result) => {
      if (!result.ok) call.runner = result.failure;
      if (!result.groupEmpty && !call.held) {
        call.held = true;
        call.reason = `its process group was not confirmed empty${result.ok ? "" : `: ${result.failure}`}`;
      }
      onSettle(result, call);
      if (!call.held) shutdown.calls.delete(call);
      return result;
    }),
  };
  shutdown.calls.add(call);
  return call.settled;
}

/**
 * The result of `provisionFolder`: `made`, a folder that the gate can use; `launcher`, a `scratch new` call that
 * failed, timed out, was held, or printed no absolute path, with the folder that it printed, if any; or `unusable`,
 * a call that exited 0 with a folder that the gate cannot use (`problem`): the bounded check refused it, or an
 * interruption came before or during that check. `launcher` keeps the exit status and both output streams of the
 * call as it gave them; the failure of its runner, if any, is in its `runner` field, and why the gate holds the call
 * (a process group that was not confirmed empty, or an interruption that found it in flight) is in its `held` field.
 */
type Provision =
  | { readonly kind: "made"; readonly folder: string }
  | { readonly kind: "launcher"; readonly folder?: string; readonly launcher: Failure }
  | {
      readonly kind: "unusable";
      readonly folder: string;
      readonly launcher: Failure;
      readonly problem: string;
    };

/**
 * Makes one folder with `./docks-kit scratch new <label>` (`launcherCall`). The folder goes into `shutdown.folders`
 * as soon as the call settles with its path, before the gate handles a failed, late, or stopped call; when the call
 * is held, the folder goes into `shutdown.held` too. The printed absolute path is taken without a lookup, so the
 * settle of the call, which an interruption waits for, reads no metadata. The folder counts as made only after a
 * bounded lookup in the main flow (`folderProblem`, `FOLDER_CHECK_MS`) shows a directory, and only while the run is
 * not interrupted; otherwise the folder is unusable and the caller releases it.
 */
async function provisionFolder(label: string): Promise<Provision> {
  let folder: string | undefined;
  let heldReason: string | undefined;
  const created = await launcherCall(["scratch", "new", label], (result, call) => {
    if (call.held) heldReason = call.reason;
    const path = result.stdout.trim().split("\n").pop();
    if (path && isAbsolute(path)) {
      folder = path;
      call.folder = path;
      shutdown.folders.add(path);
      scratchRoots.add(dirname(path));
      if (call.held) hold(path, `the launcher call that made it is held: ${call.reason}`);
    }
  });
  const record = launcherFailure(created);
  if (heldReason !== undefined)
    return {
      kind: "launcher",
      ...(folder === undefined ? {} : { folder }),
      launcher: { ...record, held: heldReason },
    };
  if (folder === undefined || !created.ok || created.code !== 0)
    return { kind: "launcher", ...(folder === undefined ? {} : { folder }), launcher: record };
  const problem = shutdown.cancelled
    ? "the run was interrupted before the folder was checked"
    : ((await folderProblem(folder, Date.now() + FOLDER_CHECK_MS)) ??
      (shutdown.cancelled ? "the run was interrupted while the folder was checked" : undefined));
  return problem === undefined
    ? { kind: "made", folder }
    : { kind: "unusable", folder, launcher: record, problem };
}

/**
 * The reason of a folder that `./docks-kit scratch new` printed and that the gate cannot use: the bounded check
 * refused it, or an interruption came before or during that check.
 */
function unusableFolder(problem: string): string {
  return `the folder that ./docks-kit scratch new printed cannot be used: ${problem}`;
}

/** The provisioning result of a smoke mode that an interruption stopped before its driver started. */
const INTERRUPTED_BEFORE_DRIVER = "the run was interrupted before the driver started";

/**
 * Makes the private talk registry folder of a smoke mode (mode 0700) as `<root>/dkt-XXXXXX` (`makeRegistryFolder`).
 * It reads the removal roots of the launcher for this HOME again for each mode: the temporary root, `/tmp`, and
 * `/var/tmp` first, the kit scratch root last. The root is the first one in which the longest talk socket path fits
 * in `sun_path`, that lies on the filesystem of the root from which the launcher removes a folder in it, and where
 * the folder can be made. When no root holds it, the mode is invalid. The folder goes into `shutdown.folders` at once.
 * After an interruption the step reads nothing and makes no folder: `makeRegistryFolder` gets the stop signal of the
 * run, which it checks before its first read and after its lookup of the roots, and which also ends that lookup.
 */
async function provisionRegistry(): Promise<{ folder?: string; failure?: string }> {
  const home = engineHome();
  const made = await makeRegistryFolder({
    home,
    scratch: scratchRoot(home),
    tmp: tmpdir(),
    platform: process.platform,
    signal: shutdown.stop.signal,
  });
  if ("failure" in made)
    return { failure: shutdown.cancelled ? INTERRUPTED_BEFORE_DRIVER : made.failure };
  shutdown.folders.add(made.folder);
  return { folder: made.folder };
}

/** One disposable home: omp runs with HOME, its config root, state, and temporary folders in a scratch folder. */
interface Home {
  readonly folder: string;
  readonly agentDir: string;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
  /** The run marker of the home and its folder, which each program in it carries (`runProgram`). */
  readonly owner: Owner;
  readonly omp: (argv: readonly string[], stdin?: string) => Promise<RunResult>;
}

/** The number of homes so far, for the run marker of each home. */
let homeCount = 0;

/**
 * Runs `body` in a disposable home that `./docks-kit scratch new` creates (`provisionFolder`) and `releaseFolders`
 * removes after the sweep of each process with the run marker of the home (`<runId>-home-<n>`) or with its HOME. A
 * setup error, an error of `body`, or an interruption still releases it. A folder that stays makes the check invalid.
 * A failed launcher call or an unusable printed folder makes the check invalid with its own reason and launcher
 * record; the gate releases the printed folder, and a problem of that release goes to `release` beside them.
 */
async function withHome(
  label: string,
  body: (home: Home) => Promise<CheckOutcome>,
): Promise<CheckOutcome> {
  if (shutdown.cancelled) return invalid("the run was interrupted before the check started");
  const provision = await provisionFolder(`omp-qualify-${label}`);
  switch (provision.kind) {
    case "launcher": {
      const failed = invalid("./docks-kit scratch new failed", provision.launcher);
      return provision.folder === undefined ? failed : releasedAfter(failed, provision.folder);
    }
    case "unusable":
      return releasedAfter(
        invalid(unusableFolder(provision.problem), { launcher: provision.launcher }),
        provision.folder,
      );
    case "made":
      return inScratchFolder(provision.folder, (owner) => body(setUpHome(provision.folder, owner)));
  }
}

/** The owner of the next home, whose folder is the scratch folder `folder`. */
function nextHomeOwner(folder: string): Owner {
  homeCount += 1;
  return { marker: `${runId}-home-${String(homeCount)}`, folders: [folder] };
}

/**
 * Releases `folder`, which a failed provisioning printed, and gives the invalid outcome `failed` of that
 * provisioning, with the problems of the release, if any, in `release`.
 */
async function releasedAfter(failed: CheckOutcome, folder: string): Promise<CheckOutcome> {
  const release = await releaseFolders([folder], [nextHomeOwner(folder).marker]);
  return release.length === 0 ? failed : { ...failed, release };
}

/**
 * Runs `run` with the owner of the next home, whose folder is the scratch folder `folder`, and then releases that
 * folder (`releaseFolders`), also after an error of `run`. A folder that stays makes the outcome invalid.
 */
async function inScratchFolder(
  folder: string,
  run: (owner: Owner) => Promise<CheckOutcome>,
): Promise<CheckOutcome> {
  const owner = nextHomeOwner(folder);
  let outcome: CheckOutcome = invalid("the check did not end");
  try {
    outcome = await run(owner);
  } catch (error) {
    outcome = invalid(
      `the check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    const problems = await releaseFolders([folder], [owner.marker]);
    if (problems.length > 0)
      outcome = {
        ...outcome,
        result: "invalid",
        reason: `could not release the scratch folder ${folder}`,
        details: { cause: outcome.reason, outcome: outcome.details, release: problems },
      };
  }
  return outcome;
}

/** Makes the folders of a disposable home in the scratch folder `folder` and gives its environment and omp runner. */
function setUpHome(folder: string, owner: Owner): Home {
  const homeDir = join(folder, "home");
  const agentDir = join(homeDir, CONFIG_DIR_NAME, "agent");
  const workDir = join(folder, "work");
  for (const dir of [agentDir, workDir, join(folder, "state"), join(folder, "tmp")])
    mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (ENV_ALLOWLIST.includes(key) || key.startsWith("LC_")))
      env[key] = value;
  }
  Object.assign(env, {
    HOME: homeDir,
    PI_CONFIG_DIR: CONFIG_DIR_NAME,
    XDG_STATE_HOME: join(folder, "state"),
    TMPDIR: join(folder, "tmp"),
  });
  return {
    folder,
    agentDir,
    workDir,
    env,
    owner,
    omp: (argv, stdin) =>
      runProgram(omp, argv, {
        cwd: workDir,
        env,
        owner,
        ...(stdin === undefined ? {} : { stdin }),
      }),
  };
}

/**
 * The invalid outcome of a run whose process group still had a process after the program ended, or that did not
 * start because the run was interrupted. Each check asks it before it judges the output of the run.
 */
function unfinished(label: string, run: RunResult): CheckOutcome | undefined {
  if (run.code === "not-stopped")
    return invalid(
      `${label}: the process group still had a process after its program ended; the gate sent ${run.sent}${run.stopReason === undefined ? "" : ` (${run.stopReason})`}`,
      failure(run),
    );
  if (run.code === "not-started")
    return invalid(`${label}: the run was interrupted before it started`, failure(run));
  return undefined;
}

/**
 * The real path of the checkout file `relativePath`. It must resolve to a regular file inside the checkout, so a
 * linked source cannot bring in bytes from elsewhere.
 */
function checkoutFile(relativePath: string): string {
  const real = realpathSync(join(repo, relativePath));
  const inside = relative(realRepo, real);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside))
    throw new Error(`${relativePath} resolves outside the checkout`);
  if (!statSync(real).isFile()) throw new Error(`${relativePath} is not a regular file`);
  return real;
}

/** One snapshot of the shipped files of a check: the text of `config.yml` and `models.yml`, and the parsed config. */
interface ShippedInput {
  readonly configText: string;
  readonly modelsText: string;
  readonly config: Json;
}

/**
 * Reads the shipped `config.yml` and `models.yml` once, before any home, and parses `config.yml`: every later step
 * of the check uses this snapshot. A read or parse error makes the check invalid.
 */
function shippedInput(): ShippedInput | CheckOutcome {
  try {
    const configText = readFileSync(checkoutFile(join("SoT", ".omp", "config.yml")), "utf8");
    const modelsText = readFileSync(checkoutFile(join("SoT", ".omp", "models.yml")), "utf8");
    const config: Json = parse(configText);
    return { configText, modelsText, config };
  } catch (error) {
    return invalid(
      `the shipped files cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Writes the shipped `config.yml` and `models.yml` text of `shipped` into the agent folder, as a first sync does. */
function writeShippedFiles(home: Home, shipped: ShippedInput): void {
  writeFileSync(join(home.agentDir, "config.yml"), shipped.configText);
  writeFileSync(join(home.agentDir, "models.yml"), shipped.modelsText);
}

/** True when `path` is `folder` itself or lies below it. */
function insideFolder(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/** The manifest fields whose entries omp opens as `join(<plugin folder>, <entry>)`. */
const MANIFEST_FIELDS = ["tools", "hooks", "extensions", "commands"];

/**
 * The problem of the manifest entries `list` at `label` of the plugin folder `plugin`, or undefined. A lookup of an
 * entry that fails (for example `ENAMETOOLONG`) is a problem that names the field and the error code.
 */
function manifestEntriesProblem(
  plugin: string,
  label: string,
  list: Json | undefined,
): string | undefined {
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) return `package.json ${label} is not a list`;
  for (const entry of list) {
    if (typeof entry !== "string") return `package.json ${label} has an entry that is not a string`;
    if (isAbsolute(entry)) return `package.json ${label} entry ${entry} is an absolute path`;
    const target = join(plugin, entry);
    if (target === plugin || !insideFolder(plugin, target))
      return `package.json ${label} entry ${entry} resolves outside the plugin folder`;
    let stat: Stats | undefined;
    try {
      stat = lstatSync(target, { throwIfNoEntry: false });
    } catch (error) {
      return `package.json ${label} entry ${entry} cannot be looked up (${errorCode(error)})`;
    }
    if (stat === undefined) return `package.json ${label} entry ${entry} does not exist`;
    if (stat.isDirectory())
      return `package.json ${label} entry ${entry} is a folder, which omp expands into files the gate does not check`;
    if (!stat.isFile()) return `package.json ${label} entry ${entry} is not a regular file`;
  }
  return undefined;
}

/** The first symbolic link or special file below `folder`, by an `lstat` walk, or undefined. */
function linkOrSpecialFile(folder: string): string | undefined {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return `${path} is a symbolic link`;
    if (stat.isDirectory()) {
      const problem = linkOrSpecialFile(path);
      if (problem !== undefined) return problem;
    } else if (!stat.isFile()) return `${path} is neither a regular file nor a folder`;
  }
  return undefined;
}

/**
 * The real path of a kit plugin folder, read before the home of `rules`, `discovery`, and `smoke`: by default
 * `SoT/.omp/plugin`, which must lie inside the checkout, or the private copy `snapshot.path` that the smoke check made
 * from it (`pluginSnapshot`), which must be a folder by `lstat`, not a link, and lie strictly inside its scratch folder
 * `snapshot.folder`. The folder must hold no symbolic link and no special file; its `package.json` must parse, and each
 * entry that omp opens (`tools`, `hooks`, `extensions`, `commands` of `omp` or `pi`, also under `features.<name>`)
 * must be a relative path whose join with the folder lies inside it and names a regular file. A refusal makes the
 * check invalid before omp runs.
 */
function pluginInput(snapshot?: {
  readonly path: string;
  readonly folder: string;
}): { readonly plugin: string } | CheckOutcome {
  let plugin: string;
  let problem: string | undefined;
  let manifest: Json | undefined;
  try {
    if (snapshot === undefined) {
      plugin = realpathSync(pluginDir);
      if (!insideFolder(realRepo, plugin))
        return invalid("the plugin folder SoT/.omp/plugin resolves outside the checkout");
    } else {
      if (!lstatSync(snapshot.path).isDirectory())
        return invalid(`the plugin snapshot ${snapshot.path} is not a folder`);
      plugin = realpathSync(snapshot.path);
      const scratchFolder = realpathSync(snapshot.folder);
      if (plugin === scratchFolder || !insideFolder(scratchFolder, plugin))
        return invalid(`the plugin snapshot ${snapshot.path} resolves outside its scratch folder`);
    }
    problem = linkOrSpecialFile(plugin);
    manifest =
      problem === undefined
        ? parseJson(readFileSync(join(plugin, "package.json"), "utf8"))
        : undefined;
  } catch (error) {
    return invalid(
      `the plugin folder SoT/.omp/plugin cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (problem !== undefined) return invalid(problem);
  if (manifest === undefined || !isObject(manifest))
    return invalid("SoT/.omp/plugin/package.json is no JSON object");
  for (const key of ["omp", "pi"]) {
    const section = manifest[key];
    if (section === undefined) continue;
    if (!isObject(section)) return invalid(`package.json ${key} is not a map`);
    const lists: Array<[string, Json | undefined]> = MANIFEST_FIELDS.map((field) => [
      `${key}.${field}`,
      section[field],
    ]);
    const features = section["features"];
    if (features !== undefined) {
      if (!isObject(features)) return invalid(`package.json ${key}.features is not a map`);
      for (const [name, feature] of Object.entries(features)) {
        if (!isObject(feature)) return invalid(`package.json ${key}.features.${name} is not a map`);
        for (const field of MANIFEST_FIELDS)
          lists.push([`${key}.features.${name}.${field}`, feature[field]]);
      }
    }
    for (const [label, list] of lists) {
      const entryProblem = manifestEntriesProblem(plugin, label, list);
      if (entryProblem !== undefined) return invalid(entryProblem);
    }
  }
  return { plugin };
}

/** The selectors of the shipped config: the ones that the catalog check compares, and the pinned forms it does not. */
interface SelectorPolicy {
  readonly qualified: string[];
  readonly unsupported: string[];
}

/**
 * The selector policy of the catalog check for the shipped `config.yml`: each value of `modelRoles` and each entry
 * of `retry.fallbackChains`, without `web/` entries, once. Each value is trimmed once and split at commas into
 * trimmed candidates, as the pinned omp does (`normalizeModelPatternList`). The lists must have the pinned shape:
 * `modelRoles` and `retry` maps, `retry.fallbackChains` a map of lists, each value a non-empty string, and each
 * candidate a role alias (`ROLE_ALIAS`) or `<provider>/<rest>`; otherwise the result is the malformed path and its
 * problem. The role aliases are classified first, as the pinned resolver reads them before a concrete selector. A
 * role alias, a comma-separated candidate list, `:auto`, `:inherit`, and a selector with `*` are unsupported; the rest
 * qualify.
 */
function selectorPolicy(config: Json): SelectorPolicy | { readonly malformed: string } {
  const malformed = (path: string, problem: string): { readonly malformed: string } => ({
    malformed: `the shipped config.yml has a malformed ${path}: ${problem}`,
  });
  if (!isObject(config)) return malformed("top level", "it is not a map");
  const values: Array<{ readonly path: string; readonly value: Json }> = [];
  const roles = config["modelRoles"];
  if (roles !== undefined) {
    if (!isObject(roles)) return malformed("modelRoles", "it is not a map");
    for (const [name, value] of Object.entries(roles))
      values.push({ path: `modelRoles.${name}`, value });
  }
  const retry = config["retry"];
  if (retry !== undefined) {
    if (!isObject(retry)) return malformed("retry", "it is not a map");
    const chains = retry["fallbackChains"];
    if (chains !== undefined) {
      if (!isObject(chains)) return malformed("retry.fallbackChains", "it is not a map");
      for (const [name, chain] of Object.entries(chains)) {
        if (!Array.isArray(chain))
          return malformed(`retry.fallbackChains.${name}`, "it is not a list");
        for (const [index, value] of chain.entries())
          values.push({ path: `retry.fallbackChains.${name}[${String(index)}]`, value });
      }
    }
  }
  const qualified = new Set<string>();
  const unsupported = new Set<string>();
  for (const { path, value } of values) {
    const selector = typeof value === "string" ? value.trim() : "";
    if (selector === "") return malformed(path, "it is not a non-empty string");
    if (selector.startsWith("web/")) continue;
    const candidates = selector.split(",").map((candidate) => candidate.trim());
    const aliases = candidates.filter((candidate) => ROLE_ALIAS.test(candidate));
    const shapeless = candidates.find(
      (candidate) => !ROLE_ALIAS.test(candidate) && !SELECTOR_CANDIDATE.test(candidate),
    );
    if (shapeless !== undefined)
      return malformed(path, `${selector} is neither a role alias nor <provider>/<id>`);
    const unchecked =
      candidates.length > 1 ||
      aliases.length > 0 ||
      candidates.some((candidate) => UNSUPPORTED_CANDIDATE.test(candidate));
    (unchecked ? unsupported : qualified).add(selector);
  }
  return { qualified: [...qualified], unsupported: [...unsupported] };
}

// ---------- outcomes ----------

interface CheckOutcome {
  readonly result: Result;
  readonly counts: Readonly<Record<string, number>>;
  readonly reason?: string;
  readonly details?: unknown;
  /** The problems of the release of a folder that a failed provisioning printed; `reason` stays its reason. */
  readonly release?: ReleaseProblem[];
}

function invalid(reason: string, details?: unknown): CheckOutcome {
  return { result: "invalid", counts: {}, reason, details };
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

// ---------- version ----------

/** Check `version`: the trimmed `--version` output must equal `omp/<x.y.z>` exactly, so a prerelease fails. */
async function versionCheck(): Promise<CheckOutcome> {
  return withHome("version", async (home) => {
    const run = await home.omp(["--version"]);
    const stopped = unfinished("--version", run);
    if (stopped !== undefined) return stopped;
    const observed = run.stdout.trim();
    const expected = `omp/${expectedVersion}`;
    return run.code === 0 && observed === expected
      ? { result: "pass", counts: {}, details: { expected, observed } }
      : invalid(`--version printed ${firstLine(observed) || "nothing"}, expected ${expected}`, {
          expected,
          observed,
          ...failure(run),
        });
  });
}

// ---------- config ----------

/** The effective listing of `config list --json`: each setting id with its type and, unless redacted, its value. */
type Listing = Record<string, JsonObject>;

function decodeListing(text: string): Listing | undefined {
  const value = parseJson(text);
  if (value === undefined || !isObject(value)) return undefined;
  const listing: Listing = {};
  for (const [id, entry] of Object.entries(value)) {
    if (!isObject(entry) || typeof entry["type"] !== "string") return undefined;
    listing[id] = entry;
  }
  return listing;
}

interface ConfigDifference {
  readonly key: string;
  readonly sot: Json;
  readonly effective?: Json | undefined;
  readonly reason: string;
}

/**
 * Compares each SoT leaf, and each entry of a SoT map under a record setting, with its effective value. A SoT key
 * without a setting id is a difference. Returns the number of compared values and the differences.
 */
function compareConfig(
  listing: Listing,
  sot: Json,
): { compared: number; differences: ConfigDifference[] } {
  const differences: ConfigDifference[] = [];
  let compared = 0;
  const compare = (key: string, expected: Json, entry: JsonObject, value: Json | undefined) => {
    compared += 1;
    if (!("value" in entry) && value === undefined)
      differences.push({ key, sot: expected, reason: "the listing gives no value" });
    else if (!isDeepStrictEqual(value, expected))
      differences.push({
        key,
        sot: expected,
        effective: value,
        reason: "the effective value differs",
      });
  };
  const walk = (prefix: string, value: Json): void => {
    const entry = listing[prefix];
    if (entry !== undefined) {
      const effective = entry["value"];
      if (entry["type"] === "record" && isObject(value)) {
        for (const [key, expected] of Object.entries(value))
          compare(
            `${prefix}.${key}`,
            expected,
            entry,
            isObject(effective) ? effective[key] : undefined,
          );
      } else compare(prefix, value, entry, effective);
      return;
    }
    if (isObject(value) && Object.keys(value).length > 0) {
      for (const [key, child] of Object.entries(value))
        walk(prefix ? `${prefix}.${key}` : key, child);
      return;
    }
    compared += 1;
    differences.push({ key: prefix, sot: value, reason: "no setting id" });
  };
  walk("", sot);
  return { compared, differences };
}

/** The `effective` map of the report: each setting id with its effective value. */
let effective: JsonObject = {};
/** The `--scope global` listing, kept as evidence of the global layer only. */
let globalLayer: Json = null;

async function configCheck(): Promise<CheckOutcome> {
  const shipped = shippedInput();
  if (!("configText" in shipped)) return shipped;
  return withHome("config", async (home) => {
    writeShippedFiles(home, shipped);
    const list = await home.omp(["config", "list", "--json"]);
    const listStopped = unfinished("config list --json", list);
    if (listStopped !== undefined) return listStopped;
    const listing = list.code === 0 ? decodeListing(list.stdout) : undefined;
    const scoped = await home.omp(["config", "list", "--scope", "global", "--json"]);
    const scopedStopped = unfinished("config list --scope global --json", scoped);
    // When both commands fail, the report keeps the record of each one.
    if (scopedStopped !== undefined)
      return listing === undefined
        ? invalid(scopedStopped.reason ?? "config list --scope global --json did not end", {
            list: failure(list),
            scoped: failure(scoped),
          })
        : scopedStopped;
    const label =
      "global layer (config list --scope global --json): what the global file sets, not effective parity";
    globalLayer =
      scoped.code === 0
        ? {
            label,
            exit: scoped.code,
            listing: parseJson(scoped.stdout) ?? scoped.stdout,
            stderr: scoped.stderr,
          }
        : { label, ...failure(scoped) };
    if (listing === undefined)
      return invalid(
        `config list --json exited ${String(list.code)} without a setting listing: ${firstLine(list.stdout || list.stderr)}`,
        { exit: list.code, stdout: list.stdout, stderr: list.stderr },
      );
    effective = Object.fromEntries(
      Object.entries(listing)
        .filter(([, entry]) => "value" in entry)
        .map(([id, entry]) => [id, entry["value"]]),
    );
    const { compared, differences } = compareConfig(listing, shipped.config);
    return {
      result: differences.length === 0 ? "pass" : "mismatch",
      counts: { compared, differences: differences.length },
      details: { differences },
    };
  });
}

// ---------- rules and discovery ----------

/** The `triggered` and `notTriggered` names and providers of one `ttsr test --json` report. */
interface TtsrReport {
  readonly triggered: readonly TtsrEntry[];
  readonly notTriggered: readonly TtsrEntry[];
}
interface TtsrEntry {
  readonly name: string;
  readonly sourceProvider: Json | undefined;
  readonly path: Json | undefined;
}

/** The report of `ttsr test --json`, or undefined for malformed output or a rule that both lists name. */
function decodeTtsr(text: string): TtsrReport | undefined {
  const value = parseJson(text);
  if (value === undefined || !isObject(value)) return undefined;
  const entries = (list: Json | undefined): TtsrEntry[] | undefined => {
    if (!Array.isArray(list)) return undefined;
    const out: TtsrEntry[] = [];
    for (const item of list) {
      if (!isObject(item) || typeof item["name"] !== "string") return undefined;
      out.push({ name: item["name"], sourceProvider: item["sourceProvider"], path: item["path"] });
    }
    return out;
  };
  const triggered = entries(value["triggered"]);
  const notTriggered = entries(value["notTriggered"]);
  if (triggered === undefined || notTriggered === undefined) return undefined;
  const contradicted = triggered.some((entry) =>
    notTriggered.some((other) => other.name === entry.name),
  );
  return contradicted ? undefined : { triggered, notTriggered };
}

interface RuleCall {
  readonly rule: string;
  readonly expect: "triggered" | "notTriggered";
  readonly call: TriggerToolCall;
}

/** The `ttsr test` arguments of `call`, with `--rule <ruleFile>` when a rule file is given. */
function ttsrArgv(call: TriggerToolCall, ruleFile: string | undefined): string[] {
  return [
    "ttsr",
    "test",
    ...(ruleFile === undefined ? [] : ["--rule", ruleFile]),
    "--source",
    "tool",
    "--tool",
    call.tool,
    "--file",
    "-",
    "--json",
  ];
}

/**
 * Runs `work` on each item with at most `limit` items at a time, and keeps the order of the results. No item starts
 * after `deadline` (a `Date.now()` value) or after `shutdown.cancelled` is set; the result of an item that did not
 * start is undefined.
 */
async function pooled<T, R>(
  items: readonly T[],
  limit: number,
  deadline: number,
  work: (item: T) => Promise<R>,
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = Array.from({ length: items.length });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!shutdown.cancelled && next < items.length && Date.now() < deadline) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The wrong calls and the correct calls of each kit rule, from the shared trigger cases. */
function ruleCalls(): RuleCall[] {
  return TRIGGER_RULE_NAMES.flatMap((rule) => {
    const cases = CASES[rule];
    return [
      ...[...cases.wrong.flatMap(shellCalls), ...(cases.wrongCalls ?? [])].map(
        (call): RuleCall => ({ rule, expect: "triggered", call }),
      ),
      ...[...cases.correct.flatMap(shellCalls), ...(cases.correctCalls ?? [])].map(
        (call): RuleCall => ({ rule, expect: "notTriggered", call }),
      ),
    ];
  });
}

/**
 * Runs `ttsr test` on each call, with `--rule <rulesFolder>/<rule>.md` when `rulesFolder` is given, and judges each
 * valid report with `judge`. Each call keeps its own layout (`toolArgumentText` gives the compact layout by default).
 * A run without a valid report, or a call that did not start before the batch deadline, makes the check invalid.
 */
async function ttsrBatch(
  home: Home,
  calls: readonly RuleCall[],
  rulesFolder: string | undefined,
  judge: (item: RuleCall, report: TtsrReport) => { pass: boolean; entry?: TtsrEntry },
): Promise<CheckOutcome> {
  const deadline = Date.now() + RULE_BATCH_TIMEOUT_MS;
  const outcomes = await pooled(calls, RULE_PARALLELISM, deadline, async (item) => {
    const text = toolArgumentText(item.call);
    const ruleFile = rulesFolder === undefined ? undefined : join(rulesFolder, `${item.rule}.md`);
    const run = await home.omp(ttsrArgv(item.call, ruleFile), text);
    const report = run.code === 0 ? decodeTtsr(run.stdout) : undefined;
    if (report === undefined) return { ...item, text, status: "invalid" as const, ...failure(run) };
    const { pass, entry } = judge(item, report);
    return { ...item, text, entry, status: pass ? ("pass" as const) : ("mismatch" as const) };
  });
  const notRun = calls.filter((_, index) => outcomes[index] === undefined);
  const ran = outcomes.filter((outcome) => outcome !== undefined);
  const invalidRuns = ran.filter((outcome) => outcome.status === "invalid");
  const differences = ran.filter((outcome) => outcome.status === "mismatch");
  const counts = {
    calls: calls.length,
    differences: differences.length,
    invalid: invalidRuns.length,
    ...(notRun.length > 0 ? { notrun: notRun.length } : {}),
  };
  const details = { invalid: invalidRuns, differences, notRun };
  if (notRun.length > 0)
    return {
      result: "invalid",
      counts,
      reason: `${notRun.length} case(s) did not start before the batch deadline`,
      details,
    };
  if (invalidRuns.length > 0)
    return {
      result: "invalid",
      counts,
      reason: `${invalidRuns.length} ttsr test run(s) printed no valid report`,
      details,
    };
  return { result: differences.length === 0 ? "pass" : "mismatch", counts, details };
}

/** The rule files and the plugin link use the checked real path of the plugin folder (`pluginInput`). */
async function rulesCheck(): Promise<CheckOutcome> {
  const input = pluginInput();
  if (!("plugin" in input)) return input;
  return withHome("rules", (home) =>
    ttsrBatch(home, ruleCalls(), join(input.plugin, "rules"), (item, report) => ({
      pass: report[item.expect].some((entry) => entry.name === item.rule),
    })),
  );
}

async function discoveryCheck(): Promise<CheckOutcome> {
  const shipped = shippedInput();
  if (!("configText" in shipped)) return shipped;
  const input = pluginInput();
  if (!("plugin" in input)) return input;
  return withHome("discovery", async (home) => {
    writeShippedFiles(home, shipped);
    const link = await home.omp(["plugin", "link", input.plugin]);
    const linkStopped = unfinished("plugin link", link);
    if (linkStopped !== undefined) return linkStopped;
    if (link.code !== 0)
      return invalid(
        `plugin link exited ${String(link.code)}: ${firstLine(link.stderr || link.stdout)}`,
        { link: failure(link) },
      );
    const calls = TRIGGER_RULE_NAMES.flatMap((rule): RuleCall[] => {
      const cases = CASES[rule];
      const wrong = [...cases.wrong.flatMap(shellCalls), ...(cases.wrongCalls ?? [])][0];
      const correct = [...cases.correct.flatMap(shellCalls), ...(cases.correctCalls ?? [])][0];
      return [
        ...(wrong === undefined ? [] : [{ rule, expect: "triggered" as const, call: wrong }]),
        ...(correct === undefined
          ? []
          : [{ rule, expect: "notTriggered" as const, call: correct }]),
      ];
    });
    return ttsrBatch(home, calls, undefined, (item, report) => {
      const entry = report[item.expect].find((listed) => listed.name === item.rule);
      return {
        pass: entry !== undefined && entry.sourceProvider === PLUGIN_SOURCE_PROVIDER,
        ...(entry === undefined ? {} : { entry }),
      };
    });
  });
}

// ---------- catalog ----------

interface CatalogRow {
  readonly provider: string;
  readonly id: string;
  readonly thinking: readonly string[] | null;
}

function decodeCatalog(text: string): CatalogRow[] | undefined {
  const value = parseJson(text);
  if (value === undefined || !isObject(value) || !Array.isArray(value["models"])) return undefined;
  const rows: CatalogRow[] = [];
  for (const row of value["models"]) {
    if (!isObject(row) || typeof row["provider"] !== "string" || typeof row["id"] !== "string")
      return undefined;
    const thinking = row["thinking"];
    rows.push({
      provider: row["provider"],
      id: row["id"],
      thinking: Array.isArray(thinking)
        ? thinking.filter((level): level is string => typeof level === "string")
        : null,
    });
  }
  return rows;
}

/** The stderr lines that name `config.yml` or `models.yml`. */
function configLines(stderr: string): string[] {
  return stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("config.yml") || line.includes("models.yml"));
}

/**
 * The catalog check: the selector policy of the shipped snapshot (`selectorPolicy`) before any home, `models --json`
 * in an empty control home, then with the shipped files. Each qualified selector is `exact`, `mismatch`, or
 * `unavailable` by the rows of its provider; each unsupported selector is `unsupported`, which makes the check at
 * best `unavailable`.
 */
async function catalogCheck(): Promise<CheckOutcome> {
  const input = shippedInput();
  if (!("configText" in input)) return input;
  const policy = selectorPolicy(input.config);
  if ("malformed" in policy) return invalid(policy.malformed);
  if (policy.qualified.length + policy.unsupported.length === 0)
    return invalid(
      "the shipped config.yml names no model selector in modelRoles or retry.fallbackChains",
    );
  let controlRows: CatalogRow[] | undefined;
  let controlDetails: { exit: ExitStatus; stderr: string } | undefined;
  // The control is judged inside its home, so a failed removal of the home keeps the failure record of the control.
  const controlOutcome = await withHome("catalog-control", async (home) => {
    const control = await home.omp(["models", "--json"]);
    const stopped = unfinished("the control models --json", control);
    if (stopped !== undefined) return stopped;
    controlRows = control.code === 0 ? decodeCatalog(control.stdout) : undefined;
    if (controlRows === undefined)
      return invalid(
        `the control models --json exited ${String(control.code)} without a valid catalog: ${firstLine(control.stderr || control.stdout)}`,
        { control: failure(control) },
      );
    controlDetails = { exit: control.code, stderr: control.stderr };
    return { result: "pass", counts: {} };
  });
  const control = controlDetails;
  if (controlOutcome.result !== "pass" || controlRows === undefined || control === undefined)
    return controlOutcome;
  const known = new Set(configLines(control.stderr));
  return withHome("catalog-shipped", async (home) => {
    writeShippedFiles(home, input);
    const shipped = await home.omp(["models", "--json"]);
    const stopped = unfinished("the shipped models --json", shipped);
    if (stopped !== undefined) return stopped;
    const rows = shipped.code === 0 ? decodeCatalog(shipped.stdout) : undefined;
    const rejectedLines = configLines(shipped.stderr).filter((line) => !known.has(line));
    const base = {
      control: { ...control, valid: true },
      shipped:
        rows === undefined ? failure(shipped) : { exit: shipped.code, stderr: shipped.stderr },
    };
    if (rows === undefined || rejectedLines.length > 0)
      return {
        result: "mismatch",
        counts: { rejected: 1 },
        reason: "config-rejected",
        details: { ...base, reason: "config-rejected", lines: rejectedLines },
      };
    const qualified = policy.qualified.map((selector) => {
      const match = SELECTOR.exec(selector);
      const [, provider = "", id = "", level] = match ?? [];
      const providerRows = rows.filter((row) => row.provider === provider);
      const row = providerRows.find((candidate) => candidate.id === id);
      const status =
        providerRows.length === 0
          ? "unavailable"
          : row === undefined || (level !== undefined && !(row.thinking ?? []).includes(level))
            ? "mismatch"
            : "exact";
      const reason =
        status === "unavailable"
          ? "missing login: the catalog has no row of the provider"
          : status === "mismatch"
            ? row === undefined
              ? "the provider has rows, but not this id"
              : `the thinking ladder ${JSON.stringify(row.thinking)} lacks ${String(level)}`
            : "";
      return { selector, status, reason };
    });
    const selectors = [
      ...qualified,
      ...policy.unsupported.map((selector) => ({
        selector,
        status: "unsupported",
        reason:
          "the gate does not qualify a role alias, a candidate list, :auto, :inherit, or a selector with *",
      })),
    ];
    const count = (status: string): number =>
      selectors.filter((item) => item.status === status).length;
    const counts = {
      selectors: selectors.length,
      exact: count("exact"),
      mismatch: count("mismatch"),
      unavailable: count("unavailable"),
      unsupported: count("unsupported"),
    };
    const result: Result =
      counts.mismatch > 0
        ? "mismatch"
        : counts.unavailable > 0 || counts.unsupported > 0
          ? "unavailable"
          : "pass";
    return { result, counts, details: { ...base, selectors } };
  });
}

// ---------- approval and smoke ----------

/**
 * Runs the SDK approval check of this checkout (`cli/sdk-check/approval-check.ts`) in a staged copy. A checkout
 * without `cli/sdk-check/bun.lock` is invalid, and an SDK pin other than `--omp-version` is unavailable; neither
 * starts an install. The stage holds only `SDK_STAGE_FILES`, so no registry configuration of the checkout applies,
 * and the Bun processes get only the allowlisted variables and an empty home folder.
 */
async function approvalCheck(): Promise<CheckOutcome> {
  if (!existsSync(join(repo, SDK_CHECK_DIR, "bun.lock")))
    return invalid("cli/sdk-check/bun.lock is missing, so no install ran");
  let sources: string[];
  let pinned: Json | undefined;
  try {
    sources = SDK_STAGE_FILES.map(checkoutFile);
    const manifest = parseJson(readFileSync(checkoutFile(SDK_STAGE_FILES[0]!), "utf8"));
    const devDependencies =
      manifest !== undefined && isObject(manifest) ? manifest["devDependencies"] : undefined;
    pinned =
      devDependencies !== undefined && isObject(devDependencies) ? devDependencies[SDK] : undefined;
  } catch (error) {
    return invalid(
      `the SDK check files cannot be staged: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof pinned !== "string" || !/^\d+\.\d+\.\d+$/.test(pinned))
    return invalid(`cli/sdk-check/package.json does not pin ${SDK} to one exact x.y.z version`, {
      pinned: pinned ?? null,
    });
  if (pinned !== expectedVersion)
    return {
      result: "unavailable",
      counts: {},
      reason: `the SDK check pins ${SDK} ${pinned}, not ${expectedVersion}`,
    };
  return withHome("approval", async (home) => {
    const stage = join(home.folder, "checkout");
    for (const [index, file] of SDK_STAGE_FILES.entries()) {
      mkdirSync(dirname(join(stage, file)), { recursive: true });
      copyFileSync(sources[index]!, join(stage, file));
    }
    const sdkHome = join(home.folder, "sdk-home");
    mkdirSync(sdkHome);
    const env: NodeJS.ProcessEnv = { HOME: sdkHome };
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && (SDK_ENV_ALLOWLIST.includes(key) || key.startsWith("LC_")))
        env[key] = value;
    }
    const cwd = join(stage, SDK_CHECK_DIR);
    const install = await runProgram("bun", ["install", "--no-env-file", "--frozen-lockfile"], {
      cwd,
      env,
      owner: home.owner,
    });
    if (install.code !== 0)
      return invalid(`bun install of the locked SDK check exited ${String(install.code)}`, {
        install,
      });
    const check = await runProgram("bun", ["--no-env-file", "approval-check.ts"], {
      cwd,
      env,
      owner: home.owner,
    });
    const checkStopped = unfinished("approval-check.ts", check);
    if (checkStopped !== undefined) return checkStopped;
    const { ok, line } = approvalResult(check.code === 0, check.stdout);
    const count = APPROVAL_COUNT.exec(line);
    const details = { exit: check.code, stdout: check.stdout, stderr: check.stderr };
    if (count === null)
      return invalid(`the SDK approval check printed no valid count line: ${line}`, details);
    const counts = { cases: Number(count[1]), differences: Number(count[2]) };
    if (ok) return { result: "pass", counts, details };
    if (counts.differences > 0) return { result: "mismatch", counts, reason: line, details };
    return invalid(`the SDK approval check exited ${String(check.code)}: ${line}`, details);
  });
}

/** The result of one smoke mode in the report. */
interface SmokeMode {
  readonly mode: string;
  readonly status: Result;
  readonly exit?: RunResult["code"];
  readonly failures?: string[];
  readonly stdout?: string;
  readonly stderr?: string;
  /** What the gate sent to the process of the driver, and why it could not stop it, when it could not. */
  readonly sent?: string;
  readonly stopReason?: string;
  readonly provision?: Failure | string;
  /**
   * The `scratch new` call of a scratch folder that the gate cannot use: the bounded check refused it, or an
   * interruption came before or during that check.
   */
  readonly launcher?: Failure;
  /**
   * One `present after driver exit <path>` line for each folder of the driver that still exists, and one
   * `not confirmed gone after driver exit <path> (<code>)` line for each folder whose lookup failed.
   */
  readonly present?: string[];
  readonly release?: ReleaseProblem[];
}

/**
 * Runs one V6 mode. Before the driver starts, the gate makes its scratch folder with the checkout launcher, then its
 * private registry folder (`provisionRegistry`), and then, for the first mode that gets this far, the plugin snapshot
 * (`snapshotOnce`); when one fails, the mode is invalid and the gate releases the folders of the mode. It passes both
 * folders to the driver (`--scratch`, `--registry`), which owns them from its spawn, and the checked real path of the
 * plugin snapshot (`--plugin`), which the driver links or copies and which stays a folder of the gate. A process group
 * of the driver that is not confirmed empty, or any end of a started driver other than exit 0 or 1 (exit 3, 130, 143,
 * another code, a signal, or a timeout), holds the snapshot (`onEnd`). The gate never removes
 * the folders of the driver, and it reads only the exit status of the driver: 0 passed with a complete cleanup, 1 a
 * mismatch after a complete cleanup, and any other status or a signal is invalid. Each folder that is not confirmed
 * gone after the driver exit (`pathState`) makes the mode invalid and is reported as `present after driver exit
 * <path>`, or with the failed lookup; a sweep that sends no signal then reports the processes of the mode that still
 * run. A driver that did not start leaves its folders to the gate.
 */
async function smokeMode(
  mode: (typeof SMOKE_MODES)[number],
  snapshotOnce: () => Promise<Snapshot | CheckOutcome>,
): Promise<SmokeMode> {
  const marker = `${runId}-smoke-${mode}`;
  const scratchFolder = await provisionFolder("omp-smoke");
  switch (scratchFolder.kind) {
    case "launcher":
    case "unusable": {
      const release = await releaseFolders(
        scratchFolder.folder === undefined ? [] : [scratchFolder.folder],
        [marker],
      );
      return {
        mode,
        status: "invalid",
        ...(scratchFolder.kind === "launcher"
          ? { provision: scratchFolder.launcher }
          : {
              provision: unusableFolder(scratchFolder.problem),
              launcher: scratchFolder.launcher,
            }),
        ...(release.length === 0 ? {} : { release }),
      };
    }
    case "made":
      break;
  }
  // After an interruption the registry step reads nothing and makes no folder (`provisionRegistry`); its result
  // settles with no step in between at which the signal handler could run, so a made folder means no interruption.
  const registry = await provisionRegistry();
  if (registry.folder === undefined) {
    const release = await releaseFolders([scratchFolder.folder], [marker]);
    return {
      mode,
      status: "invalid",
      provision: registry.failure ?? "no registry folder was made",
      ...(release.length === 0 ? {} : { release }),
    };
  }
  const folders = [scratchFolder.folder, registry.folder];
  const snapshot = await snapshotOnce();
  if (!("folder" in snapshot)) {
    const release = await releaseFolders(folders, [marker]);
    return {
      mode,
      status: "invalid",
      provision: `no plugin snapshot: ${snapshot.reason ?? "it was not made"}`,
      ...(release.length === 0 ? {} : { release }),
    };
  }
  const run = await runProgram(
    process.execPath,
    [
      smokeScript,
      ...(mode === "load" ? [] : [mode]),
      "--repo",
      repo,
      "--omp",
      omp,
      "--plugin",
      snapshot.plugin,
      "--scratch",
      scratchFolder.folder,
      "--registry",
      registry.folder,
    ],
    {
      cwd: repo,
      env: process.env,
      timeoutMs: SMOKE_TIMEOUT_MS,
      graceMs: SMOKE_GRACE_MS,
      // The driver reads the snapshot, so a group that is not confirmed empty holds it too.
      owner: { marker, folders: [...folders, snapshot.folder] },
      // From its spawn, the driver owns both of its folders; the snapshot stays a folder of the gate.
      onSpawn: () => {
        for (const folder of folders) shutdown.folders.delete(folder);
      },
      // Only exits 0 and 1 attest a complete cleanup of the driver. Any other status (3, 130, 143, another code, a
      // signal, a timeout) can leave a process that reads the snapshot, so it holds the snapshot before the result
      // settles.
      onEnd: (code) => {
        if (code !== 0 && code !== 1)
          hold(
            snapshot.folder,
            `the driver of the ${mode} mode ended with ${String(code)}, which does not attest a complete cleanup`,
          );
      },
    },
  );
  const stop = {
    sent: run.sent,
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
  };
  const unused = folders.filter((folder) => shutdown.folders.has(folder));
  if (unused.length > 0) {
    const release = await releaseFolders(unused, [marker]);
    return {
      mode,
      status: "invalid",
      exit: run.code,
      stdout: run.stdout,
      stderr: run.stderr,
      ...stop,
      ...(release.length === 0 ? {} : { release }),
    };
  }
  // The lookups race the sweep cutoff: one that does not settle by then counts as not confirmed gone.
  const cutoff = Date.now() + SWEEP_CUTOFF_MS;
  const states = await Promise.all(folders.map((folder) => pathState(folder, cutoff)));
  const present = folders.filter((_, index) => states[index]!.kind !== "absent");
  const sweep =
    present.length === 0
      ? undefined
      : await sweepRun({ markers: [marker], folders: present }, cutoff);
  const release: ReleaseProblem[] =
    sweep === undefined ? [] : [{ sweep }, ...present.map((folder) => ({ folder, kept: sweep }))];
  const failures = run.stdout.split("\n").filter((line) => line.startsWith("FAIL"));
  return {
    mode,
    status:
      present.length > 0
        ? "invalid"
        : run.code === 0
          ? "pass"
          : run.code === 1
            ? "mismatch"
            : "invalid",
    exit: run.code,
    failures,
    ...(run.code === 0 ? {} : { stdout: run.stdout, stderr: run.stderr, ...stop }),
    ...(present.length === 0
      ? {}
      : {
          present: folders.flatMap((folder, index) => {
            const state = states[index]!;
            return state.kind === "absent"
              ? []
              : [
                  state.kind === "unconfirmed"
                    ? `not confirmed gone after driver exit ${folder} (${state.code})`
                    : `present after driver exit ${folder}`,
                ];
          }),
        }),
    ...(release.length === 0 ? {} : { release }),
  };
}

/** The checked private copy of the plugin folder (`plugin`) and the scratch folder that holds it (`folder`). */
interface Snapshot {
  readonly plugin: string;
  readonly folder: string;
}

/** The problem of the symbolic link `path` in the plugin folder `source`: it names a target outside `source`. */
function linkProblem(source: string, path: string): string {
  let target: string | undefined;
  try {
    target = realpathSync(path);
  } catch {
    target = undefined;
  }
  return target === undefined || insideFolder(source, target)
    ? `${path} is a symbolic link`
    : `${path} is a symbolic link that resolves outside the plugin folder`;
}

/**
 * Copies the folder `at` of the checked plugin folder `source` (a real path) to the same place below the new folder
 * `target`, by an `lstat` walk from `source`. Each folder must be a folder, not a link, whose real path is its path
 * below `source`, so no linked folder above it leads outside. Each file is opened without following a link
 * (`O_NOFOLLOW`) and must be the regular file that the walk saw; its bytes and mode go to the copy. Each folder of the
 * copy is made private and writable (0700) and filled first; only then does it get the read and search modes of its
 * source, still with all access for the user, so a source folder such as 0555 neither blocks its own copy nor the
 * removal of the snapshot. As the walk recurses, the deepest folders get their modes first. A link or a special file
 * fails the copy, and the problem says when a link resolves outside `source`. Returns the problem, or undefined.
 */
function copyPluginTree(source: string, target: string, at: string = source): string | undefined {
  const stat = lstatSync(at);
  if (stat.isSymbolicLink()) return linkProblem(source, at);
  if (!stat.isDirectory()) return `${at} is not a folder`;
  if (realpathSync(at) !== at) return `${at} resolves outside the plugin folder`;
  const copy = join(target, relative(source, at));
  mkdirSync(copy, { mode: 0o700 });
  for (const name of readdirSync(at)) {
    const path = join(at, name);
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return linkProblem(source, path);
    if (entry.isDirectory()) {
      const problem = copyPluginTree(source, target, path);
      if (problem !== undefined) return problem;
      continue;
    }
    if (!entry.isFile()) return `${path} is neither a regular file nor a folder`;
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(descriptor);
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino)
        return `${path} changed while the gate copied the plugin folder`;
      writeFileSync(join(target, relative(source, path)), readFileSync(descriptor), {
        flag: "wx",
        mode: opened.mode & 0o777,
      });
    } finally {
      closeSync(descriptor);
    }
  }
  chmodSync(copy, (stat.mode & 0o777) | 0o700);
  return undefined;
}

/**
 * Copies the checked plugin folder `plugin` (its real path, from `pluginInput`) into a private scratch folder
 * (`omp-qualify-plugin`) by an `lstat` walk (`copyPluginTree`), and checks the copy as the source was checked
 * (`pluginInput` with the scratch folder), so a change of the checkout between modes cannot reach a driver: every
 * smoke mode links or copies this snapshot. Returns the snapshot and its scratch folder, or the invalid outcome.
 */
async function pluginSnapshot(plugin: string): Promise<Snapshot | CheckOutcome> {
  const provision = await provisionFolder("omp-qualify-plugin");
  switch (provision.kind) {
    case "launcher": {
      const release =
        provision.folder === undefined ? [] : await releaseFolders([provision.folder], [runId]);
      return invalid("./docks-kit scratch new failed for the plugin snapshot", {
        created: provision.launcher,
        release,
      });
    }
    case "unusable": {
      const release = await releaseFolders([provision.folder], [runId]);
      return invalid(
        `the plugin snapshot folder that ./docks-kit scratch new printed cannot be used: ${provision.problem}`,
        { launcher: provision.launcher, release },
      );
    }
    case "made":
      break;
  }
  const { folder } = provision;
  const copy = join(folder, "plugin");
  let problem: string | undefined;
  try {
    problem = copyPluginTree(plugin, copy);
  } catch (error) {
    problem = `the plugin snapshot cannot be made: ${errorCode(error)}`;
  }
  if (problem !== undefined) {
    const release = await releaseFolders([folder], [runId]);
    return invalid(problem, { release });
  }
  const checked = pluginInput({ path: copy, folder });
  if (!("plugin" in checked)) {
    const release = await releaseFolders([folder], [runId]);
    return release.length === 0 ? checked : { ...checked, details: { release } };
  }
  return { plugin: checked.plugin, folder };
}

/**
 * Runs each V6 mode (`smokeMode`) after the check of the plugin input (`pluginInput`), on a checked private snapshot
 * of the plugin folder (`pluginSnapshot`). The gate makes the snapshot once, right before the first mode whose own
 * folders exist, so a run whose modes make no folder makes no snapshot. The snapshot is a folder of the gate that each
 * mode uses: a mode that ends with a process group not confirmed empty, or whose started driver ends other than with
 * exit 0 or 1, holds it, and
 * the gate never removes it then. Otherwise the gate releases it after the last mode (`releaseFolders`), after a
 * sweep for the processes of the smoke modes. A snapshot that stays makes the check invalid. A run that an
 * interruption stopped before each selected mode ended is invalid; the report keeps the results of the modes that
 * ended.
 */
async function smokeCheck(): Promise<CheckOutcome> {
  if (shutdown.cancelled) return invalid("the run was interrupted before the check started");
  const input = pluginInput();
  if (!("plugin" in input)) return input;
  const snapshot: { made?: Promise<Snapshot | CheckOutcome> } = {};
  const snapshotOnce = (): Promise<Snapshot | CheckOutcome> =>
    (snapshot.made ??= pluginSnapshot(input.plugin));
  const modes: SmokeMode[] = [];
  for (const mode of SMOKE_MODES) {
    if (shutdown.cancelled) break;
    modes.push(
      parsed["no-talk"] === true && TALK_MODES.includes(mode)
        ? { mode, status: "unavailable" }
        : await smokeMode(mode, snapshotOnce),
    );
  }
  const made = await snapshot.made;
  const snapshotRelease =
    made !== undefined && "folder" in made
      ? await releaseFolders([made.folder], [`${runId}-smoke`])
      : [];
  const count = (status: Result): number => modes.filter((item) => item.status === status).length;
  const counts = {
    modes: modes.length,
    pass: count("pass"),
    mismatch: count("mismatch"),
    invalid: count("invalid"),
    unavailable: count("unavailable"),
  };
  const snapshotDetails =
    made === undefined
      ? {}
      : !("folder" in made)
        ? { snapshot: made }
        : snapshotRelease.length === 0
          ? {}
          : { snapshot: { folder: made.folder, release: snapshotRelease } };
  if (shutdown.cancelled)
    return {
      result: "invalid",
      counts,
      reason: `the run was interrupted after ${modes.length} of ${SMOKE_MODES.length} modes`,
      details: { modes, ...snapshotDetails },
    };
  if (made !== undefined && "folder" in made && snapshotRelease.length > 0)
    return {
      result: "invalid",
      counts,
      reason: `could not release the plugin snapshot folder ${made.folder}`,
      details: { modes, ...snapshotDetails },
    };
  const result: Result =
    counts.invalid > 0
      ? "invalid"
      : counts.mismatch > 0
        ? "mismatch"
        : counts.unavailable > 0
          ? "unavailable"
          : "pass";
  return { result, counts, details: { modes, ...snapshotDetails } };
}

// ---------- run ----------

const RUNNERS: Readonly<Record<(typeof CHECKS)[number], () => Promise<CheckOutcome>>> = {
  config: configCheck,
  rules: rulesCheck,
  discovery: discoveryCheck,
  catalog: catalogCheck,
  approval: approvalCheck,
  smoke: smokeCheck,
};

/** Printed text with the checkout, scratch, and home paths shown as `<checkout>`, `<scratch>`, and `<home>`. */
function redact(text: string): string {
  let out = text.replaceAll(repo, "<checkout>");
  for (const root of scratchRoots) out = out.replaceAll(root, "<scratch>");
  return out.replaceAll(homedir(), "<home>");
}

function summaryLine(name: CheckName, outcome: CheckOutcome): string {
  const counts = Object.entries(outcome.counts).map(([key, value]) => `${key}=${value}`);
  return redact([outcome.result.toUpperCase(), name, ...counts].join(" "));
}

/** The error code of a failed file system call, without its message, which names paths. */
function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "no error code";
}

/**
 * Writes the report as a private file (mode 0600): a temporary file that this run creates under a fresh name, written
 * in full, then renamed into place, so the report never follows a link at its path. When a step fails, it removes
 * only a temporary file that this run created and prints the step and the error code on standard error, without
 * paths. Returns false then.
 */
function writeReport(path: string, report: Readonly<Record<string, unknown>>): boolean {
  let step = "create the report folder";
  let temporary: string | undefined;
  let descriptor: number | undefined;
  try {
    const reportPath = resolve(path);
    mkdirSync(dirname(reportPath), { recursive: true });
    step = "create the temporary file";
    const candidate = join(
      dirname(reportPath),
      `.${basename(reportPath)}.${String(process.pid)}.tmp`,
    );
    descriptor = openSync(candidate, "wx", 0o600);
    temporary = candidate;
    step = "write the temporary file";
    const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`);
    for (let written = 0; written < bytes.length;) {
      const count = writeSync(descriptor, bytes, written, bytes.length - written);
      if (count <= 0) throw new Error("the write made no progress");
      written += count;
    }
    step = "close the temporary file";
    closeSync(descriptor);
    descriptor = undefined;
    step = "rename the temporary file into place";
    renameSync(temporary, reportPath);
    return true;
  } catch (error) {
    let cleanup = "";
    if (descriptor !== undefined)
      try {
        closeSync(descriptor);
      } catch (closeError) {
        cleanup += `; the close of the temporary file failed with ${errorCode(closeError)}`;
      }
    if (temporary !== undefined)
      try {
        unlinkSync(temporary);
      } catch (removeError) {
        cleanup += `; the removal of the temporary file failed with ${errorCode(removeError)}`;
      }
    console.error(
      `the report could not be written: ${step} failed with ${errorCode(error)}${cleanup}`,
    );
    return false;
  }
}

const outcomes = new Map<CheckName, CheckOutcome>();

/** The fields of the report beside the exit code. */
function reportFields(launcherVersion: string | null): Record<string, unknown> {
  return {
    omp,
    ompVersion: expectedVersion,
    launcher: { path: launcher, version: launcherVersion },
    checks: Object.fromEntries(outcomes),
    effective,
    globalLayer,
  };
}

/** The check that runs now: its name and its outcome, which an interruption also waits for and reports. */
let active: { readonly name: CheckName; readonly outcome: Promise<CheckOutcome> } | undefined;
/** The interruption waits at most this long for the active check to give its stopped result. */
const ACTIVE_WAIT_MS = 60_000;

/**
 * On SIGINT or SIGTERM: set `shutdown.cancelled`, so no program and no check starts; end each running program on the
 * path of its deadline (`LiveProgram.interrupt`: the stop of its own process by `stopLeader` after its identity
 * check, SIGTERM, its grace time, SIGKILL, then the wait for its process group, which keeps the folders of its owner
 * when the group is not confirmed empty); release each folder of the run (`releaseFolders`, which keeps a held
 * folder and sweeps without a signal); wait for the stopped result of the active check and for each release that
 * runs; then write the report when `--report` is given, with the active result and each cleanup problem, and exit
 * with 130 or 143. A cleanup problem does not stop the next step. The messages on standard error name no path; the
 * report keeps the details.
 */
async function interrupt(signal: NodeJS.Signals, code: number): Promise<never> {
  shutdown.cancelled = true;
  shutdown.stop.abort();
  console.error(
    `${signal}: stopping the running programs and removing the scratch folders of the run`,
  );
  const problems: unknown[] = [];
  const programs = [...shutdown.programs];
  for (const program of programs) program.interrupt();
  // An interruption that finds a launcher call in flight holds it: the folder that it made or may have made stays.
  // Each one gets the stop of its runner, whose lowered deadline also shortens a group wait that already runs, and
  // settles within the grace time; a `scratch new` that printed a path records the folder, held, before the release
  // reads the folders of the run.
  const calls = [...shutdown.calls];
  for (const call of calls) {
    if (!call.held) {
      call.held = true;
      call.reason = "it was in flight when the run was interrupted";
    }
    call.abort(Date.now() + GRACE_MS);
  }
  await Promise.allSettled(calls.map((call) => call.settled));
  // Each held call is a problem, with the failure of its runner apart from the hold reason. A `scratch new` that
  // printed no folder can have made one whose path is not known.
  for (const call of shutdown.calls)
    problems.push({
      call: call.label,
      held: call.held ? call.reason : "it was still in flight after its stop",
      ...(call.runner === undefined ? {} : { runner: call.runner }),
      ...(call.folder !== undefined
        ? { folder: call.folder }
        : call.label.startsWith("scratch new ")
          ? { folder: "not known: the call printed no folder path" }
          : {}),
    });
  const ended = await Promise.all(programs.map((program) => program.settled));
  for (const [index, result] of ended.entries())
    if (result.code === "not-stopped")
      problems.push({
        pgid: programs[index]!.pgid,
        sent: result.sent,
        ...(result.stopReason === undefined ? {} : { reason: result.stopReason }),
      });
  problems.push(...(await releaseFolders([...shutdown.folders], [runId])));
  const activeOutcome =
    active === undefined
      ? undefined
      : await Promise.race([
          active.outcome,
          new Promise<undefined>((done) => setTimeout(() => done(undefined), ACTIVE_WAIT_MS)),
        ]);
  if (active !== undefined)
    outcomes.set(
      active.name,
      activeOutcome ?? invalid("the check did not end after the interruption"),
    );
  problems.push(...(await releaseFolders([...shutdown.folders], [runId])));
  await Promise.allSettled([...shutdown.pending]);
  if (problems.length > 0)
    console.error(`${problems.length} cleanup problem(s); a --report file keeps the details`);
  if (parsed.report !== undefined)
    writeReport(parsed.report, {
      ...reportFields(null),
      interrupted: { signal, problems },
      exitCode: code,
    });
  process.exit(code);
}

let interruption: Promise<never> | undefined;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)
  process.on(signal, () => {
    interruption ??= interrupt(signal, code);
  });

/** Runs one check as the active check, and records and prints its outcome unless the run was interrupted. */
async function runCheck(name: CheckName, run: () => Promise<CheckOutcome>): Promise<CheckOutcome> {
  active = { name, outcome: run() };
  const outcome = await active.outcome;
  if (interruption !== undefined) await interruption;
  active = undefined;
  outcomes.set(name, outcome);
  console.log(summaryLine(name, outcome));
  return outcome;
}

const version = await runCheck("version", versionCheck);
if (version.result === "pass") for (const name of selected) await runCheck(name, RUNNERS[name]);
const launcherRun = await launcherCall(["--version"]);
const launcherVersion = firstLine(launcherRun.stdout);
if (interruption !== undefined) await interruption;
console.log(`launcher ./docks-kit ${launcherVersion}`);

const results = [...outcomes.values()].map((outcome) => outcome.result);
const exitCode = results.some((result) => result === "mismatch" || result === "invalid")
  ? 1
  : results.some((result) => result === "unavailable")
    ? 3
    : 0;
if (
  parsed.report !== undefined &&
  !writeReport(parsed.report, { ...reportFields(launcherVersion), exitCode })
)
  process.exit(1);
process.exit(exitCode);
