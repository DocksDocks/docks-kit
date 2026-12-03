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
 * (missing, malformed, or unexpected output). Each program runs in its own process group, with the run marker of
 * this run in its environment (`processSweep.ts`). At its deadline, or on SIGINT or SIGTERM, the group gets SIGTERM,
 * a grace time (30 s for a smoke mode, so that the V6 driver removes its own folders, and 5 s for the others), then
 * SIGKILL, and the gate waits until the group is gone. The gate makes the scratch folder and the private registry
 * folder of each smoke mode itself before the driver starts. Before it removes a folder, the gate ends each process
 * with the run marker or with a HOME in the folder, such as the omp worker daemon; when it cannot confirm that none
 * is left, the folder stays and the check is invalid. On SIGINT or SIGTERM, no new program starts, the gate does the
 * same for each folder of the run, and it exits with 130 or 143.
 *
 * The command prints one summary line per check (`PASS`, `MISMATCH`, `UNAVAILABLE`, or `INVALID`, the check name,
 * and its counts) and `launcher ./docks-kit <version>`. Printed text shows the checkout, scratch, and home paths as
 * `<checkout>`, `<scratch>`, and `<home>`; the `--report` file (mode 0600) keeps the full paths, each detail, and the
 * `effective` map of setting id to value. Exit 0 when every check passes, 1 on a mismatch or an invalid result,
 * 2 on a usage error or on Windows, and 3 when every other check passes and one or more are unavailable.
 */
if (process.platform === "win32") {
  console.log("omp-qualify.ts runs on Linux and macOS only");
  process.exit(2);
}

import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { parse } from "yaml";

import { engineHome } from "../src/engine-native/home.ts";
import { isObject, type Json, parseJson } from "../src/engine-native/jq.ts";
import { allowedRemovalRoots, scratchRoot } from "../src/engine-native/scratch.ts";
import type { JsonObject } from "../src/engine-native/sharedTypes";
import { approvalResult, SDK } from "./sdk-check.ts";
import { CASES, shellCalls } from "../test/lib/ompTriggerCases.ts";
import {
  TRIGGER_RULE_NAMES,
  toolArgumentText,
  type TriggerToolCall,
} from "../test/lib/ompTriggerRules.ts";
import { RUN_MARKER, sweepRun } from "../../.agents/skills/verify/scripts/processSweep.ts";
import { socketFileName, sunPathFault } from "../talk/transport/endpoint.ts";

const USAGE =
  "usage: bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z> [--checks <list>] [--no-talk] [--report <file>]";
const CHECKS = ["config", "rules", "discovery", "catalog", "approval", "smoke"] as const;
type CheckName = "version" | (typeof CHECKS)[number];
type Result = "pass" | "mismatch" | "unavailable" | "invalid";

const repo = resolve(import.meta.dirname, "..", "..");
const launcher = join(repo, "docks-kit");
const smokeScript = join(repo, ".agents", "skills", "verify", "scripts", "omp-smoke.ts");
const rulesDir = join(repo, "SoT", ".omp", "plugin", "rules");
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
/** The smoke modes of V6 can each take minutes on a slow host. */
const SMOKE_TIMEOUT_MS = 1_800_000;
/** After its exit, a process gets this long to close its output pipes; a descendant can keep them open. */
const DRAIN_MS = 2_000;
/** A process group that the gate stops gets this long to end after SIGTERM, before SIGKILL. */
const GRACE_MS = 5_000;
/**
 * The grace time of a smoke mode: after SIGTERM, the V6 driver stops its own processes and removes its folders
 * through the checkout launcher before it exits; the processes that carry its run marker get the same time.
 */
const SMOKE_GRACE_MS = 30_000;
/** After SIGKILL, the gate waits at most this long for the process group to end. */
const KILL_WAIT_MS = 5_000;
/** At most this many `ttsr test` processes run at a time. */
const RULE_PARALLELISM = 8;
/** No new `ttsr test` case of the `rules` or `discovery` check starts after this time; the rest count as not run. */
const RULE_BATCH_TIMEOUT_MS = 1_200_000;
/** The `sourceProvider` of a rule from a linked plugin in the `ttsr test` report. */
const PLUGIN_SOURCE_PROVIDER = "omp-plugins";
/** A model selector: `provider/id` with an optional thinking level. */
const SELECTOR = /^([^/]+)\/(.+?)(?::(off|minimal|low|medium|high|xhigh|max))?$/;
const SMOKE_MODES = ["load", "hooks", "agents", "talk", "talk-ui"] as const;
/** The name prefix of the private talk registry folder of a smoke mode, as the V6 driver makes it when it runs alone. */
const REGISTRY_PREFIX = "dkt-";
/** The largest process id (`PID_MAX_LIMIT` of 64-bit Linux), for the longest socket name in a registry folder. */
const LARGEST_PID = 4_194_304;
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
 * its process group did not end after SIGKILL, and `not-started` when the run was interrupted before it started.
 */
type ExitStatus = number | null | "timeout" | "not-stopped" | "not-started";

interface RunResult {
  readonly code: ExitStatus;
  readonly stdout: string;
  readonly stderr: string;
}

/** A failed program, as the local report keeps it: the exit status and both output streams. */
interface Failure {
  readonly exit: ExitStatus;
  readonly stdout: string;
  readonly stderr: string;
}

function failure(run: RunResult): Failure {
  return { exit: run.code, stdout: run.stdout, stderr: run.stderr };
}

/** The failure record of a launcher call; a start error goes after the standard error text. */
function launcherFailure(result: SpawnSyncReturns<string>): Failure {
  return {
    exit: result.status,
    stdout: result.stdout ?? "",
    stderr: `${result.stderr ?? ""}${result.error === undefined ? "" : String(result.error)}`,
  };
}

/**
 * The run marker of this run: each program that the gate starts gets `RUN_MARKER=<runId>` or, for a smoke mode,
 * `RUN_MARKER=<runId>-smoke-<mode>` in its environment, and each descendant inherits it (`processSweep.ts`).
 */
const runId = randomBytes(8).toString("hex");

/**
 * The one owner of shutdown. `cancelled` is set on SIGINT or SIGTERM; after that, no program and no check starts.
 * `groups` holds each live process group that the run started, with its grace time; a group leaves it once it is
 * confirmed gone. `folders` holds each folder that the run must remove: each scratch home, and each scratch and
 * registry folder that the gate made for a smoke mode, from the moment `./docks-kit scratch new` gives its path.
 * The one that takes a folder out of the set releases it. `pending` holds each release that runs now.
 */
const shutdown = {
  cancelled: false,
  groups: new Map<number, number>(),
  folders: new Set<string>(),
  pending: new Set<Promise<unknown>>(),
};

/** Keeps `work` in `shutdown.pending` until it settles, so an interruption waits for it before the exit. */
function track<T>(work: Promise<T>): Promise<T> {
  shutdown.pending.add(work);
  const settled = (): void => {
    shutdown.pending.delete(work);
  };
  void work.then(settled, settled);
  return work;
}

/** True when no process of the group `pgid` is left (`kill(-pgid, 0)` fails with ESRCH). */
function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

/** Resolves true once the group `pgid` is gone, or false after `limitMs`. */
async function awaitGone(pgid: number, limitMs: number): Promise<boolean> {
  for (let waited = 0; waited < limitMs && !groupGone(pgid); waited += 50)
    await new Promise((done) => setTimeout(done, 50));
  return groupGone(pgid);
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group ended; `awaitGone` confirms it.
  }
}

/**
 * Stops the process group `pgid`: SIGTERM, then at most `graceMs` for the group to end, then SIGKILL and at most
 * `KILL_WAIT_MS`. Resolves true once the group is confirmed gone, and the group then leaves `shutdown.groups`.
 */
async function stopGroup(pgid: number, graceMs: number): Promise<boolean> {
  let gone = groupGone(pgid);
  if (!gone) {
    signalGroup(pgid, "SIGTERM");
    gone = await awaitGone(pgid, graceMs);
  }
  if (!gone) {
    signalGroup(pgid, "SIGKILL");
    gone = await awaitGone(pgid, KILL_WAIT_MS);
  }
  if (gone) shutdown.groups.delete(pgid);
  return gone;
}

/**
 * Runs one program in its own process group, which stays in `shutdown.groups` until it is confirmed gone, with the
 * run marker `marker` (default `runId`) in its environment. The run ends on one path (`end`), from the first of
 * these: the close of the output pipes, `DRAIN_MS` after the exit when a descendant keeps a pipe open, or the
 * deadline. `end` stops what is left of the group (`stopGroup` with `graceMs`) and gives the result once. The
 * deadline stays armed until the group is confirmed gone: when it fires first or during that stop, the result is
 * `timeout`. A group that does not end makes the result `not-stopped`.
 */
function runProgram(
  program: string,
  argv: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs?: number;
    graceMs?: number;
    marker?: string;
  },
): Promise<RunResult> {
  if (shutdown.cancelled) return Promise.resolve({ code: "not-started", stdout: "", stderr: "" });
  const graceMs = options.graceMs ?? GRACE_MS;
  const { promise, resolve: done } = Promise.withResolvers<RunResult>();
  const child = spawn(program, argv, {
    cwd: options.cwd,
    env: { ...options.env, [RUN_MARKER]: options.marker ?? runId },
    detached: true,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const pgid = child.pid;
  if (pgid !== undefined) shutdown.groups.set(pgid, graceMs);
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let ending = false;
  let drain: ReturnType<typeof setTimeout> | undefined;
  const end = (code: ExitStatus): void => {
    if (ending) return;
    ending = true;
    clearTimeout(drain);
    void (pgid === undefined ? Promise.resolve(true) : stopGroup(pgid, graceMs)).then((gone) => {
      clearTimeout(deadline);
      done({ code: !gone ? "not-stopped" : timedOut ? "timeout" : code, stdout, stderr });
    });
  };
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

/** Removes a scratch folder with `./docks-kit scratch remove`; returns the failure, or undefined. */
function removeScratch(folder: string): Failure | undefined {
  const removed = spawnSync(launcher, ["scratch", "remove", folder], { encoding: "utf8" });
  return removed.status === 0 && !existsSync(folder) ? undefined : launcherFailure(removed);
}

/**
 * A problem of a release: a sweep that failed or found processes that did not end (`sweep`), a folder that stays for
 * that reason (`kept`), or a folder that the launcher did not remove (`removal`).
 */
type ReleaseProblem =
  | { readonly sweep: string }
  | { readonly folder: string; readonly kept: string }
  | { readonly folder: string; readonly removal: Failure };

/**
 * Removes the folders `folders` of the run after a sweep (`sweepRun`) that ends each process of `markers` and each
 * process whose HOME lies in one of the folders. Only the caller that takes a folder out of `shutdown.folders`
 * releases it, and a folder that no longer exists counts as removed. When the sweep fails, the failure is a problem
 * also when no folder is left, and each folder that exists stays; otherwise `./docks-kit scratch remove` removes
 * each one. Returns the problems.
 */
function releaseFolders(
  folders: readonly string[],
  markers: readonly string[],
  graceMs: number,
): Promise<ReleaseProblem[]> {
  const taken = folders.filter((folder) => shutdown.folders.delete(folder));
  if (taken.length === 0) return Promise.resolve([]);
  return track(
    (async (): Promise<ReleaseProblem[]> => {
      const sweep = await sweepRun({ markers, folders: taken }, graceMs, KILL_WAIT_MS);
      const present = taken.filter((folder) => existsSync(folder));
      if (sweep !== undefined)
        return [{ sweep }, ...present.map((folder) => ({ folder, kept: sweep }))];
      return present.flatMap((folder) => {
        const removal = removeScratch(folder);
        return removal === undefined ? [] : [{ folder, removal }];
      });
    })(),
  );
}

/**
 * Makes one folder with `./docks-kit scratch new <label>`. The folder goes into `shutdown.folders` as soon as the
 * launcher gives its path, also when the launcher then fails. Returns the folder that exists, if any, and the
 * failure of the launcher, if any.
 */
function provisionFolder(label: string): { folder?: string; failure?: Failure } {
  const created = spawnSync(launcher, ["scratch", "new", label], { encoding: "utf8" });
  const path = created.stdout?.trim().split("\n").pop();
  const folder = path && existsSync(path) ? path : undefined;
  if (folder !== undefined) {
    shutdown.folders.add(folder);
    scratchRoots.add(dirname(folder));
  }
  return {
    ...(folder === undefined ? {} : { folder }),
    ...(folder !== undefined && created.status === 0 ? {} : { failure: launcherFailure(created) }),
  };
}

/** The registry roots, once read (`registryRoots`). */
let registryRootList: Promise<readonly string[]> | undefined;

/**
 * The roots where a registry folder may lie: the roots from which `./docks-kit scratch remove` removes for this HOME
 * (`allowedRemovalRoots` of the launcher, as real absolute paths, without a root that holds HOME or that another
 * user can change). The temporary root (`TMPDIR`), `/tmp`, and `/var/tmp` come first, in that order, as the V6
 * driver alone uses the temporary root; the kit scratch root comes last, as it is the deepest.
 */
function registryRoots(): Promise<readonly string[]> {
  const home = engineHome();
  const scratch = scratchRoot(home);
  registryRootList ??= Effect.runPromise(
    allowedRemovalRoots({ home, scratch, tmp: tmpdir(), platform: process.platform }).pipe(
      Effect.provide(BunServices.layer),
    ),
  ).then((roots) => {
    const scratchReal = existsSync(scratch) ? realpathSync(scratch) : scratch;
    return [
      ...roots.filter((root) => root !== scratchReal),
      ...roots.filter((root) => root === scratchReal),
    ];
  });
  return registryRootList;
}

/**
 * Makes the private talk registry folder of a smoke mode (mode 0700) as `<root>/dkt-XXXXXX`, as the V6 driver does
 * in the temporary root when it runs alone. The root is the first registry root (`registryRoots`) in which the
 * longest socket path (`socketFileName` of the largest process id) fits in `sun_path`; a deeper folder, such as one
 * below the kit scratch root, can make the socket path too long. When no root fits, no folder is made and the mode
 * is invalid. The folder goes into `shutdown.folders` at once.
 */
async function provisionRegistry(): Promise<{ folder?: string; failure?: string }> {
  let roots: readonly string[];
  try {
    roots = await registryRoots();
  } catch (error) {
    return { failure: `the removal roots of the launcher could not be read: ${errorCode(error)}` };
  }
  const root = roots.find(
    (candidate) =>
      sunPathFault(
        join(candidate, `${REGISTRY_PREFIX}XXXXXX`, socketFileName(LARGEST_PID)),
        process.platform,
      ) === undefined,
  );
  if (root === undefined)
    return {
      failure:
        "no root from which ./docks-kit scratch remove removes leaves room in sun_path for a talk socket path",
    };
  let folder: string;
  try {
    folder = mkdtempSync(join(root, REGISTRY_PREFIX));
  } catch (error) {
    return { failure: `the registry folder could not be made: ${errorCode(error)}` };
  }
  shutdown.folders.add(folder);
  return { folder };
}

/** One disposable home: omp runs with HOME, its config root, state, and temporary folders in a scratch folder. */
interface Home {
  readonly folder: string;
  readonly agentDir: string;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
  /** The run marker of the home, which each program in it carries (`runProgram`). */
  readonly marker: string;
  readonly omp: (argv: readonly string[], stdin?: string) => Promise<RunResult>;
}

/** The number of homes so far, for the run marker of each home. */
let homeCount = 0;

/**
 * Runs `body` in a disposable home that `./docks-kit scratch new` creates (`provisionFolder`) and `releaseFolders`
 * removes after the sweep of each process with the run marker of the home (`<runId>-home-<n>`) or with its HOME. A
 * setup error, an error of `body`, or an interruption still releases it. A folder that stays makes the check invalid.
 */
async function withHome(
  label: string,
  body: (home: Home) => Promise<CheckOutcome>,
): Promise<CheckOutcome> {
  if (shutdown.cancelled) return invalid("the run was interrupted before the check started");
  const { folder, failure: created } = provisionFolder(`omp-qualify-${label}`);
  if (folder === undefined) return invalid("./docks-kit scratch new failed", created);
  homeCount += 1;
  const marker = `${runId}-home-${String(homeCount)}`;
  let outcome: CheckOutcome = invalid("the check did not end");
  try {
    if (created !== undefined) outcome = invalid("./docks-kit scratch new failed", created);
    else {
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
      outcome = await body({
        folder,
        agentDir,
        workDir,
        env,
        marker,
        omp: (argv, stdin) =>
          runProgram(omp, argv, {
            cwd: workDir,
            env,
            marker,
            ...(stdin === undefined ? {} : { stdin }),
          }),
      });
    }
  } catch (error) {
    outcome = invalid(
      `the check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    const problems = await releaseFolders([folder], [marker], GRACE_MS);
    if (problems.length > 0)
      outcome = {
        ...outcome,
        result: "invalid",
        reason: `could not release the scratch folder ${folder}`,
        details: { outcome: outcome.details, release: problems },
      };
  }
  return outcome;
}

/**
 * The invalid outcome of a run whose process group was not confirmed gone, or that did not start because the run
 * was interrupted. Each check asks it before it judges the output of the run.
 */
function unfinished(label: string, run: RunResult): CheckOutcome | undefined {
  if (run.code === "not-stopped")
    return invalid(`${label}: the process group did not end after SIGKILL`, failure(run));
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

/** The text of a shipped SoT file under `SoT/.omp/`. */
function shippedText(name: "config.yml" | "models.yml"): string {
  return readFileSync(checkoutFile(join("SoT", ".omp", name)), "utf8");
}

/** Writes the shipped `config.yml` and `models.yml` text into the agent folder, as a first sync does. */
function writeShippedFiles(home: Home): void {
  writeFileSync(join(home.agentDir, "config.yml"), shippedText("config.yml"));
  writeFileSync(join(home.agentDir, "models.yml"), shippedText("models.yml"));
}

// ---------- outcomes ----------

interface CheckOutcome {
  readonly result: Result;
  readonly counts: Readonly<Record<string, number>>;
  readonly reason?: string;
  readonly details?: unknown;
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
  return withHome("config", async (home) => {
    writeShippedFiles(home);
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
    const { compared, differences } = compareConfig(listing, parse(shippedText("config.yml")));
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

function ttsrArgv(call: TriggerToolCall, rule: string | undefined): string[] {
  return [
    "ttsr",
    "test",
    ...(rule === undefined ? [] : ["--rule", join(rulesDir, `${rule}.md`)]),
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
 * Runs `ttsr test` on each call, `--rule <file>` of its rule when `withRule` is set, and judges each valid report
 * with `judge`. Each call keeps its own layout (`toolArgumentText` gives the compact layout by default). A run
 * without a valid report, or a call that did not start before the batch deadline, makes the check invalid.
 */
async function ttsrBatch(
  home: Home,
  calls: readonly RuleCall[],
  withRule: boolean,
  judge: (item: RuleCall, report: TtsrReport) => { pass: boolean; entry?: TtsrEntry },
): Promise<CheckOutcome> {
  const deadline = Date.now() + RULE_BATCH_TIMEOUT_MS;
  const outcomes = await pooled(calls, RULE_PARALLELISM, deadline, async (item) => {
    const text = toolArgumentText(item.call);
    const run = await home.omp(ttsrArgv(item.call, withRule ? item.rule : undefined), text);
    const report = run.code === 0 ? decodeTtsr(run.stdout) : undefined;
    if (report === undefined)
      return {
        ...item,
        text,
        status: "invalid" as const,
        exit: run.code,
        stdout: run.stdout,
        stderr: run.stderr,
      };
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

async function rulesCheck(): Promise<CheckOutcome> {
  return withHome("rules", (home) =>
    ttsrBatch(home, ruleCalls(), true, (item, report) => ({
      pass: report[item.expect].some((entry) => entry.name === item.rule),
    })),
  );
}

async function discoveryCheck(): Promise<CheckOutcome> {
  return withHome("discovery", async (home) => {
    writeShippedFiles(home);
    const link = await home.omp(["plugin", "link", pluginDir]);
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
    return ttsrBatch(home, calls, false, (item, report) => {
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

/**
 * Each selector of SoT `modelRoles` and `retry.fallbackChains`, without `web/` entries, once. An empty list means
 * that the shipped inventory is missing or malformed.
 */
function requiredSelectors(): string[] {
  const sot: Json = parse(shippedText("config.yml"));
  const selectors: string[] = [];
  if (!isObject(sot)) return selectors;
  const roles = sot["modelRoles"];
  if (roles !== undefined && isObject(roles))
    for (const value of Object.values(roles)) if (typeof value === "string") selectors.push(value);
  const retry = sot["retry"];
  const chains = retry !== undefined && isObject(retry) ? retry["fallbackChains"] : undefined;
  if (chains !== undefined && isObject(chains))
    for (const chain of Object.values(chains))
      if (Array.isArray(chain))
        for (const value of chain) if (typeof value === "string") selectors.push(value);
  return [...new Set(selectors.filter((selector) => !selector.startsWith("web/")))];
}

/** The stderr lines that name `config.yml` or `models.yml`. */
function configLines(stderr: string): string[] {
  return stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("config.yml") || line.includes("models.yml"));
}

async function catalogCheck(): Promise<CheckOutcome> {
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
    writeShippedFiles(home);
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
    const required = requiredSelectors();
    if (required.length === 0)
      return invalid(
        "the shipped config.yml names no model selector in modelRoles or retry.fallbackChains",
        base,
      );
    const selectors = required.map((selector) => {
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
    const count = (status: string): number =>
      selectors.filter((item) => item.status === status).length;
    const counts = {
      selectors: selectors.length,
      exact: count("exact"),
      mismatch: count("mismatch"),
      unavailable: count("unavailable"),
    };
    const result: Result =
      counts.mismatch > 0 ? "mismatch" : counts.unavailable > 0 ? "unavailable" : "pass";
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
      marker: home.marker,
    });
    if (install.code !== 0)
      return invalid(`bun install of the locked SDK check exited ${String(install.code)}`, {
        install,
      });
    const check = await runProgram("bun", ["--no-env-file", "approval-check.ts"], {
      cwd,
      env,
      marker: home.marker,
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
  readonly provision?: Failure | string;
  readonly leftover?: string[];
  readonly release?: ReleaseProblem[];
}

/**
 * Runs one V6 mode. Before the driver starts, the gate makes its scratch folder with the checkout launcher and its
 * private registry folder in the system temporary root (`provisionRegistry`), and passes both (`--scratch`,
 * `--registry`), so the gate owns both from the start. The driver runs in its own process group with the run marker
 * `<runId>-smoke-<mode>`, which each of its processes inherits. After the group of the driver is gone, also after
 * the deadline, `releaseFolders` ends each process with that marker or with a HOME in the two folders and then
 * removes the folders through the checkout launcher; when it cannot confirm that no such process is left, the mode
 * is invalid and the folders stay. A folder that the driver left also makes the mode invalid.
 */
async function smokeMode(mode: (typeof SMOKE_MODES)[number]): Promise<SmokeMode> {
  const scratchFolder = provisionFolder("omp-smoke");
  const registry = await provisionRegistry();
  const folders = [scratchFolder.folder, registry.folder].filter((folder) => folder !== undefined);
  const provision = scratchFolder.failure ?? registry.failure;
  const marker = `${runId}-smoke-${mode}`;
  if (
    provision !== undefined ||
    scratchFolder.folder === undefined ||
    registry.folder === undefined
  ) {
    const release = await releaseFolders(folders, [marker], GRACE_MS);
    return {
      mode,
      status: "invalid",
      ...(provision === undefined ? {} : { provision }),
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
      "--scratch",
      scratchFolder.folder,
      "--registry",
      registry.folder,
    ],
    { cwd: repo, env: process.env, timeoutMs: SMOKE_TIMEOUT_MS, graceMs: SMOKE_GRACE_MS, marker },
  );
  const leftover = folders.filter((folder) => existsSync(folder));
  const release = await releaseFolders(folders, [marker], SMOKE_GRACE_MS);
  const failures = run.stdout.split("\n").filter((line) => line.startsWith("FAIL"));
  return {
    mode,
    status:
      release.length > 0 || leftover.length > 0
        ? "invalid"
        : run.code === 0
          ? "pass"
          : run.code === 1
            ? "mismatch"
            : "invalid",
    exit: run.code,
    failures,
    ...(run.code === 0 ? {} : { stdout: run.stdout, stderr: run.stderr }),
    ...(leftover.length === 0 ? {} : { leftover }),
    ...(release.length === 0 ? {} : { release }),
  };
}

/**
 * Runs each V6 mode (`smokeMode`). A run that an interruption stopped before each selected mode ended is invalid;
 * the report keeps the results of the modes that ended.
 */
async function smokeCheck(): Promise<CheckOutcome> {
  if (shutdown.cancelled) return invalid("the run was interrupted before the check started");
  const modes: SmokeMode[] = [];
  for (const mode of SMOKE_MODES) {
    if (shutdown.cancelled) break;
    modes.push(
      parsed["no-talk"] === true && TALK_MODES.includes(mode)
        ? { mode, status: "unavailable" }
        : await smokeMode(mode),
    );
  }
  const count = (status: Result): number => modes.filter((item) => item.status === status).length;
  const counts = {
    modes: modes.length,
    pass: count("pass"),
    mismatch: count("mismatch"),
    invalid: count("invalid"),
    unavailable: count("unavailable"),
  };
  if (shutdown.cancelled)
    return {
      result: "invalid",
      counts,
      reason: `the run was interrupted after ${modes.length} of ${SMOKE_MODES.length} modes`,
      details: { modes },
    };
  const result: Result =
    counts.invalid > 0
      ? "invalid"
      : counts.mismatch > 0
        ? "mismatch"
        : counts.unavailable > 0
          ? "unavailable"
          : "pass";
  return { result, counts, details: { modes } };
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
 * On SIGINT or SIGTERM: set `shutdown.cancelled`, so no program and no check starts; stop each live process group
 * (`stopGroup`: SIGTERM, its grace time, SIGKILL); sweep each process with the run marker of this run or with a HOME
 * in a folder of the run (`sweepRun`); when that sweep fails, keep each folder of the run and record it, otherwise
 * release each folder (`releaseFolders`); wait for the stopped result of the active check and for each release that
 * runs; then write the report when `--report` is given, with the active result and each cleanup problem, and exit
 * with 130 or 143. A cleanup problem does not stop the next step. The messages on standard error name no path; the
 * report keeps the details.
 */
async function interrupt(signal: NodeJS.Signals, code: number): Promise<never> {
  shutdown.cancelled = true;
  console.error(
    `${signal}: stopping the running programs and removing the scratch folders of the run`,
  );
  const problems: unknown[] = [];
  const groups = [...shutdown.groups];
  const stops = await Promise.all(groups.map(([pgid, graceMs]) => stopGroup(pgid, graceMs)));
  for (const [index, [pgid]] of groups.entries()) if (!stops[index]) problems.push({ pgid });
  const sweep = await sweepRun(
    { markers: [runId], folders: [...shutdown.folders] },
    GRACE_MS,
    KILL_WAIT_MS,
  );
  if (sweep !== undefined) {
    problems.push({ sweep });
    for (const folder of [...shutdown.folders]) {
      shutdown.folders.delete(folder);
      if (existsSync(folder)) problems.push({ folder, kept: sweep });
    }
  } else problems.push(...(await releaseFolders([...shutdown.folders], [runId], GRACE_MS)));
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
  problems.push(...(await releaseFolders([...shutdown.folders], [runId], GRACE_MS)));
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
const launcherVersion = firstLine(
  spawnSync(launcher, ["--version"], { encoding: "utf8" }).stdout ?? "",
);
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
