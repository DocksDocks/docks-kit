/// <reference types="bun" />

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import {
  BUNDLE_BANNER,
  BUNDLE_PATH,
  DEPENDENCY_SOURCE,
  LAUNCHER_PATH,
  NOTICE_FILE,
  bundleDebugId,
  bundleLastLine,
} from "./build-bundle";
import { nativeSmoke } from "./native-smoke";

const REPO_DIR = resolve(import.meta.dirname, "..", "..");
const PACKAGE_FILES: ReadonlyArray<string> = [
  "LICENSE",
  NOTICE_FILE,
  "README.md",
  LAUNCHER_PATH,
  BUNDLE_PATH,
  "package.json",
];
const PACKED_DEPENDENCY_SECTIONS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
const START_TIME_RUNS = 10;
const START_TIME_MAX_RATIO = 0.5;

/** Median starts in ms for the bundle, warm checkout launcher and `bun -e 0`. */
export interface StartTimeMedians {
  readonly bundle: number;
  readonly checkout: number;
  readonly bun: number;
}

/** Above Bun startup, the bundle may take at most half the checkout launcher's time.
 * Subtracting Bun removes scheduling delays common to all runs. */
export function startTimeWithinLimit(medians: StartTimeMedians): boolean {
  return medians.bundle - medians.bun <= START_TIME_MAX_RATIO * (medians.checkout - medians.bun);
}

const UNRELATED_FOLDER_COMMANDS: ReadonlyArray<ReadonlyArray<string>> = [
  ["docs", "install"],
  ["sync", "--dry-run"],
];
const CONSUMER_NODE_MODULES = [".bin", "docks-kit"];
const TRUTHY_FLAG_VALUES = { "1": true, true: true, yes: true };
const KEEP_WORK_DIR = Object.hasOwn(
  TRUTHY_FLAG_VALUES,
  (process.env.DOCKS_KIT_KEEP_SMOKE_DIR ?? "").toLowerCase(),
);

// An ambient BUN_OPTIONS or NODE_OPTIONS diverts the
// installed CLI, so a local override would look like a broken package.
const CHILD_ENV: NodeJS.ProcessEnv = { ...process.env };
delete CHILD_ENV.BUN_OPTIONS;
delete CHILD_ENV.NODE_OPTIONS;
delete CHILD_ENV.DOCKS_KIT_HOME;
delete CHILD_ENV.DOCKS_KIT_NATIVE;
const JS_ENV = { ...CHILD_ENV, DOCKS_KIT_NATIVE: "0" };

function fail(message: string): never {
  throw new Error(message);
}

function requireSuccess(label: string, result: SpawnSyncReturns<string>): void {
  if (result.error) {
    fail(`${label} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    const status = result.signal ? `signal ${result.signal}` : `exit ${result.status ?? "unknown"}`;
    fail(`${label} failed with ${status}${output ? `:\n${output}` : ""}`);
  }
}

function readManifest(path: string, label: string): unknown {
  if (!existsSync(path)) {
    fail(`${label} is missing at ${path}`);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

function displayPath(consumerDir: string, path: string): string {
  return relative(consumerDir, path).split(sep).join("/");
}

// A caller that already holds a proved tarball supplies it with its source map, so the smoke
// installs those exact bytes instead of repacking the working tree. Only an
// unsupplied run packs, which is what a local check and the parity lane want.
function resolveTarball(
  workDir: string,
  version: string,
): { readonly path: string; readonly mapPath: string } {
  const expectedName = `docks-kit-${version}.tgz`;
  const [supplied, suppliedMap, ...extra] = process.argv.slice(2);
  if (supplied !== undefined) {
    if (suppliedMap === undefined || extra.length > 0) {
      fail(
        `usage: bun cli/scripts/package-smoke.ts [<tarball> <source map>]: observed ` +
          `${process.argv.length - 2} argument(s). Repair: pass the tarball with the source map of its bundle, or ` +
          `pass nothing so the smoke packs the working tree.`,
      );
    }
    const suppliedPath = resolve(supplied);
    const mapPath = resolve(suppliedMap);
    for (const [label, path] of [
      ["tarball", suppliedPath],
      ["source map", mapPath],
    ] as const) {
      if (!existsSync(path)) {
        fail(
          `assertion "the supplied ${label} exists" failed: observed no file at ${path}. ` +
            `Repair: pass the path of a packed ${expectedName} and of its source map, or pass nothing so the smoke ` +
            `packs the working tree.`,
        );
      }
    }
    if (basename(suppliedPath) !== expectedName) {
      fail(
        `assertion "the supplied tarball carries the root version" failed: observed ${basename(suppliedPath)}, ` +
          `expected ${expectedName}. Repair: pass the tarball packed from this tree, or align the root package.json ` +
          `version with the tarball you want to smoke.`,
      );
    }
    console.log(
      `[package-smoke] tarball: ${suppliedPath} (supplied, not repacked), map: ${mapPath}`,
    );
    return { path: suppliedPath, mapPath };
  }

  const pack = spawnSync("bun", ["pm", "pack", "--destination", workDir], {
    cwd: REPO_DIR,
    encoding: "utf8",
    env: CHILD_ENV,
  });
  requireSuccess("bun pm pack", pack);
  const packedPath = join(workDir, expectedName);
  if (!existsSync(packedPath)) {
    fail(
      `assertion "bun pm pack produced the versioned tarball" failed: observed no file at ${packedPath}. ` +
        `Repair: run "bun pm pack --destination <dir>" from the repository root and check the prepack gate.`,
    );
  }
  console.log(`[package-smoke] tarball: ${expectedName} (packed from the working tree)`);
  return { path: packedPath, mapPath: join(REPO_DIR, `${BUNDLE_PATH}.map`) };
}

/** Installs the tarball into a fresh consumer project and returns the project folder. */
function installConsumer(workDir: string, tarball: string): string {
  const consumerDir = join(workDir, "consumer");
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(
    join(consumerDir, "package.json"),
    `${JSON.stringify({ name: "docks-kit-package-smoke", version: "0.0.0", private: true }, null, 2)}\n`,
  );
  const install = spawnSync("bun", ["add", tarball], {
    cwd: consumerDir,
    encoding: "utf8",
    env: CHILD_ENV,
  });
  requireSuccess("consumer bun add", install);
  return consumerDir;
}

/** Each member of the tarball, directory entries included. */
function tarballMembers(tarball: string): ReadonlyArray<string> {
  const list = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8", env: CHILD_ENV });
  requireSuccess("tar -tzf", list);
  return list.stdout.split("\n").filter((entry) => entry.length > 0);
}

// `bun pm pack` ships a file that git ignores, so the tarball itself must show the files.
function assertTarballContents(members: ReadonlyArray<string>): void {
  const expected = PACKAGE_FILES.map((file) => `package/${file}`).sort();
  const files = members.filter((entry) => !entry.endsWith("/")).sort();
  const missing = expected.filter((file) => !files.includes(file));
  const unexpected = files.filter((file) => !expected.includes(file));
  if (missing.length > 0 || unexpected.length > 0) {
    fail(
      `assertion "the tarball holds exactly ${PACKAGE_FILES.join(", ")}" failed: observed missing ` +
        `[${missing.join(", ")}] and unexpected [${unexpected.join(", ")}]. Repair: set package.json files to ` +
        `${JSON.stringify(PACKAGE_FILES.filter((file) => file !== "LICENSE" && file !== "package.json"))}, and ` +
        `keep "bun run build:bundle" in prepack.`,
    );
  }
  console.log(`[package-smoke] tarball contents: exactly ${files.join(", ")}`);
}

function assertNoDependency(consumerDir: string, tarball: string): void {
  const manifest = spawnSync("tar", ["-xzOf", tarball, "package/package.json"], {
    encoding: "utf8",
    env: CHILD_ENV,
  });
  requireSuccess("tar -xzOf package/package.json", manifest);
  const fields: Readonly<Record<string, unknown>> = Object(JSON.parse(manifest.stdout));
  const declared = PACKED_DEPENDENCY_SECTIONS.flatMap((section) =>
    Object.keys(Object(fields[section])).map((name) => `${section} ${name}`),
  );
  const installed = readdirSync(join(consumerDir, "node_modules"))
    .filter((entry) => !CONSUMER_NODE_MODULES.includes(entry))
    .map((entry) => `node_modules/${entry}`);
  if (declared.length > 0 || installed.length > 0) {
    fail(
      `assertion "the package declares no dependency and its install holds only ` +
        `${CONSUMER_NODE_MODULES.join(" and ")} in node_modules" failed: observed ` +
        `${[...declared, ...installed].join(", ")}. Repair: keep each package that the CLI imports in ` +
        `devDependencies; build:bundle inlines its code.`,
    );
  }
  console.log(
    `[package-smoke] consumer install: no declared dependency, node_modules holds ${CONSUMER_NODE_MODULES.join(", ")}`,
  );
}

function assertBinTarget(consumerDir: string): string {
  const binaryPath = join(consumerDir, "node_modules", ".bin", "docks-kit");
  if (!existsSync(binaryPath)) {
    fail(
      `assertion "installed binary exists" failed: observed no executable at ${displayPath(consumerDir, binaryPath)}. ` +
        `Repair: keep the "docks-kit" bin entry in the root package.json and keep ${LAUNCHER_PATH} in its files.`,
    );
  }
  const packageDir = realpathSync(join(consumerDir, "node_modules", "docks-kit"));
  const target = relative(packageDir, realpathSync(binaryPath)).split(sep).join("/");
  if (target !== LAUNCHER_PATH) {
    fail(
      `assertion "the installed bin runs the launcher" failed: observed ${target}, expected ${LAUNCHER_PATH}. ` +
        `Repair: point package.json bin.docks-kit at ${LAUNCHER_PATH}.`,
    );
  }
  console.log(`[package-smoke] bin target: ${target}`);
  return binaryPath;
}

// An unrelated folder proves that the bundle finds its package root from its
// own location, not from the working directory.
function assertUnrelatedFolderRuns(unrelatedDir: string, binaryPath: string): void {
  nativeSmoke(binaryPath, unrelatedDir);
  for (const args of UNRELATED_FOLDER_COMMANDS) {
    const label = `docks-kit ${args.join(" ")}`;
    const run = spawnSync(binaryPath, args, {
      cwd: unrelatedDir,
      encoding: "utf8",
      env: CHILD_ENV,
    });
    requireSuccess(`installed ${label} from an unrelated folder`, run);
    console.log(`[package-smoke] ${label} (from an unrelated folder): exit ${run.status}`);
  }
}

function assertOfflineUpdate(consumer: string, cwd: string, binary: string, version: string): void {
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/sh
set -eu
case "$*" in
  "add -g --no-cache docks-kit@latest") echo updated >> "$HOME/events" ;;
  "pm -g ls") echo queried >> "$HOME/events"; printf '%s node_modules (1)\\n' "$BUN_INSTALL_GLOBAL_DIR" ;;
  *) exit 42 ;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync(process.execPath, [realpathSync(binary), "update", "--no-sync"], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: bin,
      HOME: cwd,
      BUN_INSTALL_GLOBAL_DIR: realpathSync(consumer),
      DOCKS_KIT_NATIVE: "trace",
    },
  });
  requireSuccess("installed offline update", result);
  if (
    result.stderr !== "docks-kit: javascript\n" ||
    !result.stdout.includes(`Already at the latest version (${version}).`) ||
    readFileSync(join(cwd, "events"), "utf8") !== "updated\nqueried\n"
  ) {
    fail(`Offline update did not select the installed package: ${result.stdout}${result.stderr}`);
  }
  console.log("[package-smoke] installed offline update: JavaScript, correct package root");
}

const BUNDLE_BANNER_LINES = 5;
const GUARD_FIXTURE = 'import { it } from "vitest";\nit.only("a", () => {});\n';
const GUARD_EXPECTED_STDOUT =
  "guard/a.test.ts:2:1: focus mark\ntests guard: checked 1 test file(s), 1 finding(s)\n";

/**
 * The bundle carries the parser of `docks-kit tests guard` and names the license notices. The guard runs from an
 * unrelated folder.
 */
function assertTestGuardRuns(workDir: string, binaryPath: string, bundle: string): void {
  const bundleHead = bundle.split("\n", BUNDLE_BANNER_LINES);
  if (!bundleHead.includes(BUNDLE_BANNER)) {
    fail(
      `assertion "the first ${BUNDLE_BANNER_LINES} lines of the bundle name the notice" failed: observed ` +
        `${JSON.stringify(bundleHead)}. Repair: keep the --banner argument in cli/scripts/build-bundle.ts.`,
    );
  }
  const unrelatedDir = join(workDir, "unrelated");
  mkdirSync(join(unrelatedDir, "guard"), { recursive: true });
  writeFileSync(join(unrelatedDir, "guard", "a.test.ts"), GUARD_FIXTURE);
  const run = spawnSync(binaryPath, ["tests", "guard", "guard"], {
    cwd: unrelatedDir,
    encoding: "utf8",
    env: CHILD_ENV,
  });
  if (run.status !== 1 || run.stdout !== GUARD_EXPECTED_STDOUT) {
    fail(
      `assertion "installed docks-kit tests guard reports the focus mark and exits 1" failed: observed exit ` +
        `${run.status ?? "unknown"}, stdout ${JSON.stringify(run.stdout)}, stderr ${JSON.stringify(run.stderr)}. ` +
        `Repair: check that build:bundle inlines cli/src/testGuard and @babel/parser.`,
    );
  }
  console.log(
    "[package-smoke] docks-kit tests guard (from the packed bundle, which names the notices): exit 1, 1 finding",
  );
}

/** A parser source: `node_modules/@babel/parser/` after a path separator or at the start. */
const PARSER_SOURCE = /(?:^|\/)node_modules\/@babel\/parser\//;
const MAIN_SOURCE = "../src/main.ts";
/**
 * A source path in the format that build:bundle writes, relative to `cli/dist/`: leading `../` segments, then plain
 * segments of `[A-Za-z0-9@+._-]`, none of them `.` or `..`; `+` appears in a Bun isolated install, as in
 * `node_modules/.bun/@babel+parser@8.1.5/`. A path in this format resolves to itself as a URL path, so its text is
 * the path that a debugger reads: it holds no percent escape, query, fragment, or dot segment.
 */
const BUILDER_SOURCE_PATH =
  /^(?:\.\.\/)*(?!\.\.?(?:\/|$))[A-Za-z0-9@+._-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9@+._-]+)*$/;

/** The findings of the source map check, and the counts of its dependency and cli/src sources. */
interface SourceMapInspection {
  readonly findings: ReadonlyArray<string>;
  readonly dependencies: number;
  readonly firstParty: number;
}

/**
 * Inspect a parsed source map in one pass over its sources. ECMA-426 gives each `sources` entry and each
 * `sourcesContent` slot as a string or null, pairs them by index, and resolves each path against `sourceRoot`.
 * build:bundle writes no `sourceRoot` and each path in its own format (`BUILDER_SOURCE_PATH`), so each path reads as
 * written; it writes `null` in the slot of each dependency source (a string source with a `node_modules/` segment)
 * and keeps the text of each cli/src source (any other string source). The findings, one per broken property, in
 * this order: the shape of the map, its debug id against the one of the bundle, a `sourceRoot`, its source entries,
 * paths outside the format, the length and the slots of `sourcesContent`, the parser source, dependency slots that
 * are not `null`, text at an entry that names no source, the `../src/main.ts` source, and the text of each cli/src
 * source. A map of another revision can pass: the check reads the map, not the checkout. ECMA-426 reads a map with a
 * `sections` field as an index map, whose sections a debugger reads in place of the flat fields, so that finding comes
 * alone.
 */
export function inspectSourceMap(map: unknown, bundleId: string): SourceMapInspection {
  if (typeof map === "object" && map !== null && "sections" in map) {
    return {
      findings: ["the map has a sections field: build:bundle writes no index map"],
      dependencies: 0,
      firstParty: 0,
    };
  }
  if (
    typeof map !== "object" ||
    map === null ||
    !("sources" in map) ||
    !Array.isArray(map.sources)
  ) {
    return {
      findings: ["the map is not an object with a sources array"],
      dependencies: 0,
      firstParty: 0,
    };
  }
  const sources: ReadonlyArray<unknown> = map.sources;
  const contents: ReadonlyArray<unknown> | undefined =
    "sourcesContent" in map && Array.isArray(map.sourcesContent) ? map.sourcesContent : undefined;
  const debugId = "debugId" in map ? map.debugId : undefined;
  let invalidSources = 0;
  let foreignPaths = 0;
  let invalidSlots = 0;
  let dependencies = 0;
  let dependencyText = 0;
  let unnamedText = 0;
  let firstParty = 0;
  let withoutText = 0;
  let listsParser = false;
  let listsMain = false;
  for (const [index, source] of sources.entries()) {
    // Undefined is a slot past the end of `sourcesContent`, which the length finding names.
    const slot = contents?.[index];
    if (slot !== undefined && slot !== null && typeof slot !== "string") invalidSlots += 1;
    if (typeof source !== "string") {
      if (source !== null) invalidSources += 1;
      if (typeof slot === "string" && slot !== "") unnamedText += 1;
    } else if (!BUILDER_SOURCE_PATH.test(source)) {
      foreignPaths += 1;
    } else if (DEPENDENCY_SOURCE.test(source)) {
      dependencies += 1;
      listsParser ||= PARSER_SOURCE.test(source);
      if (typeof slot === "string") dependencyText += 1;
    } else {
      firstParty += 1;
      listsMain ||= source === MAIN_SOURCE;
      if (typeof slot !== "string" || slot === "") withoutText += 1;
    }
  }
  const findings: Array<string> = [];
  if (debugId !== bundleId) {
    findings.push(
      `debug id ${JSON.stringify(debugId)} differs from the bundle debug id ${JSON.stringify(bundleId)}`,
    );
  }
  if ("sourceRoot" in map) {
    findings.push(`the map sets sourceRoot ${JSON.stringify(map.sourceRoot)}`);
  }
  if (invalidSources > 0) {
    findings.push(`${invalidSources} source entries that are neither a string nor null`);
  }
  if (foreignPaths > 0) {
    findings.push(`${foreignPaths} source path(s) outside the build:bundle path format`);
  }
  if (contents === undefined) {
    findings.push("the map has no sourcesContent array");
  } else if (contents.length !== sources.length) {
    findings.push(`sourcesContent holds ${contents.length} entries for ${sources.length} sources`);
  }
  if (invalidSlots > 0) {
    findings.push(`${invalidSlots} sourcesContent entries that are neither a string nor null`);
  }
  if (!listsParser) findings.push("no source under node_modules/@babel/parser/");
  if (dependencyText > 0) findings.push(`${dependencyText} dependency source(s) with text`);
  if (unnamedText > 0) {
    findings.push(`${unnamedText} source text(s) at an entry that names no source`);
  }
  if (!listsMain) findings.push(`no ${MAIN_SOURCE} source`);
  if (withoutText > 0) findings.push(`${withoutText} cli/src source(s) without text`);
  return { findings, dependencies, firstParty };
}

/**
 * The source map of the tarball under test: the installed bundle ends with a debug id line by the rule of
 * build:bundle (`bundleDebugId`), and the map passes `inspectSourceMap` against that id.
 */
function assertMapMatchesBundle(mapPath: string, bundle: string): void {
  const bundleId = bundleDebugId(bundle);
  if (bundleId === undefined) {
    fail(
      `assertion "the installed bundle ends with a debug id line" failed: observed the last line ` +
        `${JSON.stringify(bundleLastLine(bundle))}. Repair: build the bundle with build:bundle, which ends it ` +
        `with //# debugId=<hex>.`,
    );
  }
  const map: unknown = JSON.parse(readFileSync(mapPath, "utf8"));
  const { findings, dependencies, firstParty } = inspectSourceMap(map, bundleId);
  if (findings.length > 0) {
    fail(
      `assertion "the source map belongs to the bundle, keeps the cli/src text, and holds no dependency source ` +
        `text" failed: observed ${findings.join("; ")}. Repair: build the map with build:bundle, which keeps the ` +
        `text of each cli/src source and leaves out the text of each node_modules source.`,
    );
  }
  console.log(
    `[package-smoke] source map: debug id matches the bundle, no dependency source text ` +
      `(${dependencies} sources left out), cli/src text kept (${firstParty} sources)`,
  );
}

const TIER_CONFIG = "# smoke\ntier:\n  openai: none\n";

/**
 * The packaged root flags toggle `tier.openai` in a temporary home. The four
 * agent-folder variables are empty, so the toggle can write only the seeded
 * config.yml of that home, never a real omp profile.
 */
function assertTierToggles(workDir: string, binaryPath: string): void {
  const home = join(workDir, "tier-home");
  const configPath = join(home, ".omp", "agent", "config.yml");
  mkdirSync(join(home, ".omp", "agent"), { recursive: true });
  writeFileSync(configPath, TIER_CONFIG);
  // A valid lock wait keeps an ambient DOCKS_KIT_SYNC_LOCK_WAIT_MS from failing a healthy toggle.
  const env: NodeJS.ProcessEnv = {
    ...CHILD_ENV,
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: "",
    OMP_PROFILE: "",
    PI_PROFILE: "",
    PI_CONFIG_DIR: "",
    DOCKS_KIT_SYNC_LOCK_WAIT_MS: "10000",
  };
  const runToggle = (args: ReadonlyArray<string>) =>
    spawnSync(binaryPath, args, { cwd: home, encoding: "utf8", env });

  for (const [next, state] of [
    ["priority", "ON"],
    ["none", "OFF"],
  ] as const) {
    const run = runToggle(["--fast"]);
    requireSuccess("installed docks-kit --fast", run);
    const config = readFileSync(configPath, "utf8");
    if (!run.stdout.includes(`fast mode ${state}`) || !config.includes(`openai: ${next}`)) {
      fail(
        `assertion "installed --fast toggles tier.openai to ${next}" failed: observed ` +
          `${JSON.stringify(run.stdout.trim())} and config ${JSON.stringify(config)}. Repair: check the root ` +
          `--fast flag in cli/src/commands/root.ts and the bundle build.`,
      );
    }
    console.log(`[package-smoke] docks-kit --fast: ${run.stdout.trim().split("\n")[0]}`);
  }

  const before = readFileSync(configPath, "utf8");
  const both = runToggle(["--fast", "--ultrafast"]);
  const unchanged = readFileSync(configPath, "utf8") === before;
  if (
    both.status !== 2 ||
    !both.stderr.includes("Pass either --fast or --ultrafast, not both") ||
    !unchanged
  ) {
    fail(
      `assertion "installed --fast --ultrafast exits 2 and leaves config.yml unchanged" failed: observed exit ` +
        `${both.status ?? "unknown"}, stderr ${JSON.stringify(both.stderr.trim())}, config unchanged ${unchanged}. ` +
        `Repair: refuse both root flags in cli/src/argv.ts prepareArgv before Effect runs.`,
    );
  }
  console.log("[package-smoke] docks-kit --fast --ultrafast: exit 2, config.yml unchanged");
}

function median(samples: ReadonlyArray<number>): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function timedRun(
  label: string,
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env = CHILD_ENV,
): number {
  const start = performance.now();
  const run = spawnSync(command, args, { cwd, encoding: "utf8", env });
  const elapsed = performance.now() - start;
  requireSuccess(label, run);
  return elapsed;
}

// --help loads the graph that --version skips.
function assertStartTime(consumerDir: string, binaryPath: string): void {
  const checkoutLauncher = join(REPO_DIR, "docks-kit");
  const helpArgs = ["--help"];
  const sourceArgs = [join(REPO_DIR, "cli", "src", "main.ts"), "--help"];
  const bunArgs = ["-e", "0"];

  // Exclude any first-run install, not the launcher's checks.
  requireSuccess(
    "checkout ./docks-kit --help warmup",
    spawnSync(checkoutLauncher, helpArgs, { cwd: consumerDir, encoding: "utf8", env: CHILD_ENV }),
  );

  const bundleSamples: Array<number> = [];
  const jsSamples: Array<number> = [];
  const checkoutSamples: Array<number> = [];
  const sourceSamples: Array<number> = [];
  const bunSamples: Array<number> = [];
  for (let run = 0; run < START_TIME_RUNS; run++) {
    bundleSamples.push(timedRun("installed native --help", binaryPath, helpArgs, consumerDir));
    jsSamples.push(
      timedRun("installed JavaScript --help", binaryPath, helpArgs, consumerDir, JS_ENV),
    );
    checkoutSamples.push(
      timedRun("checkout ./docks-kit --help", checkoutLauncher, helpArgs, consumerDir),
    );
    sourceSamples.push(timedRun("direct source --help", process.execPath, sourceArgs, consumerDir));
    bunSamples.push(timedRun("bun -e 0", process.execPath, bunArgs, consumerDir));
  }
  const medians: StartTimeMedians = {
    bundle: median(bundleSamples),
    checkout: median(checkoutSamples),
    bun: median(bunSamples),
  };
  const sourceMedian = median(sourceSamples);
  const limit = medians.bun + START_TIME_MAX_RATIO * (medians.checkout - medians.bun);
  console.log(
    `[package-smoke] start time, median of ${START_TIME_RUNS} runs: ` +
      `installed native --help ${medians.bundle.toFixed(1)} ms, ` +
      `installed JavaScript --help ${median(jsSamples).toFixed(1)} ms, ` +
      `checkout ./docks-kit --help ${medians.checkout.toFixed(1)} ms, ` +
      `direct source --help ${sourceMedian.toFixed(1)} ms, bun -e 0 ${medians.bun.toFixed(1)} ms ` +
      `(bundle limit ${limit.toFixed(1)} ms)`,
  );
  if (!startTimeWithinLimit(medians)) {
    fail(
      `assertion "above Bun startup, the bundle takes at most half the checkout launcher's time" failed: observed ` +
        `${medians.bundle.toFixed(1)} ms against ${medians.checkout.toFixed(1)} ms, with Bun's start at ` +
        `${medians.bun.toFixed(1)} ms. Repair: check that bin runs ${LAUNCHER_PATH} and that the build still ` +
        `bundles the dependencies.`,
    );
  }
}

function smoke(workDir: string, manifest: unknown): void {
  const version: unknown = Object.getOwnPropertyDescriptor(manifest, "version")?.value;
  const { path: tarball, mapPath } = resolveTarball(workDir, String(version));
  const consumerDir = installConsumer(workDir, tarball);
  console.log(`[package-smoke] consumer install: ${consumerDir}`);

  assertTarballContents(tarballMembers(tarball));
  assertNoDependency(consumerDir, tarball);
  const binaryPath = assertBinTarget(consumerDir);
  const unrelated = join(workDir, "unrelated");
  mkdirSync(unrelated);
  assertUnrelatedFolderRuns(unrelated, binaryPath);
  const kit = join(consumerDir, "node_modules", "docks-kit");
  const programs = readdirSync(kit, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith(".aot"),
  );
  if (programs.length !== 1) fail(`Expected one compiled program, found ${programs.length}`);
  console.log(`[package-smoke] compiled program: ${Bun.file(join(kit, programs[0])).size} bytes`);
  assertOfflineUpdate(consumerDir, unrelated, binaryPath, String(version));
  const bundle = readFileSync(join(kit, BUNDLE_PATH), "utf8");
  assertTestGuardRuns(workDir, binaryPath, bundle);
  assertMapMatchesBundle(mapPath, bundle);
  assertTierToggles(workDir, binaryPath);
  assertStartTime(consumerDir, binaryPath);
}

function main(): void {
  if (process.platform === "win32") {
    fail(
      `the package smoke runs on POSIX hosts only: observed platform win32, where bun writes a different bin shim ` +
        `than node_modules/.bin/docks-kit. Repair: run "bun run smoke:package" on Linux or macOS.`,
    );
  }

  const manifest = readManifest(join(REPO_DIR, "package.json"), "repository package.json");

  // An exported but empty RUNNER_TEMP is not a directory: joining it would
  // build the clean-room tree relative to the current working directory.
  const runnerTemp = process.env.RUNNER_TEMP;
  const workRoot = runnerTemp !== undefined && runnerTemp.length > 0 ? runnerTemp : tmpdir();
  const workDir = mkdtempSync(join(workRoot, "docks-kit-package-smoke-"));
  try {
    smoke(workDir, manifest);
  } finally {
    if (KEEP_WORK_DIR) {
      console.log(`[package-smoke] retained work directory: ${workDir}`);
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  console.log("[package-smoke] clean-room consumer install passed");
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`[package-smoke] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
