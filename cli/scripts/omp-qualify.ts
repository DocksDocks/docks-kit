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
 * (missing, malformed, or unexpected output). An interrupted run, or a smoke mode that reaches its deadline, can
 * leave scratch folders; `docks-kit tidy` removes idle scratch folders.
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

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parse } from "yaml";

import { isObject, type Json, parseJson } from "../src/engine-native/jq.ts";
import type { JsonObject } from "../src/engine-native/sharedTypes";
import { approvalResult, SDK } from "./sdk-check.ts";
import { CASES, shellCalls } from "../test/lib/ompTriggerCases.ts";
import {
  TRIGGER_RULE_NAMES,
  toolArgumentText,
  type TriggerToolCall,
} from "../test/lib/ompTriggerRules.ts";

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
/** After SIGKILL, the gate waits at most this long for the process group to end, checking every `POLL_MS`. */
const GROUP_END_MS = 10_000;
const POLL_MS = 50;
/** At most this many `ttsr test` processes run at a time. */
const RULE_PARALLELISM = 8;
/** No new `ttsr test` case of the `rules` or `discovery` check starts after this time; the rest count as not run. */
const RULE_BATCH_TIMEOUT_MS = 1_200_000;
/** The `sourceProvider` of a rule from a linked plugin in the `ttsr test` report. */
const PLUGIN_SOURCE_PROVIDER = "omp-plugins";
/** A model selector: `provider/id` with an optional thinking level. */
const SELECTOR = /^([^/]+)\/(.+?)(?::(off|minimal|low|medium|high|xhigh|max))?$/;
const SMOKE_MODES = ["load", "hooks", "agents", "talk", "talk-ui"] as const;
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

// ---------- processes and disposable homes ----------

interface RunResult {
  readonly code: number | "timeout" | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Sends SIGKILL to the process group `pgid` and resolves after the group is gone (`kill(-pgid, 0)` fails with
 * ESRCH), or after `GROUP_END_MS`; returns false when the group still exists then.
 */
async function killGroup(pgid: number): Promise<boolean> {
  const gone = (): boolean => {
    try {
      process.kill(-pgid, 0);
      return false;
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "ESRCH";
    }
  };
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // The group already ended; `gone` confirms it.
  }
  for (let waited = 0; waited < GROUP_END_MS; waited += POLL_MS) {
    if (gone()) return true;
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
  return gone();
}

/**
 * Runs one program to its exit in its own process group; the exit code is `timeout` when the deadline ended it.
 * At the deadline the whole group gets SIGKILL, and the result settles only after the group is gone, whatever the
 * state of the output pipes. Without a deadline, the result settles at the close of the output pipes, or `DRAIN_MS`
 * after the exit when a descendant keeps a pipe open; that descendant's group then gets SIGKILL the same way.
 */
function runProgram(
  program: string,
  argv: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number },
): Promise<RunResult> {
  const { promise, resolve: done } = Promise.withResolvers<RunResult>();
  const child = spawn(program, argv, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const settle = (code: number | "timeout" | null): void => {
    if (settled) return;
    settled = true;
    for (const timer of timers) clearTimeout(timer);
    done({ code, stdout, stderr });
  };
  /** SIGKILL to the group of the child, then settle once the group is gone. */
  const endGroup = (code: number | "timeout" | null): void => {
    if (child.pid === undefined) return settle(code);
    void killGroup(child.pid).then((ended) => {
      if (!ended) stderr += `\nthe process group ${String(child.pid)} did not end after SIGKILL`;
      settle(code);
    });
  };
  timers.push(
    setTimeout(() => {
      timedOut = true;
      endGroup("timeout");
    }, options.timeoutMs ?? COMMAND_TIMEOUT_MS),
  );
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("error", (error) => {
    stderr += String(error);
    timers.push(setTimeout(() => settle(null), DRAIN_MS));
  });
  child.on("exit", (code) => {
    timers.push(
      setTimeout(() => {
        if (!timedOut) endGroup(code);
      }, DRAIN_MS),
    );
  });
  child.on("close", (code) => {
    if (!timedOut) settle(code);
  });
  // A program can exit before it reads its input; the decoder then judges its output, so the broken pipe is no error.
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(options.stdin);
  return promise;
}

/** The scratch folders that the run created, for the redaction of printed text. */
const scratchRoots = new Set<string>();

/** A failed program, as the local report keeps it: the exit status and both output streams. */
interface Failure {
  readonly exit: number | "timeout" | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Removes a scratch folder with `./docks-kit scratch remove`; returns the failure, or undefined. */
function removeScratch(folder: string): Failure | undefined {
  const removed = spawnSync(launcher, ["scratch", "remove", folder], { encoding: "utf8" });
  if (removed.status === 0 && !existsSync(folder)) return undefined;
  return {
    exit: removed.status,
    stdout: removed.stdout ?? "",
    stderr: `${removed.stderr ?? ""}${removed.error === undefined ? "" : String(removed.error)}`,
  };
}

/** One disposable home: omp runs with HOME, its config root, state, and temporary folders in a scratch folder. */
interface Home {
  readonly folder: string;
  readonly agentDir: string;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly omp: (argv: readonly string[], stdin?: string) => Promise<RunResult>;
}

/**
 * Runs `body` in a disposable home that `./docks-kit scratch new` creates and `./docks-kit scratch remove` removes.
 * The run owns the folder as soon as it exists, so a setup error or an error of `body` still removes it. A folder
 * that stays makes the check invalid.
 */
async function withHome(
  label: string,
  body: (home: Home) => Promise<CheckOutcome>,
): Promise<CheckOutcome> {
  const created = spawnSync(launcher, ["scratch", "new", `omp-qualify-${label}`], {
    encoding: "utf8",
  });
  const folder = created.stdout?.trim().split("\n").pop();
  if (!folder || !existsSync(folder))
    return invalid("./docks-kit scratch new failed", {
      exit: created.status,
      stdout: created.stdout ?? "",
      stderr: `${created.stderr ?? ""}${created.error === undefined ? "" : String(created.error)}`,
    });
  scratchRoots.add(dirname(folder));
  let outcome: CheckOutcome = invalid("the check did not end");
  try {
    if (created.status !== 0)
      throw new Error(`./docks-kit scratch new exited ${String(created.status)}`);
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
      omp: (argv, stdin) =>
        runProgram(omp, argv, { cwd: workDir, env, ...(stdin === undefined ? {} : { stdin }) }),
    });
  } catch (error) {
    outcome = invalid(
      `the check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    const removal = removeScratch(folder);
    if (removal !== undefined)
      outcome = {
        ...outcome,
        result: "invalid",
        reason: `could not remove the scratch folder ${folder}`,
        details: { outcome: outcome.details, removal },
      };
  }
  return outcome;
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
    const observed = run.stdout.trim();
    const expected = `omp/${expectedVersion}`;
    const details = { expected, observed, exit: run.code, stderr: run.stderr };
    return run.code === 0 && observed === expected
      ? { result: "pass", counts: {}, details }
      : invalid(
          `--version printed ${firstLine(observed) || "nothing"}, expected ${expected}`,
          details,
        );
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
    const listing = list.code === 0 ? decodeListing(list.stdout) : undefined;
    const scoped = await home.omp(["config", "list", "--scope", "global", "--json"]);
    globalLayer = {
      label:
        "global layer (config list --scope global --json): what the global file sets, not effective parity",
      exit: scoped.code,
      listing: parseJson(scoped.stdout) ?? scoped.stdout,
    };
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
 * after `deadline` (a `Date.now()` value); the result of an item that did not start is undefined.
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
    while (next < items.length && Date.now() < deadline) {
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
    if (link.code !== 0)
      return invalid(
        `plugin link exited ${String(link.code)}: ${firstLine(link.stderr || link.stdout)}`,
        { stderr: link.stderr },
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
  let control: RunResult | undefined;
  const controlOutcome = await withHome("catalog-control", async (home) => {
    control = await home.omp(["models", "--json"]);
    return { result: "pass", counts: {} };
  });
  if (controlOutcome.result !== "pass" || control === undefined) return controlOutcome;
  const controlRows = control.code === 0 ? decodeCatalog(control.stdout) : undefined;
  const controlDetails = { exit: control.code, stderr: control.stderr };
  if (controlRows === undefined)
    return invalid(
      `the control models --json exited ${String(control.code)} without a valid catalog: ${firstLine(control.stderr || control.stdout)}`,
      { control: controlDetails },
    );
  const known = new Set(configLines(control.stderr));
  return withHome("catalog-shipped", async (home) => {
    writeShippedFiles(home);
    const shipped = await home.omp(["models", "--json"]);
    const rows = shipped.code === 0 ? decodeCatalog(shipped.stdout) : undefined;
    const rejectedLines = configLines(shipped.stderr).filter((line) => !known.has(line));
    const base = {
      control: { ...controlDetails, valid: true },
      shipped: { exit: shipped.code, stderr: shipped.stderr },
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
    });
    if (install.code !== 0)
      return invalid(`bun install of the locked SDK check exited ${String(install.code)}`, {
        install,
      });
    const check = await runProgram("bun", ["--no-env-file", "approval-check.ts"], { cwd, env });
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

async function smokeCheck(): Promise<CheckOutcome> {
  const modes: Array<{
    mode: string;
    status: Result;
    exit?: RunResult["code"];
    failures?: string[];
    stdout?: string;
    stderr?: string;
  }> = [];
  for (const mode of SMOKE_MODES) {
    if (parsed["no-talk"] === true && TALK_MODES.includes(mode)) {
      modes.push({ mode, status: "unavailable" });
      continue;
    }
    const run = await runProgram(
      process.execPath,
      [smokeScript, ...(mode === "load" ? [] : [mode]), "--repo", repo, "--omp", omp],
      { cwd: repo, env: process.env, timeoutMs: SMOKE_TIMEOUT_MS },
    );
    const failures = run.stdout.split("\n").filter((line) => line.startsWith("FAIL"));
    modes.push({
      mode,
      status: run.code === 0 ? "pass" : run.code === 1 ? "mismatch" : "invalid",
      exit: run.code,
      failures,
      ...(run.code === 0 ? {} : { stdout: run.stdout, stderr: run.stderr }),
    });
  }
  const count = (status: Result): number => modes.filter((item) => item.status === status).length;
  const counts = {
    modes: modes.length,
    pass: count("pass"),
    mismatch: count("mismatch"),
    invalid: count("invalid"),
    unavailable: count("unavailable"),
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

const outcomes = new Map<CheckName, CheckOutcome>();
const version = await versionCheck();
outcomes.set("version", version);
console.log(summaryLine("version", version));
if (version.result === "pass") {
  for (const name of selected) {
    const outcome = await RUNNERS[name]();
    outcomes.set(name, outcome);
    console.log(summaryLine(name, outcome));
  }
}
const launcherVersion = firstLine(
  spawnSync(launcher, ["--version"], { encoding: "utf8" }).stdout ?? "",
);
console.log(`launcher ./docks-kit ${launcherVersion}`);

const results = [...outcomes.values()].map((outcome) => outcome.result);
const exitCode = results.some((result) => result === "mismatch" || result === "invalid")
  ? 1
  : results.some((result) => result === "unavailable")
    ? 3
    : 0;
if (parsed.report !== undefined) {
  // A private file (mode 0600) created under a fresh name, written in full, then renamed into place: the report never
  // follows a link at its path, and a failed write or rename leaves no partial file behind.
  const reportPath = resolve(parsed.report);
  mkdirSync(dirname(reportPath), { recursive: true });
  const temporary = join(
    dirname(reportPath),
    `.${basename(reportPath)}.${String(process.pid)}.tmp`,
  );
  const bytes = Buffer.from(
    `${JSON.stringify(
      {
        omp,
        ompVersion: expectedVersion,
        launcher: { path: launcher, version: launcherVersion },
        checks: Object.fromEntries(outcomes),
        effective,
        globalLayer,
        exitCode,
      },
      null,
      2,
    )}\n`,
  );
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    try {
      for (let written = 0; written < bytes.length;) {
        const count = writeSync(descriptor, bytes, written, bytes.length - written);
        if (count <= 0) throw new Error("the report write made no progress");
        written += count;
      }
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, reportPath);
  } catch (error) {
    unlinkSync(temporary);
    console.log(
      redact(
        `the report could not be written: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}
process.exit(exitCode);
