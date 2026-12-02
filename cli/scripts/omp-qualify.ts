/**
 * Qualify an omp release binary against the kit without credentials, before a plan raises the verified pin.
 *
 *   bun cli/scripts/omp-qualify.ts --omp <binary> --omp-version <x.y.z> [--checks <list>] [--no-talk]
 *     [--report <file>]
 *
 * Check `version` runs first and needs `<binary> --version` to print `omp/<x.y.z>`; when it fails, no other check
 * runs. `--checks` selects a comma-separated subset of `config`, `rules`, `discovery`, `catalog`, `approval`, and
 * `smoke`. Each check runs omp in a disposable home in a scratch folder that the checkout launcher `./docks-kit`
 * creates and removes, with the environment of verify flow V6, and decodes each output once into `pass`,
 * `mismatch`, `unavailable`, or `invalid` (missing, malformed, or unexpected output).
 *
 * The command prints one summary line per check (`PASS`, `MISMATCH`, `UNAVAILABLE`, or `INVALID`, the check name,
 * and its counts) and `launcher ./docks-kit <version>`. Printed text shows the checkout, scratch, and home paths as
 * `<checkout>`, `<scratch>`, and `<home>`; the `--report` file keeps the full paths, each detail, and the
 * `effective` map of setting id to value. Exit 0 when every check passes, 1 on a mismatch or an invalid result,
 * 2 on a usage error or on Windows, and 3 when every other check passes and one or more are unavailable.
 */
if (process.platform === "win32") {
  console.log("omp-qualify.ts runs on Linux and macOS only");
  process.exit(2);
}

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
const sotConfigText = readFileSync(join(repo, "SoT", ".omp", "config.yml"), "utf8");
const sotModelsText = readFileSync(join(repo, "SoT", ".omp", "models.yml"), "utf8");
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
/** At most this many `ttsr test` processes run at a time. */
const RULE_PARALLELISM = 8;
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
const selected: ReadonlyArray<(typeof CHECKS)[number]> =
  parsed.checks === undefined
    ? CHECKS
    : parsed.checks.split(",").map((name) => {
        const check = CHECKS.find((known) => known === name.trim());
        if (check === undefined) usage(`unknown check ${name}`);
        return check;
      });
const omp = ompOption.includes("/") ? resolve(ompOption) : ompOption;

// ---------- processes and disposable homes ----------

interface RunResult {
  readonly code: number | "timeout" | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one program to its exit; the exit code is `timeout` when the deadline killed it. */
function runProgram(
  program: string,
  argv: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number },
): Promise<RunResult> {
  const { promise, resolve: done } = Promise.withResolvers<RunResult>();
  const child = spawn(program, argv, {
    cwd: options.cwd,
    env: options.env,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("error", (error) => {
    stderr += String(error);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    done({ code: timedOut ? "timeout" : code, stdout, stderr });
  });
  // A program can exit before it reads its input; the decoder then judges its output, so the broken pipe is no error.
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(options.stdin);
  return promise;
}

/** The scratch folders that the run created, for the redaction of printed text. */
const scratchRoots = new Set<string>();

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
 * A folder that stays makes the check invalid.
 */
async function withHome(
  label: string,
  body: (home: Home) => Promise<CheckOutcome>,
): Promise<CheckOutcome> {
  const created = spawnSync(launcher, ["scratch", "new", `omp-qualify-${label}`], {
    encoding: "utf8",
  });
  const folder = created.stdout?.trim().split("\n").pop();
  if (created.status !== 0 || !folder || !existsSync(folder))
    return invalid(`./docks-kit scratch new failed: ${created.stderr || String(created.error)}`);
  scratchRoots.add(dirname(folder));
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
  const home: Home = {
    folder,
    agentDir,
    workDir,
    env,
    omp: (argv, stdin) =>
      runProgram(omp, argv, { cwd: workDir, env, ...(stdin === undefined ? {} : { stdin }) }),
  };
  let outcome: CheckOutcome;
  try {
    outcome = await body(home);
  } catch (error) {
    outcome = invalid(
      `the check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const removed = spawnSync(launcher, ["scratch", "remove", folder], { encoding: "utf8" });
  if (removed.status !== 0 || existsSync(folder))
    return {
      ...outcome,
      result: "invalid",
      reason: `could not remove the scratch folder ${folder}`,
    };
  return outcome;
}

/** Writes the shipped `config.yml` and `models.yml` text into the agent folder, as a first sync does. */
function writeShippedFiles(home: Home): void {
  writeFileSync(join(home.agentDir, "config.yml"), sotConfigText);
  writeFileSync(join(home.agentDir, "models.yml"), sotModelsText);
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
    const details = { expected, observed, exit: run.code };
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
      );
    effective = Object.fromEntries(
      Object.entries(listing)
        .filter(([, entry]) => "value" in entry)
        .map(([id, entry]) => [id, entry["value"]]),
    );
    const { compared, differences } = compareConfig(listing, parse(sotConfigText));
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
  return triggered === undefined || notTriggered === undefined
    ? undefined
    : { triggered, notTriggered };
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

/** Runs `work` on each item with at most `limit` items at a time, and keeps the order of the results. */
async function pooled<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++)
      results[index] = await work(items[index]!);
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

async function rulesCheck(): Promise<CheckOutcome> {
  return withHome("rules", async (home) => {
    const calls = ruleCalls();
    const outcomes = await pooled(calls, RULE_PARALLELISM, async (item) => {
      const text = toolArgumentText({ ...item.call, layout: "compact" });
      const run = await home.omp(ttsrArgv(item.call, item.rule), text);
      const report = run.code === 0 ? decodeTtsr(run.stdout) : undefined;
      if (report === undefined)
        return {
          ...item,
          text,
          status: "invalid" as const,
          output: firstLine(run.stdout || run.stderr),
          exit: run.code,
        };
      const listed = report[item.expect].some((entry) => entry.name === item.rule);
      return { ...item, text, status: listed ? ("pass" as const) : ("mismatch" as const) };
    });
    const invalidRuns = outcomes.filter((outcome) => outcome.status === "invalid");
    const differences = outcomes.filter((outcome) => outcome.status === "mismatch");
    const counts = {
      calls: calls.length,
      differences: differences.length,
      invalid: invalidRuns.length,
    };
    const details = { invalid: invalidRuns, differences };
    if (invalidRuns.length > 0)
      return {
        result: "invalid",
        counts,
        reason: `${invalidRuns.length} ttsr test run(s) printed no valid report`,
        details,
      };
    return { result: differences.length === 0 ? "pass" : "mismatch", counts, details };
  });
}

async function discoveryCheck(): Promise<CheckOutcome> {
  return withHome("discovery", async (home) => {
    writeShippedFiles(home);
    const link = await home.omp(["plugin", "link", pluginDir]);
    if (link.code !== 0)
      return invalid(
        `plugin link exited ${String(link.code)}: ${firstLine(link.stderr || link.stdout)}`,
      );
    const calls = TRIGGER_RULE_NAMES.flatMap((rule) => {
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
    const outcomes = await pooled(calls, RULE_PARALLELISM, async (item) => {
      const text = toolArgumentText({ ...item.call, layout: "compact" });
      const run = await home.omp(ttsrArgv(item.call, undefined), text);
      const report = run.code === 0 ? decodeTtsr(run.stdout) : undefined;
      if (report === undefined)
        return {
          ...item,
          text,
          status: "invalid" as const,
          output: firstLine(run.stdout || run.stderr),
          exit: run.code,
        };
      const entry = report[item.expect].find((listed) => listed.name === item.rule);
      return {
        ...item,
        text,
        entry,
        status:
          entry !== undefined && entry.sourceProvider === PLUGIN_SOURCE_PROVIDER
            ? ("pass" as const)
            : ("mismatch" as const),
      };
    });
    const invalidRuns = outcomes.filter((outcome) => outcome.status === "invalid");
    const differences = outcomes.filter((outcome) => outcome.status === "mismatch");
    const counts = {
      calls: calls.length,
      differences: differences.length,
      invalid: invalidRuns.length,
    };
    const details = { invalid: invalidRuns, differences };
    if (invalidRuns.length > 0)
      return {
        result: "invalid",
        counts,
        reason: `${invalidRuns.length} ttsr test run(s) printed no valid report`,
        details,
      };
    return { result: differences.length === 0 ? "pass" : "mismatch", counts, details };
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

/** Each selector of SoT `modelRoles` and `retry.fallbackChains`, without `web/` entries, once. */
function requiredSelectors(): string[] {
  const sot: Json = parse(sotConfigText);
  const selectors: string[] = [];
  if (!isObject(sot)) return selectors;
  const roles = sot["modelRoles"];
  if (isObject(roles))
    for (const value of Object.values(roles)) if (typeof value === "string") selectors.push(value);
  const retry = sot["retry"];
  const chains = isObject(retry) ? retry["fallbackChains"] : undefined;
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
    const selectors = requiredSelectors().map((selector) => {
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
  const manifest = parseJson(readFileSync(join(repo, SDK_CHECK_DIR, "package.json"), "utf8"));
  const devDependencies =
    manifest !== undefined && isObject(manifest) ? manifest["devDependencies"] : undefined;
  const pinned =
    devDependencies !== undefined && isObject(devDependencies) ? devDependencies[SDK] : undefined;
  if (pinned !== expectedVersion)
    return {
      result: "unavailable",
      counts: {},
      reason: `the SDK check pins ${SDK} ${String(pinned)}, not ${expectedVersion}`,
    };
  return withHome("approval", async (home) => {
    const stage = join(home.folder, "checkout");
    for (const file of SDK_STAGE_FILES) {
      mkdirSync(dirname(join(stage, file)), { recursive: true });
      copyFileSync(join(repo, file), join(stage, file));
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
  const reportPath = resolve(parsed.report);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(
    reportPath,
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
}
process.exit(exitCode);
