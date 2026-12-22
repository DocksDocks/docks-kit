#!/usr/bin/env bun
/**
 * Smoke test of the docks-kit kit plugin (`SoT/.omp/plugin`) in the real omp, for verify flow V6.
 *
 * The script links the plugin folder of this checkout into isolated omp state in a docks-kit scratch
 * folder, runs the command, and removes the folder. It uses a fake local OpenAI-compatible model, so no
 * real model credential is used.
 *
 * Each command loads the shipped `talk` extension (`extensions/talk.js`). omp gets `DOCKS_KIT_TALK_DIR` set to a
 * private registry folder, and each command checks that each talk session registered there and not in the
 * default talk registry folder of the user. The script only reads the default folder.
 *
 * Commands:
 *   (default)  Read what omp loads with its default settings: the linked package, the skills, the task-tool
 *              agents, the extension entries, the `talk` tool, and the warnings.
 *   hooks      Drive the context-tree-nudge and hygiene extensions in `omp -p` sessions in a
 *              scratch git repository. The fake model plays scripted tool calls. Prints `ok <name>` or
 *              `FAIL <name>: <reason>` for each check.
 *   agents     Run one `omp -p` session in which the fake model calls `task` once for each plugin agent that has
 *              a skill of its own name. The first request of each subagent must hold the body of
 *              `skill://<agent>/SKILL.md` (`autoloadSkills`), and only the dispatch with a `Dispatch:` line
 *              stores a telemetry row. Prints ok/FAIL lines.
 *   talk       Link a copy of the plugin, start one omp as an RPC peer and drive a second omp in print mode, both
 *              with `tools.commands` off. The fake model scripts the `talk` calls of each session. Prints
 *              `ok <name>` or `FAIL <name>: <reason>`.
 *   talk-ui    Run omp in TUI mode in a pseudo-terminal beside an omp RPC peer, with the same plugin copy, and
 *              drive `alt+t`, a resize of the pane below the list size, the compose and confirm views, the message
 *              card, and `/talk handover` with key bytes. An omp older than 19.2.0 must show only the talk
 *              capability notice and no `/talk` command.
 *              Prints `ok <name>` or `FAIL <name>: <reason>`.
 *   plugin-only  Install the `docks-kit-omp` tarball from a local npm registry and check it as the load mode does,
 *              then the CLI version notice, and that `sync` links the plugin in its place. Prints `ok`/`FAIL` lines.
 *
 * `--omp <binary>` runs that omp binary in place of `omp` from PATH, for every command. Each command creates and
 * removes its scratch folders with the checkout launcher `<repo>/docks-kit`, never with a `docks-kit` from PATH, and
 * its omp processes find a scratch `docks-kit` script first on PATH that runs the same launcher.
 *
 * Under a supervisor such as `cli/scripts/omp-qualify.ts`, `--scratch <folder>` and `--registry <folder>` give the
 * scratch folder and the private talk registry folder that the supervisor made; the smoke then makes no folder
 * itself, owns both from the moment it accepts them, and refuses folders that are not distinct, empty directories of
 * the caller with mode 0700. `--plugin <folder>` gives the plugin folder that the supervisor checked, which the
 * smoke links or copies in place of `SoT/.omp/plugin`. Each
 * process that the smoke starts carries the run marker (`RUN_MARKER` of `processSweep.ts`): the one of the
 * supervisor, or a new one when the smoke runs alone. The smoke never signals a process group or a listed process:
 * it stops each child that it started through the child's own process after an identity check, and waits for the
 * group of the child to be empty. Before the cleanup removes a folder, it stops the units of the omp worker daemon
 * and waits for each process with the marker or with a HOME in a folder of the run to end; it keeps the folders when
 * it cannot confirm that none is left, also when a daemon call fails. It prints one `cleanup:` line for each folder
 * and exits 3 when a folder stays or its removal is not confirmed. It stops with exit 2 when PATH is unset or empty.
 *
 * Usage: bun .agents/skills/verify/scripts/omp-smoke.ts [hooks|agents|talk|talk-ui|plugin-only] [--repo <path>]
 *   [--omp <binary>] [--plugin <folder>] [--scratch <folder> --registry <folder>]
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BunServices } from "@effect/platform-bun";
import { Effect, Option, Result } from "effect";
import { parse as parseYaml } from "yaml";
import { ompPaths } from "../../../../cli/src/engine-native/ompPaths.ts";
import { readFrontmatter } from "../../../../cli/src/skills/frontmatter.ts";
import {
  awaitGroupEmpty,
  groupEmptyNow,
  type BoundedResult,
  type DaemonUnits,
  daemonUnitsToStop,
  type Leader,
  LEADER_RESERVE_MS,
  type ProcessStart,
  type StopReport,
  recordStart,
  RUN_MARKER,
  runBounded,
  startBounded,
  stopDecision,
  stopLeader,
  stopProblem,
  stoppedUnitProblem,
  sweepRun,
} from "./processSweep.ts";
import { FOLDER_CHECK_MS, folderProblem, pathState, sameFolder } from "./smokeFolders.ts";
import { HANDOVER_NEEDS_TUI, OMP_VERSION_NEEDED } from "../../../../cli/talk/extension.ts";
import { TRUST_LINE } from "../../../../cli/talk/tool/format.ts";
import { TALK_MESSAGE_TYPE } from "../../../../cli/talk/tool/host.ts";
import { isMessageId } from "../../../../cli/talk/tool/protocol.ts";
import { SHORT_SESSION_ID_LENGTH } from "../../../../cli/talk/tool/targets.ts";
import { HANDOVER_CANCELLED, OUTCOME_TEXT } from "../../../../cli/talk/tool/tool.ts";
import { LIST_TITLE } from "../../../../cli/talk/ui/views.ts";
import { endpointKindFor } from "../../../../cli/talk/transport/endpoint.ts";
import {
  DARWIN_GETCONF,
  registryFolderFor,
  TALK_DIR_OVERRIDE,
} from "../../../../cli/talk/transport/folder.ts";
import {
  decodeEntry,
  describeFailure,
  ENTRY_NAME,
  type RegistryEntry,
} from "../../../../cli/talk/transport/registry.ts";
import {
  checkRegistryFolder,
  fileCall,
  liveView,
  readSecretFile,
  TalkPosixSystem,
  TalkTrustError,
} from "../../../../cli/talk/transport/trustPosix.ts";
import {
  PEER_CLOSE_MS,
  peerSessionFailure,
  peerShutdown,
  type PeerResult,
} from "./smokePeerShutdown.ts";
import {
  type Attribution,
  decodeAttribution,
  decodeFinal,
  type SessionRegistryChecks,
  sessionRegistryChecks,
} from "./smokeScan.ts";
import { LAUNCHER_NAME, writeLauncherScript } from "./smokeLauncher.ts";
import { homeSnapshot, keptOverrides, missingOverrides, previewProblems } from "./smokeUpgrade.ts";
import { agentExpectation, requiredAgents as requiredAgentsOf } from "./smokeMarkdown.ts";
import {
  strayRowProblem,
  TELEMETRY_AGENT,
  TELEMETRY_LINE,
  telemetryRowProblem,
  telemetryRows,
} from "./smokeTelemetry.ts";
import {
  removalOperands,
  SCRATCH_NEW_CALL,
  SCRATCH_REMOVE_CALL,
  ScratchToolScript,
  TIDY_REPORT_CALL,
  writePrintedPathLauncher,
} from "./smokeScratchTools.ts";
import {
  type Deferred,
  expectTalkOffered,
  HANDOVER_PROMPT_TEXT,
  holdsHandoverPrompt,
  isObject,
  type Json,
  type JsonObject,
  loadVerdict,
  newUserText,
  objects,
  offersTool,
  PeerModel,
  PLAIN_ANSWER,
  PONG,
  ScriptedSession,
  SLOW_PROMPT,
  STEP_TIMEOUT_MS,
  stopContinued,
  TALK_TOOL,
  textOf,
  type ToolCall,
  toolResultText,
  withTimeout,
} from "./smokeTalkTurns.ts";

/**
 * Set on SIGINT or SIGTERM. The smoke then starts no new omp session or scan (`assertRunning`), runs the one cleanup
 * of the run (`reportCleanup`, also when the normal end already started it), and exits with 130 or 143. The
 * qualifier gives a smoke mode a grace time after SIGTERM for this. A registry scan child owns no folder and no
 * process of the run, so it exits at once.
 */
let stopped: Promise<never> | undefined;
/** Set when the cleanup starts; after that, no omp session or scan starts either (`assertRunning`). */
let cleanupStarted = false;

/**
 * `call`, a synchronous call of `node:fs`, which first asserts that the run goes on (`assertRunning`). Each
 * synchronous file system call of the smoke goes through it: once a signal came or the cleanup started, a step of
 * the main flow that resumes then throws instead of reading or writing, so no synchronous call blocks the event loop
 * while the cleanup waits. The cleanup itself reads only asynchronously.
 */
function whileRunning<F extends (...args: never[]) => unknown>(call: F): F {
  return new Proxy(call, {
    apply: (target, thisArg, args) => {
      assertRunning();
      return Reflect.apply(target, thisArg, args);
    },
  });
}

const cpSync = whileRunning(nodeFs.cpSync);
const existsSync = whileRunning(nodeFs.existsSync);
const lstatSync = whileRunning(nodeFs.lstatSync);
const mkdirSync = whileRunning(nodeFs.mkdirSync);
const mkdtempSync = whileRunning(nodeFs.mkdtempSync);
const readdirSync = whileRunning(nodeFs.readdirSync);
const readFileSync = whileRunning(nodeFs.readFileSync);
const realpathSync = whileRunning(nodeFs.realpathSync);
const renameSync = whileRunning(nodeFs.renameSync);
const statSync = whileRunning(nodeFs.statSync);
const symlinkSync = whileRunning(nodeFs.symlinkSync);
const writeFileSync = whileRunning(nodeFs.writeFileSync);

/** The kit plugin folder, relative to the repository root. */
const PLUGIN_DIR = "SoT/.omp/plugin";
const COMMAND_TIMEOUT_MS = 120_000;
const MODEL_PROVIDER = "omp-smoke";
const MODEL_ID = "smoke-model";
const SESSION_PROMPT = "Reply with ok.";
const SCRIPTED_PROMPT = "Do the scripted steps.";
const SCRATCH_LABEL = "omp-smoke";
/** The config root name under the scratch home. omp joins PI_CONFIG_DIR to the home folder. */
const CONFIG_DIR_NAME = ".omp-smoke";
/** The sweep stamp of `hygiene.ts`, under `<home>/.cache/docks-kit`. A fresh stamp keeps the sweep from starting. */
const SWEEP_STAMP = ["docks-kit", "tidy.stamp"];
/** Registry files of the real omp state; the smoke run must not touch them. */
const REAL_REGISTRY_FILES = [
  "marketplaces.json",
  "plugins/installed_plugins.json",
  "plugins/omp-plugins.lock.json",
  "plugins/package.json",
];
const COMMANDS = ["hooks", "agents", "talk", "talk-ui", "plugin-only", "upgrade"];
/**
 * The internal command of the registry scan child: `omp-smoke.ts registry-scan <JSON request>`. The smoke starts
 * it for each registry scan (`scanInChild`); a user does not run it.
 */
const SCAN_COMMAND = "registry-scan";

// ---------- JSON narrowing ----------

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function sourcePackageName(manifest: string): string {
  const name = text(Object(JSON.parse(readFileSync(manifest, "utf8")))["name"]);
  if (name === undefined) throw new Error(`${manifest} has no name`);
  return name;
}

function parseJsonText(source: string): Json | undefined {
  try {
    const parsed: Json = JSON.parse(source);
    return parsed;
  } catch {
    return undefined;
  }
}

// ---------- arguments ----------

const { values: args, positionals } = parseArgs({
  options: {
    repo: { type: "string" },
    omp: { type: "string" },
    plugin: { type: "string" },
    scratch: { type: "string" },
    registry: { type: "string" },
    seed: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
  strict: true,
});
const command = positionals[0] ?? null;
const scanChild = command === SCAN_COMMAND && positionals.length === 2;
if (
  args.help === true ||
  (!scanChild && (positionals.length > 1 || (command !== null && !COMMANDS.includes(command)))) ||
  (args.scratch === undefined) !== (args.registry === undefined) ||
  (command === "upgrade") !== (args.seed !== undefined)
) {
  console.log(
    "usage: omp-smoke.ts [hooks|agents|talk|talk-ui|plugin-only|upgrade --seed <home>] [--repo <path>] [--omp <binary>] [--plugin <folder>] [--scratch <folder> --registry <folder>]",
  );
  process.exit(args.help === true ? 0 : 2);
}
// omp resolves the home folder from HOME only on Linux and macOS. On Windows the scratch home would not
// isolate the kit extensions, so the script refuses to run there.
if (process.platform === "win32") {
  console.log("FAIL omp-smoke.ts runs on Linux and macOS only");
  process.exit(2);
}
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(args.repo ?? join(scriptDir, "../../../.."));
/**
 * The kit plugin folder that the smoke links or copies: the checked real path that a supervisor gives (`--plugin`,
 * from the plugin input check of `cli/scripts/omp-qualify.ts`), or `SoT/.omp/plugin` of the checkout.
 */
const pluginDir = args.plugin === undefined ? join(repo, PLUGIN_DIR) : resolve(args.plugin);
/** The `name` of the kit plugin package, and of its npm row in `omp plugin list --json`. */
const PACKAGE_NAME = sourcePackageName(join(repo, PLUGIN_DIR, "package.json"));
/**
 * The omp binary of every run. A path with a folder part is made absolute, because each run starts in a
 * scratch folder; a bare name is looked up in PATH.
 */
const ompBinary =
  args.omp === undefined
    ? "omp"
    : args.omp.includes(sep) && !isAbsolute(args.omp)
      ? resolve(args.omp)
      : args.omp;
/** The folders that a supervisor made (`--scratch` and `--registry`), or undefined when the smoke runs alone. */
const provided =
  args.scratch === undefined || args.registry === undefined
    ? undefined
    : { scratch: resolve(args.scratch), registry: resolve(args.registry) };

/**
 * The problem of a supplied folder, or an empty text: the smoke takes over a folder only when it is a directory (no
 * link) that the caller owns, with mode 0700, and empty, because its cleanup removes the whole folder.
 */
function suppliedFolderProblem(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory()) return `${path} is no directory`;
  if (process.getuid !== undefined && stat.uid !== process.getuid())
    return `${path} is owned by uid ${stat.uid}, not by the caller`;
  if ((stat.mode & 0o777) !== 0o700)
    return `${path} has mode ${(stat.mode & 0o777).toString(8)}, not 700`;
  if (readdirSync(path).length > 0) return `${path} is not empty`;
  return "";
}

if (provided !== undefined) {
  const problems = [provided.scratch, provided.registry].map(suppliedFolderProblem).filter(Boolean);
  // Two paths can name one folder through a link above it, so the device and inode decide.
  if (problems.length === 0 && sameFolder(provided.scratch, provided.registry))
    problems.push("--scratch and --registry name one folder");
  if (problems.length > 0) {
    console.log(`FAIL the supplied folders cannot be used: ${problems.join("; ")}`);
    process.exit(2);
  }
}

/**
 * The search path of the parent. The checkout launcher installs Bun when it finds none on PATH, and omp and its
 * tools need PATH, so the smoke does not start without it.
 */
const parentPath: string = process.env["PATH"] ?? "";
if (parentPath === "") {
  console.log("FAIL omp-smoke.ts needs PATH: run it from a shell that sets PATH");
  process.exit(2);
}

/**
 * The run marker (`RUN_MARKER` of `processSweep.ts`): the one of a supervisor, or a new one when the smoke runs
 * alone. The smoke puts it into its own environment at once, so each process that it starts carries it: the omp
 * processes (`isolatedEnv`), the registry scan children, and the processes that those start. The cleanup waits for
 * each process with the marker to end before it removes a folder.
 */
const runMarker = process.env[RUN_MARKER] ?? `smoke-${randomBytes(8).toString("hex")}`;
process.env[RUN_MARKER] = runMarker;

// ---------- process and scratch lifecycle ----------

/**
 * A child that the smoke started and that leads its own process group: an omp session or RPC peer (`omp`), a
 * registry scan child (`scan`), or an omp process in a pseudo-terminal (`terminal`), with the start of its process
 * that `recordStart` read right after the spawn.
 */
interface OwnedChild {
  readonly kind: "omp" | "scan" | "terminal";
  readonly leader: Leader;
  readonly pgid: number | undefined;
  readonly start: Promise<ProcessStart>;
}

/**
 * Each child that the smoke started whose process group is not confirmed empty. A child leaves the set once it
 * ended and its group was found empty; the cleanup stops and waits for each one that is left.
 */
const owned = new Set<OwnedChild>();
/** The start of a new child must be read within this time. */
const IDENTITY_MS = 2_000;

/** Records a child that the smoke just started, with the start of its process for the identity check. */
function adopt(kind: OwnedChild["kind"], leader: Leader): OwnedChild {
  const entry: OwnedChild = {
    kind,
    leader,
    pgid: leader.pid,
    start:
      leader.pid === undefined
        ? Promise.resolve({ failure: "the process did not start" })
        : recordStart(leader, { deadline: Date.now() + IDENTITY_MS }),
  };
  owned.add(entry);
  return entry;
}

/** Forgets an ended child once its process group is empty; a group that still has a process stays for the cleanup. */
function forgetWhenEmpty(entry: OwnedChild): void {
  if (entry.pgid === undefined) {
    owned.delete(entry);
    return;
  }
  // A current observation is enough here: a group that is not empty now stays for the cleanup.
  if (groupEmptyNow(entry.pgid)) owned.delete(entry);
}

/**
 * Stops the child of `entry` through its own process, never its process group: `stopLeader` checks right before
 * each signal that the child did not report its exit and that its process still has the start it had at spawn.
 */
async function stopChild(
  entry: OwnedChild,
  signals: readonly ("SIGTERM" | "SIGKILL")[],
  deadline: number,
): Promise<StopReport> {
  return stopLeader({
    child: entry.leader,
    start: await entry.start,
    signals,
    graceMs: 0,
    deadline,
  });
}

/** The environment of the omp processes of each HOME, for the `omp ps` calls of the cleanup. */
const ompHomes = new Map<string, Record<string, string>>();

/** Records the HOME of an omp process that the smoke starts with `env`. */
function noteHome(env: Record<string, string>): void {
  const home = env["HOME"];
  if (home !== undefined && !ompHomes.has(home)) ompHomes.set(home, env);
}

/**
 * The scratch folder of the run. A supplied folder (`--scratch`) is the folder of the run from its acceptance, before
 * any setup step can fail, so the cleanup reports it in every case.
 */
let scratch: string | null = provided?.scratch ?? null;
/**
 * The private talk registry folder of the run. It lies outside the scratch folder; cleanup removes it too. A supplied
 * folder (`--registry`) is recorded from its acceptance, as the scratch folder is.
 */
let talkDir: string | null = provided?.registry ?? null;
/**
 * One problem for each scan child whose process group still had a process at the end of its group wait. The cleanup
 * keeps both folders when it holds one, also when the group is empty by then.
 */
const liveScanGroups: string[] = [];
/**
 * The outcome of each registry scan in flight. A scan records a failed group cutoff in `liveScanGroups` before its
 * outcome settles, and the cleanup waits for each one before it decides (its retention barrier).
 */
const pendingScans = new Set<Promise<unknown>>();
const servers = new Set<Server>();

/**
 * The checkout launcher of `repo`. Every scratch folder of the smoke is created and removed with it, never with a
 * `docks-kit` from PATH, so the run uses the kit of the checkout under test.
 */
const launcher = join(repo, "docks-kit");

/** The total budget of the cleanup from its start; every stop, wait, call, and removal ends by then. */
const CLEANUP_BUDGET_MS = 24_000;
/** The end of the stops and their identity reads, from the start of the cleanup. */
const STOP_PHASE_MS = 2_000;
/** The end of the waits for the process groups of the children, from the start of the cleanup. */
const GROUP_PHASE_MS = 6_000;
/** The end of the `omp ps` calls, from the start of the cleanup. */
const DAEMON_PHASE_MS = 11_000;
/** The sweep cutoff, from the start of the cleanup: 5 s before the end of the budget, for the removals. */
const SWEEP_CUTOFF_MS = 19_000;
/** The time of the removal of one folder; the last slot ends at the end of the budget. */
const REMOVAL_SLOT_MS = 2_500;
/** After the deadline, an early exit, or an invalid result of a scan child, the wait for its process group. */
const SCAN_GROUP_WAIT_MS = 5_000;
/** The most output that one `omp ps` call or one removal may print. */
const CLEANUP_MAX_BYTES = 4 * 1024 * 1024;

/** What the cleanup did with the units of the omp worker daemon, or why it could not. */
type DaemonStop =
  | { readonly stopped: number; readonly daemon: boolean }
  | { readonly failure: string };

/**
 * Stops the units that keep the omp worker daemon alive, for each HOME of the omp processes of the run:
 * `omp ps list --all --json`, decoded once (`daemonUnitsToStop`), then `omp ps stop <unit> --json` for each unit to
 * stop, each through `runBounded` until `deadline`. Each stop goes only to a unit that the most recent listing (the
 * first one, or the one after the previous stop) still shows live and not `detached` (`stopDecision`); a unit that
 * ended meanwhile is skipped, and one that became `detached` fails the daemon cleanup. The pinned `omp ps stop` can
 * resolve its target by key or label, so the cleanup also proves which unit each stop reached: the stop must report
 * that unit id, ended and not detached (`stoppedUnitProblem`), and a new listing must show no detached or ended unit
 * that changed and no new unit that stopped (`stopProblem`). The daemon then exits by itself after its idle time. The
 * cleanup runs this only after each omp session of the run has ended, and no new session starts then. A call that
 * fails, times out, or leaves a process in its group is a failure, which keeps both folders.
 */
async function stopDaemonUnits(deadline: number): Promise<DaemonStop> {
  let stoppedUnits = 0;
  let daemon = false;
  for (const [home, env] of ompHomes) {
    const call = (argv: readonly string[]) =>
      runBounded({
        program: ompBinary,
        argv,
        env,
        cwd: home,
        deadline,
        reserveMs: LEADER_RESERVE_MS,
        maxBytes: CLEANUP_MAX_BYTES,
        stop: "leader",
      });
    const list = async (): Promise<DaemonUnits> => {
      const listed = await call(["ps", "list", "--all", "--json"]);
      if (!listed.ok) return { failure: `omp ps list ${listed.failure}` };
      if (listed.code !== 0)
        return {
          failure: `omp ps list exited ${String(listed.code ?? listed.signal)}: ${short(listed.stderr || listed.stdout)}`,
        };
      return daemonUnitsToStop(listed.stdout);
    };
    const units = await list();
    if ("failure" in units) return units;
    if (units.daemon) daemon = true;
    let current = units;
    for (const id of units.ids) {
      const decision = stopDecision(current.units, id);
      if (decision === "skip") continue;
      if (decision !== "stop") return decision;
      const stop = await call(["ps", "stop", id, "--json"]);
      if (!stop.ok) return { failure: `omp ps stop ${id} ${stop.failure}` };
      if (stop.code !== 0)
        return {
          failure: `omp ps stop ${id} exited ${String(stop.code ?? stop.signal)}: ${short(stop.stderr || stop.stdout)}`,
        };
      const reported = stoppedUnitProblem(stop.stdout, id);
      if (reported !== undefined) return { failure: reported };
      const after = await list();
      if ("failure" in after) return { failure: `after omp ps stop ${id}: ${after.failure}` };
      const problem = stopProblem(units.units, after.units, id);
      if (problem !== undefined) return { failure: problem };
      current = after;
      stoppedUnits += 1;
    }
  }
  return { stopped: stoppedUnits, daemon: daemon || stoppedUnits > 0 };
}

/**
 * The lines of the cleanup, whether it removed each folder of the run, and each folder whose removal it confirmed in
 * its slot (`removed`), which `registry-removed` reads without a second lookup.
 */
interface CleanupReport {
  readonly lines: string[];
  readonly complete: boolean;
  readonly removed: readonly string[];
}

/**
 * The cleanup of the run, under one budget of `CLEANUP_BUDGET_MS` from its start. It closes the fake model, stops
 * each child that it started through the child's own process (`stopChild` with SIGKILL), and waits for each process
 * group to be empty. Then, when each child of the run (each omp session, RPC peer, and scan child) is confirmed ended,
 * it stops the units of the omp worker daemon (`stopDaemonUnits`). When its retention barrier settled, also after a
 * problem, it waits, without a signal, until no process with the run marker or with a HOME in the scratch folder or
 * the registry folder is left (`sweepRun`, up to the sweep cutoff; the stop of a late `ps` list takes its time from
 * the removal slots). Only then does it remove the folders with the checkout launcher, each in its slot of
 * `REMOVAL_SLOT_MS`. Each folder gets one line: `cleanup: removed` (an `lstat` that settles by the end of the slot
 * fails with ENOENT), `cleanup: retained` (no removal was tried), or `cleanup: unconfirmed` (the removal failed or did
 * not end, or the folder cannot be looked up by the end of its slot, so the folder can be partly removed). A problem
 * before the first removal keeps both folders: a process group that is not empty, a held setup call (`setupCalls`:
 * one in flight when the cleanup starts, or one whose process group its runner did not confirm empty), a scan child
 * group that was live at the end of its group wait (`liveScanGroups`), a failed daemon call, or a failed sweep; its
 * line also says whether the fresh scan found no member or did not run. A later problem keeps the folders not yet
 * removed.
 */
async function cleanup(): Promise<CleanupReport> {
  const started = Date.now();
  // From now on no omp session or scan starts (`assertRunning`).
  cleanupStarted = true;
  const lines: string[] = [];
  for (const each of servers) {
    each.closeAllConnections();
    each.close();
  }
  servers.clear();
  // A setup call in flight when the cleanup starts is held: it can have made a folder or left a process. Each one gets
  // the stop of its runner, whose lowered deadline also shortens a group wait that already runs.
  const calls = [...setupCalls];
  for (const call of calls) {
    if (!call.held) {
      call.held = true;
      call.reason = "it was in flight when the cleanup started";
    }
    call.abort(started + STOP_PHASE_MS);
  }
  const problems: string[] = [];
  const entries = [...owned];
  const stops = await Promise.all(
    entries.map((entry) => stopChild(entry, ["SIGKILL"], started + STOP_PHASE_MS)),
  );
  const empties = await Promise.all(
    entries.map((entry) =>
      entry.pgid === undefined
        ? Promise.resolve(true)
        : awaitGroupEmpty(entry.pgid, started + GROUP_PHASE_MS),
    ),
  );
  for (const [index, entry] of entries.entries()) {
    if (empties[index]) owned.delete(entry);
    else {
      const stop = stops[index];
      problems.push(
        `the process group ${String(entry.pgid)} of a child still had a process; the smoke sent ${stop.sent}${stop.reason === undefined ? "" : ` (${stop.reason})`}`,
      );
    }
  }
  // The retention barrier: each setup call and each scan outcome in flight settles, or the folders stay. A settled
  // setup call has recorded the scratch path it printed, and a settled scan has recorded a failed group cutoff.
  const pending = [...calls.map((call) => call.settled), ...pendingScans];
  const barrier = Promise.withResolvers<boolean>();
  const barrierTimer = setTimeout(
    () => barrier.resolve(false),
    Math.max(0, started + GROUP_PHASE_MS - Date.now()),
  );
  void Promise.allSettled(pending).then(() =>
    barrier.resolve(Date.now() <= started + GROUP_PHASE_MS),
  );
  const settled = await barrier.promise;
  if (!settled)
    problems.push(
      "a setup call or a registry scan of the run did not settle within the cleanup budget",
    );
  clearTimeout(barrierTimer);
  // Each call still in the set is held, or started after the cleanup and runs: both keep the folders.
  for (const call of setupCalls)
    problems.push(
      `the setup call ${call.label} is held: ${call.held ? call.reason : "it was still in flight after the cleanup wait"}`,
    );
  problems.push(...liveScanGroups);
  const folders = [scratch, talkDir].filter((path) => path !== null);
  // The daemon calls run only once no child of the run is left, so no omp session can change a unit meanwhile.
  const daemon: DaemonStop =
    owned.size === 0
      ? await stopDaemonUnits(started + DAEMON_PHASE_MS)
      : {
          failure:
            "it did not start, as a child of the run (an omp session, an RPC peer, or a scan child) was not confirmed ended",
        };
  if ("failure" in daemon) problems.push(`the daemon cleanup failed: ${daemon.failure}`);
  const sweep = settled
    ? await sweepRun({ markers: [runMarker], folders }, started + SWEEP_CUTOFF_MS)
    : undefined;
  if (sweep !== undefined) problems.push(sweep);
  const scan = !settled
    ? "no member scan ran, as setup or scan work did not stop"
    : sweep === undefined
      ? "the fresh member scan found no run member"
      : undefined;
  if ("failure" in daemon) lines.push(`FAIL daemon-stop: ${daemon.failure}`);
  else if (!daemon.daemon) lines.push("ok daemon-stop: no daemon");
  else if (problems.length === 0)
    lines.push(`ok daemon-stop: ${String(daemon.stopped)} unit(s) stopped, the daemon exited`);
  else
    lines.push(
      `FAIL daemon-stop: ${String(daemon.stopped)} unit(s) stopped, but the cleanup did not confirm that the daemon exited`,
    );
  let blocked =
    problems.length === 0
      ? undefined
      : [...problems, ...(scan === undefined ? [] : [scan])].join("; ");
  let complete = true;
  const removedFolders: string[] = [];
  const budget = started + CLEANUP_BUDGET_MS;
  for (const [index, folder] of folders.entries()) {
    if (blocked !== undefined) {
      lines.push(`cleanup: retained ${folder}: ${blocked}`);
      complete = false;
      continue;
    }
    const slotEnd = budget - (folders.length - 1 - index) * REMOVAL_SLOT_MS;
    const removed = await runBounded({
      program: launcher,
      argv: ["scratch", "remove", folder],
      deadline: slotEnd,
      reserveMs: LEADER_RESERVE_MS,
      maxBytes: CLEANUP_MAX_BYTES,
      stop: "leader",
    });
    // The lookup races the end of the slot: one still pending then leaves the folder unconfirmed.
    const state = await pathState(folder, slotEnd);
    if (removed.ok && removed.code === 0 && state.kind === "absent") {
      lines.push(`cleanup: removed ${folder}`);
      removedFolders.push(folder);
      if (folder === scratch) scratch = null;
      if (folder === talkDir) talkDir = null;
      continue;
    }
    complete = false;
    if (!removed.ok && removed.pid === undefined)
      lines.push(`cleanup: retained ${folder}: the removal did not start: ${removed.failure}`);
    else
      lines.push(
        `cleanup: unconfirmed ${folder}: ${
          !removed.ok
            ? removed.failure
            : removed.code !== 0
              ? `scratch remove exited ${String(removed.code ?? removed.signal)}: ${short(`${removed.stdout}${removed.stderr}`)}`
              : state.kind === "unconfirmed"
                ? `the folder cannot be looked up (${state.code})`
                : "the folder still exists after scratch remove exited 0"
        }`,
      );
    blocked = `the removal of ${folder} did not complete`;
  }
  // With no folder to name, a problem (a held setup call, a group not confirmed empty, a failed sweep) still gets its
  // line and makes the cleanup incomplete.
  if (folders.length === 0 && problems.length > 0) {
    lines.push(`cleanup: incomplete: ${problems.join("; ")}`);
    complete = false;
  }
  return { lines, complete, removed: removedFolders };
}

/** The one cleanup of the run: the normal end and a signal both wait for it, and no second cleanup starts. */
let cleanupDone: Promise<CleanupReport> | undefined;

function reportCleanup(): Promise<CleanupReport> {
  cleanupDone ??= cleanup().then((report) => {
    for (const line of report.lines) console.log(line);
    return report;
  });
  return cleanupDone;
}

function assertRunning(): void {
  if (stopped !== undefined) throw new Error("the smoke is stopping on a signal");
  if (cleanupStarted) throw new Error("the smoke cleanup has started");
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    if (scanChild) process.exit(code);
    stopped ??= reportCleanup().then(() => process.exit(code));
  });
}

/**
 * A setup call of the run (`shortCall`): its command (`label`), its stop (`abort`), and its settlement, after which it
 * has recorded what it made. `held` is set when the call ends with a process group that its runner did not confirm
 * empty (a live group, a failed probe, or a wait cut short), or when the cleanup starts while it is in flight, also
 * when it settles later; `reason` says why. A held call keeps both folders of the run.
 */
interface SetupCall {
  readonly label: string;
  readonly abort: (deadline: number) => void;
  readonly settled: Promise<BoundedResult>;
  held: boolean;
  reason: string;
}

/**
 * Each setup call of the run that is in flight or held. A call leaves the set when it settles unheld; a held call
 * stays. The cleanup stops each call in flight and waits for it before it reads the folders of the run.
 */
const setupCalls = new Set<SetupCall>();

/**
 * Runs one short subprocess of a mode (the launcher, `git`, `getconf`) in its own process group through
 * `startBounded` until `COMMAND_TIMEOUT_MS`, so a stalled call cannot block the run or its signal handling. The call
 * is in `setupCalls` from before its start until `onSettle` has recorded its result, and after that while it is held.
 */
function shortCall(
  program: string,
  argv: readonly string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
  onSettle?: (result: BoundedResult) => void,
): Promise<BoundedResult> {
  const run = startBounded({
    program,
    argv,
    ...options,
    deadline: Date.now() + COMMAND_TIMEOUT_MS,
    reserveMs: LEADER_RESERVE_MS,
    maxBytes: CLEANUP_MAX_BYTES,
    stop: "leader",
  });
  const call: SetupCall = {
    label: [program, ...argv].join(" "),
    abort: run.abort,
    held: false,
    reason: "",
    settled: run.settled.then((result) => {
      if (!result.groupEmpty && !call.held) {
        call.held = true;
        call.reason = `its process group was not confirmed empty${result.ok ? "" : `: ${result.failure}`}`;
      }
      onSettle?.(result);
      if (!call.held) setupCalls.delete(call);
      return result;
    }),
  };
  setupCalls.add(call);
  return call.settled;
}

/** The exit and the output of a failed `shortCall`, for an error message. */
function callFailure(result: BoundedResult): string {
  return [
    result.ok ? `exited ${String(result.code ?? result.signal)}` : result.failure,
    result.stdout.trim(),
    result.stderr.trim(),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The scratch folder of the run: the one that the supervisor made (`--scratch`), or a new one from
 * `<repo>/docks-kit scratch new` (`shortCall`). A folder whose path the launcher printed is the scratch folder of the
 * run when the call settles, before the smoke or the cleanup handles a failed, late, or stopped call. Either folder
 * is used only after a bounded lookup (`folderProblem`, `FOLDER_CHECK_MS`) shows a directory while the run goes on;
 * otherwise the setup fails before the private registry folder is made, and the cleanup handles the recorded folder.
 */
async function createScratch(): Promise<string> {
  assertRunning();
  let printed: string | undefined = provided?.scratch;
  if (printed === undefined) {
    const result = await shortCall(launcher, ["scratch", "new", SCRATCH_LABEL], {}, (settled) => {
      const path = settled.stdout.trim().split("\n").pop();
      // The printed path is recorded without a lookup, so the settle of the call, which the cleanup waits for, reads
      // no metadata.
      if (path && isAbsolute(path)) {
        scratch = path;
        printed = path;
      }
    });
    if (!result.ok || result.code !== 0 || printed === undefined)
      throw new Error(`${launcher} scratch new ${callFailure(result)}`);
    assertRunning();
  }
  const problem = await folderProblem(printed, Date.now() + FOLDER_CHECK_MS);
  assertRunning();
  if (problem !== undefined) throw new Error(`the scratch folder cannot be used: ${problem}`);
  return printed;
}

/** The isolated folders of one run: the private talk registry folder, and the others inside the scratch folder. */
interface Isolation {
  /** The home folder of omp: the kit extensions resolve `~/.cache/docks-kit` here. */
  readonly home: string;
  /** The omp config root, `<home>/<PI_CONFIG_DIR>`. */
  readonly stateDir: string;
  readonly stateHome: string;
  readonly tmpDir: string;
  /** The private talk registry folder (mode 0700): the folder of `--registry`, or a new one in the system temporary root when the smoke runs alone. */
  readonly registry: string;
  /** The scratch `bin` folder, first on PATH, that holds only the `docks-kit` script of the checkout launcher. */
  readonly bin: string;
}

/**
 * Environment for omp: only the allowed parent variables, so no omp session variable, no docks variable,
 * and no credential reaches omp. HOME is the scratch home, so the kit extensions (`hygiene.ts`) read and write
 * their `~/.cache/docks-kit` files there; PI_CONFIG_DIR names the isolated config root under it; XDG_STATE_HOME
 * is a scratch folder, so no extension writes into the user state folder; TMPDIR is a scratch folder;
 * DOCKS_KIT_TALK_DIR is the private registry folder, so `talk` does not register in the default folder. PATH starts
 * with the scratch `bin` folder, so a `docks-kit` that a kit extension runs is the checkout launcher; the PATH of the
 * parent (`parentPath`, which the smoke requires) follows it.
 * Each environment that a mode derives from this one keeps these variables.
 */
const ENV_ALLOWLIST = ["PATH", "USER", "LANG", "TERM"];
function isolatedEnv(isolation: Isolation): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (ENV_ALLOWLIST.includes(key) || key.startsWith("LC_")))
      env[key] = value;
  }
  env["PATH"] = `${isolation.bin}${delimiter}${parentPath}`;
  env["HOME"] = isolation.home;
  env["PI_CONFIG_DIR"] = CONFIG_DIR_NAME;
  env["XDG_STATE_HOME"] = isolation.stateHome;
  env["TMPDIR"] = isolation.tmpDir;
  env[TALK_DIR_OVERRIDE] = isolation.registry;
  // Each omp process carries the run marker, so the cleanup finds it (`processSweep.ts`).
  env[RUN_MARKER] = runMarker;
  return env;
}

interface OmpDiagnostics {
  readonly stderr: string;
}

interface OmpResult extends OmpDiagnostics {
  readonly argv: readonly string[];
  readonly code: number | "timeout" | null;
  readonly stdout: string;
}

/** After the exit of an omp process, or after its stop, the longest wait for its output pipes to close. */
const OMP_DRAIN_MS = 2_000;

/**
 * The halt of each omp run of `runOmp` that has not settled: it stops the omp process (`stopChild` with SIGKILL),
 * waits up to `OMP_DRAIN_MS` for its output, and settles the run, also when the process stays alive or a descendant
 * keeps a pipe open.
 */
const ompHalts = new Map<OwnedChild, () => Promise<void>>();

/**
 * Runs omp to its exit, as the leader of its own process group. `onSpawn` gets the process id of the omp process, or
 * undefined when it did not start. The run settles at the close of the output pipes, `OMP_DRAIN_MS` after the exit
 * when a descendant keeps a pipe open, or through its halt (`ompHalts`). At the command timeout the session is still
 * live: `beforeTimeoutKill` runs and ends first, and then the halt sends SIGKILL to the omp process after its
 * identity check (`stopChild`), never to its group, and settles the run after the drain even when the stop is not
 * verified. Settling releases the pipes; a process group that still has a process stays in `owned`, so the cleanup
 * keeps the folders.
 */
function runOmp(
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  onSpawn?: (pid: number | undefined) => void,
  beforeTimeoutKill?: () => Promise<unknown>,
): Promise<OmpResult> {
  const { promise, resolve: done } = Promise.withResolvers<OmpResult>();
  assertRunning();
  const child = spawn(ompBinary, argv, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entry = adopt("omp", child);
  noteHome(env);
  onSpawn?.(child.pid);
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  let drain: ReturnType<typeof setTimeout> | undefined;
  const closed = Promise.withResolvers<number | null>();
  const settle = (code: number | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(drain);
    ompHalts.delete(entry);
    child.stdout.destroy();
    child.stderr.destroy();
    forgetWhenEmpty(entry);
    done({ argv, code: timedOut ? "timeout" : code, stdout, stderr });
  };
  let halting: Promise<void> | undefined;
  const halt = (): Promise<void> => {
    halting ??= (async (): Promise<void> => {
      await stopChild(entry, ["SIGKILL"], Date.now() + STOP_PHASE_MS);
      const { promise: drained, resolve: drainEnd } = Promise.withResolvers<void>();
      const wait = setTimeout(drainEnd, OMP_DRAIN_MS);
      void closed.promise.then(() => drainEnd());
      await drained;
      clearTimeout(wait);
      settle(child.exitCode);
    })();
    return halting;
  };
  ompHalts.set(entry, halt);
  const timer = setTimeout(() => {
    timedOut = true;
    void (beforeTimeoutKill?.() ?? Promise.resolve()).finally(() => void halt());
  }, COMMAND_TIMEOUT_MS);
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("error", (error) => {
    stderr += String(error);
  });
  // A descendant can hold a pipe open after the exit, so the exit starts a bounded drain.
  child.on("exit", (code) => {
    if (!settled) drain = setTimeout(() => settle(code), OMP_DRAIN_MS);
  });
  child.on("close", (code) => {
    closed.resolve(code);
    settle(code);
  });
  return promise;
}

// ---------- fake model ----------

/** One call of a fake model answer. A `task` call needs JSON arguments, such as its list of tasks. */
interface ModelCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonObject;
}
type Turn = readonly ModelCall[] | ((request: JsonObject) => readonly ModelCall[]);
/** The answer of the fake model to one request: tool calls, or a text; an empty list is a plain "ok" answer. */
type Answer = readonly ModelCall[] | string;
interface Script {
  turns: readonly Turn[];
  /**
   * When set, answers every request in place of `turns`. The answer can wait for the driver, so a turn of a
   * session lasts until the driver has acted on another session.
   */
  respond?: (request: JsonObject) => Promise<Answer>;
  /** Keep the print session live through attribution and the scan before its final answer. */
  registry?: SessionRegistryChecks;
  /**
   * Set with `turns` when a session answers more than once without a tool call: only a plain or text answer to a
   * request that it accepts gets the final scan. Without it, every plain or text answer does.
   */
  final?: ((request: JsonObject) => boolean) | undefined;
  /**
   * When it returns true after a scripted answer, the fake model answers that request with HTTP 503 in place of
   * the answer, so omp sends the request again.
   */
  retry?: (() => boolean) | undefined;
}

function sseChunk(model: Json, choice: JsonObject, extra: JsonObject = {}): string {
  return `data: ${JSON.stringify({ id: "omp-smoke", object: "chat.completion.chunk", created: 0, model, choices: [choice], ...extra })}\n\n`;
}

/**
 * The answer of the scripted turn for one request: tool calls, or a text ("ok" when the turn has no call).
 * `script.turns[n]` answers a request that holds n assistant messages, unless `script.respond` is set.
 */
async function scriptedAnswer(script: Script, request: JsonObject): Promise<Answer> {
  if (script.registry !== undefined) await script.registry.attribution;
  let answer: Answer | undefined;
  if (script.respond !== undefined) answer = await script.respond(request);
  else {
    const index = objects(request["messages"]).filter(
      (message) => message["role"] === "assistant",
    ).length;
    const turn = script.turns[index];
    answer = typeof turn === "function" ? turn(request) : turn;
  }
  const plain = answer === undefined || answer.length === 0 || typeof answer === "string";
  const finalAnswer = plain && (script.final?.(request) ?? true);
  if (finalAnswer && script.registry !== undefined) await script.registry.finalAnswer();
  return answer === undefined || answer.length === 0 ? PLAIN_ANSWER : answer;
}

/** Fake OpenAI-compatible model: records each request body and answers with the scripted tool calls or text, else with `PLAIN_ANSWER` and a stop. */
function startFakeModel(requests: JsonObject[], script: Script): Promise<Server> {
  const fake = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (req.method !== "POST" || req.url?.endsWith("/chat/completions") !== true) {
        res.writeHead(404).end();
        return;
      }
      const parsed = parseJsonText(body);
      if (!isObject(parsed)) {
        res.writeHead(400).end();
        return;
      }
      requests.push(parsed);
      const model = parsed["model"] ?? null;
      const usage = FAKE_USAGE;
      if (parsed["stream"] === true) {
        // A session without `retry` keeps the connection open with its headers while a turn waits.
        const retry = script.retry;
        if (retry === undefined) res.writeHead(200, { "content-type": "text/event-stream" });
        void scriptedAnswer(script, parsed)
          .catch((): Answer => PLAIN_ANSWER)
          .then((answer) => {
            // Cleanup closes the connection of a turn that still waits.
            if (res.destroyed) return;
            if (retry !== undefined) {
              if (retry()) {
                res.writeHead(503, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({ error: { message: "omp-smoke: send the request again" } }),
                );
                return;
              }
              res.writeHead(200, { "content-type": "text/event-stream" });
            }
            if (typeof answer !== "string") {
              const toolCalls = answer.map((call, index) => ({
                index,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              }));
              res.write(
                sseChunk(model, {
                  index: 0,
                  delta: { role: "assistant", tool_calls: toolCalls },
                  finish_reason: null,
                }),
              );
              res.write(
                sseChunk(model, { index: 0, delta: {}, finish_reason: "tool_calls" }, { usage }),
              );
            } else {
              res.write(
                sseChunk(model, {
                  index: 0,
                  delta: { role: "assistant", content: answer },
                  finish_reason: null,
                }),
              );
              res.write(sseChunk(model, { index: 0, delta: {}, finish_reason: "stop" }, { usage }));
            }
            res.end("data: [DONE]\n\n");
          });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "omp-smoke",
          object: "chat.completion",
          created: 0,
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: PLAIN_ANSWER },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
      );
    });
  });
  const { promise, resolve: ready, reject: fail } = Promise.withResolvers<Server>();
  fake.once("error", fail);
  fake.listen(0, "127.0.0.1", () => ready(fake));
  return promise;
}

const FAKE_USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

function modelsYaml(port: number, modelIds: readonly string[]): string {
  return [
    "providers:",
    `  ${MODEL_PROVIDER}:`,
    `    baseUrl: http://127.0.0.1:${port}/v1`,
    "    api: openai-completions",
    "    auth: none",
    "    models:",
    ...modelIds.flatMap((id) => [
      `      - id: ${id}`,
      "        name: omp smoke fake model",
      "        reasoning: false",
      "        input: [text]",
      "        contextWindow: 128000",
      "        maxTokens: 4096",
      "        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
    ]),
    "",
  ].join("\n");
}

// ---------- real state ----------

function mtimeOf(file: string): number | null {
  return existsSync(file) ? statSync(file).mtimeMs : null;
}

/**
 * The real omp roots that can hold the registry: the base config root, the XDG data root when one is set,
 * and the config and data roots of the active omp profile, which the kit resolves the same way (`ompPaths`).
 */
async function realRegistryRoots(): Promise<string[]> {
  const roots = [join(homedir(), process.env["PI_CONFIG_DIR"] || ".omp")];
  const dataHome = process.env["XDG_DATA_HOME"];
  if (dataHome) roots.push(join(dataHome, "omp"));
  const active = await Effect.runPromise(
    ompPaths({ home: homedir(), env: process.env, platform: process.platform }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  roots.push(active.configRoot, active.dataRoot);
  return [...new Set(roots)];
}

interface RealState {
  readonly registry: ReadonlyMap<string, number | null>;
}

/**
 * A snapshot of the real state: the modification times of the real omp registry files.
 */
async function realStateSnapshot(): Promise<RealState> {
  const files = (await realRegistryRoots()).flatMap((root) =>
    REAL_REGISTRY_FILES.map((file) => join(root, file)),
  );
  return {
    registry: new Map(files.map((file) => [file, mtimeOf(file)])),
  };
}

function realStateChanges(before: RealState): string[] {
  const changes: string[] = [];
  for (const [file, mtime] of before.registry) {
    if (mtimeOf(file) !== mtime) changes.push(`real state changed: ${file}`);
  }
  return changes;
}

// ---------- talk registry ----------

/**
 * The prefix of the registry folder that the smoke makes when it runs alone, in the system temporary root. The
 * scratch folder is too deep: the short path keeps each socket path inside `sun_path`.
 */
const TALK_DIR_PREFIX = "dkt-";
const PRIVATE_FOLDER_MODE = 0o700;
const PERMISSION_BITS = 0o777;
/** talk registers at session start, and its repair timer tries again each second. */
const REGISTRY_TIMEOUT_MS = 10_000;
/** The check line of the registry attribution, in each command. */
const REGISTRY_CHECK = "registry";
const REGISTRY_NOTE = "talk registered only in the private folder";

/** The output line of one check: `ok <name>`, or `FAIL <name>: <problem>`; an empty problem passes. */
function checkLine(name: string, problem: string): string {
  if (problem) return `FAIL ${name}: ${problem}`;
  return name === REGISTRY_CHECK ? `ok ${name}: ${REGISTRY_NOTE}` : `ok ${name}`;
}

/**
 * The private registry folder (mode 0700): the one that the supervisor made (`--registry`), or a new one in the
 * system temporary root. The cleanup removes it. A wrong mode adds a failure.
 */
function privateRegistry(failures: string[]): string {
  // An absolute temporary root, so the registry path does not depend on the working folder.
  const registry = provided?.registry ?? mkdtempSync(join(resolve(tmpdir()), TALK_DIR_PREFIX));
  talkDir = registry;
  const mode = statSync(registry).mode & PERMISSION_BITS;
  if (mode !== PRIVATE_FOLDER_MODE)
    failures.push(`the registry folder ${registry} has mode ${mode.toString(8)}, expected 700`);
  return registry;
}

/**
 * The default talk registry folder of the user: the folder that talk chooses without `DOCKS_KIT_TALK_DIR`
 * (`registryFolderFor` in `cli/talk/transport/folder.ts`), on Linux `/tmp/docks-kit-talk-<uid>`. On macOS it reads
 * `getconf DARWIN_USER_TEMP_DIR` through `shortCall`. The script only reads this folder.
 */
async function defaultTalkFolder(): Promise<string> {
  const darwinTemp =
    process.platform === "darwin"
      ? await shortCall(DARWIN_GETCONF, ["DARWIN_USER_TEMP_DIR"])
      : undefined;
  const darwinTempDir = darwinTemp?.ok === true ? darwinTemp.stdout : undefined;
  const choice = registryFolderFor({
    platform: process.platform,
    override: undefined,
    uid: process.getuid?.(),
    darwinTempDir,
    localAppData: process.env["LOCALAPPDATA"],
  });
  if (Result.isSuccess(choice)) return choice.success;
  throw new Error(`the default talk registry folder is unknown: ${choice.failure.reason}`);
}

/** The real path of `path`, or `path` when it does not resolve. */
function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * What identifies the registration of one omp session: the process id and the work folder of the omp child.
 * After a session change, also the session id of the new registration.
 */
interface Registration {
  readonly processId: number;
  readonly cwd: string;
  readonly sessionId?: string | undefined;
}

/** The registration in the words of a problem. */
function describeRegistration(registration: Registration): string {
  const session =
    registration.sessionId === undefined ? "" : ` and the session ${registration.sessionId}`;
  return `process ${registration.processId} with the folder ${registration.cwd}${session}`;
}

/** One entry file of a talk registry folder and its text. */
interface RegistryFile {
  readonly fileName: string;
  readonly text: string;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * The entry files of a talk registry folder, read by the trust rules of talk (`cli/talk/transport/trustPosix.ts`).
 * The folder and its ancestors must pass `checkRegistryFolder`: the folder is a real folder of the user with
 * mode 0700. `readSecretFile` reads each entry with `O_NOFOLLOW` and `O_NONBLOCK`, up to a size limit, and only
 * when it is a regular file of the user with mode 0600. A missing folder has no entry files. An entry name that
 * holds no regular file, for example a named pipe, is a failure, because talk never makes one. The function only
 * reads the folder.
 */
const registryFiles = Effect.fn("registryFiles")(function* (folder: string) {
  const present = yield* checkRegistryFolder(folder).pipe(
    Effect.as(true),
    Effect.catchTag("TalkFolderMissingError", () => Effect.succeed(false)),
  );
  if (!present) return [];
  const names = yield* fileCall(folder, "readdir", () =>
    readdirSync(folder)
      .filter((name) => ENTRY_NAME.test(name))
      .sort(),
  );
  const files: RegistryFile[] = [];
  for (const fileName of names) {
    const path = join(folder, fileName);
    const named = liveView.lstat(path);
    if (named._tag === "Found" && named.stat.kind !== "file")
      return yield* new TalkTrustError({
        path,
        reason: `the entry name holds a ${named.stat.kind}, not a regular file`,
      });
    const bytes = yield* readSecretFile(path);
    // talk withdrew the entry after the folder read.
    if (Option.isNone(bytes)) continue;
    const decoded = yield* Effect.try({
      try: () => strictUtf8.decode(bytes.value),
      catch: () => new TalkTrustError({ path, reason: "the entry is not UTF-8" }),
    });
    files.push({ fileName, text: decoded });
  }
  return files;
});

/** `registryFiles`, with a failure as a problem that names the folder. */
const readRegistry = (folder: string) =>
  registryFiles(folder).pipe(
    Effect.mapError(
      (failure) =>
        `the talk registry folder ${folder} is unsafe or unreadable: ${describeFailure(failure)}`,
    ),
  );

/**
 * The valid private entry of the registration, or undefined. Each entry must pass `decodeEntry`: the schema,
 * and the rules for the file name, the endpoint, and the socket path that talk peers apply. Then the entry
 * must have the process id, the work folder after `realpath`, and the session id when the registration names
 * one. An entry that talk peers reject fails, also beside a valid entry of the registration: only the omp
 * children of the run write to this folder.
 */
const privateEntry = Effect.fn("privateEntry")(function* (
  folder: string,
  registration: Registration,
  realCwd: string,
) {
  const kind = endpointKindFor(process.platform);
  const entries: RegistryEntry[] = [];
  for (const file of yield* readRegistry(folder)) {
    const entry = yield* decodeEntry(file.text, file.fileName, folder, kind).pipe(
      Effect.mapError(
        (rejected) =>
          `the private registry folder ${folder} holds the entry ${file.fileName}, which talk peers reject: ${rejected.reason.replace(/\s*\n\s*/g, " ")}`,
      ),
    );
    entries.push(entry);
  }
  return entries.find(
    (entry) =>
      entry.processId === registration.processId &&
      realOrSame(entry.cwd) === realCwd &&
      (registration.sessionId === undefined || entry.sessionId === registration.sessionId),
  );
});

/**
 * The names of the entry files whose JSON has the process id and, after `realpath`, the work folder of the
 * registration. Any entry of the omp child counts, also an entry that is not valid or that has other ids.
 */
function entriesOfProcess(files: readonly RegistryFile[], registration: Registration): string[] {
  const realCwd = realOrSame(registration.cwd);
  return files
    .filter((file) => {
      const entry = parseJsonText(file.text);
      if (!isObject(entry) || entry["processId"] !== registration.processId) return false;
      const cwd = entry["cwd"];
      return typeof cwd === "string" && realOrSame(cwd) === realCwd;
    })
    .map((file) => file.fileName);
}

/** The diagnostic of entries of the registration in the default folder; it names the default folder. */
function leakProblem(
  defaultFolder: string,
  names: readonly string[],
  registration: Registration,
): string {
  return `the default talk registry folder ${defaultFolder} holds the entry ${names.join(", ")} of process ${registration.processId} with the folder ${registration.cwd}`;
}

/**
 * The polls of one attribution, in the scan child. Each poll scans the private folder and then the default
 * folder; the default scan runs also when the private scan failed, so its diagnostic is not lost. No poll starts
 * after the cutoff `stopAt`. A poll that started before it sees a registration that appears before the poll lists
 * the folder, and it can end after the cutoff. Gives the attribution, or undefined when no poll that started
 * before the cutoff found a valid private entry or a problem.
 */
const attributionPolls = Effect.fn("attributionPolls")(function* (
  privateFolder: string,
  defaultFolder: string,
  registration: Registration,
  stopAt: number,
) {
  const realCwd = realOrSame(registration.cwd);
  for (;;) {
    if (Date.now() >= stopAt) return undefined;
    const found = yield* Effect.result(privateEntry(privateFolder, registration, realCwd));
    const leaked = yield* Effect.result(readRegistry(defaultFolder));
    const problems: string[] = [];
    if (Result.isFailure(leaked)) problems.push(leaked.failure);
    else {
      const names = entriesOfProcess(leaked.success, registration);
      if (names.length > 0) problems.push(leakProblem(defaultFolder, names, registration));
    }
    if (Result.isFailure(found)) problems.push(found.failure);
    if (problems.length > 0) {
      const failed: Attribution = { problem: problems.join("; "), instanceId: undefined };
      return failed;
    }
    if (Result.isSuccess(found) && found.success !== undefined) {
      const passed: Attribution = { problem: "", instanceId: found.success.instanceId };
      return passed;
    }
    yield* Effect.sleep(POLL_MS);
  }
});

/** A registration that a mode attributed, and the label of its omp session. */
interface Attributed {
  readonly label: string;
  readonly registration: Registration;
}

/**
 * The final scan, in the scan child: one read of the default folder, and the match of each registration by its
 * process id and folder. The registrations of one process after a session change match the same entries, so
 * each process counts once. Gives the problem, or an empty text.
 */
const finalScanProblem = Effect.fn("finalScanProblem")(function* (
  defaultFolder: string,
  attributed: readonly Attributed[],
) {
  const files = yield* Effect.result(readRegistry(defaultFolder));
  if (Result.isFailure(files)) return files.failure;
  const reported = new Set<string>();
  return attributed
    .map(({ label, registration }) => {
      const names = entriesOfProcess(files.success, registration);
      const key = `${registration.processId} ${realOrSame(registration.cwd)}`;
      if (names.length === 0 || reported.has(key)) return "";
      reported.add(key);
      return `${label} before it ended: ${leakProblem(defaultFolder, names, registration)}`;
    })
    .filter(Boolean)
    .join("; ");
});

/** A registration as JSON, for a request to the scan child; a registration without a session id omits it. */
function registrationJson(registration: Registration): JsonObject {
  const json: JsonObject = { processId: registration.processId, cwd: registration.cwd };
  if (registration.sessionId !== undefined) json["sessionId"] = registration.sessionId;
  return json;
}

/**
 * The registration of a request to the scan child, or undefined when the JSON has no such shape: a positive
 * integer process id, a folder, and a session id that is a string or absent.
 */
function registrationOf(value: unknown): Registration | undefined {
  if (!isObject(value)) return undefined;
  const processId = value["processId"];
  const cwd = text(value["cwd"]);
  const sessionId = value["sessionId"];
  if (typeof processId !== "number" || !Number.isInteger(processId) || processId <= 0)
    return undefined;
  if (cwd === undefined || cwd === "") return undefined;
  if (sessionId !== undefined && typeof sessionId !== "string") return undefined;
  return { processId, cwd, sessionId };
}

/**
 * The scan of a request to the scan child, with its JSON result: `{ kind: "attribution", status: "done", problem,
 * instanceId }` or `{ kind: "attribution", status: "none" }` for an attribution, and `{ kind: "final", status:
 * "done", problem }` for a final scan. Undefined for a malformed request: for example a cutoff `stopAt` that is
 * not a finite time within the deadline from now, a final scan without registrations, or a registration that has
 * no valid shape.
 */
function scanProgram(
  request: JsonObject,
): Effect.Effect<JsonObject, never, TalkPosixSystem> | undefined {
  const defaultFolder = text(request["defaultFolder"]);
  const stopAt = request["stopAt"];
  if (defaultFolder === undefined || typeof stopAt !== "number" || !Number.isFinite(stopAt))
    return undefined;
  if (stopAt > Date.now() + REGISTRY_TIMEOUT_MS) return undefined;
  if (request["kind"] === "attribution") {
    const privateFolder = text(request["privateFolder"]);
    const registration = registrationOf(request["registration"]);
    if (privateFolder === undefined || registration === undefined) return undefined;
    return attributionPolls(privateFolder, defaultFolder, registration, stopAt).pipe(
      Effect.map((attribution): JsonObject =>
        attribution === undefined
          ? { kind: "attribution", status: "none" }
          : {
              kind: "attribution",
              status: "done",
              problem: attribution.problem,
              instanceId: attribution.instanceId ?? null,
            },
      ),
    );
  }
  const items = request["attributed"];
  if (request["kind"] !== "final" || !Array.isArray(items) || items.length === 0) return undefined;
  const attributed: Attributed[] = [];
  for (const item of items) {
    const label = isObject(item) ? text(item["label"]) : undefined;
    const registration = isObject(item) ? registrationOf(item["registration"]) : undefined;
    if (label === undefined || registration === undefined) return undefined;
    attributed.push({ label, registration });
  }
  return finalScanProblem(defaultFolder, attributed).pipe(
    Effect.map((problem): JsonObject => ({ kind: "final", status: "done", problem })),
  );
}

/**
 * The scan child (`SCAN_COMMAND`): runs the scan of the JSON request `source` with the trust checks of talk and
 * prints one JSON result line with the kind of the request. It only reads the registry folders. Gives the exit
 * code.
 */
async function runScanChild(source: string): Promise<number> {
  const request = parseJsonText(source);
  if (!isObject(request)) return 2;
  const program = scanProgram(request);
  if (program === undefined) return 2;
  const result = await Effect.runPromise(
    program.pipe(Effect.provide(TalkPosixSystem.layer), Effect.result),
  );
  const answer: JsonObject = Result.isSuccess(result)
    ? result.success
    : {
        kind: request["kind"] ?? null,
        status: "done",
        problem: `the talk registry folders could not be read: ${describeFailure(result.failure)}`,
        instanceId: null,
      };
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  return 0;
}

/** The scan child starts no poll this long before the deadline, so its result reaches the smoke in time. */
const SCAN_REPORT_MARGIN_MS = 1_000;

/**
 * The end of one scan child: its result, decoded for the kind of the request, or the reason why it gave none.
 * The reason follows the subject of the scan in a diagnostic.
 */
type ScanOutcome<T> = { readonly value: T } | { readonly failure: string };

/**
 * Runs one registry scan, entry matching included, in a scan child process (`SCAN_COMMAND`) under one deadline
 * of `REGISTRY_TIMEOUT_MS` from its launch. `decode` checks the JSON result for the kind of the request; a result
 * that it rejects is an invalid result. The child starts no poll after its cutoff, `SCAN_REPORT_MARGIN_MS` before
 * the deadline. A file system call that stalls blocks only the child. At the deadline, while the child has not
 * reported its exit, the smoke sends SIGKILL to the child itself after its identity check (`stopChild`), never to
 * its process group. After the deadline, an early exit, or an invalid result, the smoke waits up to
 * `SCAN_GROUP_WAIT_MS` for the group of the child to be empty, because a process that the child started, such as a
 * macOS `ls -led`, can outlive the child. A group that is still live at the end of that wait fails the check and
 * goes into `liveScanGroups`, so the cleanup keeps both folders also when the group ends later; the diagnostic
 * leaves the disposition of the folders to the `cleanup:` lines. A clean result sends no signal: a clean scan waits
 * for each process that it started. A child that could
 * not start has no process and no group.
 */
function scanInChild<T>(
  request: JsonObject,
  decode: (result: JsonObject) => T | undefined,
): Promise<ScanOutcome<T>> {
  const deadline = Date.now() + REGISTRY_TIMEOUT_MS;
  const payload = JSON.stringify({ ...request, stopAt: deadline - SCAN_REPORT_MARGIN_MS });
  // The child leads its own process group (`detached`), so the smoke can wait for each process that it started.
  // The smoke refuses to run on Windows, so it needs no Windows process tree.
  assertRunning();
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), SCAN_COMMAND, payload], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const entry = adopt("scan", child);
  const output: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  const scanned = Promise.withResolvers<ScanOutcome<T>>();
  pendingScans.add(scanned.promise);
  void scanned.promise.finally(() => pendingScans.delete(scanned.promise));
  let settled = false;
  const settle = (outcome: ScanOutcome<T>, late = false): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if ("value" in outcome || entry.pgid === undefined) {
      forgetWhenEmpty(entry);
      scanned.resolve(outcome);
      return;
    }
    const pgid = entry.pgid;
    void (async (): Promise<void> => {
      let failure = outcome.failure;
      if (late) {
        const within = `did not end within ${REGISTRY_TIMEOUT_MS / 1_000} s`;
        const stop = await stopChild(entry, ["SIGKILL"], Date.now() + STOP_PHASE_MS);
        failure =
          stop.sent === "SIGKILL"
            ? `${within}, so the smoke sent SIGKILL to the scan child`
            : stop.exited
              ? `${within} after the scan child exited; the smoke sent no signal`
              : `${within}; the smoke sent no signal: ${stop.reason ?? "no reason"}`;
      }
      if (await awaitGroupEmpty(pgid, Date.now() + SCAN_GROUP_WAIT_MS)) owned.delete(entry);
      else {
        failure += `; a process of its process group was still live at the cutoff of the ${SCAN_GROUP_WAIT_MS / 1_000} s group wait, and the cleanup lines give the disposition of the folders`;
        liveScanGroups.push(
          `the process group ${String(pgid)} of a scan child was still live at the cutoff of its group wait`,
        );
      }
      scanned.resolve({ failure });
    })();
  };
  const timedOut: ScanOutcome<T> = { failure: "the deadline passed" };
  const timer = setTimeout(() => settle(timedOut, true), REGISTRY_TIMEOUT_MS);
  child.on("error", (error) =>
    settle({ failure: `could not start the scan child: ${error.message}` }),
  );
  // A process that the child started can hold its stdout open, so `close` can come late: an early exit counts at
  // the `exit` event, and `close` only decodes the output of a child that exited 0.
  child.on("exit", (code, signal) => {
    if (signal !== null)
      settle({
        failure: `ended early: the scan child stopped on ${signal} before it gave a result`,
      });
    else if (code !== 0)
      settle({
        failure: `ended early: the scan child exited with code ${code} before it gave a result`,
      });
  });
  child.on("close", (code, signal) => {
    if (code !== 0 || signal !== null) return;
    if (Date.now() > deadline) return settle(timedOut, true);
    const source = Buffer.concat(output).toString("utf8");
    const parsed = parseJsonText(source);
    const value = isObject(parsed) ? decode(parsed) : undefined;
    settle(
      value === undefined
        ? { failure: `gave an invalid result: ${short(source.trim()) || "no output"}` }
        : { value },
    );
  });
  return scanned.promise;
}

/**
 * The registry attribution of one live omp session (H7). A default folder that holds an entry of the omp child
 * fails at once: a session that lost `DOCKS_KIT_TALK_DIR` registers only there. The check passes when the
 * private folder holds a valid entry of the registration. An unsafe or unreadable folder, or a private entry
 * that talk peers reject, fails at once. Entries of other sessions do not count, because each check matches
 * the process id and the folder together. The polls run in one scan child under one deadline (`scanInChild`).
 */
async function registryAttribution(
  privateFolder: string,
  defaultFolder: string,
  registration: Registration,
): Promise<Attribution> {
  const outcome = await scanInChild(
    {
      kind: "attribution",
      privateFolder,
      defaultFolder,
      registration: registrationJson(registration),
    },
    decodeAttribution,
  );
  if ("failure" in outcome)
    return {
      problem: `the scans of the talk registry folders ${privateFolder} and ${defaultFolder} ${outcome.failure}`,
      instanceId: undefined,
    };
  if (outcome.value !== "none") return outcome.value;
  return {
    problem: `no valid entry of ${describeRegistration(registration)} in the private registry folder ${privateFolder} in the polls that the scan child started before its cutoff, ${(REGISTRY_TIMEOUT_MS - SCAN_REPORT_MARGIN_MS) / 1_000} s after its launch (the hard deadline is ${REGISTRY_TIMEOUT_MS / 1_000} s)`,
    instanceId: undefined,
  };
}

/**
 * The final scan of the default folder for the registrations of one omp process, immediately before the smoke
 * ends that process, while it is still live. It runs in a scan child under one deadline (`scanInChild`). A match
 * fails with the diagnostic that names the default folder, so a copy that a session writes there after its
 * attribution passed still fails the run.
 */
async function finalLeakProblem(run: Run, attributed: readonly Attributed[]): Promise<string> {
  if (attributed.length === 0) return "";
  const outcome = await scanInChild(
    {
      kind: "final",
      defaultFolder: run.defaultRegistry,
      attributed: attributed.map(({ label, registration }) => ({
        label,
        registration: registrationJson(registration),
      })),
    },
    decodeFinal,
  );
  return "failure" in outcome
    ? `the final scan of the default talk registry folder ${run.defaultRegistry} ${outcome.failure}`
    : outcome.value;
}

/**
 * The registry attribution of the omp session `label` of a run; the problem names the session. `sessionId`
 * names the session of a registration that a session change made.
 */
async function labeledAttribution(
  run: Run,
  label: string,
  processId: number | undefined,
  cwd: string,
  ...[sessionId]: [sessionId?: string]
): Promise<Attribution> {
  const attribution =
    processId === undefined
      ? { problem: "the omp process did not start", instanceId: undefined }
      : await registryAttribution(run.isolation.registry, run.defaultRegistry, {
          processId,
          cwd,
          sessionId,
        });
  return attribution.problem
    ? { ...attribution, problem: `${label}: ${attribution.problem}` }
    : attribution;
}

/** The problem of the registry attribution of the omp session `label` of a run, or an empty text. */
async function sessionAttribution(
  run: Run,
  label: string,
  processId: number | undefined,
  cwd: string,
): Promise<string> {
  return (await labeledAttribution(run, label, processId, cwd)).problem;
}

/** The problems of several attributions, as one check problem. */
async function attributionProblem(checks: readonly Promise<string>[]): Promise<string> {
  return (await Promise.all(checks)).filter(Boolean).join("; ");
}

/**
 * The registry checks of one `omp -p` session of the load mode or the `hooks` mode (`sessionRegistryChecks`).
 * `onSpawn` starts the attribution, and the fake model holds each answer until it ends. The fake model holds the
 * text answer that ends the session until the final scan of the default folder ends, and the command timeout
 * (`beforeTimeoutKill`) uses the timeout hook. `problem` gives the problems of all checks after the session, or
 * an empty text.
 */
function printSessionRegistry(
  run: Run,
  label: string,
  cwd: string,
): {
  onSpawn: (pid: number | undefined) => void;
  beforeTimeoutKill: () => Promise<string>;
  problem: () => Promise<string>;
} {
  let checks: SessionRegistryChecks | undefined;
  return {
    onSpawn: (pid) => {
      if (pid === undefined) return;
      checks = sessionRegistryChecks({
        attribution: sessionAttribution(run, label, pid, cwd),
        scanFinal: () => finalLeakProblem(run, [{ label, registration: { processId: pid, cwd } }]),
      });
      run.script.registry = checks;
    },
    beforeTimeoutKill: () => checks?.timeout() ?? Promise.resolve(""),
    problem: async () => {
      run.script.registry = undefined;
      return checks === undefined
        ? `${label}: the omp session did not start`
        : checks.problem(label);
    },
  };
}

// ---------- plugin discovery ----------

function parseJson(source: string, label: string, failures: string[]): JsonObject | null {
  const parsed = parseJsonText(source);
  if (isObject(parsed)) return parsed;
  failures.push(`${label} did not print a JSON object`);
  return null;
}

function frontmatterName(file: string): string | null {
  const front = readFrontmatter(readFileSync(file, "utf8"));
  const name = front.ok ? front.value["name"] : undefined;
  return typeof name === "string" && name !== "" ? name : null;
}

function pluginAgentNames(root: string): Set<string> {
  const names = new Set<string>();
  const agentsDir = join(root, "agents");
  if (!existsSync(agentsDir)) return names;
  for (const file of readdirSync(agentsDir)) {
    if (!file.endsWith(".md")) continue;
    const name = frontmatterName(join(agentsDir, file));
    if (name !== null) names.add(name);
  }
  return names;
}

/** The name of each skill folder of a plugin, sorted: the folders under `skills/` that hold a `SKILL.md`. */
function pluginSkillNames(root: string): string[] {
  const skillsDir = join(root, "skills");
  if (!existsSync(skillsDir)) return [];
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsDir, entry.name, "SKILL.md")))
    .map((entry) => frontmatterName(join(skillsDir, entry.name, "SKILL.md")) ?? entry.name)
    .sort();
}

function pluginHiddenSkillNames(root: string): string[] {
  const skillsDir = join(root, "skills");
  if (!existsSync(skillsDir)) return [];
  const hidden: string[] = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(skillsDir, entry.name, "SKILL.md");
    if (!existsSync(file)) continue;
    const front = readFrontmatter(readFileSync(file, "utf8"));
    if (front.ok && front.value["disable-model-invocation"] === true) {
      hidden.push(frontmatterName(file) ?? entry.name);
    }
  }
  return hidden.sort();
}

const SKILLS_CATALOG = /<skills>\n([\s\S]*?)<\/skills>/;
const SKILL_BULLET = /^- ([^:\s]+): /gm;

function catalogSkillNames(request: JsonObject): string[] | null {
  for (const part of messageTexts(request, true)) {
    const match = SKILLS_CATALOG.exec(part);
    if (match !== null) {
      return [...(match[1] ?? "").matchAll(SKILL_BULLET)].map((hit) => hit[1] ?? "");
    }
  }
  return null;
}

function hiddenCatalogProblems(
  request: JsonObject | undefined,
  shipped: readonly string[],
  hidden: readonly string[],
): string[] {
  if (request === undefined) return ["no opening fixture request to inspect the skill catalog"];
  const listed = catalogSkillNames(request);
  if (listed === null) return ["the opening system prompt has no <skills> catalog"];
  const catalog = new Set(listed);
  const problems: string[] = [];
  const leaked = hidden.filter((name) => catalog.has(name));
  if (leaked.length > 0)
    problems.push(`hidden skills leaked into the model catalog: ${leaked.join(",")}`);
  const missing = shipped.filter((name) => !hidden.includes(name) && !catalog.has(name));
  if (missing.length > 0)
    problems.push(`visible skills missing from the model catalog: ${missing.join(",")}`);
  return problems;
}

function stateLogLines(stateDir: string): string[] {
  const logsDir = join(stateDir, "logs");
  if (!existsSync(logsDir)) return [];
  return readdirSync(logsDir)
    .filter((file) => file.endsWith(".log"))
    .flatMap((file) => readFileSync(join(logsDir, file), "utf8").split("\n"));
}

/** The linked kit plugin as omp lists it. */
interface LinkedPlugin {
  /** The `path` of the npm row: the package link under `<state>/plugins/node_modules/`. */
  readonly path: string;
  /** The folder that the link resolves to. */
  readonly realPath: string;
}

/**
 * Folder prefixes of the linked plugin: the package link that omp loads from, the folder it resolves to,
 * and the plugin folder of this checkout.
 */
function pluginRoots(plugin: LinkedPlugin): string[] {
  return [...new Set([plugin.path, plugin.realPath, pluginDir])].map((root) => root + sep);
}

/** Text that marks an omp message as one about the kit plugin: its folders and its package name. */
function pluginMarkers(plugin: LinkedPlugin | null): string[] {
  return [...(plugin === null ? [pluginDir + sep] : pluginRoots(plugin)), PACKAGE_NAME];
}

/**
 * omp warnings about the kit plugin: skill list warnings, warning lines on stderr, and warn/error log records.
 * A "Failed to load extension" record is an error record, so an extension that throws at load counts. The
 * markers cover each extension of the plugin (`hygiene.ts` too), because omp names the file it loads.
 */
function countWarnings(
  skillWarnings: readonly Json[],
  results: readonly OmpDiagnostics[],
  stateDir: string,
  markers: readonly string[],
): string[] {
  const mentions = (line: string): boolean => markers.some((marker) => line.includes(marker));
  const warnings = new Set<string>();
  for (const warning of skillWarnings) {
    const line = typeof warning === "string" ? warning : JSON.stringify(warning);
    if (mentions(line)) warnings.add(line);
  }
  for (const result of results) {
    for (const line of result.stderr.split("\n")) {
      if (/warn|error|fail/i.test(line) && mentions(line)) warnings.add(line.trim());
    }
  }
  for (const line of stateLogLines(stateDir)) {
    const record = parseJsonText(line);
    if (!isObject(record)) continue;
    const level = record["level"];
    if (level !== "warn" && level !== "warning" && level !== "error") continue;
    const { timestamp: _timestamp, pid: _pid, ...rest } = record;
    const entry = JSON.stringify(rest);
    if (mentions(entry)) warnings.add(entry);
  }
  return [...warnings];
}

interface OmpOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  /** Gets the process id of the omp process, or undefined when it did not start. */
  readonly onSpawn?: (pid: number | undefined) => void;
  /** Runs and ends before the command timeout kills omp, while omp is still live. */
  readonly beforeTimeoutKill?: () => Promise<unknown>;
}

interface Run {
  readonly isolation: Isolation;
  readonly env: Record<string, string>;
  /** The folder that omp runs in by default. */
  readonly workDir: string;
  readonly requests: JsonObject[];
  readonly script: Script;
  readonly results: OmpDiagnostics[];
  readonly omp: (argv: readonly string[], options?: OmpOptions) => Promise<OmpResult>;
  readonly plugin: LinkedPlugin | null;
  /** The modification time of the fresh sweep stamp in the scratch home. */
  readonly sweepStampMtime: number | null;
  /** The default talk registry folder of the user, which the run only reads. */
  readonly defaultRegistry: string;
}

/** The shipped talk bundle and its manifest entry in the kit plugin. */
const TALK_BUNDLE = "talk.js";
const TALK_EXTENSION_ENTRY = `./extensions/${TALK_BUNDLE}`;
/** The talk modes: omp offers each tool to the provider and mounts none as a Bash command. */
const TALK_CONFIG_YAML = "tools:\n  commands: false\n";

/** What a mode changes in the isolated state before omp links the plugin. */
interface InstallSetup {
  /** The model ids that the fake provider offers. */
  readonly modelIds: readonly string[];
  /** The text of `<config root>/agent/config.yml`, or null for no file. */
  readonly configYaml: string | null;
  /** The plugin folder to link, which it can make in the scratch folder, or null for none. */
  readonly pluginFolder: ((scratchDir: string, failures: string[]) => string) | null;
}

/** The load, `hooks`, and `agents` modes: the plugin folder of this checkout and no `config.yml`. */
const DEFAULT_SETUP: InstallSetup = {
  modelIds: [MODEL_ID],
  configYaml: null,
  pluginFolder: () => pluginDir,
};

/**
 * Makes the scratch folder with isolated omp state, the private talk registry folder, and the fake model, and links
 * the plugin folder of `setup`. Each omp command that exits non-zero adds a failure.
 */
async function install(failures: string[], setup: InstallSetup = DEFAULT_SETUP): Promise<Run> {
  const defaultRegistry = await defaultTalkFolder();
  scratch = await createScratch();
  const home = join(scratch, "home");
  const isolation: Isolation = {
    home,
    stateDir: join(home, CONFIG_DIR_NAME),
    stateHome: join(scratch, "state"),
    tmpDir: join(scratch, "tmp"),
    registry: privateRegistry(failures),
    bin: join(scratch, "bin"),
  };
  const workDir = join(scratch, "work");
  // The folders are private (0700) whatever the umask, as a real home is: `docks-kit scratch remove`
  // refuses a path below a folder that another user can change, so the hygiene tools need this.
  for (const dir of [
    join(isolation.stateDir, "agent"),
    isolation.stateHome,
    isolation.tmpDir,
    workDir,
    isolation.bin,
  ])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeLauncherScript(isolation.bin, launcher);
  // A fresh stamp: the `hygiene.ts` session-start sweep (`docks-kit tidy --apply`) is not due, so it does not start.
  const stamp = join(home, ".cache", ...SWEEP_STAMP);
  mkdirSync(dirname(stamp), { recursive: true, mode: 0o700 });
  writeFileSync(stamp, "");
  const env = isolatedEnv(isolation);

  const requests: JsonObject[] = [];
  const script: Script = { turns: [] };
  const fake = await startFakeModel(requests, script);
  servers.add(fake);
  const address = fake.address();
  if (address === null || typeof address === "string")
    throw new Error("the fake model has no TCP port");
  writeFileSync(
    join(isolation.stateDir, "agent", "models.yml"),
    modelsYaml(address.port, setup.modelIds),
  );
  if (setup.configYaml !== null)
    writeFileSync(join(isolation.stateDir, "agent", "config.yml"), setup.configYaml);

  const results: OmpDiagnostics[] = [];
  const omp = async (argv: readonly string[], options: OmpOptions = {}): Promise<OmpResult> => {
    const result = await runOmp(
      argv,
      options.cwd ?? workDir,
      options.env ?? env,
      options.onSpawn,
      options.beforeTimeoutKill,
    );
    results.push(result);
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim().split("\n")[0] ?? "";
      failures.push(`omp ${argv.join(" ")} exited ${result.code}${detail ? `: ${detail}` : ""}`);
    }
    return result;
  };

  let plugin: LinkedPlugin | null = null;
  if (setup.pluginFolder !== null) {
    await omp(["plugin", "link", setup.pluginFolder(scratch, failures)]);
    if (!existsSync(join(isolation.stateDir, "plugins")))
      failures.push(`omp kept no plugin state in ${isolation.stateDir}`);
    plugin = rowPlugin((await kitRows(omp, failures))[0], failures);
  }
  return {
    isolation,
    env,
    workDir,
    requests,
    script,
    results,
    omp,
    plugin,
    sweepStampMtime: mtimeOf(stamp),
    defaultRegistry,
  };
}

async function kitRows(
  omp: Run["omp"],
  failures: string[],
  env?: Record<string, string>,
): Promise<JsonObject[]> {
  const list = parseJson(
    (await omp(["plugin", "list", "--json"], env === undefined ? {} : { env })).stdout,
    "omp plugin list --json",
    failures,
  );
  return objects(list?.["npm"]).filter((entry) => entry["name"] === PACKAGE_NAME);
}

function rowPlugin(row: JsonObject | undefined, failures: string[]): LinkedPlugin | null {
  const path = text(row?.["path"]);
  if (path === undefined)
    failures.push(`omp plugin list --json has no npm row ${PACKAGE_NAME} with a path`);
  else if (!existsSync(path)) failures.push(`the ${PACKAGE_NAME} path ${path} does not exist`);
  else return { path, realPath: realpathSync(path) };
  return null;
}

/** Problems that show that a kit extension acted outside the scratch state: a started hygiene sweep. */
function isolationProblems(run: Run): string[] {
  const stamp = join(run.isolation.home, ".cache", ...SWEEP_STAMP);
  return mtimeOf(stamp) === run.sweepStampMtime
    ? []
    : [`the hygiene sweep stamp ${stamp} changed, so a sweep started`];
}

function manifestName(failures: string[]): string {
  const manifest = join(pluginDir, "package.json");
  if (!existsSync(manifest)) {
    failures.push(`${manifest} does not exist`);
    return "missing";
  }
  const name =
    text(parseJson(readFileSync(manifest, "utf8"), manifest, failures)?.["name"]) ?? "missing";
  if (name !== PACKAGE_NAME) failures.push(`${manifest} names ${name}, expected ${PACKAGE_NAME}`);
  return name;
}

/** The `omp.extensions` of the manifest in `root`; a missing `talk.js` entry or file adds a failure. */
function talkBundleEntries(root: string, failures: string[]): string[] {
  const manifestPath = join(root, "package.json");
  if (!existsSync(manifestPath)) {
    failures.push(`the manifest ${manifestPath} does not exist`);
    return [];
  }
  const ompField = parseJson(readFileSync(manifestPath, "utf8"), manifestPath, failures)?.["omp"];
  const list = isObject(ompField) ? ompField["extensions"] : undefined;
  const entries = Array.isArray(list)
    ? list.filter((entry): entry is string => typeof entry === "string")
    : [];
  if (!entries.includes(TALK_EXTENSION_ENTRY))
    failures.push(`the manifest ${manifestPath} has no entry ${TALK_EXTENSION_ENTRY}`);
  const bundle = join(root, "extensions", TALK_BUNDLE);
  if (!existsSync(bundle)) failures.push(`${bundle} does not exist`);
  return entries;
}

/** The load mode: the linked package and what omp loads from it (`loadChecks`). */
async function smoke(): Promise<{ lines: string[]; registry: string | null }> {
  if (!existsSync(pluginDir))
    return { lines: [`FAIL plugin folder ${pluginDir} does not exist`], registry: null };
  const failures: string[] = [];
  const name = manifestName(failures);
  const realBefore = await realStateSnapshot();
  const run = await install(failures);
  const loaded = await loadChecks(run, run.plugin, "session", failures);
  if (run.plugin !== null && run.plugin.realPath !== realpathSync(pluginDir))
    failures.push(`${PACKAGE_NAME} resolves to ${run.plugin.realPath}, expected ${pluginDir}`);
  const lines = [
    `${name} -> ${run.plugin?.realPath ?? "missing"}`,
    ...loaded.lines,
    checkLine(REGISTRY_CHECK, loaded.registryProblem),
  ];
  failures.push(...isolationProblems(run), ...realStateChanges(realBefore));
  return {
    lines: [...lines, ...failures.map((failure) => `FAIL ${failure}`)],
    registry: run.isolation.registry,
  };
}

function repeated(names: readonly string[]): string[] {
  return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
}

function pluginRuleNames(root: string): string[] {
  const rulesDir = join(root, "rules");
  if (!existsSync(rulesDir)) return [];
  return readdirSync(rulesDir)
    .filter((file) => file.endsWith(".md"))
    .map((file) => file.slice(0, -".md".length))
    .sort();
}

async function loadChecks(
  run: Run,
  plugin: LinkedPlugin | null,
  label: string,
  failures: string[],
  env: Record<string, string> = run.env,
): Promise<{ lines: string[]; registryProblem: string }> {
  const skillList = parseJson(
    (await run.omp(["skill", "list", "--json"], { env })).stdout,
    "omp skill list --json",
    failures,
  );
  const ruleList = parseJsonText((await run.omp(["ttsr", "list", "--json"], { env })).stdout);
  if (!Array.isArray(ruleList)) failures.push("omp ttsr list --json did not print a JSON array");
  const start = run.requests.length;
  const registry = printSessionRegistry(run, label, run.workDir);
  await run.omp(
    [
      "-p",
      "--mode",
      "json",
      "--model",
      `${MODEL_PROVIDER}/${MODEL_ID}`,
      "--no-title",
      "--no-session",
      SESSION_PROMPT,
    ],
    { env, onSpawn: registry.onSpawn, beforeTimeoutKill: registry.beforeTimeoutKill },
  );
  const registryProblem = await registry.problem();

  const extensions = plugin === null ? [] : talkBundleEntries(plugin.realPath, failures);
  const roots = plugin === null ? [] : pluginRoots(plugin);
  const inPlugin = (path: Json | undefined): boolean =>
    typeof path === "string" && roots.some((root) => path.startsWith(root));
  const shipped = pluginSkillNames(pluginDir);
  const hidden = pluginHiddenSkillNames(pluginDir);
  const allSkills = objects(skillList?.["skills"]);
  const skills = allSkills
    .filter((skill) => inPlugin(skill["filePath"]))
    .map((skill) => text(skill["name"]) ?? "(no name)")
    .sort();
  const hiddenListed = allSkills
    .filter((skill) => inPlugin(skill["filePath"]) && skill["hide"] === true)
    .map((skill) => text(skill["name"]) ?? "(no name)")
    .sort();
  const lines = [
    `skills: ${skills.length}`,
    `skill names: ${skills.join(",")}`,
    `hidden skills: ${hiddenListed.join(",")}`,
  ];
  // The loaded skills are the skill folders of the plugin.
  if (skills.join(",") !== shipped.join(","))
    failures.push(
      `skills: ${skills.length}, expected the ${shipped.length} skill folders of ${pluginDir}: ${shipped.join(",")}`,
    );
  if (hiddenListed.join(",") !== hidden.join(","))
    failures.push(`hidden skills: ${hiddenListed.join(",")}, expected ${hidden.join(",")}`);
  const skillTwice = repeated(
    allSkills.map((skill) => text(skill["name"]) ?? "").filter((name) => shipped.includes(name)),
  );
  if (skillTwice.length > 0) failures.push(`skills loaded more than once: ${skillTwice.join(",")}`);

  const sessionRequests = run.requests.slice(start);
  const openingRequest = sessionRequests.find(
    (request) =>
      request["model"] === MODEL_ID &&
      !holdsHandoverPrompt(request) &&
      offeredTool(request, TASK_TOOL) !== undefined,
  );
  const catalogListed =
    openingRequest === undefined
      ? null
      : (catalogSkillNames(openingRequest)
          ?.filter((name) => shipped.includes(name))
          .sort() ?? null);
  lines.push(
    `catalog skills: ${catalogListed === null ? "missing" : String(catalogListed.length)}`,
  );
  failures.push(...hiddenCatalogProblems(openingRequest, shipped, hidden));

  const shippedRules = pluginRuleNames(pluginDir);
  const allRules = objects(ruleList);
  const rules = allRules
    .filter((rule) => inPlugin(rule["path"]))
    .map((rule) => text(rule["name"]) ?? "(no name)")
    .sort();
  lines.push(`rules: ${rules.join(",")}`);
  if (rules.join(",") !== shippedRules.join(","))
    failures.push(
      `rules: ${rules.join(",")}, expected the rules of ${pluginDir}: ${shippedRules.join(",")}`,
    );
  const ruleTwice = repeated(
    allRules.map((rule) => text(rule["name"]) ?? "").filter((name) => shippedRules.includes(name)),
  );
  if (ruleTwice.length > 0) failures.push(`rules loaded more than once: ${ruleTwice.join(",")}`);

  const verdict = loadVerdict(run.requests.slice(start), {
    model: MODEL_ID,
    prompt: SESSION_PROMPT,
    ownAgents: plugin === null ? new Set<string>() : pluginAgentNames(plugin.realPath),
    requiredAgents: requiredAgentsOf(pluginDir),
  });
  lines.push(
    `agents: ${verdict.agents.join(",")}`,
    `extensions: ${extensions.join(",")}`,
    `talk tool: ${verdict.talkOffered ? "offered" : "missing"}`,
  );
  failures.push(...verdict.failures);
  const agentTwice = repeated(verdict.agents);
  if (agentTwice.length > 0) failures.push(`agents listed more than once: ${agentTwice.join(",")}`);

  const skillWarnings = Array.isArray(skillList?.["warnings"]) ? skillList["warnings"] : [];
  const warnings = countWarnings(
    skillWarnings,
    run.results,
    run.isolation.stateDir,
    pluginMarkers(plugin),
  );
  lines.push(`warnings: ${warnings.length}`);
  if (warnings.length > 0)
    failures.push(
      `omp reported ${warnings.length} warning(s) about the plugin: ${warnings.join(" | ")}`,
    );
  return { lines, registryProblem };
}

// ---------- plugin-only ----------

const OLDER_CLI_VERSION = "0.0.1";
const LINKED_REFUSAL = "linked from a local path";

function checkoutVersion(): string {
  const manifestPath = join(repo, "package.json");
  const manifest = parseJsonText(readFileSync(manifestPath, "utf8"));
  const version = isObject(manifest) ? text(manifest["version"]) : undefined;
  if (version === undefined) throw new Error(`${manifestPath} has no version`);
  return version;
}

async function packedPackage(
  outDir: string,
  version: string,
): Promise<
  { readonly tarball: string; readonly manifest: JsonObject } | { readonly problem: string }
> {
  const packed = await shortCall(process.execPath, [
    join(repo, "cli", "scripts", "pack-plugin.ts"),
    outDir,
    version,
  ]);
  const tarball = packed.stdout.trim().split("\n").pop() ?? "";
  if (!packed.ok || packed.code !== 0 || !isAbsolute(tarball) || !existsSync(tarball))
    return { problem: `pack-plugin.ts ${callFailure(packed)}` };
  const read = await shortCall("tar", ["-xzOf", tarball, "package/package.json"]);
  const manifest = read.ok && read.code === 0 ? parseJsonText(read.stdout) : undefined;
  if (!isObject(manifest))
    return { problem: `${tarball} has no package/package.json object: ${callFailure(read)}` };
  return { tarball, manifest };
}

async function startPackageRegistry(
  tarball: string,
  manifest: JsonObject,
  version: string,
): Promise<string> {
  const bytes = readFileSync(tarball);
  const tarballPath = `/${PACKAGE_NAME}/-/${PACKAGE_NAME}-${version}.tgz`;
  let packument = "";
  const registry = createServer((req, res) => {
    if (req.method === "GET" && req.url === `/${PACKAGE_NAME}`)
      res.writeHead(200, { "content-type": "application/json" }).end(packument);
    else if (req.method === "GET" && req.url === tarballPath)
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
    else res.writeHead(404).end();
  });
  servers.add(registry);
  const { promise, resolve: ready, reject: fail } = Promise.withResolvers<void>();
  registry.once("error", fail);
  registry.listen(0, "127.0.0.1", () => ready());
  await promise;
  const address = registry.address();
  if (address === null || typeof address === "string")
    throw new Error("the package registry has no TCP port");
  const url = `http://127.0.0.1:${address.port}/`;
  packument = JSON.stringify({
    name: PACKAGE_NAME,
    "dist-tags": { latest: version },
    versions: {
      [version]: {
        ...manifest,
        dist: {
          tarball: `${url}${tarballPath.slice(1)}`,
          shasum: createHash("sha1").update(bytes).digest("hex"),
          integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
        },
      },
    },
  });
  return url;
}

async function pluginOnlyMode(): Promise<{ lines: string[]; registry: string | null }> {
  const checks: string[] = [];
  const failures: string[] = [];
  const check = (name: string, problems: readonly string[] = []): void => {
    checks.push(checkLine(name, [...problems, ...failures.splice(0)].filter(Boolean).join("; ")));
  };
  const realBefore = await realStateSnapshot();
  const run = await install(failures, { ...DEFAULT_SETUP, pluginFolder: null });
  check("install");
  if (scratch === null) throw new Error("the scratch folder is gone");
  const scratchDir = scratch;
  const version = checkoutVersion();
  const packed = await packedPackage(join(scratchDir, "pack"), version);
  if ("problem" in packed) {
    check("pack", [packed.problem]);
    return { lines: checks, registry: run.isolation.registry };
  }
  check("pack");
  const registryUrl = await startPackageRegistry(packed.tarball, packed.manifest, version);
  const npmEnv: Record<string, string> = { ...run.env, BUN_CONFIG_REGISTRY: registryUrl };
  const cliEnv = (label: string, cliVersion: string): Record<string, string> => {
    const bin = join(scratchDir, `bin-${label}`);
    mkdirSync(bin, { mode: 0o700 });
    writeLauncherScript(bin, launcher, cliVersion);
    return { ...npmEnv, PATH: `${bin}${delimiter}${npmEnv["PATH"] ?? ""}` };
  };
  const holdsText = (requests: readonly JsonObject[], needle: string): boolean =>
    requests.some((request) => JSON.stringify(request["messages"] ?? null).includes(needle));
  const installText = `bun add -g docks-kit@${version}`;
  const registryProblems: string[] = [];

  await run.omp(["plugin", "install", PACKAGE_NAME], { env: npmEnv });
  check("npm-install");
  const npmRows = await kitRows(run.omp, failures, npmEnv);
  const npmPath = join(run.isolation.stateDir, "plugins", "node_modules", PACKAGE_NAME);
  const npmRow = npmRows[0];
  const npmProblems: string[] = [];
  if (npmRows.length !== 1)
    npmProblems.push(
      `omp plugin list --json lists ${npmRows.length} ${PACKAGE_NAME} rows, expected 1`,
    );
  if (npmRow !== undefined && text(npmRow["version"]) !== version)
    npmProblems.push(`the row has version ${errorText(npmRow["version"])}, expected ${version}`);
  const npmPlugin = rowPlugin(npmRow, failures);
  if (npmPlugin !== null) {
    const stat = lstatSync(npmPlugin.path);
    if (npmPlugin.path !== npmPath)
      npmProblems.push(`the row path is ${npmPlugin.path}, expected ${npmPath}`);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      npmProblems.push(`${npmPlugin.path} is a link or no folder, expected the installed folder`);
  }
  check("npm-row", npmProblems);

  const equalStart = run.requests.length;
  const npmLoad = await loadChecks(
    run,
    npmPlugin,
    "npm-session",
    failures,
    cliEnv("equal", version),
  );
  registryProblems.push(npmLoad.registryProblem);
  check("npm-load");
  check(
    "cli-equal-silent",
    holdsText(run.requests.slice(equalStart), "docks-kit@")
      ? [`a request of the session with docks-kit ${version} on PATH holds a CLI version notice`]
      : [],
  );

  const olderStart = run.requests.length;
  const older = printSessionRegistry(run, "cli-older", run.workDir);
  await run.omp(
    [
      "-p",
      "--mode",
      "json",
      "--model",
      `${MODEL_PROVIDER}/${MODEL_ID}`,
      "--no-title",
      "--no-session",
      SESSION_PROMPT,
    ],
    {
      env: cliEnv("older", OLDER_CLI_VERSION),
      onSpawn: older.onSpawn,
      beforeTimeoutKill: older.beforeTimeoutKill,
    },
  );
  registryProblems.push(await older.problem());
  check(
    "cli-older-notice",
    holdsText(run.requests.slice(olderStart), installText)
      ? []
      : [
          `no request of the session with docks-kit ${OLDER_CLI_VERSION} on PATH holds "${installText}"`,
        ],
  );

  // A kit home without `.git`, as a global install has, so sync runs no `git fetch` in the checkout.
  const kitHomeDir = join(scratchDir, "kit-home");
  mkdirSync(kitHomeDir, { mode: 0o700 });
  writeFileSync(
    join(kitHomeDir, "package.json"),
    `${JSON.stringify({ name: "docks-kit", version })}\n`,
  );
  let syncPath = npmEnv["PATH"] ?? "";
  if (ompBinary.includes(sep)) {
    const ompDir = join(scratchDir, "bin-omp");
    mkdirSync(ompDir, { mode: 0o700 });
    symlinkSync(ompBinary, join(ompDir, "omp"));
    syncPath = `${ompDir}${delimiter}${syncPath}`;
  }
  const synced = await shortCall(launcher, ["sync"], {
    cwd: run.workDir,
    env: { ...npmEnv, DOCKS_KIT_HOME: kitHomeDir, PATH: syncPath },
  });
  const kitDir = join(run.isolation.home, ".docks-kit", "omp-plugin");
  check("sync", [
    synced.ok && synced.code === 0 ? "" : `${launcher} sync ${callFailure(synced)}`,
    existsSync(join(kitDir, "package.json")) ? "" : `sync wrote no ${join(kitDir, "package.json")}`,
  ]);

  const syncRows = await kitRows(run.omp, failures, npmEnv);
  const syncProblems: string[] = [];
  if (syncRows.length !== 1)
    syncProblems.push(
      `omp plugin list --json lists ${syncRows.length} ${PACKAGE_NAME} rows, expected 1`,
    );
  const syncPlugin = rowPlugin(syncRows[0], failures);
  if (syncPlugin !== null) {
    if (!lstatSync(syncPlugin.path).isSymbolicLink())
      syncProblems.push(`${syncPlugin.path} is no link`);
    if (!existsSync(kitDir) || syncPlugin.realPath !== realpathSync(kitDir))
      syncProblems.push(`${PACKAGE_NAME} resolves to ${syncPlugin.realPath}, expected ${kitDir}`);
  }
  check("sync-row", syncProblems);
  const syncLoad = await loadChecks(run, syncPlugin, "sync-session", failures, npmEnv);
  registryProblems.push(syncLoad.registryProblem);
  check("sync-load");

  const upgrade = await runOmp(["plugin", "upgrade", PACKAGE_NAME], run.workDir, npmEnv);
  run.results.push(upgrade);
  const upgradeText = `${upgrade.stdout}\n${upgrade.stderr}`;
  check("upgrade-refused", [
    upgrade.code === 0
      ? `omp plugin upgrade ${PACKAGE_NAME} exited 0`
      : upgradeText.includes(LINKED_REFUSAL)
        ? ""
        : `omp plugin upgrade ${PACKAGE_NAME} exited ${upgrade.code} without "${LINKED_REFUSAL}": ${short(upgradeText)}`,
  ]);
  check("isolated", isolationProblems(run));
  check("real-state", realStateChanges(realBefore));
  check(REGISTRY_CHECK, registryProblems);
  return { lines: checks, registry: run.isolation.registry };
}

const SANDBOX = ["bwrap", "--dev-bind", "/", "/", "--unshare-net"];

function member(value: unknown, key: string): JsonObject {
  const field: unknown = isObject(value) ? value[key] : undefined;
  return isObject(field) ? field : {};
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

async function loadedState(
  env: Record<string, string>,
  cwd: string,
  model: string,
): Promise<JsonObject> {
  const { peer, ready } = startRpcOmp(
    [
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--api-key",
      "dummy-no-request",
      "--model",
      model,
    ],
    cwd,
    env,
    SANDBOX,
  );
  try {
    await ready;
    const state = await peer.send({ type: "get_state" });
    if (!isObject(state)) throw new Error(`get_state of ${model} gave no object`);
    return state;
  } finally {
    await peer.close();
  }
}

async function upgradeMode(
  seedHome: string,
): Promise<{ lines: string[]; registry: string | null }> {
  const checks: string[] = [];
  const failures: string[] = [];
  const check = (name: string, problems: readonly string[] = []): void => {
    checks.push(checkLine(name, [...problems, ...failures.splice(0)].filter(Boolean).join("; ")));
  };
  const realBefore = await realStateSnapshot();
  const run = await install(failures, { ...DEFAULT_SETUP, pluginFolder: null });
  check("install");
  if (scratch === null) throw new Error("the scratch folder is gone");
  const scratchDir = scratch;
  const agentDir = join(run.isolation.stateDir, "agent");
  for (const name of ["config.yml", "models.yml"])
    cpSync(join(seedHome, ".omp", "agent", name), join(agentDir, name));
  const kitHomeDir = join(scratchDir, "kit-home");
  mkdirSync(kitHomeDir, { mode: 0o700 });
  writeFileSync(
    join(kitHomeDir, "package.json"),
    `${JSON.stringify({ name: "docks-kit", version: checkoutVersion() })}\n`,
  );
  let syncPath = run.env["PATH"] ?? "";
  if (ompBinary.includes(sep)) {
    const ompDir = join(scratchDir, "bin-omp");
    mkdirSync(ompDir, { mode: 0o700 });
    symlinkSync(ompBinary, join(ompDir, "omp"));
    syncPath = `${ompDir}${delimiter}${syncPath}`;
  }
  const syncEnv: Record<string, string> = {
    ...run.env,
    DOCKS_KIT_HOME: kitHomeDir,
    PATH: syncPath,
    BUN_INSTALL_CACHE_DIR: join(scratchDir, "bun-cache"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(scratchDir, "bun-transpiler"),
  };

  const before = homeSnapshot(run.isolation.home);
  const preview = await shortCall(launcher, ["sync", "--dry-run"], {
    cwd: run.workDir,
    env: syncEnv,
  });
  const changed = homeSnapshot(run.isolation.home).join("\n") !== before.join("\n");
  check("upgrade-preview", [
    preview.ok && preview.code === 0 ? "" : `${launcher} sync --dry-run ${callFailure(preview)}`,
    ...previewProblems(preview.stdout.split("\n")),
    existsSync(join(run.isolation.stateDir, "plugins")) ? "the preview installed a plugin" : "",
    changed ? "the preview changed the home folder" : "",
  ]);

  const synced = await shortCall(launcher, ["sync"], { cwd: run.workDir, env: syncEnv });
  check("upgrade-sync", [
    synced.ok && synced.code === 0 ? "" : `${launcher} sync ${callFailure(synced)}`,
  ]);
  const deployed = readFileSync(join(agentDir, "config.yml"), "utf8");
  check("upgrade-config", [
    deployed === readFileSync(join(repo, "SoT", ".omp", "config.yml"), "utf8")
      ? ""
      : `${join(agentDir, "config.yml")} differs from SoT/.omp/config.yml`,
  ]);

  const config: unknown = parseYaml(deployed);
  const roles = member(config, "modelRoles");
  const tags = member(config, "modelTags");
  const ompEnv: Record<string, string> = { ...syncEnv, PI_CODING_AGENT_DIR: agentDir };
  for (const role of Object.keys(tags)) {
    const name = text(member(tags, role)["name"]);
    checks.push(checkLine(`upgrade-tag ${role} ${String(name)}`, name ? "" : "no tag name"));
  }
  for (const role of Object.keys(tags)) {
    try {
      const state = await loadedState(ompEnv, run.workDir, `@${role}`);
      const model = member(state, "model");
      const loaded = `${errorText(model["provider"])}/${errorText(model["id"])}:${errorText(state["thinkingLevel"])}`;
      const problem =
        loaded === roles[role] ? "" : `omp loads ${loaded}, the role is ${errorText(roles[role])}`;
      checks.push(checkLine(`upgrade-role ${role}${problem ? "" : ` ${loaded}`}`, problem));
    } catch (error) {
      checks.push(checkLine(`upgrade-role ${role}`, errorText(error)));
    }
  }

  const models: unknown = parseYaml(readFileSync(join(agentDir, "models.yml"), "utf8"));
  const sotModels: unknown = parseYaml(
    readFileSync(join(repo, "SoT", ".omp", "models.yml"), "utf8"),
  );
  check("upgrade-models", missingOverrides(sotModels, models));
  const seedModels: unknown = parseYaml(
    readFileSync(join(seedHome, ".omp", "agent", "models.yml"), "utf8"),
  );
  check("upgrade-kept", keptOverrides(seedModels, sotModels, models));
  const providers = member(models, "providers");
  for (const provider of Object.keys(providers)) {
    const overrides = member(member(providers, provider), "modelOverrides");
    for (const id of Object.keys(overrides)) {
      const wanted = member(member(overrides, id), "thinking");
      if (Object.keys(wanted).length === 0) continue;
      const selector = `${provider}/${id}`;
      try {
        const ladder = member(
          member(await loadedState(ompEnv, run.workDir, selector), "model"),
          "thinking",
        );
        const efforts = Array.isArray(ladder["efforts"]) ? ladder["efforts"].map(String) : [];
        const loaded = `${efforts.join(",")} default ${errorText(ladder["defaultLevel"])}`;
        const problem =
          JSON.stringify(ladder["efforts"]) === JSON.stringify(wanted["efforts"]) &&
          ladder["defaultLevel"] === wanted["defaultLevel"]
            ? ""
            : `omp loads ${loaded}`;
        checks.push(checkLine(`upgrade-ladder ${selector}${problem ? "" : ` ${loaded}`}`, problem));
      } catch (error) {
        checks.push(checkLine(`upgrade-ladder ${selector}`, errorText(error)));
      }
    }
  }
  check("isolated", isolationProblems(run));
  check("real-state", realStateChanges(realBefore));
  return { lines: checks, registry: run.isolation.registry };
}

// ---------- hooks ----------

const NUDGE_TEXT = "Edited files inside context-tree node(s): scripts";
const NUDGE_PREFIX = "Edited files inside context-tree node(s)";
/** The new file that the real `write` tool creates inside the `scripts` node, and its content. */
const NUDGE_WRITE_FILE = "scripts/added.mjs";
const NUDGE_WRITE_CONTENT = "export const added = true;\n";
/** The `scratch_new` tool description and the reminder after a temporary directory prefer scratch over /tmp. */
const SCRATCH_TOOL_TEXT = "Prefer it over /tmp";
const SCRATCH_REMINDER_TEXT = "Prefer a directory from the `scratch_new` tool";

const FIXTURE_CI_LINE = "export const ok = true;";
/** The files of the scratch git repository: a root README.md and a nested `scripts` context-tree node. */
const FIXTURE_FILES: Readonly<Record<string, string>> = {
  "AGENTS.md": "# Rules\n",
  "README.md": "# Smoke repository\n",
  "notes.txt": "notes\n",
  "scripts/AGENTS.md": "# scripts\n",
  "scripts/ci.mjs": `${FIXTURE_CI_LINE}\n`,
};

function bash(id: string, commandText: string): ToolCall[] {
  return [{ id, name: "bash", arguments: { command: commandText } }];
}

/** An `edit` call in the default sloppy payload format that replaces the line `find` of `path` with `line`. */
function sloppyEdit(id: string, path: string, find: string, line: string): ToolCall[] {
  return [
    {
      id,
      name: "edit",
      arguments: { input: `@@:open ${path}\n@@:find\n${find}\n@@:rep\n${line}\n` },
    },
  ];
}

/** The messages of an `omp --mode json` event stream, in order. */
function streamMessages(stdout: string): JsonObject[] {
  const messages: JsonObject[] = [];
  for (const line of stdout.split("\n")) {
    const event = parseJsonText(line);
    if (isObject(event) && event["type"] === "message_end" && isObject(event["message"]))
      messages.push(event["message"]);
  }
  return messages;
}

interface CallOutcome {
  readonly isError: boolean;
  readonly text: string;
  /** The texts of the added-context messages that follow the tool result before the next assistant message. */
  readonly context: readonly string[];
}

function callOutcome(messages: readonly JsonObject[], id: string): CallOutcome | null {
  const index = messages.findIndex(
    (message) => message["role"] === "toolResult" && message["toolCallId"] === id,
  );
  const result = messages[index];
  if (result === undefined) return null;
  const context: string[] = [];
  for (const message of messages.slice(index + 1)) {
    if (message["role"] === "assistant") break;
    if (message["role"] === "developer") context.push(textOf(message["content"]));
  }
  return { isError: result["isError"] === true, text: textOf(result["content"]), context };
}

function short(line: string): string {
  const flat = line.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 160)}...` : flat;
}

/**
 * Runs one git command through `shortCall`; after a signal, it throws instead (`assertRunning`), so a fixture flow
 * stops there. A failed or late call throws.
 */
async function gitIn(
  cwd: string,
  env: Record<string, string>,
  gitArgs: readonly string[],
): Promise<string> {
  assertRunning();
  const result = await shortCall("git", gitArgs, { cwd, env });
  if (!result.ok || result.code !== 0)
    throw new Error(`git ${gitArgs.join(" ")} failed: ${callFailure(result)}`);
  return result.stdout;
}

interface SessionOptions {
  readonly turns: readonly Turn[];
  /** The request whose answer ends the session (`Script.final`), when it is not the first plain answer. */
  readonly final?: (request: JsonObject) => boolean;
  readonly extraArgv?: readonly string[];
  /** Variables that replace those of the hooks environment for this session, such as `PATH`. */
  readonly env?: Readonly<Record<string, string>>;
  /** `Script.retry` for this session. */
  readonly retry?: () => boolean;
}

interface SessionResult {
  readonly messages: JsonObject[];
}

async function hooks(): Promise<{ lines: string[]; registry: string | null }> {
  const checks: string[] = [];
  const check = (name: string, problem: string | null): void => {
    checks.push(checkLine(name, problem ?? ""));
  };
  if (!existsSync(pluginDir)) {
    check("install", `plugin folder ${pluginDir} does not exist`);
    return { lines: checks, registry: null };
  }
  const realBefore = await realStateSnapshot();
  const installFailures: string[] = [];
  const run = await install(installFailures);
  check("install", installFailures.join("; "));
  if (scratch === null) throw new Error("the scratch folder is gone");

  // A scratch git repository with its own git config, so no global git setting (signing, hooks) applies.
  const repoDir = join(scratch, "repo");
  const gitConfig = join(scratch, "gitconfig");
  writeFileSync(
    gitConfig,
    "[user]\n\tname = omp smoke\n\temail = omp-smoke@example.invalid\n[commit]\n\tgpgsign = false\n",
  );
  const gitEnv: Record<string, string> = {
    ...run.env,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const [file, content] of Object.entries(FIXTURE_FILES)) {
    mkdirSync(dirname(join(repoDir, file)), { recursive: true });
    writeFileSync(join(repoDir, file), content);
  }
  const git = (...gitArgs: string[]): Promise<string> => gitIn(repoDir, gitEnv, gitArgs);
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-q", "-m", "chore: start");
  const sessionFailures: string[] = [];
  const registryProblems: string[] = [];
  const session = async (
    name: string,
    { turns, final, extraArgv = [], env: sessionEnv = {}, retry }: SessionOptions,
  ): Promise<SessionResult> => {
    const env: Record<string, string> = {
      ...gitEnv,
      ...sessionEnv,
    };
    run.script.turns = turns;
    run.script.final = final;
    run.script.retry = retry;
    const registry = printSessionRegistry(run, name, repoDir);
    const result = await run.omp(
      [
        "-p",
        "--mode",
        "json",
        "--model",
        `${MODEL_PROVIDER}/${MODEL_ID}`,
        "--no-title",
        ...extraArgv,
        SCRIPTED_PROMPT,
      ],
      {
        cwd: repoDir,
        env,
        onSpawn: registry.onSpawn,
        beforeTimeoutKill: registry.beforeTimeoutKill,
      },
    );
    run.script.turns = [];
    run.script.final = undefined;
    run.script.retry = undefined;
    const registryProblem = await registry.problem();
    if (registryProblem) registryProblems.push(registryProblem);
    if (result.code !== 0)
      sessionFailures.push(
        `${name} session exited ${result.code}: ${short(result.stderr || result.stdout)}`,
      );
    return { messages: streamMessages(result.stdout) };
  };

  // Nudge: an edit and a new-file write in the `scripts` node add a context message; an edit of the root
  // README.md, a failed edit, and a write to a URL add none. The write runs the real `write` tool, so the check
  // sees the paths that the host forwards in its result. The session folder lies inside the `scripts` node, so a
  // `local://` write resolves to a file inside the node, and only the URL rule keeps the nudge away.
  const nudge = await session("nudge", {
    extraArgv: ["--session-dir", join(repoDir, "scripts", ".sessions")],
    turns: [
      sloppyEdit("nudge-node", "scripts/ci.mjs", FIXTURE_CI_LINE, "export const ok = false;"),
      [
        {
          id: "nudge-write",
          name: "write",
          arguments: { path: NUDGE_WRITE_FILE, content: NUDGE_WRITE_CONTENT },
        },
      ],
      sloppyEdit("nudge-root", "README.md", "# Smoke repository", "# Smoke repository (edited)"),
      // The first edit replaced the line that this edit finds, so this edit fails.
      sloppyEdit("nudge-failed", "scripts/ci.mjs", FIXTURE_CI_LINE, "export const ok = 0;"),
      [
        {
          id: "nudge-url",
          name: "write",
          arguments: { path: "local://notes.md", content: "notes\n" },
        },
      ],
    ],
  });
  const node = callOutcome(nudge.messages, "nudge-node");
  if (!node) check("nudge-node-edit", "no tool result in the event stream");
  else if (node.isError) check("nudge-node-edit", `the edit failed: ${short(node.text)}`);
  else if (
    node.context.some((line) => line.includes(NUDGE_TEXT)) &&
    !node.text.includes(NUDGE_PREFIX)
  )
    check("nudge-node-edit", null);
  else
    check(
      "nudge-node-edit",
      `no separate added-context message with '${NUDGE_TEXT}' after the tool result`,
    );
  const written = callOutcome(nudge.messages, "nudge-write");
  const writtenFile = join(repoDir, NUDGE_WRITE_FILE);
  if (!written) check("nudge-node-write", "no tool result in the event stream");
  else if (written.isError) check("nudge-node-write", `the write failed: ${short(written.text)}`);
  else if (!existsSync(writtenFile) || readFileSync(writtenFile, "utf8") !== NUDGE_WRITE_CONTENT)
    check("nudge-node-write", `${NUDGE_WRITE_FILE} does not hold the written content`);
  else if (
    written.context.some((line) => line.includes(NUDGE_TEXT)) &&
    !written.text.includes(NUDGE_PREFIX)
  )
    check("nudge-node-write", null);
  else
    check(
      "nudge-node-write",
      `no separate added-context message with '${NUDGE_TEXT}' after the tool result`,
    );
  const quiet = (name: string, id: string, expectError: boolean): void => {
    const outcome = callOutcome(nudge.messages, id);
    if (!outcome) return check(name, "no tool result in the event stream");
    if (outcome.isError !== expectError)
      return check(
        name,
        `the call ${expectError ? "did not fail" : "failed"}: ${short(outcome.text)}`,
      );
    const nudged = outcome.context.find((line) => line.includes(NUDGE_PREFIX));
    return check(
      name,
      nudged === undefined ? null : `an added-context message follows: ${short(nudged)}`,
    );
  };
  quiet("nudge-root-edit-none", "nudge-root", false);
  quiet("nudge-failed-edit-none", "nudge-failed", true);
  quiet("nudge-url-write-none", "nudge-url", false);

  // Hygiene: the request lists `scratch_new` as preferred over /tmp, and a `mktemp -d` result gets the reminder.
  // The session answers twice without a tool call: `ok` after the directory, and `ok` again after the stop
  // reminder. Its final scan runs before the second answer, at the request that continues after the stop hook.
  const hygieneStop = { model: MODEL_ID, callId: "hygiene-mktemp" } as const;
  const stopsHygiene = (request: JsonObject): boolean => {
    const directory = toolResultText(request, hygieneStop.callId)?.trim();
    return (
      directory !== undefined &&
      isAbsolute(directory) &&
      stopContinued(request, { ...hygieneStop, directory })
    );
  };
  const requestsBefore = run.requests.length;
  const hygiene = await session("hygiene", {
    turns: [bash(hygieneStop.callId, "mktemp -d")],
    final: stopsHygiene,
  });
  // omp lists an extension tool such as `scratch_new` in the system prompt as "- `<name>` — <description>".
  const scratchLine = run.requests
    .slice(requestsBefore)
    .flatMap((request) => objects(request["messages"]))
    .filter((message) => message["role"] === "system" || message["role"] === "developer")
    .flatMap((message) => textOf(message["content"]).split("\n"))
    .find((line) => line.startsWith("- `scratch_new` — "));
  check(
    "hygiene-scratch-tool",
    scratchLine === undefined
      ? "no request lists the scratch_new tool"
      : scratchLine.includes(SCRATCH_TOOL_TEXT)
        ? null
        : `the scratch_new line lacks '${SCRATCH_TOOL_TEXT}': ${short(scratchLine)}`,
  );
  const temp = callOutcome(hygiene.messages, hygieneStop.callId);
  if (!temp) check("hygiene-temp-reminder", "no tool result in the event stream");
  else
    check(
      "hygiene-temp-reminder",
      temp.context.some((line) => line.includes(SCRATCH_REMINDER_TEXT))
        ? null
        : `no added-context message with '${SCRATCH_REMINDER_TEXT}' after the tool result`,
    );
  const directory = temp?.text.trim();
  check(
    "hygiene-stop-reminder",
    directory !== undefined &&
      isAbsolute(directory) &&
      run.requests.some(
        (request, index) =>
          index >= requestsBefore && stopContinued(request, { ...hygieneStop, directory }),
      )
      ? null
      : "no request continued the hygiene session after its plain answer with a new stop reminder that names the fixture directory",
  );

  // Hygiene tools: the model calls scratch_new, tidy_report, and scratch_remove through the host, so omp
  // validates each argument against the registered schema and runs the tool with the docks-kit on PATH.
  // The scratch folder lives in the scratch home. One driver runs every scratch tool session: it passes the
  // turns of a new `ScratchToolScript` to `session` and returns what the checks read. The checks below read
  // the canonical target of the folder, which the tool results name. Only two inputs vary: `printedBin` puts a
  // stand-in `docks-kit` first on PATH, and `recheck` moves the folder away after the first passed check and
  // answers that request with HTTP 503, so omp sends it again.
  const scratchRoot = join(realpathSync(run.isolation.home), ".cache", "docks-kit", "scratch");
  const scratchSession = async (
    name: string,
    inputs: { readonly printedBin?: string; readonly recheck?: boolean } = {},
  ) => {
    const script = new ScratchToolScript(
      scratchRoot,
      new Set(existsSync(scratchRoot) ? readdirSync(scratchRoot) : []),
    );
    const [create, report, remove] = script.turns();
    if (create === undefined || typeof report !== "function" || typeof remove !== "function")
      throw new Error("the scratch tool script has no second and third turn that read the request");
    let reportRequests = 0;
    let moved = false;
    let answerWith503 = false;
    // The removal turn ran after the second turn had answered a repeated request.
    let removalAfterRepeat = false;
    const from = run.requests.length;
    const { messages } = await session(name, {
      turns: [
        create,
        (request) => {
          reportRequests += 1;
          const calls = report(request);
          const checked = script.created;
          if (inputs.recheck === true && !moved && "target" in checked) {
            renameSync(checked.target, `${checked.target}-moved`);
            moved = true;
            answerWith503 = true;
          }
          return calls;
        },
        (request) => {
          if (reportRequests >= 2) removalAfterRepeat = true;
          return remove(request);
        },
      ],
      ...(inputs.printedBin === undefined
        ? {}
        : { env: { PATH: `${inputs.printedBin}${delimiter}${run.env["PATH"] ?? ""}` } }),
      ...(inputs.recheck === true
        ? {
            retry: () => {
              const once = answerWith503;
              answerWith503 = false;
              return once;
            },
          }
        : {}),
    });
    const removals = removalOperands(run.requests.slice(from));
    return {
      created: script.created,
      messages,
      removals,
      reportRequests,
      requests: run.requests.length - from,
      moved,
      removalAfterRepeat,
    };
  };
  const tools = await scratchSession("hygiene-tools");
  const createdFolder = "target" in tools.created ? tools.created.target : undefined;
  const created = callOutcome(tools.messages, SCRATCH_NEW_CALL);
  if (!created) check("hygiene-tool-scratch-new", "no tool result in the event stream");
  else if (created.isError)
    check("hygiene-tool-scratch-new", `the call failed: ${short(created.text)}`);
  else
    check(
      "hygiene-tool-scratch-new",
      "problem" in tools.created ? `${tools.created.problem}: ${short(created.text)}` : null,
    );
  const report = callOutcome(tools.messages, TIDY_REPORT_CALL);
  if (!report) check("hygiene-tool-tidy-report", "no tool result in the event stream");
  else if (report.isError)
    check("hygiene-tool-tidy-report", `the call failed: ${short(report.text)}`);
  else
    check(
      "hygiene-tool-tidy-report",
      createdFolder !== undefined && report.text.includes(createdFolder)
        ? null
        : `the report does not name the scratch folder: ${short(report.text)}`,
    );
  const removed = callOutcome(tools.messages, SCRATCH_REMOVE_CALL);
  if (!removed) check("hygiene-tool-scratch-remove", "no tool result in the event stream");
  else if (removed.isError)
    check("hygiene-tool-scratch-remove", `the call failed: ${short(removed.text)}`);
  else if (createdFolder === undefined || existsSync(createdFolder))
    check("hygiene-tool-scratch-remove", `${createdFolder ?? "the folder"} still exists`);
  else
    check(
      "hygiene-tool-scratch-remove",
      removed.text.includes(createdFolder)
        ? null
        : `the result does not name the removed folder: ${short(removed.text)}`,
    );

  // The same driver with a stand-in that prints the new folder as `<root>/./<name>`: scratch_remove must get
  // that path as printed, and the removal must still remove the folder and name its real path.
  const printedBin = join(scratch, "printed-bin");
  // The stand-in writes synchronously, so the step asserts first that the run goes on, as `whileRunning` does.
  assertRunning();
  writePrintedPathLauncher(printedBin, join(run.isolation.bin, LAUNCHER_NAME));
  const printed = await scratchSession("hygiene-tools-printed", { printedBin });
  const printedPath = callOutcome(printed.messages, SCRATCH_NEW_CALL)?.text.trim() ?? "";
  const printedRemoved = callOutcome(printed.messages, SCRATCH_REMOVE_CALL);
  check(
    "hygiene-tool-printed-operand",
    !printedPath.includes(`${sep}.${sep}`)
      ? `the stand-in printed no path with /./: ${short(printedPath)}`
      : JSON.stringify(printed.removals) !== JSON.stringify([[printedPath]])
        ? `scratch_remove got ${short(JSON.stringify(printed.removals))}, not [["${printedPath}"]]`
        : !("target" in printed.created) ||
            printedRemoved === null ||
            printedRemoved.isError ||
            existsSync(printed.created.target) ||
            !printedRemoved.text.includes(printed.created.target)
          ? `the removal did not remove and name the real folder: ${short(printedRemoved?.text ?? "no tool result")}`
          : null,
  );

  // The same driver with the recheck input: the session must reach the removal turn after the repeated
  // request failed the folder check, and that turn must send no scratch_remove.
  const recheck = await scratchSession("hygiene-tools-recheck", { recheck: true });
  check(
    "hygiene-tool-recheck",
    !recheck.moved
      ? "the first folder check of the second turn did not pass"
      : recheck.reportRequests < 2
        ? "omp did not send the second-turn request again after the HTTP 503 answer"
        : !recheck.removalAfterRepeat
          ? `the session ended before the removal turn that follows the failed folder check: the fake model got ${recheck.requests} requests in the session, ${recheck.reportRequests} of them in the second turn`
          : recheck.removals.length > 0
            ? `scratch_remove got ${short(JSON.stringify(recheck.removals))} after the repeated request failed the folder check`
            : null,
  );

  const warnings = countWarnings(
    [],
    run.results,
    run.isolation.stateDir,
    pluginMarkers(run.plugin),
  );
  check(
    "extensions-loaded",
    warnings.length > 0
      ? `omp reported ${warnings.length} warning(s) about the plugin: ${warnings.join(" | ")}`
      : null,
  );
  check("sessions", sessionFailures.join("; "));
  check("isolated", isolationProblems(run).join("; "));
  check("real-state", realStateChanges(realBefore).join("; "));
  check(REGISTRY_CHECK, registryProblems.join("; "));
  return { lines: checks, registry: run.isolation.registry };
}

// ---------- agents ----------

/** The final text of each dispatched agent. */
const AGENT_ANSWER = "agent smoke done";
const TASK_TOOL = "task";
const TELEMETRY_WAIT_MS = 20_000;

/** The function object of the tool `name` that a request offers, or undefined. */
function offeredTool(request: JsonObject, name: string): JsonObject | undefined {
  return objects(request["tools"])
    .map((tool) => (isObject(tool["function"]) ? tool["function"] : tool))
    .find((fn) => fn["name"] === name);
}

/** The texts of the messages of a request, with or without the system messages. */
function messageTexts(request: JsonObject, system: boolean): string[] {
  return objects(request["messages"])
    .filter((message) => (message["role"] === "system") === system)
    .map((message) => textOf(message["content"]));
}

/**
 * The arguments of one `task` call that dispatches `agent`, in the shape of the task tool schema `schema`: the
 * array field whose items have an `agent` field gets one item with that agent, and each other required field of
 * the call and of the item gets a short text. A reason is returned when a required field is not a string.
 */
function taskArguments(
  schema: Json | undefined,
  agent: string,
  taskText: string,
): JsonObject | string {
  if (!isObject(schema) || !isObject(schema["properties"]))
    return "the task tool has no parameter schema";
  const listEntry = Object.entries(schema["properties"]).find(
    ([, field]) =>
      isObject(field) &&
      isObject(field["items"]) &&
      isObject(field["items"]["properties"]) &&
      "agent" in field["items"]["properties"],
  );
  const items =
    listEntry !== undefined && isObject(listEntry[1]) ? listEntry[1]["items"] : undefined;
  if (listEntry === undefined || !isObject(items))
    return "the task tool schema has no list of tasks with an agent field";
  const fill = (object: JsonObject, given: JsonObject): JsonObject | string => {
    const fields = isObject(object["properties"]) ? object["properties"] : {};
    const required = Array.isArray(object["required"]) ? object["required"] : [];
    const value: JsonObject = { ...given };
    for (const key of required) {
      if (typeof key !== "string" || key in value) continue;
      const field = fields[key];
      if (!isObject(field) || field["type"] !== "string")
        return `the task tool schema needs the field ${key}, which is not a string`;
      value[key] = key === "task" ? taskText : `Reply with ${AGENT_ANSWER}.`;
    }
    return value;
  };
  const item = fill(items, { agent });
  return typeof item === "string" ? item : fill(schema, { [listEntry[0]]: [item] });
}

/**
 * The `agents` mode: one `omp -p` session in which the fake model calls `task` once for each plugin agent that
 * has a skill of its own name and answers each subagent with a final text. The first request of each subagent must hold
 * the body of `skill://<agent>/SKILL.md` of the linked plugin, which omp sends when the agent file names the
 * skill in `autoloadSkills`.
 */
async function agentsMode(): Promise<{ lines: string[]; registry: string | null }> {
  const checks: string[] = [];
  const check = (name: string, problem: string): void => {
    checks.push(checkLine(name, problem));
  };
  if (!existsSync(pluginDir)) {
    check("install", `plugin folder ${pluginDir} does not exist`);
    return { lines: checks, registry: null };
  }
  const requiredAgents = requiredAgentsOf(pluginDir);
  const realBefore = await realStateSnapshot();
  const installFailures: string[] = [];
  const run = await install(installFailures);
  check("install", installFailures.join("; "));
  const plugin = run.plugin;
  if (plugin === null) {
    for (const agent of requiredAgents)
      check(`agent-autoload ${agent}`, "omp did not link the plugin");
    return { lines: checks, registry: run.isolation.registry };
  }

  // Each agent is checked on its own: a missing or empty file fails only the check of its agent.
  const expectations = requiredAgents.map((agent) => agentExpectation(plugin.realPath, agent));
  const dispatched = expectations.filter((expectation) => expectation.problem === "");
  const firstRequests = new Map<string, JsonObject>();
  const agentRequests = new Map<string, number>();
  const telemetryOn = await shortCall(launcher, ["telemetry", "on"], { env: run.env });
  check("telemetry-on", telemetryOn.ok && telemetryOn.code === 0 ? "" : callFailure(telemetryOn));
  let taskSchema: Json | undefined;
  let mainOpening: JsonObject | undefined;
  const dispatchProblems: string[] = [];
  // A subagent request has the agent body in its system prompt and offers no task tool.
  const mainRequest = (request: JsonObject): boolean =>
    offeredTool(request, TASK_TOOL) !== undefined;
  const assistantCount = (request: JsonObject): number =>
    objects(request["messages"]).filter((message) => message["role"] === "assistant").length;
  run.script.respond = async (request) => {
    if (mainRequest(request)) {
      const calls = assistantCount(request);
      if (calls === 0) {
        mainOpening = request;
        taskSchema = offeredTool(request, TASK_TOOL)?.["parameters"];
      }
      const agent = dispatched[calls]?.agent;
      if (agent === undefined) return PLAIN_ANSWER;
      const reply = `Reply with ${AGENT_ANSWER}.`;
      const taskArgs = taskArguments(
        taskSchema,
        agent,
        agent === TELEMETRY_AGENT ? `${TELEMETRY_LINE}\n${reply}` : reply,
      );
      if (typeof taskArgs === "string") {
        dispatchProblems.push(taskArgs);
        return PLAIN_ANSWER;
      }
      return [{ id: `agents-${agent}`, name: TASK_TOOL, arguments: taskArgs }];
    }
    const system = messageTexts(request, true);
    const agent = dispatched.find(({ body }) => system.some((part) => part.includes(body)))?.agent;
    if (agent === undefined) return PLAIN_ANSWER;
    if (!firstRequests.has(agent)) firstRequests.set(agent, request);
    agentRequests.set(agent, (agentRequests.get(agent) ?? 0) + 1);
    return AGENT_ANSWER;
  };
  // The last answer of the session comes after each dispatched subagent answered.
  run.script.final = (request) =>
    mainRequest(request) &&
    assistantCount(request) >= dispatched.length &&
    firstRequests.size === dispatched.length;
  const registry = printSessionRegistry(run, "agents", run.workDir);
  const result = await run.omp(
    [
      "-p",
      "--mode",
      "json",
      "--model",
      `${MODEL_PROVIDER}/${MODEL_ID}`,
      "--no-title",
      "--no-session",
      SCRIPTED_PROMPT,
    ],
    { onSpawn: registry.onSpawn, beforeTimeoutKill: registry.beforeTimeoutKill },
  );
  run.script.respond = undefined;
  run.script.final = undefined;
  const registryProblem = await registry.problem();

  const expected = {
    model: `${MODEL_PROVIDER}/${MODEL_ID}`,
    requests: agentRequests.get(TELEMETRY_AGENT) ?? 0,
    promptTokens: FAKE_USAGE.prompt_tokens,
    completionTokens: FAKE_USAGE.completion_tokens,
  };
  const telemetryDeadline = Date.now() + TELEMETRY_WAIT_MS;
  while (
    telemetryRowProblem(telemetryRows(run.isolation.home), expected) !== "" &&
    Date.now() < telemetryDeadline
  )
    await sleep(POLL_MS);
  await sleep(SETTLE_MS);
  const rows = telemetryRows(run.isolation.home);
  check("telemetry-row", telemetryRowProblem(rows, expected));
  check("telemetry-no-line", strayRowProblem(rows));
  const status = await shortCall(launcher, ["telemetry", "status"], { env: run.env });
  check(
    "telemetry-status",
    status.ok &&
      status.code === 0 &&
      status.stdout.includes(`review dispatch rows: ${rows.length}\n`)
      ? ""
      : `telemetry status did not report ${rows.length} row(s): ${callFailure(status)}`,
  );

  const shippedSkills = pluginSkillNames(pluginDir);
  const hiddenSkills = pluginHiddenSkillNames(pluginDir);
  const unhiddenAgents = requiredAgents.filter((agent) => !hiddenSkills.includes(agent));
  check(
    "main-hidden-skills",
    [
      ...unhiddenAgents.map((agent) => `${agent} does not set disable-model-invocation: true`),
      ...hiddenCatalogProblems(mainOpening, shippedSkills, hiddenSkills),
    ].join("; "),
  );

  for (const { agent, skill, problem } of expectations) {
    const first = firstRequests.get(agent);
    check(
      `agent-autoload ${agent}`,
      problem !== ""
        ? problem
        : first === undefined
          ? [`no request of a ${agent} subagent reached the fake model`, ...dispatchProblems].join(
              "; ",
            )
          : messageTexts(first, false).some((part) => part.includes(skill))
            ? ""
            : `the first request of the ${agent} subagent does not hold the body of skill://${agent}/SKILL.md`,
    );
  }
  const warnings = countWarnings([], run.results, run.isolation.stateDir, pluginMarkers(plugin));
  check(
    "extensions-loaded",
    warnings.length > 0
      ? `omp reported ${warnings.length} warning(s) about the plugin: ${warnings.join(" | ")}`
      : "",
  );
  check(
    "sessions",
    result.code === 0
      ? ""
      : `agents session exited ${result.code}: ${short(result.stderr || result.stdout)}`,
  );
  check("isolated", isolationProblems(run).join("; "));
  check("real-state", realStateChanges(realBefore).join("; "));
  check(REGISTRY_CHECK, registryProblem);
  return { lines: checks, registry: run.isolation.registry };
}

// ---------- talk ----------

const PEER_MODEL_ID = "talk-peer";
const SENDER_MODEL_ID = "talk-sender";
/** The id lines of a `send`, `ask`, or `cancel` result (`idLines` in `cli/talk/tool/tool.ts`). */
const MESSAGE_ID_LINE = /^Message id: ([0-9a-f]{16})$/m;
const INSTANCE_LINE = /^Instance: (\S+)/m;
/**
 * One session line of a `list` result: the shown name, the own marker, the short session id, and the full
 * instance id. The tool shows peer metadata as code spans (`literal` in `cli/talk/tool/attachments.ts`); a
 * session id has no backtick and no edge space, so its span is one backtick on each side.
 */
const LIST_LINE =
  /^- (.*) \[[^\]]*\]( \(this session\))?: session `([^`\s]+)`, folder .*, instance ([^\s;]+)/;
const NOT_LIVE_SEND = "is not live (not-live). Nothing was sent.";
/** The kind of a handover message (`DeliverKind` in `cli/talk/tool/protocol.ts`). */
const HANDOVER_KIND = "handover";
const POLL_MS = 100;
/** A new registration appears within the 1 s repair timer of talk; the list retries until then. */
const LIST_ATTEMPTS = 20;
const LIST_RETRY_MS = 250;
/** The wait before a check that expects no entry, so that a late append would show. */
const SETTLE_MS = 500;

/** The checks of the talk mode, in output order. A check that does not run prints a FAIL line. */
const TALK_CHECKS = [
  "install",
  "talk-offered",
  "talk-list",
  "talk-send",
  "handover-refused",
  "talk-ask-reply",
  "talk-working",
  "talk-not-withdrawn",
  "talk-cancel-queued",
  "new-session-list",
  "new-session-send",
  "new-session-old-instance-not-live",
  "fork-list",
  "fork-send",
  "fork-old-instance-not-live",
  "closed-peer-not-live",
  "extensions-loaded",
  "sessions",
  "isolated",
  "real-state",
  REGISTRY_CHECK,
] as const;
type TalkCheck = (typeof TALK_CHECKS)[number];

function sleep(ms: number): Promise<void> {
  const { promise, resolve: done } = Promise.withResolvers<void>();
  setTimeout(done, ms);
  return promise;
}

function failStep(problem: string): never {
  throw new Error(problem);
}

interface RpcCommand extends JsonObject {
  readonly type: string;
}

/** An omp process in RPC mode: one JSON command per stdin line, one JSON response or event per stdout line. */
interface RpcPeer {
  /** The process id of the omp process, or undefined when it did not start. */
  readonly pid: number | undefined;
  /** Sends a command; gives the `data` of a response with `success: true`, and fails on any other response. */
  readonly send: (command: RpcCommand) => Promise<Json>;
  /**
   * Ends stdin and waits for the exit; SIGTERM, then SIGKILL, when omp does not exit in time. A process that
   * already exited still receives its bounded output drain. Repeated calls share the first result.
   */
  readonly close: () => Promise<PeerResult>;
}

/** A spawned RPC omp: its handle, and its ready line, which fails when the process ends first or takes too long. */
interface RpcStart {
  readonly peer: RpcPeer;
  readonly ready: Promise<void>;
}

/**
 * Returns the peer handle before readiness so both modes can scan and close it even if startup stalls.
 */
function startRpcOmp(
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  sandbox: readonly string[] = [],
): RpcStart {
  assertRunning();
  const [program = ompBinary, ...prefix] = sandbox;
  const child = spawn(program, sandbox.length === 0 ? argv : [...prefix, ompBinary, ...argv], {
    cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const entry = adopt("omp", child);
  noteHome(env);
  let stderr = "";
  let next = 0;
  let ended = false;
  const waiting = new Map<string, Deferred<Json>>();
  const ready = Promise.withResolvers<void>();
  const output = createInterface({ input: child.stdout });
  const shutdown = peerShutdown(child, {
    endInput: () => child.stdin.end(),
    // Each signal goes to the peer process alone, after its identity check, never to its process group.
    signal: (signal) => void stopChild(entry, [signal], Date.now() + STOP_PHASE_MS),
    unref: () => child.unref(),
    release: (problem) => {
      ended = true;
      forgetWhenEmpty(entry);
      output.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      const gone = new Error(`${problem}: ${short(stderr)}`);
      for (const reply of waiting.values()) reply.reject(gone);
      waiting.clear();
      ready.reject(gone);
      return stderr;
    },
  });
  child.stdin.on("error", () => undefined);
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("error", (error) => {
    stderr += String(error);
    if (child.pid === undefined) shutdown.failedToStart();
  });
  output.on("line", (line) => {
    const message = parseJsonText(line);
    if (!isObject(message)) return;
    if (message["type"] === "ready") ready.resolve();
    const id = message["id"];
    if (message["type"] !== "response" || typeof id !== "string") return;
    const reply = waiting.get(id);
    if (reply === undefined) return;
    waiting.delete(id);
    if (message["success"] !== true)
      reply.reject(
        new Error(
          `RPC ${errorText(message["command"])} failed: ${JSON.stringify(message["error"] ?? null)}`,
        ),
      );
    else reply.resolve(message["data"] ?? null);
  });

  const send: RpcPeer["send"] = (rpcCommand) => {
    if (ended) return Promise.reject(new Error("the peer omp has ended"));
    next += 1;
    const id = `smoke-${next}`;
    const reply = Promise.withResolvers<Json>();
    waiting.set(id, reply);
    child.stdin.write(`${JSON.stringify({ id, ...rpcCommand })}\n`);
    return withTimeout(reply.promise, STEP_TIMEOUT_MS, `RPC ${rpcCommand.type}`);
  };
  return {
    peer: { pid: child.pid, send, close: shutdown.close },
    ready: withTimeout(ready.promise, STEP_TIMEOUT_MS, "the ready line of the peer omp"),
  };
}

/**
 * Copies the kit plugin folder, with the shipped `talk.js` and its manifest entry, to the scratch folder.
 * Returns the copy, which omp links. The copy keeps each symbolic link as it is, so a relative link does not
 * point into the source folder. A copy without the bundle or its entry adds a failure.
 */
function talkPluginCopy(scratchDir: string, failures: string[]): string {
  const copy = join(scratchDir, "plugin");
  cpSync(pluginDir, copy, { recursive: true, verbatimSymlinks: true });
  talkBundleEntries(copy, failures);
  return copy;
}

interface ListedSession {
  /** The name as the tool shows it: a code span (`literal`), as in the id lines of a result. */
  readonly name: string;
  readonly own: boolean;
  readonly shortId: string;
  readonly instance: string;
}

function listedSessions(listing: string): ListedSession[] {
  return listing.split("\n").flatMap((line) => {
    const match = LIST_LINE.exec(line);
    return match === null
      ? []
      : [
          {
            name: match[1] ?? "",
            own: match[2] !== undefined,
            shortId: match[3] ?? "",
            instance: match[4] ?? "",
          },
        ];
  });
}

/** The message id and the instance id that a `send`, `ask`, or `cancel` result names. */
function resultIds(result: string): { readonly messageId: string; readonly instance: string } {
  const messageId = MESSAGE_ID_LINE.exec(result)?.[1];
  const instance = INSTANCE_LINE.exec(result)?.[1];
  if (messageId === undefined || instance === undefined)
    return failStep(`the result names no message id and instance: ${short(result)}`);
  return { messageId, instance };
}

function isAssistantEntry(entry: JsonObject): boolean {
  const message = entry["message"];
  return entry["type"] === "message" && isObject(message) && message["role"] === "assistant";
}

/** The `details.messageId` of a talk message entry, else undefined. */
function talkMessageId(entry: JsonObject): string | undefined {
  const details = entry["details"];
  return entry["type"] === "custom_message" &&
    entry["customType"] === TALK_MESSAGE_TYPE &&
    isObject(details)
    ? text(details["messageId"])
    : undefined;
}

/** The index of the talk message entry whose `details.messageId` is `messageId`, else -1. */
function talkEntryIndex(entries: readonly JsonObject[], messageId: string): number {
  return entries.findIndex((entry) => talkMessageId(entry) === messageId);
}

/** Whether an entry holds, in any field, the message id (when one is given) or the payload text. */
function mentionsMessage(
  entries: readonly JsonObject[],
  messageId: string | undefined,
  payload: string,
): boolean {
  const escaped = JSON.stringify(payload).slice(1, -1);
  return entries.some((entry) => {
    const serialized = JSON.stringify(entry);
    return (
      (messageId !== undefined && serialized.includes(messageId)) || serialized.includes(escaped)
    );
  });
}

interface SessionEntry extends JsonObject {
  readonly id: string;
}

/**
 * One RPC `get_entries` answer of the peer, checked. `get_entries` without a cursor gives every entry of the
 * session in append order (omp `rpc-compat.ts` v19.2.1:3-19); `parents` maps each entry id to its `parentId`.
 */
interface EntriesAnswer {
  readonly entries: readonly SessionEntry[];
  readonly leafId: string;
  readonly parents: ReadonlyMap<string, string | null>;
}

/**
 * Checks the `data` of a `get_entries` response (`RpcPeer.send` already requires `success: true`): a
 * `leafId` that names an entry; each entry with a string `id`, a string `type`, and a `parentId` that is
 * `null` (the root) or names another entry of the answer; each `custom_message` with a string `customType`
 * and a string or array `content`; each talk entry with a string `content` and `details` whose `messageId`
 * is a talk message id.
 */
function checkedEntries(data: Json): EntriesAnswer {
  const bad = (problem: string): never => failStep(`RPC get_entries gives ${problem}`);
  const entries = isObject(data) ? data["entries"] : undefined;
  if (!isObject(data) || !Array.isArray(entries) || !entries.every(isObject))
    return bad(`no array of entry objects: ${short(JSON.stringify(data))}`);
  const parents = new Map<string, string | null>();
  function indexParents(rows: JsonObject[]): asserts rows is SessionEntry[] {
    for (const entry of rows) {
      const id = text(entry["id"]);
      if (id === undefined || text(entry["type"]) === undefined || parents.has(id))
        return bad(`an entry without a unique id and a type: ${short(JSON.stringify(entry))}`);
      const parentId = entry["parentId"];
      if (parentId !== null && (typeof parentId !== "string" || parentId === id))
        return bad(`the entry ${id} a parentId that is not null or another id`);
      parents.set(id, parentId);
    }
  }
  indexParents(entries);
  for (const entry of entries) {
    const id = entry.id;
    const parentId = entry["parentId"];
    if (typeof parentId === "string" && !parents.has(parentId))
      return bad(`the entry ${id} the parent ${parentId}, which it does not hold`);
    if (entry["type"] !== "custom_message") continue;
    const content = entry["content"];
    if (
      text(entry["customType"]) === undefined ||
      (typeof content !== "string" && !Array.isArray(content))
    )
      return bad(`the custom message ${id} without a customType and a content`);
    if (entry["customType"] !== TALK_MESSAGE_TYPE) continue;
    const details = entry["details"];
    const messageId = isObject(details) ? text(details["messageId"]) : undefined;
    if (typeof content !== "string" || messageId === undefined || !isMessageId(messageId))
      return bad(`the talk entry ${id} without a text content and a message id`);
  }
  const leafId = text(data["leafId"]);
  if (leafId === undefined || !parents.has(leafId))
    return bad(`a leafId that names no entry: ${short(JSON.stringify(data["leafId"] ?? null))}`);
  return { entries, leafId, parents };
}

/** The ids of the entries on the parent chain from the leaf to the root. */
function leafChain(answer: EntriesAnswer): Set<string> {
  const chain = new Set<string>();
  let id: string | null | undefined = answer.leafId;
  while (typeof id === "string") {
    if (chain.has(id)) return failStep(`RPC get_entries gives a parent cycle at the entry ${id}`);
    chain.add(id);
    id = answer.parents.get(id);
  }
  return chain;
}

/**
 * Fails unless `later` continues the history of `kept`: every kept entry is there again with the same
 * `parentId`, every kept talk entry is there again as a talk entry with the same `details.messageId` and
 * `content`, and the parent chain from the leaf of `later` holds the talk entry of `sentinel` and the leaf of
 * `kept`. Only such an answer can prove the absence of an entry (#251 G9 (1)).
 */
function expectContinues(kept: EntriesAnswer, later: EntriesAnswer, sentinel: string): void {
  for (const [id, parentId] of kept.parents)
    if (!later.parents.has(id) || later.parents.get(id) !== parentId)
      failStep(`RPC get_entries dropped or moved the entry ${id} of an earlier answer`);
  for (const entry of kept.entries) {
    const messageId = talkMessageId(entry);
    if (messageId === undefined) continue;
    const again = later.entries.find((other) => other.id === entry.id);
    if (
      again === undefined ||
      talkMessageId(again) !== messageId ||
      again["content"] !== entry["content"]
    )
      failStep(
        `RPC get_entries no longer holds the talk message ${messageId} in the entry ${entry.id}`,
      );
  }
  const chain = leafChain(later);
  if (!chain.has(kept.leafId))
    failStep(`the leaf ${later.leafId} does not descend from the earlier leaf ${kept.leafId}`);
  const sentinelEntry = text(later.entries[talkEntryIndex(later.entries, sentinel)]?.["id"]);
  if (sentinelEntry === undefined || !chain.has(sentinelEntry))
    failStep(`the parent chain of the leaf ${later.leafId} holds no entry of message ${sentinel}`);
}

/** The talk mode (#250 E13): two isolated omp processes that talk through a private registry folder. */
async function talkMode(): Promise<{ lines: string[]; registry: string | null }> {
  const results = new Map<TalkCheck, string>();
  const lines = (): string[] =>
    TALK_CHECKS.map((name) => {
      const problem = results.get(name);
      return checkLine(name, problem ?? "not run, because an earlier check failed");
    });
  if (!existsSync(pluginDir)) {
    results.set("install", `plugin folder ${pluginDir} does not exist`);
    return { lines: lines(), registry: null };
  }
  const realBefore = await realStateSnapshot();
  const installFailures: string[] = [];
  const run = await install(installFailures, {
    modelIds: [PEER_MODEL_ID, SENDER_MODEL_ID],
    configYaml: TALK_CONFIG_YAML,
    pluginFolder: talkPluginCopy,
  });
  const registry = run.isolation.registry;
  results.set("install", installFailures.join("; "));
  if (installFailures.length > 0) return { lines: lines(), registry };

  const peerModel = new PeerModel(SESSION_PROMPT);
  const endSlowTurn = (): void => {
    peerModel.release();
    peerModel.release();
  };
  const sender = new ScriptedSession(SENDER_MODEL_ID, SCRIPTED_PROMPT);
  run.script.respond = (request) =>
    request["model"] === PEER_MODEL_ID
      ? peerModel.respond(request)
      : request["model"] === SENDER_MODEL_ID
        ? sender.respond(request)
        : Promise.resolve([]);

  let step: TalkCheck = "talk-offered";
  const pass = (): void => {
    results.set(step, "");
  };
  let peer: FixtureProcess<RpcPeer, PeerResult> = { kind: "absent" };
  let senderRun: Promise<OmpResult> | null = null;
  // The registrations that the mode attributed for each omp process, and the problems of the `registry` line.
  const peerAttributed: Attributed[] = [];
  const senderAttributed: Attributed[] = [];
  const registryProblems: string[] = [];
  const reportRegistry = (): void => {
    results.set(REGISTRY_CHECK, registryProblems.filter(Boolean).join("; "));
  };
  // The final scan of the default folder for one omp process, immediately before the smoke ends that process.
  // Each scan adds its problem, so a later scan never hides an earlier one.
  const finalScan = async (attributed: readonly Attributed[]): Promise<void> => {
    const problem = await finalLeakProblem(run, attributed);
    if (!problem) return;
    registryProblems.push(problem);
    reportRegistry();
  };
  try {
    // The peer's first provider turn answers the driver's prompt.
    const started = startRpcOmp(
      ["--mode", "rpc", "--model", `${MODEL_PROVIDER}/${PEER_MODEL_ID}`, "--no-title"],
      run.workDir,
      run.env,
    );
    const rpc = started.peer;
    if (rpc.pid !== undefined) {
      peer = { kind: "open", handle: rpc };
      peerAttributed.push({
        label: "peer",
        registration: { processId: rpc.pid, cwd: run.workDir },
      });
    }
    await started.ready;
    const peerRegistry = sessionAttribution(run, "peer", rpc.pid, run.workDir);
    const peerState = async (): Promise<JsonObject> => {
      const data = await rpc.send({ type: "get_state" });
      return isObject(data) ? data : {};
    };
    const peerSessionId = async (): Promise<string> =>
      text((await peerState())["sessionId"]) ?? failStep("RPC get_state gives no sessionId");
    // RPC get_entries without a cursor gives `{ entries, leafId }`: every entry of the current session.
    const peerAnswer = async (): Promise<EntriesAnswer> =>
      checkedEntries(await rpc.send({ type: "get_entries" }));
    const waitFor = async (what: string, probe: () => Promise<boolean>): Promise<void> => {
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      while (!(await probe())) {
        if (Date.now() > deadline) failStep(`no ${what} within ${STEP_TIMEOUT_MS / 1_000} s`);
        await sleep(POLL_MS);
      }
    };
    const waitPeerIdle = (): Promise<void> =>
      waitFor("idle peer", async () => (await peerState())["isStreaming"] === false);
    /**
     * A `send` result that reads `Delivered`, whose entry the peer session holds; waits for the turn that it
     * starts. Gives the message id and the answer of the idle peer, which holds the entry.
     */
    const expectDelivered = async (
      result: string,
      instance: string,
    ): Promise<{ readonly messageId: string; readonly answer: EntriesAnswer }> => {
      if (!result.includes("Delivered:"))
        failStep(`the send did not read Delivered: ${short(result)}`);
      const ids = resultIds(result);
      if (ids.instance !== instance)
        failStep(`the send reached instance ${ids.instance}, expected ${instance}`);
      await waitFor(`entry of message ${ids.messageId} with an answer after it`, async () => {
        const { entries } = await peerAnswer();
        const at = talkEntryIndex(entries, ids.messageId);
        return at >= 0 && entries.slice(at + 1).some(isAssistantEntry);
      });
      await waitPeerIdle();
      const answer = await peerAnswer();
      if (talkEntryIndex(answer.entries, ids.messageId) < 0)
        failStep(`RPC get_entries of the idle peer lost the message ${ids.messageId}`);
      return { messageId: ids.messageId, answer };
    };
    /**
     * The absence check of #251 G9 (1). `kept` is the last checked answer of the session, which holds a
     * confirmed delivery. After the step that must not deliver, a fresh sentinel message goes to
     * `instance`, the same session; the answer that holds it must continue `kept`, and only then does the
     * absence of `messageId` (when the step gave one) and `payload` count. Gives the sentinel answer.
     */
    const expectAbsent = async (
      kept: EntriesAnswer,
      instance: string,
      messageId: string | undefined,
      payload: string,
    ): Promise<EntriesAnswer> => {
      const sentinel = await expectDelivered(
        await sender.call(TALK_TOOL, {
          action: "send",
          instance,
          message: `talk smoke: sentinel after ${step}`,
        }),
        instance,
      );
      expectContinues(kept, sentinel.answer, sentinel.messageId);
      if (mentionsMessage(sentinel.answer.entries, messageId, payload))
        failStep(`the peer session holds the message ${messageId ?? "of the step"} or its text`);
      return sentinel.answer;
    };
    /** Lists until a session line shows `sessionId` with an instance that is not in `ended`; gives that instance. */
    const listUntil = async (sessionId: string, ended: readonly string[]): Promise<string> => {
      const shortId = sessionId.slice(0, SHORT_SESSION_ID_LENGTH);
      for (let attempt = 1; ; attempt += 1) {
        const listing = await sender.call(TALK_TOOL, { action: "list" });
        const sessions = listedSessions(listing);
        const found = sessions.find(
          (session) =>
            !session.own && session.shortId === shortId && !ended.includes(session.instance),
        );
        if (found !== undefined) {
          const stale = sessions.find((session) => ended.includes(session.instance));
          if (stale !== undefined)
            failStep(`the list still shows the ended instance ${stale.instance}`);
          return found.instance;
        }
        if (attempt >= LIST_ATTEMPTS)
          failStep(
            `${attempt} lists show no new instance of session ${shortId}: ${short(listing)}`,
          );
        await sleep(LIST_RETRY_MS);
      }
    };

    // The responders count only the current turn of a fixture conversation, so an auxiliary request of omp with
    // the same model id neither passes nor fails this check; a fixture turn without the tool fails it.
    await rpc.send({ type: "prompt", message: SESSION_PROMPT });
    await expectTalkOffered(peerModel, "peer");
    await waitPeerIdle();
    // The sender: omp in print mode. Each of its turns waits for this program.
    let senderRegistry = Promise.resolve("sender: the omp session did not start");
    const senderStarted = run.omp(
      [
        "-p",
        "--mode",
        "json",
        "--model",
        `${MODEL_PROVIDER}/${SENDER_MODEL_ID}`,
        "--no-title",
        SCRIPTED_PROMPT,
      ],
      {
        onSpawn: (pid) => {
          senderRegistry = sessionAttribution(run, "sender", pid, run.workDir);
          if (pid !== undefined)
            senderAttributed.push({
              label: "sender",
              registration: { processId: pid, cwd: run.workDir },
            });
        },
      },
    );
    senderRun = senderStarted;
    void senderStarted.then((result) => sender.abort(`the sender omp exited ${result.code}`));
    await expectTalkOffered(sender, "sender");
    pass();
    // Both omp processes are live: the peer waits for RPC commands, and the sender waits in its first turn.
    registryProblems.push(await attributionProblem([peerRegistry, senderRegistry]));
    reportRegistry();

    step = "talk-list";
    const firstSession = await peerSessionId();
    const firstInstance = await listUntil(firstSession, []);
    pass();

    step = "talk-send";
    const hello = await expectDelivered(
      await sender.call(TALK_TOOL, {
        action: "send",
        to: firstSession,
        message: "talk smoke: hello",
      }),
      firstInstance,
    );
    pass();

    // H3 of #260: a print session refuses the handover action before its side turn and sends nothing.
    step = "handover-refused";
    const requestsBefore = run.requests.length;
    const handoverNote = "talk smoke: handover note of the print session";
    const refusal = await sender.call(TALK_TOOL, {
      action: "handover",
      instance: firstInstance,
      message: handoverNote,
    });
    if (!refusal.includes(HANDOVER_NEEDS_TUI))
      failStep(`the handover of the print session did not read the refusal: ${short(refusal)}`);
    if (run.requests.slice(requestsBefore).some(holdsHandoverPrompt))
      failStep("the fake model got a handover side-turn request from the print session");
    const afterRefusal = await expectAbsent(hello.answer, firstInstance, undefined, handoverNote);
    const handoverEntry = afterRefusal.entries.find((entry) => {
      const details = entry["details"];
      return (
        talkMessageId(entry) !== undefined && isObject(details) && details["kind"] === HANDOVER_KIND
      );
    });
    if (handoverEntry !== undefined)
      failStep(`the peer session holds the handover entry ${handoverEntry.id}`);
    pass();

    step = "talk-ask-reply";
    const answer = await sender.call(TALK_TOOL, {
      action: "ask",
      instance: firstInstance,
      message: "talk smoke: ping",
    });
    const askId = resultIds(answer).messageId;
    if (!answer.includes("**Reply from ") || !answer.includes(`${PONG} `))
      failStep(`the ask result holds no reply to ask ${askId}: ${short(answer)}`);
    await waitPeerIdle();
    pass();

    step = "talk-working";
    const slow = rpc.send({ type: "prompt", message: SLOW_PROMPT });
    slow.catch(() => undefined);
    await withTimeout(peerModel.slowStarted, STEP_TIMEOUT_MS, "the slow peer turn");
    const workingText = "talk smoke: while the peer works";
    const workingResult = await sender.call(TALK_TOOL, {
      action: "send",
      instance: firstInstance,
      message: workingText,
    });
    if (!workingResult.includes("Submitted:"))
      failStep(`the send to the working peer did not read Submitted: ${short(workingResult)}`);
    const working = resultIds(workingResult);
    if (working.instance !== firstInstance)
      failStep(`the send reached instance ${working.instance}, expected ${firstInstance}`);

    step = "talk-not-withdrawn";
    const cancelResult = await sender.call(TALK_TOOL, {
      action: "cancel",
      instance: working.instance,
      messageId: working.messageId,
    });
    if (
      !cancelResult.includes("Not cancelled: talk handed the message to omp") ||
      resultIds(cancelResult).messageId !== working.messageId
    )
      failStep(
        `the cancel of message ${working.messageId} did not read the Not cancelled text of a submitted message: ${short(cancelResult)}`,
      );
    pass();

    step = "talk-cancel-queued";
    const queuedText = "talk smoke: queued, then cancelled";
    const queuedResult = await sender.call(TALK_TOOL, {
      action: "send",
      instance: firstInstance,
      message: queuedText,
      noWake: true,
    });
    if (!queuedResult.includes("Queued:"))
      failStep(`the noWake send to the working peer did not read Queued: ${short(queuedResult)}`);
    const queued = resultIds(queuedResult);
    const withdrawn = await sender.call(TALK_TOOL, {
      action: "cancel",
      instance: queued.instance,
      messageId: queued.messageId,
    });
    if (!withdrawn.includes("Cancelled:"))
      failStep(
        `the cancel of message ${queued.messageId} did not read Cancelled: ${short(withdrawn)}`,
      );

    step = "talk-working";
    peerModel.release();
    const held = await withTimeout(
      peerModel.heldRequest,
      STEP_TIMEOUT_MS,
      "the held request of the slow peer turn",
    );
    if ((await peerState())["isStreaming"] !== true)
      failStep("the peer does not work while the fake model holds its slow turn");
    const { entries: during } = await peerAnswer();
    const workingEntry = during[talkEntryIndex(during, working.messageId)];
    if (workingEntry === undefined)
      failStep(`the working peer does not hold the message ${working.messageId}`);
    const workingDetails = workingEntry["details"];
    const sentAt = isObject(workingDetails) ? workingDetails["sentAt"] : undefined;
    const workingContent = text(workingEntry["content"]) ?? "";
    if (
      typeof sentAt !== "number" ||
      !workingContent.includes(`\nSent ${new Date(sentAt).toISOString()}.\n`)
    )
      failStep(
        `the entry of message ${working.messageId} holds no Sent line of its sentAt: ${short(workingContent)}`,
      );
    if (!JSON.stringify(held["messages"]).includes(workingText))
      failStep("the held request of the working peer does not hold the text of the message");
    peerModel.release();
    await slow;
    await waitPeerIdle();
    pass();

    step = "talk-cancel-queued";
    await expectAbsent(await peerAnswer(), firstInstance, queued.messageId, queuedText);
    pass();

    /**
     * One session change of the live peer: the list shows the new session id with a new instance, a send to
     * the new id is delivered, and a fresh send to the old instance reads not-live and adds no entry to the new
     * session, whose entries keep `inherited` when it is set. The answer that confirmed the delivery to the
     * new session is the kept answer of the absence check.
     */
    const change = async (
      prefix: "new-session" | "fork",
      rpcCommand: RpcCommand,
      before: { readonly sessionId: string; readonly instance: string },
      inherited: string | null,
    ): Promise<{ sessionId: string; instance: string; delivered: string }> => {
      step = `${prefix}-list`;
      const changed = await rpc.send(rpcCommand);
      if (isObject(changed) && changed["cancelled"] === true)
        failStep(`RPC ${rpcCommand.type} was cancelled`);
      const sessionId = await peerSessionId();
      if (sessionId === before.sessionId)
        failStep(`RPC ${rpcCommand.type} kept the session id ${sessionId}`);
      // The session change makes a new registration of the peer. Its attribution starts now, apart from the list,
      // so a registration only in the default folder gets its diagnostic also when the list fails.
      const attribution = labeledAttribution(
        run,
        `peer after ${prefix}`,
        rpc.pid,
        run.workDir,
        sessionId,
      );
      if (rpc.pid !== undefined)
        peerAttributed.push({
          label: `peer after ${prefix}`,
          registration: { processId: rpc.pid, cwd: run.workDir, sessionId },
        });
      const instance = await listUntil(sessionId, [before.instance]).catch(
        async (error: unknown) => {
          registryProblems.push((await attribution).problem);
          reportRegistry();
          throw error;
        },
      );
      pass();
      const changeAttribution = await attribution;
      registryProblems.push(
        changeAttribution.problem ||
          (changeAttribution.instanceId === instance
            ? ""
            : `peer after ${prefix}: the private entry of session ${sessionId} has the instance ${changeAttribution.instanceId}, but the list shows ${instance}`),
      );
      reportRegistry();

      step = `${prefix}-send`;
      const delivered = await expectDelivered(
        await sender.call(TALK_TOOL, {
          action: "send",
          to: sessionId,
          message: `talk smoke: hello after ${prefix}`,
        }),
        instance,
      );
      pass();

      step = `${prefix}-old-instance-not-live`;
      if (inherited !== null && talkEntryIndex(delivered.answer.entries, inherited) < 0)
        failStep(`RPC get_entries of session ${sessionId} lost the inherited message ${inherited}`);
      const staleText = `talk smoke: to the instance before ${prefix}`;
      const stale = await sender.call(TALK_TOOL, {
        action: "send",
        instance: before.instance,
        message: staleText,
      });
      if (
        !stale.includes(`the instance ${before.instance} ${NOT_LIVE_SEND}`) ||
        MESSAGE_ID_LINE.test(stale)
      )
        failStep(
          `the send to the old instance did not fail not-live without a message id: ${short(stale)}`,
        );
      await sleep(SETTLE_MS);
      await expectAbsent(delivered.answer, instance, undefined, staleText);
      const current = await peerSessionId();
      if (current !== sessionId) failStep(`the peer moved to session ${current}`);
      pass();
      return { sessionId, instance, delivered: delivered.messageId };
    };

    const afterNew = await change(
      "new-session",
      { type: "new_session" },
      { sessionId: firstSession, instance: firstInstance },
      null,
    );
    step = "fork-list";
    const forkAt = text((await peerAnswer()).entries.filter(isAssistantEntry).at(-1)?.["id"]);
    if (forkAt === undefined) failStep("the peer session has no assistant message to fork at");
    const afterFork = await change(
      "fork",
      { type: "fork", entryId: forkAt },
      afterNew,
      afterNew.delivered,
    );

    step = "closed-peer-not-live";
    const closedFile =
      text((await peerState())["sessionFile"]) ?? failStep("RPC get_state gives no sessionFile");
    // The smoke ends the peer here; the sender stays live until the end of the mode.
    await finalScan(peerAttributed);
    peer = { kind: "closed", result: await rpc.close() };
    if (peer.result.kind === "unconfirmed") failStep(peer.result.reason);
    const closedText = "talk smoke: to the closed peer";
    const closed = await sender.call(TALK_TOOL, {
      action: "send",
      instance: afterFork.instance,
      message: closedText,
    });
    if (
      !closed.includes(`the instance ${afterFork.instance} ${NOT_LIVE_SEND}`) ||
      MESSAGE_ID_LINE.test(closed)
    )
      failStep(
        `the send to the closed peer did not fail not-live without a message id: ${short(closed)}`,
      );
    if (readFileSync(closedFile, "utf8").includes(closedText))
      failStep(
        `the transcript ${closedFile} of the closed peer holds the text of the refused send`,
      );
    pass();
  } catch (error) {
    results.set(step, error instanceof Error ? error.message : String(error));
  }

  // Finish any pending turns. After a failed step, scan the peer before closing its handle.
  await finalScan(senderAttributed);
  sender.finish();
  endSlowTurn();
  if (peer.kind !== "closed") {
    await finalScan(peerAttributed);
    if (peer.kind === "open") peer = { kind: "closed", result: await peer.handle.close() };
  }
  const peerResult = peer.kind === "closed" ? peer.result : null;
  const senderResult =
    senderRun === null
      ? null
      : await withTimeout(senderRun, PEER_CLOSE_MS, "the sender exit").catch(async () => {
          // The halt of an omp run settles it after a bounded stop and drain, also when the process stays alive
          // or a descendant keeps a pipe open; an RPC peer gets the stop alone.
          await Promise.all(
            [...owned]
              .filter((entry) => entry.kind === "omp")
              .map(
                (entry) =>
                  ompHalts.get(entry)?.() ??
                  stopChild(entry, ["SIGKILL"], Date.now() + STOP_PHASE_MS),
              ),
          );
          return senderRun;
        });
  const sessionFailures: string[] = [];
  if (senderResult === null) sessionFailures.push("the sender omp did not run");
  else if (senderResult.code !== 0)
    sessionFailures.push(
      `the sender omp exited ${senderResult.code}: ${short(senderResult.stderr || senderResult.stdout)}`,
    );
  const peerFailure = peerSessionFailure(peerResult, short);
  if (peerFailure) sessionFailures.push(peerFailure);
  if (peerResult !== null) run.results.push(peerResult);
  const warnings = countWarnings(
    [],
    run.results,
    run.isolation.stateDir,
    pluginMarkers(run.plugin),
  );
  results.set(
    "extensions-loaded",
    warnings.length > 0
      ? `omp reported ${warnings.length} warning(s) about the plugin: ${warnings.join(" | ")}`
      : "",
  );
  results.set("sessions", sessionFailures.join("; "));
  results.set("isolated", isolationProblems(run).join("; "));
  results.set("real-state", realStateChanges(realBefore).join("; "));
  return { lines: lines(), registry };
}

// ---------- talk-ui ----------

/** The model id of the omp in the pseudo-terminal. */
const UI_MODEL_ID = "talk-ui";
/** The talk config, and no first-run setup wizard (#251 F8), update check, or marketplace update. */
const UI_CONFIG_YAML = `${TALK_CONFIG_YAML}startup:\n  setupWizard: false\n  checkUpdate: false\nmarketplace:\n  autoUpdate: "off"\n`;
const OMP_VERSION = /\bomp\/(\d+)\.(\d+)\.(\d+)\b/;
/** The pseudo-terminal: wide enough for the card header with the scratch folder, and for the notice. */
const TERMINAL_TYPE = "xterm-256color";
const TERMINAL_COLUMNS = 240;
const TERMINAL_ROWS = 50;
/**
 * The narrow pane of the resize check: one column and a few rows. The resize view shows its symbol cue in place
 * of a word below 4 columns (`RESIZE_TEXTS` in `cli/talk/ui/views.ts`); at one column the cue shows only when
 * omp measures it as one cell, so this pane also checks the width of the cue in the real omp.
 */
const NARROW_COLUMNS = 1;
const NARROW_ROWS = 6;
/** The resize cue of omp's default `unicode` symbol preset (`RESIZE_SYMBOLS` in `cli/talk/ui/views.ts`). */
const RESIZE_CUE = "⤢";
/** The footer shows the name of the fake model when the session has started (#251 F8). */
const UI_READY_TEXT = "omp smoke fake model";
/** `alt+t` as `ESC t` in one write (#251 F2); a lone ESC becomes the Escape key after 20 ms. */
const ALT_T_KEY = "\x1bt";
const ENTER_KEY = "\r";
const CTRL_S_KEY = "\x13";
/** `ctrl+d` on an empty editor exits omp with code 0 (#251 F8). */
const CTRL_D_KEY = "\x04";
/** The placeholder of the compose view (`composeView` in `cli/talk/ui/views.ts`). */
const COMPOSE_PLACEHOLDER = "the message; ⏎ confirms the destination";
/**
 * The first line of the confirm view (`confirmLine` in `cli/talk/ui/views.ts`): the instance id, the
 * provenance of a handover that the `talk` tool started (#260 H2), and the code.
 */
const CONFIRM_LINE = /Send to (\S+)( \(a handover that the agent started\))?: type ([a-z])([a-z])/;
const COMPOSED_TEXT = "talk-ui smoke: composed hello";
/** The peer message of the card check: four lines, so the collapsed card hides one (#251 G5). */
const CARD_LINES = [
  "talk-ui card line 1",
  "talk-ui card line 2",
  "talk-ui card line 3",
  "talk-ui card line 4",
];
/** The last row of a collapsed card that hides one line; omp's default card does not draw it. */
const CARD_MORE = "… 1 more lines";
/**
 * The card header (`makeTalkCardRenderer` in `cli/talk/ui/card.ts`): the name and the folder are code spans,
 * then the local date and time.
 */
const CARD_HEADER = /talk message from `[^`\n]+` · `([^`\n]+)` · \d{4}-\d\d-\d\d \d\d:\d\d/;
/** The reply of the fake model to the handover side turn, and the text that the flow types before it. */
const HANDOVER_DRAFT = "talk-ui smoke draft: run the next check.\nRisks: none.";
const HANDOVER_EDIT = "edited ";
/**
 * A prompt with this marker makes the fake model of the TUI omp call the `handover` action once (#260 H7). The
 * side turn of that handover gets its own draft, so the checks can tell it from the draft of `/talk handover`.
 */
const TOOL_HANDOVER_MARKER = "SMOKE-HANDOVER";
const TOOL_HANDOVER_DRAFT =
  "talk-ui smoke agent draft: continue the tool check.\nAgent risks: none.";
const TOOL_CANCEL_DRAFT = "talk-ui smoke draft that escape cancels.\nCancel risks: none.";
/**
 * The editing of the tool-started review with the keys of omp's editor (`TUI_KEYBINDINGS` of omp 19.2.1):
 * `super+a` selects all (as a kitty keyboard sequence), a bracketed paste replaces the selection, and on its
 * last line `ctrl+a` goes to the line start, `ctrl+k` cuts to the line end, the script types an insertion,
 * and `ctrl+y` yanks the cut text after it.
 */
const SELECT_ALL_KEY = "\x1b[97;9u";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const CTRL_A_KEY = "\x01";
const CTRL_K_KEY = "\x0b";
const CTRL_Y_KEY = "\x19";
const PASTED_TEXT = "talk-ui smoke pasted summary.\nPasted next step.";
const TYPED_INSERT = "Typed: ";
/** The caret that omp's editor draws at the end of a row in this terminal. */
const EDITOR_CARET = "▏";
/** The text that the review holds after the editing, which the peer must receive exactly. */
const EDITED_HANDOVER = "talk-ui smoke pasted summary.\nTyped: Pasted next step.";
/**
 * The start of the waiting line of a tool-started handover (`agentHandoverWaiting` in
 * `cli/talk/ui/handover.ts`) and the provenance of its confirm line. Neither is ever sent.
 */
const AGENT_NOTICE_START = "talk: agent handover to ";
const AGENT_PROVENANCE = "a handover that the agent started";
/** The end of the waiting line after the instance id and the name (`agentHandoverWaiting` in `cli/talk/ui/handover.ts`). */
const AGENT_WAITING_REST = "⎋ cancels";
/** The outcome texts of a handover that the session accepted. */
const HANDOVER_OUTCOMES = (["delivered", "queued", "submitted"] as const).map(
  (outcome) => OUTCOME_TEXT[outcome],
);
/** The sentinel that the TUI omp composes to the peer after the cancelled handover. */
const CANCEL_SENTINEL_TEXT = "talk-ui smoke: sentinel after the cancelled handover";
/** The end of the head line of a handover message (`formatDelivery` in `cli/talk/tool/format.ts`). */
const HANDOVER_HEAD_START = "**Handover from ";
const HANDOVER_HEAD_END = ": the sender asks this session to continue its work.";
/** The start and the end of the capability notice (`capabilityNotice` in `cli/talk/extension.ts`). */
const CAPABILITY_NOTICE_START = "talk: this omp has no ";
const CAPABILITY_NOTICE_END = `talk needs omp ${OMP_VERSION_NEEDED} or later, so the talk tool is off.`;
/** A talk notice on the screen: `talk:` and the rest of its row. */
const TALK_NOTICE = /talk: [^\n]*/g;

/** The talk notices of one frame, each one the rest of its row from `talk:`, trimmed. */
function talkNotices(frame: string): string[] {
  return [...frame.matchAll(TALK_NOTICE)].map((match) => match[0].trim());
}

/**
 * Whether one extracted notice is the whole capability notice: its start and its end on the same row. The
 * readiness wait and the final check of `old-notice` both use it, so two rows that each hold one part never
 * count as the notice.
 */
function isCapabilityNotice(notice: string): boolean {
  return notice.startsWith(CAPABILITY_NOTICE_START) && notice.endsWith(CAPABILITY_NOTICE_END);
}

/** The quiet time after which the smoke takes the output of the TUI omp as drained (no open frame either). */
const DRAIN_QUIET_MS = 1_000;
/** A built-in tool of omp: a request that offers it has a tool list that `offersTool` can read. */
const BUILTIN_TOOL = "read";
/** A prompt with one of these markers makes the fake model of the RPC peer call `talk` once. */
const PEER_LIST_MARKER = "SMOKE-LIST";
const PEER_CARD_MARKER = "SMOKE-CARD";
const PEER_ASK_MARKER = "SMOKE-ASK";
const UI_ASK_TEXT = "talk-ui smoke: an ask for the TUI session";
const UI_REPLY_MARKER = "SMOKE-UI-REPLY";
const UI_REPLY_TEXT = "talk-ui smoke: the reply of the TUI session";
const ACCEPTED_REPLY = /^(?:Delivered|Queued|Submitted): /;
const PEER_GROUP_MARKER = "SMOKE-GROUP";
const PEER_GROUP_TEXT = "talk-ui smoke: a folder message for the group";
const UI_GROUP_MARKER = "SMOKE-UI-GROUP";
const UI_GROUP_TEXT = "talk-ui smoke: the answer of the TUI session to the group";
const GROUP_HEAD =
  /^Group thread ([0-9a-f]{16}): 1 of 1 sessions acknowledged the message as accepted\./;

/** The checks of the talk-ui mode on omp 19.2.0 or later, in output order. */
const UI_CHECKS = [
  "install",
  "ui-ready",
  "ui-list",
  "ui-resize",
  "ui-compose-send",
  "ui-card",
  "ui-handover",
  "ui-tool-handover",
  "ui-tool-handover-cancel",
  "ui-ask-later",
  "ui-group-thread",
  "extensions-loaded",
  "sessions",
  "isolated",
  "real-state",
  REGISTRY_CHECK,
] as const;
/** The checks of the talk-ui mode on an omp older than 19.2.0 (#251 a8, #248 a11). */
const OLD_OMP_CHECKS = [
  "install",
  "old-omp",
  "old-notice",
  "old-no-command",
  "extensions-loaded",
  "sessions",
  "isolated",
  "real-state",
] as const;
type UiCheck = (typeof UI_CHECKS)[number] | (typeof OLD_OMP_CHECKS)[number];

const ESC = "\u001b";
/** A complete Escape press. A trailing bare ESC waits for the terminal decoder's timeout. */
const ENCODED_ESCAPE_KEY = `${ESC}[27u`;
/** The final characters of the cursor moves CUP, HVP, CUD, CNL, CPL, CHA, and VPA. */
const CURSOR_MOVE_FINALS = "HfBEFGd";
/** The second characters of the ESC sequences that run to a string terminator: DCS, SOS, PM, APC, and OSC. */
const STRING_SEQUENCE_KINDS = "P^_X]";
/** omp writes the rows of one frame between autowrap off and autowrap on (`FrameWriter` of pi-tui). */
const AUTOWRAP_OFF = `${ESC}[?7l`;
const AUTOWRAP_ON = `${ESC}[?7h`;

/**
 * Terminal output as screen text. A carriage return or a cursor move becomes a line break, so the text of two
 * screen rows stays apart. Escape sequences (CSI, the string sequences, which OSC can also end with BEL, and
 * the short ESC sequences) and the other control characters are removed.
 */
function screenText(raw: string): string {
  const parts: string[] = [];
  const within = (at: number, low: number, high: number): boolean => {
    const code = raw.charCodeAt(at);
    return code >= low && code <= high;
  };
  let start = 0;
  let index = 0;
  while (index < raw.length) {
    const code = raw.charCodeAt(index);
    if (code === 0x0a || (code >= 0x20 && code !== 0x7f)) {
      index += 1;
      continue;
    }
    parts.push(raw.slice(start, index));
    const kind = raw.charAt(index + 1);
    if (code === 0x0d) {
      parts.push("\n");
      index += kind === "\n" ? 2 : 1;
    } else if (code !== 0x1b) index += 1;
    else if (kind === "[") {
      let end = index + 2;
      while (within(end, 0x30, 0x3f)) end += 1;
      while (within(end, 0x20, 0x2f)) end += 1;
      if (end < raw.length && CURSOR_MOVE_FINALS.includes(raw.charAt(end))) parts.push("\n");
      index = end + 1;
    } else if (kind !== "" && STRING_SEQUENCE_KINDS.includes(kind)) {
      const terminator = raw.indexOf(`${ESC}\\`, index + 2);
      const bell = kind === "]" ? raw.indexOf("\u0007", index + 2) : -1;
      const ends = [terminator === -1 ? raw.length : terminator + 2];
      if (bell !== -1) ends.push(bell + 1);
      index = Math.min(...ends);
    } else {
      let end = index + 1;
      while (within(end, 0x20, 0x2f)) end += 1;
      index = end + 1;
    }
    start = index;
  }
  parts.push(raw.slice(start));
  return parts.join("");
}

/** Whether the version in an `omp/<x>.<y>.<z>` match comes before `needed`. */
function olderThan(version: RegExpExecArray, needed: string): boolean {
  const have = version.slice(1, 4).map(Number);
  const want = needed.split(".").map(Number);
  for (const [index, part] of want.entries()) {
    const own = have[index] ?? 0;
    if (own !== part) return own < part;
  }
  return false;
}

/**
 * omp in TUI mode in a pseudo-terminal (#251 F8). The driver writes key bytes and waits for screen text after
 * a mark that it takes before the key. omp repaints by diff, so a search from an older mark could match a
 * stale frame.
 */
class TerminalOmp {
  readonly #argv: readonly string[];
  readonly #process: Bun.Subprocess;
  readonly #entry: OwnedChild;
  readonly #decoder = new TextDecoder();
  #raw = "";
  #waiters: Array<() => void> = [];

  constructor(argv: readonly string[], cwd: string, env: Record<string, string>) {
    this.#argv = argv;
    assertRunning();
    const child = Bun.spawn([ompBinary, ...argv], {
      cwd,
      env,
      terminal: {
        cols: TERMINAL_COLUMNS,
        rows: TERMINAL_ROWS,
        name: TERMINAL_TYPE,
        data: (_terminal, data) => {
          this.#raw += this.#decoder.decode(data, { stream: true });
          for (const wake of this.#waiters.splice(0)) wake();
        },
      },
    });
    this.#process = child;
    // The pseudo-terminal omp leads its own session and process group. A Bun subprocess `kill` returns nothing and
    // throws when it cannot send, so the adapter reports a sent signal only after a call that did not throw.
    this.#entry = adopt("terminal", {
      pid: child.pid,
      get exitCode() {
        return child.exitCode;
      },
      get signalCode() {
        return child.signalCode;
      },
      kill: (signal) => {
        try {
          child.kill(signal);
          return true;
        } catch {
          return false;
        }
      },
    });
    noteHome(env);
    const entry = this.#entry;
    void child.exited.then(() => forgetWhenEmpty(entry));
  }

  /** The process id of the omp process. */
  get pid(): number {
    return this.#process.pid;
  }

  /** A position in the output; `waitFor` searches the output after it. */
  mark(): number {
    return this.#raw.length;
  }

  /** The screen text after the mark `from`. */
  text(from = 0): string {
    return screenText(this.#raw.slice(from));
  }

  /**
   * The screen text of each complete frame after the mark `from`, in output order: the frame has both its
   * autowrap off and its autowrap on. A diff repaint writes only the rows that changed, so a row shows twice in
   * one frame only when omp draws it twice. A frame whose end has not arrived yet is left out, because its
   * count can still grow.
   */
  frames(from = 0): string[] {
    return this.#raw
      .slice(from)
      .split(AUTOWRAP_OFF)
      .slice(1)
      .flatMap((part) => {
        const end = part.indexOf(AUTOWRAP_ON);
        return end === -1 ? [] : [screenText(part.slice(0, end))];
      });
  }

  /** Waits until a complete frame after the mark `from` satisfies `matches`; fails when none does in time. */
  async waitForFrame(matches: (frame: string) => boolean, what: string, from = 0): Promise<void> {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    while (!this.frames(from).some(matches)) {
      const left = deadline - Date.now();
      if (left <= 0) {
        const tail = this.text(from).replace(/\s+/g, " ").trim().slice(-300);
        failStep(
          `no complete frame of the screen shows the ${what} within ${STEP_TIMEOUT_MS / 1_000} s; it ends: ${tail}`,
        );
      }
      await this.#nextOutput(left);
    }
  }

  /**
   * Waits until the output drains: no output for `quietMs`, and the last frame has its end. Fails when the
   * output does not drain in time.
   */
  async drain(quietMs: number): Promise<void> {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    for (;;) {
      const before = this.#raw.length;
      await sleep(quietMs);
      const open = this.#raw.lastIndexOf(AUTOWRAP_OFF) > this.#raw.lastIndexOf(AUTOWRAP_ON);
      if (this.#raw.length === before && !open) return;
      if (Date.now() > deadline)
        failStep(
          `the output of omp did not drain within ${STEP_TIMEOUT_MS / 1_000} s${open ? "; a frame stays open" : ""}`,
        );
    }
  }

  write(bytes: string): void {
    if (this.#process.terminal === undefined) failStep("the omp process has no terminal");
    this.#process.terminal.write(bytes);
  }

  /** Resizes the pseudo-terminal; omp gets SIGWINCH and draws a new frame. */
  resize(columns: number, rows: number): void {
    if (this.#process.terminal === undefined) failStep("the omp process has no terminal");
    this.#process.terminal.resize(columns, rows);
  }

  /** The first match of `pattern` in the screen text after `from`; fails when none shows in time. */
  async waitFor(pattern: RegExp | string, from: number, what: string): Promise<RegExpExecArray> {
    const search =
      typeof pattern === "string"
        ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
        : pattern;
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    for (;;) {
      const shown = this.text(from);
      const match = search.exec(shown);
      if (match !== null) return match;
      const left = deadline - Date.now();
      if (left <= 0) {
        const tail = shown.replace(/\s+/g, " ").trim().slice(-300);
        failStep(
          `the screen shows no ${what} within ${STEP_TIMEOUT_MS / 1_000} s; it ends: ${tail}`,
        );
      }
      await this.#nextOutput(left);
    }
  }

  /** Resolves on the next output, or after `ms`. */
  #nextOutput(ms: number): Promise<void> {
    const { promise, resolve: wake } = Promise.withResolvers<void>();
    const timer = setTimeout(wake, ms);
    this.#waiters.push(() => {
      clearTimeout(timer);
      wake();
    });
    return promise;
  }

  /**
   * Writes `ctrl+d` and waits for the exit; when omp does not exit in time, SIGKILL to the omp process after its
   * identity check (`stopChild`). The screen text is `stderr`.
   */
  async close(): Promise<OmpResult> {
    if (this.#process.exitCode === null) this.write(CTRL_D_KEY);
    const code = await withTimeout(this.#process.exited, PEER_CLOSE_MS, "the exit").catch(
      async (): Promise<"timeout"> => {
        await stopChild(this.#entry, ["SIGKILL"], Date.now() + STOP_PHASE_MS);
        return "timeout";
      },
    );
    return { argv: this.#argv, code, stdout: "", stderr: this.text() };
  }
}

/**
 * An open handle needs cleanup even before readiness. A closed handle has a shutdown result, not proof of exit.
 */
type FixtureProcess<Handle, Completion> =
  | { readonly kind: "absent" }
  | { readonly kind: "open"; readonly handle: Handle }
  | { readonly kind: "closed"; readonly result: Completion };

/** One `talk` call of the RPC peer that the driver waits for. */
interface MarkedCall {
  phase:
    | { readonly kind: "prompt"; readonly marker: string; readonly call: ModelCall }
    | { readonly kind: "result"; readonly id: string };
  readonly result: Deferred<string>;
}

/** Issue the call once, on the matching prompt. Only its result ID matters after that. */
function issueMarkedCall(pending: MarkedCall, prompt: string | undefined): readonly ModelCall[] {
  const phase = pending.phase;
  if (phase.kind !== "prompt" || prompt?.includes(phase.marker) !== true) return [];
  pending.phase = { kind: "result", id: phase.call.id };
  return [phase.call];
}

/**
 * The fake model of the RPC peer in the talk-ui mode: the turn of a prompt with the marker of the expected
 * call makes that `talk` call, and the driver gets its tool result. Every other turn answers "ok".
 */
class PeerCalls {
  #pending: MarkedCall | null = null;
  #count = 0;

  /** Makes the turn of the next prompt with `marker` call `talk` with `toolArgs`; gives its tool result. */
  expect(marker: string, toolArgs: JsonObject): Promise<string> {
    this.#count += 1;
    const result = Promise.withResolvers<string>();
    this.#pending = {
      phase: {
        kind: "prompt",
        marker,
        call: { id: `peer-${this.#count}`, name: TALK_TOOL, arguments: toolArgs },
      },
      result,
    };
    return withTimeout(
      result.promise,
      STEP_TIMEOUT_MS,
      `the ${text(toolArgs["action"]) ?? TALK_TOOL} call of the peer`,
    );
  }

  async respond(request: JsonObject): Promise<Answer> {
    const pending = this.#pending;
    if (pending === null) return [];
    if (pending.phase.kind === "prompt") return issueMarkedCall(pending, newUserText(request));
    const result = toolResultText(request, pending.phase.id);
    if (result !== undefined) {
      this.#pending = null;
      pending.result.resolve(result);
    }
    return [];
  }
}

/** One `talk` call of the TUI omp that the driver waits for (#260 H7). */
interface TerminalCall extends MarkedCall {
  /** The reply of the fake model to the side turn of a handover call; undefined for another call. */
  readonly draft: string | undefined;
}

/**
 * The fake model of the TUI omp. A handover side turn gets the draft of the expected tool-started handover
 * once its call went out, else the draft of `/talk handover`. The turn of a prompt with the marker of the
 * expected call calls `talk`, and the driver gets its tool result. Every other turn answers "ok".
 */
class TerminalModel {
  #pending: TerminalCall | null = null;
  #count = 0;

  /**
   * Makes the turn of the next prompt with `marker` call `talk` with `toolArgs`, and the side turn of a
   * handover get `draft`; gives the tool result that the request after the call carries.
   */
  expect(marker: string, toolArgs: JsonObject, draft: string | undefined): Promise<string> {
    this.#count += 1;
    const id = `tui-${this.#count}`;
    const result = Promise.withResolvers<string>();
    const call = { id, name: TALK_TOOL, arguments: toolArgs };
    this.#pending = { phase: { kind: "prompt", marker, call }, draft, result };
    return withTimeout(result.promise, STEP_TIMEOUT_MS, `the talk call ${id} of the TUI omp`);
  }

  respond(request: JsonObject): Answer {
    const pending = this.#pending;
    const prompt = newUserText(request);
    // The side turn copies the session with the pending call and a synthetic result of it (#260 F7), so the
    // template decides before the result does.
    if (prompt?.includes(HANDOVER_PROMPT_TEXT) === true)
      return pending?.phase.kind === "result" ? (pending.draft ?? HANDOVER_DRAFT) : HANDOVER_DRAFT;
    if (pending === null) return [];
    if (pending.phase.kind === "prompt") return issueMarkedCall(pending, prompt);
    const result = toolResultText(request, pending.phase.id);
    if (result !== undefined) {
      this.#pending = null;
      pending.result.resolve(result);
    }
    return [];
  }
}

/**
 * The talk-ui mode (#251 G8): omp in TUI mode in a pseudo-terminal beside an omp RPC peer, both with the talk
 * plugin copy and a private registry folder. On an omp older than 19.2.0, the TUI omp must show the one
 * capability notice and have no `/talk` command (#251 a8).
 */
async function talkUiMode(): Promise<{ lines: string[]; registry: string | null }> {
  const results = new Map<UiCheck, string>();
  let checks: readonly UiCheck[] = UI_CHECKS;
  const lines = (): string[] =>
    checks.map((name) => {
      const problem = results.get(name);
      return checkLine(name, problem ?? "not run, because an earlier check failed");
    });
  if (!existsSync(pluginDir)) {
    results.set("install", `plugin folder ${pluginDir} does not exist`);
    return { lines: lines(), registry: null };
  }
  const realBefore = await realStateSnapshot();
  const installFailures: string[] = [];
  const run = await install(installFailures, {
    modelIds: [PEER_MODEL_ID, UI_MODEL_ID],
    configYaml: UI_CONFIG_YAML,
    pluginFolder: talkPluginCopy,
  });
  const registry = run.isolation.registry;
  // The version decides the flow: omp before 19.2.0 has no reactive UI, so talk only shows its notice.
  const versionText = (await run.omp(["--version"])).stdout;
  const version = OMP_VERSION.exec(versionText);
  if (version === null)
    installFailures.push(`omp --version names no version: ${short(versionText)}`);
  else if (olderThan(version, OMP_VERSION_NEEDED)) checks = OLD_OMP_CHECKS;
  results.set("install", installFailures.join("; "));
  if (installFailures.length > 0) return { lines: lines(), registry };

  const env: Record<string, string> = { ...run.env, TERM: TERMINAL_TYPE };
  const peerCalls = new PeerCalls();
  const terminalModel = new TerminalModel();
  run.script.respond = async (request) => {
    if (request["model"] === PEER_MODEL_ID) return peerCalls.respond(request);
    return request["model"] === UI_MODEL_ID ? terminalModel.respond(request) : [];
  };

  let step: UiCheck = checks[1] ?? "install";
  const pass = (): void => {
    results.set(step, "");
  };
  let terminal: FixtureProcess<TerminalOmp, OmpResult> = { kind: "absent" };
  let peer: FixtureProcess<RpcPeer, PeerResult> = { kind: "absent" };

  /**
   * omp before 19.2.0: one capability notice, no load error, no `/talk` command, and no `talk` tool. The first
   * complete frame with the notice only shows that talk is ready; the notices are checked once at the end,
   * after the output drains, because a later frame can still draw the notice again.
   */
  const oldOmpFlow = async (screen: TerminalOmp): Promise<void> => {
    // `old-omp`: `omp --version` names a version before 19.2.0, and the TUI omp started.
    pass();

    step = "old-notice";
    await screen.waitForFrame(
      (frame) => talkNotices(frame).some(isCapabilityNotice),
      "talk notice that names omp 19.2.0",
    );
    results.set(
      "old-notice",
      "not checked, because old-no-command failed before the output drained",
    );

    // omp gives a line that names no command to the model as a prompt. omp 19.1.1 also reads `/talk` as the
    // shipped `talk` skill and gives the skill text with it. The skill hint requests at the start of omp hold
    // `/talk` too, so only the requests after Enter count.
    step = "old-no-command";
    const typed = screen.mark();
    screen.write("/talk");
    await screen.waitFor("/talk", typed, "typed /talk");
    const sentBefore = run.requests.length;
    screen.write(ENTER_KEY);
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    let request: JsonObject | undefined;
    for (;;) {
      request = run.requests
        .slice(sentBefore)
        .find(
          (sent) => sent["model"] === UI_MODEL_ID && newUserText(sent)?.includes("/talk") === true,
        );
      if (request !== undefined) break;
      if (Date.now() > deadline)
        failStep(`omp did not give /talk to the model within ${STEP_TIMEOUT_MS / 1_000} s`);
      await sleep(POLL_MS);
    }
    // The turn of the `/talk` prompt ends with the "ok" answer before ctrl+d can exit omp.
    await screen.waitFor(/\bok\b/, typed, "answer to the /talk prompt");
    // The tool is off too, not only the command (#251 a8).
    if (!offersTool(request, BUILTIN_TOOL))
      failStep(`the request of the /talk prompt offers no ${BUILTIN_TOOL} tool`);
    if (offersTool(request, TALK_TOOL))
      failStep(`the request of the /talk prompt offers the ${TALK_TOOL} tool`);
    pass();

    // The PTY can split a frame between two reads, so only complete frames count, after the output drains.
    step = "old-notice";
    await screen.drain(DRAIN_QUIET_MS);
    const perFrame = screen.frames().map(talkNotices);
    const others = new Set(perFrame.flat().filter((notice) => !isCapabilityNotice(notice)));
    if (others.size > 0)
      failStep(
        `the screen shows talk notices that are not the whole capability notice: ${[...others].join(" | ")}`,
      );
    // omp draws the notice again in later frames, so the count of one frame is the count of notices.
    const most = Math.max(0, ...perFrame.map((frame) => frame.length));
    if (most !== 1)
      failStep(
        most === 0
          ? "no complete frame of the screen shows the capability notice"
          : `one frame of the screen shows ${most} capability notices`,
      );
    const texts = new Set(perFrame.flat());
    if (texts.size !== 1) failStep(`the screen shows ${texts.size} different capability notices`);
    pass();
  };

  /** omp 19.2.0 or later: the list, compose and confirm, the card, and handover (#251 G8). */
  const currentFlow = async (screen: TerminalOmp, rpc: RpcPeer): Promise<void> => {
    const peerState = async (): Promise<JsonObject> => {
      const data = await rpc.send({ type: "get_state" });
      return isObject(data) ? data : {};
    };
    const waitFor = async (what: string, probe: () => Promise<boolean>): Promise<void> => {
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      while (!(await probe())) {
        if (Date.now() > deadline) failStep(`no ${what} within ${STEP_TIMEOUT_MS / 1_000} s`);
        await sleep(POLL_MS);
      }
    };
    const waitPeerIdle = (): Promise<void> =>
      waitFor("idle peer", async () => (await peerState())["isStreaming"] === false);
    /** One prompt of the peer whose turn makes the expected `talk` call; gives its tool result. */
    const peerCall = async (marker: string, toolArgs: JsonObject): Promise<string> => {
      const result = peerCalls.expect(marker, toolArgs);
      result.catch(() => undefined);
      await rpc.send({ type: "prompt", message: `${marker}: do the scripted step.` });
      const output = await result;
      await waitPeerIdle();
      return output;
    };
    /** Waits until the peer session holds a talk entry that `matches`, and then until the peer is idle. */
    const peerTalkEntry = async (
      what: string,
      matches: (entry: JsonObject) => boolean,
    ): Promise<void> => {
      await waitFor(what, async () =>
        checkedEntries(await rpc.send({ type: "get_entries" })).entries.some(
          (entry) =>
            entry["type"] === "custom_message" &&
            entry["customType"] === TALK_MESSAGE_TYPE &&
            matches(entry),
        ),
      );
      await waitPeerIdle();
    };
    /**
     * Reads the code from the confirm line, checks the instance id and, for a handover that the `talk` tool
     * started, its provenance (#260 H2), and types the code as two key presses.
     */
    const confirm = async (
      from: number,
      instance: string,
      kind: string,
      agentStarted: boolean,
    ): Promise<void> => {
      const line = await screen.waitFor(CONFIRM_LINE, from, "confirm line");
      const [, shownInstance = "", provenance, first = "", second = ""] = line;
      if (shownInstance !== instance)
        failStep(`the confirm line names ${shownInstance}, expected the peer instance ${instance}`);
      if ((provenance !== undefined) !== agentStarted)
        failStep(
          agentStarted
            ? `the confirm line does not say "${AGENT_PROVENANCE}": ${line[0]}`
            : `the confirm line of a flow that the user started says "${AGENT_PROVENANCE}"`,
        );
      await screen.waitFor(`Kind: ${kind}`, from, `kind ${kind} in the confirm view`);
      const typed = screen.mark();
      screen.write(first);
      await screen.waitFor(`Typed: ${first}_`, typed, "first typed code letter");
      screen.write(second);
    };
    /** Opens the list with `alt+t`, composes `message` to the peer row, which the list selects first, and confirms. */
    const composeToPeer = async (instance: string, message: string): Promise<void> => {
      const opened = screen.mark();
      screen.write(ALT_T_KEY);
      await screen.waitFor(instance, opened, "peer row in the list");
      const composing = screen.mark();
      screen.write(ENTER_KEY);
      await screen.waitFor(COMPOSE_PLACEHOLDER, composing, "compose view");
      const typing = screen.mark();
      screen.write(message);
      await screen.waitFor(message, typing, "typed message");
      const confirming = screen.mark();
      screen.write(ENTER_KEY);
      await confirm(confirming, instance, "message", false);
    };

    // The peer lists until it sees the TUI omp; its own row gives the peer instance id.
    let uiInstance: string | undefined;
    let uiName: string | undefined;
    let peerInstance: string | undefined;
    let peerName: string | undefined;
    for (let attempt = 1; uiInstance === undefined; attempt += 1) {
      const listing = await peerCall(PEER_LIST_MARKER, { action: "list" });
      const sessions = listedSessions(listing);
      const others = sessions.filter((session) => !session.own);
      if (others.length > 1)
        failStep(`the peer lists more than one other session: ${short(listing)}`);
      const own = sessions.find((session) => session.own);
      if (own !== undefined && others[0] !== undefined) {
        peerInstance = own.instance;
        peerName = own.name;
        uiInstance = others[0].instance;
        uiName = others[0].name;
      } else if (attempt >= LIST_ATTEMPTS)
        failStep(`${attempt} lists of the peer show no other session: ${short(listing)}`);
      else await sleep(LIST_RETRY_MS);
    }
    if (peerInstance === undefined || peerName === undefined || uiName === undefined)
      return failStep("the peer list has no own row");
    pass();

    step = "ui-list";
    const listed = screen.mark();
    screen.write(ALT_T_KEY);
    await screen.waitFor(LIST_TITLE.message, listed, "list title");
    await screen.waitFor(peerInstance, listed, `peer row with the instance id ${peerInstance}`);
    pass();

    // The list is open. The resize goes from the full size straight to one column: no item row fits, the list
    // ends, and the resize view paints the symbol cue as its one row. At the full size again the view lists once
    // more and shows the list.
    step = "ui-resize";
    const narrowed = screen.mark();
    screen.resize(NARROW_COLUMNS, NARROW_ROWS);
    await screen.waitForFrame(
      (frame) => frame.split("\n").some((row) => row.trim() === RESIZE_CUE),
      `row ${RESIZE_CUE} in a pane of ${NARROW_COLUMNS} column`,
      narrowed,
    );
    const widened = screen.mark();
    screen.resize(TERMINAL_COLUMNS, TERMINAL_ROWS);
    await screen.waitFor(LIST_TITLE.message, widened, "list title after the resize back");
    await screen.waitFor(peerInstance, widened, "peer row after the resize back");
    const closed = screen.mark();
    screen.write(ALT_T_KEY);
    await screen.waitFor(UI_READY_TEXT, closed, "footer after alt+t closed the list");
    pass();

    step = "ui-compose-send";
    await composeToPeer(peerInstance, COMPOSED_TEXT);
    await peerTalkEntry(
      "talk entry with the composed message",
      (entry) => text(entry["content"])?.includes(COMPOSED_TEXT) === true,
    );
    pass();

    step = "ui-card";
    const carded = screen.mark();
    const cardResult = await peerCall(PEER_CARD_MARKER, {
      action: "send",
      instance: uiInstance,
      message: CARD_LINES.join("\n"),
    });
    if (!cardResult.includes("Delivered:"))
      failStep(`the send of the peer did not read Delivered: ${short(cardResult)}`);
    const header = await screen.waitFor(CARD_HEADER, carded, "card header");
    const peerFolder = header[1] ?? "";
    const folders = new Set([run.workDir, realpathSync(run.workDir)]);
    if (!folders.has(peerFolder))
      failStep(`the card header names the folder ${peerFolder}, expected ${run.workDir}`);
    for (const line of CARD_LINES.slice(0, 3))
      await screen.waitFor(line, carded, `card line ${JSON.stringify(line)}`);
    await screen.waitFor(CARD_MORE, carded, `card row ${JSON.stringify(CARD_MORE)}`);
    const hidden = CARD_LINES[3] ?? "";
    if (screen.text(carded).includes(hidden))
      failStep(`the collapsed card shows its fourth line ${JSON.stringify(hidden)}`);
    pass();

    step = "ui-handover";
    const sessionId =
      text((await peerState())["sessionId"]) ?? failStep("RPC get_state gives no sessionId");
    const commandText = `/talk handover ${sessionId}`;
    const commanded = screen.mark();
    screen.write(commandText);
    await screen.waitFor(commandText, commanded, "typed handover command");
    const started = screen.mark();
    screen.write(ENTER_KEY);
    const [draftFirst = ""] = HANDOVER_DRAFT.split("\n");
    await screen.waitFor(draftFirst, started, "side-turn draft in the review");
    const editing = screen.mark();
    screen.write(HANDOVER_EDIT);
    await screen.waitFor(`${HANDOVER_EDIT}${draftFirst}`, editing, "edited draft");
    const approving = screen.mark();
    screen.write(CTRL_S_KEY);
    await confirm(approving, peerInstance, HANDOVER_KIND, false);
    const edited = `${HANDOVER_EDIT}${HANDOVER_DRAFT}`;
    await peerTalkEntry(`talk entry of kind ${HANDOVER_KIND} with the edited draft`, (entry) => {
      const details = entry["details"];
      return (
        isObject(details) &&
        details["kind"] === HANDOVER_KIND &&
        text(entry["content"])?.includes(edited) === true
      );
    });
    pass();

    /**
     * Types a prompt whose turn makes the fake model of the TUI omp call the `handover` action to the peer
     * (#260 H7). The fake model answers the side turn at once, and the waiting line that names the agent and
     * the peer instance must still show before the side-turn draft in the review (H2). `result` gives the
     * tool result after the driver ends the flow.
     */
    const startAgentHandover = async (
      toolArgs: Readonly<Record<string, string>>,
      draft: string,
      instance: string,
    ): Promise<{ readonly result: Promise<string> }> => {
      const result = terminalModel.expect(TOOL_HANDOVER_MARKER, toolArgs, draft);
      result.catch(() => undefined);
      const promptText = `${TOOL_HANDOVER_MARKER}: hand the work over to the peer.`;
      const typed = screen.mark();
      screen.write(promptText);
      await screen.waitFor(promptText, typed, "typed handover prompt");
      const asked = screen.mark();
      screen.write(ENTER_KEY);
      const [draftLine = ""] = draft.split("\n");
      await screen.waitFor(draftLine, asked, "side-turn draft in the agent handover review");
      const shown = screen.text(asked);
      const waiting = new RegExp(
        `${AGENT_NOTICE_START}${instance} \\([^\\n]*\\) · ${AGENT_WAITING_REST}`,
      ).exec(shown);
      if (waiting === null || waiting.index > shown.indexOf(draftLine))
        failStep(
          `the screen shows no waiting line that names the agent and instance ${instance} before the review`,
        );
      return { result };
    };
    /** The talk entries of `later` whose entry id `kept` does not hold. */
    const newTalkEntries = (kept: EntriesAnswer, later: EntriesAnswer): SessionEntry[] =>
      later.entries.filter(
        (entry) => !kept.parents.has(entry.id) && talkMessageId(entry) !== undefined,
      );
    /**
     * #260 H2: the start notice shows only in the talk views of the flow. After the flow, the TUI turn ends
     * with the "ok" answer, and no output after the mark `from` (taken when the last view closes) draws the
     * start notice, for example as a late transcript notice.
     */
    const expectNoLateNotice = async (from: number): Promise<void> => {
      await screen.waitFor(/\bok\b/, from, "answer of the TUI turn after the handover result");
      await sleep(SETTLE_MS);
      const late = new RegExp(`${AGENT_NOTICE_START}[^\\n]*`).exec(screen.text(from));
      if (late !== null)
        failStep(`the screen shows the start notice after the flow ended: ${short(late[0])}`);
    };

    // H4 of #260: the result is the whole allowed text of its outcome, with only the ids that the peer entry
    // and the peer list verify, so no part of the draft can hide in it. The review is edited with the real
    // keys of omp's editor, and the peer must get exactly the edited text.
    step = "ui-tool-handover";
    const beforeHandover = checkedEntries(await rpc.send({ type: "get_entries" }));
    const handover = await startAgentHandover(
      { action: "handover", instance: peerInstance },
      TOOL_HANDOVER_DRAFT,
      peerInstance,
    );
    // Select all, then a bracketed paste replaces the draft. On the last line: line start, a cut to the line
    // end, a typed insertion, and a yank of the cut text. omp repaints the whole edited row, so after each key
    // a complete frame must show that row with exactly the expected text and the caret at its end.
    const pasting = screen.mark();
    screen.write(SELECT_ALL_KEY);
    screen.write(`${PASTE_START}${PASTED_TEXT}${PASTE_END}`);
    const [, pastedLast = ""] = PASTED_TEXT.split("\n");
    await screen.waitFor(pastedLast, pasting, "pasted text in the agent handover review");
    const homed = screen.mark();
    screen.write(CTRL_A_KEY);
    await screen.waitForFrame(
      (frame) => frame.split("\n").some((row) => row.trim() === pastedLast),
      "pasted last line after ctrl+a",
      homed,
    );
    const editedRows: ReadonlyArray<readonly [string, string, string]> = [
      [CTRL_K_KEY, EDITOR_CARET, "last line cut by ctrl+k"],
      [TYPED_INSERT, `${TYPED_INSERT}${EDITOR_CARET}`, "typed text alone on the last line"],
      [CTRL_Y_KEY, `${TYPED_INSERT}${pastedLast}${EDITOR_CARET}`, "last line restored by ctrl+y"],
    ];
    for (const [keys, row, what] of editedRows) {
      const before = screen.mark();
      screen.write(keys);
      await screen.waitForFrame(
        (frame) => frame.split("\n").some((shown) => shown.trim() === row),
        `${what} (${JSON.stringify(row)})`,
        before,
      );
    }
    const sending = screen.mark();
    screen.write(CTRL_S_KEY);
    await confirm(sending, peerInstance, HANDOVER_KIND, true);
    const sent = screen.mark();
    const toolResult = await handover.result;
    // The wake starts a turn of the peer, so an answer follows the entry of the message.
    await waitFor("new talk entry with an answer after it", async () => {
      const answer = checkedEntries(await rpc.send({ type: "get_entries" }));
      const [first] = newTalkEntries(beforeHandover, answer);
      const at = first === undefined ? -1 : answer.entries.indexOf(first);
      return at >= 0 && answer.entries.slice(at + 1).some(isAssistantEntry);
    });
    await waitPeerIdle();
    const handedAnswer = checkedEntries(await rpc.send({ type: "get_entries" }));
    const arrived = newTalkEntries(beforeHandover, handedAnswer);
    const [handedEntry] = arrived;
    if (arrived.length !== 1 || handedEntry === undefined)
      failStep(`the peer session holds ${arrived.length} new talk entries, expected 1`);
    const handedId = talkMessageId(handedEntry) ?? "";
    const handedDetails = handedEntry["details"];
    const handedText = text(handedEntry["content"]) ?? "";
    if (!isObject(handedDetails) || handedDetails["kind"] !== HANDOVER_KIND)
      failStep(`the talk entry of message ${handedId} is not of kind ${HANDOVER_KIND}`);
    const handedRange = isObject(handedDetails) ? handedDetails["body"] : undefined;
    const handedBody = isObject(handedRange)
      ? handedText.slice(Number(handedRange["start"]), Number(handedRange["end"]))
      : undefined;
    if (
      !handedText.startsWith(HANDOVER_HEAD_START) ||
      !handedText.includes(`${HANDOVER_HEAD_END}\n${TRUST_LINE}\n`) ||
      handedBody !== EDITED_HANDOVER
    )
      failStep(
        `the handover message is not the handover head and the trust line with a body range of exactly the edited text ${JSON.stringify(EDITED_HANDOVER)}: ${JSON.stringify(handedText)}`,
      );
    if (handedText.includes(AGENT_NOTICE_START) || handedText.includes(AGENT_PROVENANCE))
      failStep(`the handover message holds the provenance: ${short(handedText)}`);
    const outcome = HANDOVER_OUTCOMES.find((accepted) =>
      toolResult.startsWith(`Handover: ${accepted}\n`),
    );
    const expected = `Handover: ${outcome ?? "<an accepted outcome>"}\nMessage id: ${handedId}\nInstance: ${peerInstance} (${peerName})`;
    if (outcome === undefined || toolResult.trim() !== expected)
      failStep(
        `the handover result is not the allowed text ${JSON.stringify(expected)}: ${JSON.stringify(toolResult)}`,
      );
    await expectNoLateNotice(sent);
    pass();

    // The absence check of #251 G9 (1): after the cancel, a sentinel composed to the same instance must arrive,
    // its answer must continue the answer before the step, and it must be the only new talk entry.
    step = "ui-tool-handover-cancel";
    const kept = checkedEntries(await rpc.send({ type: "get_entries" }));
    // A plain cancellation closes the review synchronously. A settled review keeps focus through this input batch.
    const focusKey = "z";
    const cancellations = [
      { keys: ESC, draft: TOOL_CANCEL_DRAFT, label: "Escape", composerPrefix: undefined },
      {
        keys: ENCODED_ESCAPE_KEY + focusKey,
        draft: "talk-ui smoke draft cancelled from an open review.",
        label: "encoded Escape in the open review",
        composerPrefix: focusKey,
      },
      {
        keys: CTRL_S_KEY + ENCODED_ESCAPE_KEY + focusKey,
        draft: "talk-ui smoke draft cancelled during the focus change.",
        label: "buffered Ctrl+S and Escape",
        composerPrefix: "",
      },
    ];
    for (const { keys, draft, label, composerPrefix } of cancellations) {
      const cancelled = await startAgentHandover(
        { action: "handover", to: sessionId },
        draft,
        peerInstance,
      );
      const escaped = screen.mark();
      screen.write(keys);
      const cancelResult = await cancelled.result;
      if (cancelResult.trim() !== HANDOVER_CANCELLED)
        failStep(
          `the handover result after ${label} is not ${JSON.stringify(HANDOVER_CANCELLED)}: ${JSON.stringify(cancelResult)}`,
        );
      await expectNoLateNotice(escaped);
      if (composerPrefix !== undefined) {
        // Ask the fixture provider what the restored composer actually submitted, not what a redraw echoed.
        const focusProbe = `Smoke focus check after ${label}.`;
        const typed = screen.mark();
        screen.write(focusProbe);
        await screen.waitFor(focusProbe, typed, "typed focus probe");
        const from = run.requests.length;
        const submitted = screen.mark();
        screen.write(ENTER_KEY);
        let actual: string | undefined;
        await waitFor(`submitted focus probe after ${label}`, async () => {
          for (let i = from; i < run.requests.length; i++) {
            const request = run.requests[i];
            if (request?.["model"] !== UI_MODEL_ID) continue;
            const line = newUserText(request)
              ?.split("\n")
              .find((part) => part.endsWith(focusProbe));
            if (line !== undefined) {
              actual = line;
              return true;
            }
          }
          return false;
        });
        await screen.waitFor(/\bok\b/, submitted, "answer to the focus probe");
        if (actual !== composerPrefix + focusProbe)
          failStep(`the composer did not submit the expected focus probe after ${label}`);
      }
    }
    await composeToPeer(peerInstance, CANCEL_SENTINEL_TEXT);
    await peerTalkEntry(
      "talk entry with the sentinel",
      (entry) => text(entry["content"])?.includes(CANCEL_SENTINEL_TEXT) === true,
    );
    const later = checkedEntries(await rpc.send({ type: "get_entries" }));
    const added = newTalkEntries(kept, later);
    const [sentinel] = added;
    if (
      added.length !== 1 ||
      sentinel === undefined ||
      text(sentinel["content"])?.includes(CANCEL_SENTINEL_TEXT) !== true
    )
      failStep(
        `the peer session holds the new talk entries ${added.map((entry) => entry.id).join(", ")}, expected only the sentinel`,
      );
    expectContinues(kept, later, talkMessageId(sentinel) ?? "");
    for (const { draft } of cancellations)
      for (const line of draft.split("\n"))
        if (mentionsMessage(later.entries, undefined, line))
          failStep(`the peer session holds the draft line ${JSON.stringify(line)}`);
    pass();

    step = "ui-ask-later";
    const beforeAsk = screen.mark();
    const asked = await peerCall(PEER_ASK_MARKER, {
      action: "ask",
      instance: uiInstance,
      message: UI_ASK_TEXT,
    });
    if (!asked.startsWith("Asked:"))
      failStep(`the ask of the peer did not return with Asked: ${short(asked)}`);
    const askId = resultIds(asked).messageId;
    await screen.waitFor(/\bok\b/, beforeAsk, "answer of the TUI turn of the ask");
    const replied = terminalModel.expect(
      UI_REPLY_MARKER,
      { action: "reply", message: UI_REPLY_TEXT },
      undefined,
    );
    replied.catch(() => undefined);
    const replyPrompt = `${UI_REPLY_MARKER}: answer the ask of the peer.`;
    const typedReply = screen.mark();
    screen.write(replyPrompt);
    await screen.waitFor(replyPrompt, typedReply, "typed reply prompt");
    screen.write(ENTER_KEY);
    const replyResult = await replied;
    if (!ACCEPTED_REPLY.test(replyResult))
      failStep(`the receiver did not accept the reply of the TUI omp: ${short(replyResult)}`);
    await peerTalkEntry(`talk entry of kind reply to ask ${askId}`, (entry) => {
      const details = entry["details"];
      return (
        isObject(details) &&
        details["kind"] === "reply" &&
        details["askId"] === askId &&
        text(entry["content"])?.includes(UI_REPLY_TEXT) === true
      );
    });
    pass();

    step = "ui-group-thread";
    const beforeGroup = screen.mark();
    const grouped = await peerCall(PEER_GROUP_MARKER, {
      action: "send",
      folder: peerFolder,
      message: PEER_GROUP_TEXT,
    });
    const threadId =
      GROUP_HEAD.exec(grouped)?.[1] ??
      failStep(`the folder send of the peer did not reach 1 of 1 sessions: ${short(grouped)}`);
    await screen.waitFor(
      `Group thread ${threadId}: ${peerName}, ${uiName}`,
      beforeGroup,
      `card line of the group thread ${threadId}`,
    );
    await screen.waitFor(/\bok\b/, beforeGroup, "answer of the TUI turn of the group message");
    const answered = terminalModel.expect(
      UI_GROUP_MARKER,
      { action: "send", thread: threadId, group: [peerInstance], message: UI_GROUP_TEXT },
      undefined,
    );
    answered.catch(() => undefined);
    const groupPrompt = `${UI_GROUP_MARKER}: answer the group of the peer.`;
    const typedGroup = screen.mark();
    screen.write(groupPrompt);
    await screen.waitFor(groupPrompt, typedGroup, "typed group prompt");
    screen.write(ENTER_KEY);
    const answer = await answered;
    if (!answer.startsWith(`Group thread ${threadId}: 1 of 1 sessions acknowledged`))
      failStep(`the group send of the TUI omp was not accepted: ${short(answer)}`);
    await peerTalkEntry(`talk entry of the group thread ${threadId}`, (entry) => {
      const details = entry["details"];
      const thread = isObject(details) ? details["thread"] : undefined;
      return (
        isObject(thread) &&
        thread["id"] === threadId &&
        text(entry["content"])?.includes(UI_GROUP_TEXT) === true
      );
    });
    pass();
  };

  // The registrations that the mode attributed for each omp process. The final scan of the default folder for
  // one process runs immediately before the smoke ends that process; each scan adds its problem.
  const terminalAttributed: Attributed[] = [];
  const peerAttributed: Attributed[] = [];
  const finalScan = async (attributed: readonly Attributed[]): Promise<void> => {
    const problem = await finalLeakProblem(run, attributed);
    if (problem)
      results.set(
        REGISTRY_CHECK,
        [results.get(REGISTRY_CHECK), problem].filter(Boolean).join("; "),
      );
  };
  try {
    const screen = new TerminalOmp(
      ["--model", `${MODEL_PROVIDER}/${UI_MODEL_ID}`, "--no-title"],
      run.workDir,
      env,
    );
    terminal = { kind: "open", handle: screen };
    // On omp 19.2.0 or later the TUI omp runs talk from its spawn, so its final scan runs also when its footer or
    // the peer never shows. On an older omp talk is off, and the TUI omp has no final scan.
    if (checks !== OLD_OMP_CHECKS)
      terminalAttributed.push({
        label: "TUI",
        registration: { processId: screen.pid, cwd: run.workDir },
      });
    // `step` is the first check after `install`: the TUI omp must start. The peer starts only after it, so
    // the two omp processes do not set up the fresh state folder at the same time.
    await screen.waitFor(UI_READY_TEXT, 0, "footer with the model name");
    if (checks === OLD_OMP_CHECKS) await oldOmpFlow(screen);
    else {
      const started = startRpcOmp(
        ["--mode", "rpc", "--model", `${MODEL_PROVIDER}/${PEER_MODEL_ID}`, "--no-title"],
        run.workDir,
        env,
      );
      const rpc = started.peer;
      if (rpc.pid !== undefined) {
        peer = { kind: "open", handle: rpc };
        peerAttributed.push({
          label: "peer",
          registration: { processId: rpc.pid, cwd: run.workDir },
        });
      }
      await started.ready;
      // Both omp processes are live: the TUI omp shows its footer, and the peer waits for RPC commands.
      results.set(
        REGISTRY_CHECK,
        await attributionProblem([
          sessionAttribution(run, "TUI", screen.pid, run.workDir),
          sessionAttribution(run, "peer", rpc.pid, run.workDir),
        ]),
      );
      await currentFlow(screen, rpc);
    }
    await finalScan(terminalAttributed);
    terminal = { kind: "closed", result: await screen.close() };
  } catch (error) {
    results.set(step, error instanceof Error ? error.message : String(error));
  }

  if (terminal.kind === "open") {
    await finalScan(terminalAttributed);
    terminal = { kind: "closed", result: await terminal.handle.close() };
  }
  const terminalResult = terminal.kind === "closed" ? terminal.result : null;
  // The peer stays live while the TUI omp closes, so its final scan comes after that; a peer that exited or
  // stalled before its ready line is still open here as well.
  await finalScan(peerAttributed);
  if (peer.kind === "open") peer = { kind: "closed", result: await peer.handle.close() };
  const peerResult = peer.kind === "closed" ? peer.result : null;
  const sessionFailures: string[] = [];
  const excerpt = (stderr: string): string => short(stderr.slice(-600));
  if (terminalResult === null) sessionFailures.push("the TUI omp did not run");
  else if (terminalResult.code !== 0)
    sessionFailures.push(
      `the TUI omp exited ${terminalResult.code}: ${excerpt(terminalResult.stderr)}`,
    );
  if (checks === UI_CHECKS) {
    const peerFailure = peerSessionFailure(peerResult, excerpt);
    if (peerFailure) sessionFailures.push(peerFailure);
  }
  for (const result of [terminalResult, peerResult]) if (result !== null) run.results.push(result);
  const warnings = countWarnings(
    [],
    run.results,
    run.isolation.stateDir,
    pluginMarkers(run.plugin),
  );
  results.set(
    "extensions-loaded",
    warnings.length > 0
      ? `omp reported ${warnings.length} warning(s) about the plugin: ${warnings.join(" | ")}`
      : "",
  );
  results.set("sessions", sessionFailures.join("; "));
  results.set("isolated", isolationProblems(run).join("; "));
  results.set("real-state", realStateChanges(realBefore).join("; "));
  return { lines: lines(), registry };
}

// The registry scan child runs one scan, prints its result, and exits; it makes no scratch folder.
if (scanChild) process.exit(await runScanChild(positionals[1] ?? ""));

let exitCode = 1;
try {
  const outcome =
    command === "hooks"
      ? await hooks()
      : command === "agents"
        ? await agentsMode()
        : command === "talk"
          ? await talkMode()
          : command === "talk-ui"
            ? await talkUiMode()
            : command === "plugin-only"
              ? await pluginOnlyMode()
              : command === "upgrade"
                ? await upgradeMode(resolve(args.seed ?? ""))
                : await smoke();
  for (const line of outcome.lines) console.log(line);
  // The registry folder lies outside the scratch folder, so the check runs after the cleanup. It reads the removal
  // that the cleanup confirmed in the slot of the folder and starts no second lookup after the budget.
  const cleaned = await reportCleanup();
  const kept =
    outcome.registry === null
      ? "no registry folder was made"
      : cleaned.removed.includes(outcome.registry)
        ? ""
        : `the registry folder ${outcome.registry} is not confirmed gone`;
  console.log(checkLine("registry-removed", kept));
  const failed =
    kept !== "" || [...outcome.lines, ...cleaned.lines].some((line) => line.startsWith("FAIL"));
  // A folder that stays or whose removal is not confirmed outranks the result of the checks.
  exitCode = !cleaned.complete ? 3 : failed ? 1 : 0;
} catch (error) {
  console.log(`FAIL ${error instanceof Error ? error.message : String(error)}`);
} finally {
  // A signal handler that already runs ends the process itself after the shared cleanup, with its own exit status;
  // a signal can also come while this cleanup runs, so the check follows it too.
  if (stopped !== undefined) await stopped;
  if (!(await reportCleanup()).complete) exitCode = 3;
  if (stopped !== undefined) await stopped;
}
process.exit(exitCode);
