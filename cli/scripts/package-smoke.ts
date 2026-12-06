/// <reference types="bun" />

import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process";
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
  bundleDebugId,
  bundleLastLine,
} from "./build-bundle";

const REPO_DIR = resolve(import.meta.dirname, "..", "..");
const PACKED_BUNDLE = `package/${BUNDLE_PATH}`;
const PACKED_STRAY_OUTPUT = /^package\/cli\/src\/.*\.js(\.map)?$/;
// The talk extension source is not part of the npm package (DocksDocks/docks-kit#249).
const PACKED_TALK_PREFIX = "package/cli/talk/";
// The omp SDK and its check package stay out of the npm package and its install (DocksDocks/docks-kit#288).
// The values are fixed, so a new manifest entry cannot make the assertion pass.
const SDK_SCOPE = "@oh-my-pi";
const PACKED_SDK_CHECK_PREFIX = "package/cli/sdk-check/";
const PACKED_DEPENDENCY_SECTIONS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
const START_TIME_RUNS = 10;
// Measured on Linux x64 with Bun 1.4.4: 60 ms for the bundle, 162 ms for the
// TypeScript source, and 4 ms for `bun -e 0`, so half the source's own start
// keeps a wide margin.
const START_TIME_MAX_RATIO = 0.5;

/** Median start times in milliseconds of the bundle, the source, and `bun -e 0`. */
export interface StartTimeMedians {
  readonly bundle: number;
  readonly source: number;
  readonly bun: number;
}

/** Whether the bundle's own start, above Bun's start, is at most half the
 * source's. Subtracting Bun's start keeps a scheduling delay that hits every
 * process alike out of the ratio. */
export function startTimeWithinLimit(medians: StartTimeMedians): boolean {
  return medians.bundle - medians.bun <= START_TIME_MAX_RATIO * (medians.source - medians.bun);
}

const UNRELATED_FOLDER_COMMANDS: ReadonlyArray<ReadonlyArray<string>> = [
  ["--version"],
  ["--help"],
  ["sync", "--dry-run"],
];
const RECOVERY_COMMAND = "bun rm -g docks-kit && bun add -g --no-cache docks-kit@latest";
const IGNORED_NODE_MODULES_ENTRIES: Record<string, true> = { ".bin": true, ".cache": true };
const TRUTHY_FLAG_VALUES: Record<string, true> = { "1": true, true: true, yes: true };
const KEEP_WORK_DIR =
  TRUTHY_FLAG_VALUES[(process.env.DOCKS_KIT_KEEP_SMOKE_DIR ?? "").toLowerCase()] === true;

// An ambient BUN_OPTIONS, DOCKS_KIT_ENGINE or NODE_OPTIONS diverts the
// installed CLI, so a local override would look like a broken package.
const CHILD_ENV: NodeJS.ProcessEnv = { ...process.env };
delete CHILD_ENV.BUN_OPTIONS;
delete CHILD_ENV.DOCKS_KIT_ENGINE;
delete CHILD_ENV.NODE_OPTIONS;

interface Manifest {
  readonly name?: string;
  readonly version: string;
  readonly dependencies?: Record<string, string>;
}

interface Pin {
  readonly name: string;
  readonly range: string;
}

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

function readManifest(path: string, label: string): Manifest {
  if (!existsSync(path)) {
    fail(`${label} is missing at ${path}`);
  }
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
}

function displayPath(consumerDir: string, path: string): string {
  return relative(consumerDir, path).split(sep).join("/");
}

// A caller that already holds a proved tarball supplies it, so the smoke
// installs those exact bytes instead of repacking the working tree. Only an
// unsupplied run packs, which is what a local check and the parity lane want.
// `packed` tells the later checks whether the checkout built this tarball.
function resolveTarball(
  workDir: string,
  version: string,
): { readonly path: string; readonly packed: boolean } {
  const expectedName = `docks-kit-${version}.tgz`;
  const supplied = process.argv[2] ?? process.env.DOCKS_KIT_SMOKE_TARBALL;
  if (supplied) {
    const suppliedPath = resolve(supplied);
    if (!existsSync(suppliedPath)) {
      fail(
        `assertion "the supplied tarball exists" failed: observed no file at ${suppliedPath}. ` +
          `Repair: pass the path of a packed ${expectedName}, or pass nothing so the smoke packs the working tree.`,
      );
    }
    if (basename(suppliedPath) !== expectedName) {
      fail(
        `assertion "the supplied tarball carries the root version" failed: observed ${basename(suppliedPath)}, ` +
          `expected ${expectedName}. Repair: pass the tarball packed from this tree, or align the root package.json ` +
          `version with the tarball you want to smoke.`,
      );
    }
    console.log(`[package-smoke] tarball: ${suppliedPath} (supplied, not repacked)`);
    return { path: suppliedPath, packed: false };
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
  return { path: packedPath, packed: true };
}

/** The `bun` call of the consumer install; a test passes its own to observe the arguments that Bun receives. */
export type ConsumerSpawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

/**
 * Installs the tarball into a fresh consumer project and returns the project folder.
 *
 * The project carries no lockfile, so by default Bun resolves the tarball's declared ranges with its normal cache
 * policy: it refreshes expired registry metadata for a range, though it can reuse expired metadata for an exact version
 * that it has cached. That is the only way to catch a caret over a prerelease pulling in a mismatched transitive.
 *
 * A truthy DOCKS_KIT_SMOKE_PREFER_OFFLINE adds `--prefer-offline`: Bun then also relaxes the freshness check for ranges,
 * accepts expired cached metadata, and reads the registry only for an entry that the cache lacks, so after an online run
 * has cached every needed entry the smoke can run again without network. Such a replay proves the install from that
 * cache.
 *
 * The log line names the flags and a fixed placeholder; only Bun gets the tarball path.
 */
export function installConsumer(
  workDir: string,
  tarball: string,
  env: NodeJS.ProcessEnv = process.env,
  spawn: ConsumerSpawn = spawnSync,
): string {
  const consumerDir = join(workDir, "consumer");
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(
    join(consumerDir, "package.json"),
    `${JSON.stringify({ name: "docks-kit-package-smoke", version: "0.0.0", private: true }, null, 2)}\n`,
  );
  const preferOffline =
    TRUTHY_FLAG_VALUES[(env.DOCKS_KIT_SMOKE_PREFER_OFFLINE ?? "").toLowerCase()] === true;
  const flags = preferOffline ? ["add", "--prefer-offline"] : ["add"];
  console.log(`[package-smoke] consumer bun ${[...flags, "<tarball>"].join(" ")}`);
  const install = spawn("bun", [...flags, tarball], {
    cwd: consumerDir,
    encoding: "utf8",
    env: CHILD_ENV,
  });
  requireSuccess("consumer bun add", install);
  return consumerDir;
}

// The walk is recursive because a duplicate one level deeper defeats the root
// pin exactly the same way as a duplicate directly under a top level package.
// One level of `@scope` directories is expanded at every depth, because a
// scoped package sits one directory deeper than an unscoped one and would
// otherwise be scanned as if the scope itself were the package.
export function installedPackageDirs(nodeModulesDir: string): ReadonlyArray<string> {
  const level: Array<{ readonly path: string; readonly linked: boolean }> = [];
  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (Object.hasOwn(IGNORED_NODE_MODULES_ENTRIES, entry.name)) {
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const entryPath = join(nodeModulesDir, entry.name);
    if (!entry.name.startsWith("@")) {
      level.push({ path: entryPath, linked: entry.isSymbolicLink() });
      continue;
    }
    const scopeLinked = entry.isSymbolicLink();
    for (const scoped of readdirSync(entryPath, { withFileTypes: true })) {
      if (!scoped.isDirectory() && !scoped.isSymbolicLink()) {
        continue;
      }
      level.push({
        path: join(entryPath, scoped.name),
        linked: scopeLinked || scoped.isSymbolicLink(),
      });
    }
  }

  const dirs: Array<string> = [];
  for (const packageDir of level) {
    dirs.push(packageDir.path);
    // A linked package is listed but never descended into, because a link
    // pointing back at an ancestor would make the walk cycle.
    if (packageDir.linked) {
      continue;
    }
    const nestedDir = join(packageDir.path, "node_modules");
    if (existsSync(nestedDir)) {
      dirs.push(...installedPackageDirs(nestedDir));
    }
  }
  return dirs;
}

function assertPinnedVersions(consumerDir: string, pins: ReadonlyArray<Pin>): void {
  for (const pin of pins) {
    const installedPath = join(consumerDir, "node_modules", pin.name, "package.json");
    if (!existsSync(installedPath)) {
      fail(
        `assertion "${pin.name} is installed" failed: observed no package at ${displayPath(consumerDir, installedPath)}. ` +
          `Repair: declare "${pin.name}": "${pin.range}" in the root package.json dependencies and refresh bun.lock.`,
      );
    }
    const installed = readManifest(installedPath, `installed ${pin.name} package.json`);
    if (installed.version !== pin.range) {
      fail(
        `assertion "${pin.name} matches the root pin" failed: observed ${installed.version}, expected ${pin.range}. ` +
          `Repair: pin "${pin.name}": "${pin.range}" in the root package.json dependencies so a fresh resolution cannot ` +
          `drift away from the pinned set.`,
      );
    }
    console.log(`[package-smoke] ${pin.name}: ${installed.version} (root pin ${pin.range})`);
  }
}

// A nested copy is the shape the caret-over-prerelease bug takes: the pinned
// version stays hoisted while a dependent keeps its own newer copy, so the two
// halves of the same release load side by side.
function assertNoNestedDuplicates(
  consumerDir: string,
  pins: ReadonlyArray<Pin>,
  packageDirs: ReadonlyArray<string>,
): void {
  for (const packageDir of packageDirs) {
    for (const pin of pins) {
      const nestedPath = join(packageDir, "node_modules", pin.name);
      if (!existsSync(nestedPath)) {
        continue;
      }
      const nested = readManifest(
        join(nestedPath, "package.json"),
        `nested ${pin.name} package.json`,
      );
      fail(
        `assertion "no nested ${pin.name} duplicate" failed: observed ${nested.version} at ` +
          `${displayPath(consumerDir, nestedPath)}, expected the hoisted ${pin.range} to be the only copy. ` +
          `Repair: keep "${pin.name}": "${pin.range}" pinned in the root package.json dependencies so every dependent ` +
          `dedupes to it, then rebuild a broken install from scratch with "${RECOVERY_COMMAND}".`,
      );
    }
  }
  console.log(
    `[package-smoke] nested duplicates: none of ${pins.length} pinned names under ${packageDirs.length} installed ` +
      `packages at any depth`,
  );
}

/** Each member of the tarball, directory entries included. */
function tarballMembers(tarball: string): ReadonlyArray<string> {
  const list = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8", env: CHILD_ENV });
  requireSuccess("tar -tzf", list);
  return list.stdout.split("\n").filter((entry) => entry.length > 0);
}

// `bun pm pack` ships a file that git ignores, so the tarball itself must show
// the bundle and no build output that a misplaced build left under cli/src. The
// talk extension source under cli/talk must stay out of the package.
function assertTarballContents(members: ReadonlyArray<string>): void {
  // A tar that lists directories ends their entries with "/"; only files count,
  // but a cli/talk/ directory entry is also unwanted.
  const entries = members.filter((entry) => !entry.endsWith("/"));
  if (!entries.includes(PACKED_BUNDLE)) {
    fail(
      `assertion "the tarball ships the bundle" failed: observed no ${PACKED_BUNDLE} among ${entries.length} entries. ` +
        `Repair: keep "${BUNDLE_PATH}" in package.json files and "bun run build:bundle" in prepack.`,
    );
  }
  const extraDist = entries.filter(
    (entry) => entry.startsWith("package/cli/dist/") && entry !== PACKED_BUNDLE,
  );
  const strays = entries.filter((entry) => PACKED_STRAY_OUTPUT.test(entry));
  const maps = entries.filter((entry) => entry.endsWith(".map"));
  const talk = members.filter((entry) => entry.startsWith(PACKED_TALK_PREFIX));
  const unwanted = [...new Set([...extraDist, ...strays, ...maps, ...talk])];
  if (unwanted.length > 0) {
    fail(
      `assertion "the tarball holds no map, no other cli/dist file, no .js under cli/src, and no cli/talk entry" ` +
        `failed: observed ${unwanted.join(", ")}. Repair: list only "${BUNDLE_PATH}" from cli/dist in package.json ` +
        `files, keep cli/talk out of it, and delete the build outputs under cli/src.`,
    );
  }
  console.log(
    `[package-smoke] tarball contents: ${entries.length} files, ${BUNDLE_PATH} present, no .map, ` +
      `no other cli/dist file, no .js or .js.map under cli/src, no cli/talk/ entry`,
  );
}

/** One installed package of the consumer: its path and the `name` of its installed manifest. */
export interface InstalledPackage {
  readonly path: string;
  readonly name: unknown;
}

/** Each installed package folder of the consumer with the `name` of its installed manifest. */
function installedPackages(
  consumerDir: string,
  packageDirs: ReadonlyArray<string>,
): ReadonlyArray<InstalledPackage> {
  return packageDirs.map((dir) => ({
    path: displayPath(consumerDir, dir),
    // A folder without a manifest, such as an empty scope folder, names no package.
    name: existsSync(join(dir, "package.json"))
      ? readManifest(join(dir, "package.json"), `installed ${dir} package.json`).name
      : undefined,
  }));
}

/** What the package smoke observes of the omp SDK boundary. */
export interface SdkBoundary {
  /** The parsed `package/package.json` of the tarball. */
  readonly packedManifest: unknown;
  /** Each member of the tarball, directory entries included. */
  readonly tarballMembers: ReadonlyArray<string>;
  /** The consumer path of each `node_modules/@oh-my-pi` folder, at each depth that the smoke visits. */
  readonly consumerSdkScopes: ReadonlyArray<string>;
  /** Each package of the consumer install at any depth. */
  readonly consumerPackages: ReadonlyArray<InstalledPackage>;
}

/**
 * Each declaration of an `@oh-my-pi` package in the `sections` of `manifest`: by its name, or as
 * the target of an npm alias such as `"omp-wire": "npm:@oh-my-pi/pi-wire@19.2.1"`.
 */
export function sdkDeclarations(
  manifest: unknown,
  sections: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const fields: Readonly<Record<string, unknown>> = Object(manifest);
  return sections.flatMap((section) =>
    Object.entries(Object(fields[section])).flatMap(([name, range]) => {
      if (name.startsWith(`${SDK_SCOPE}/`)) return [`${section} names ${name}`];
      if (String(range).startsWith(`npm:${SDK_SCOPE}/`)) {
        return [`${section} aliases ${name} to ${String(range)}`];
      }
      return [];
    }),
  );
}

/**
 * Each way in which the package or its consumer install holds the omp SDK or the SDK check
 * folder; empty when it holds neither. The consumer install counts both by path and by name: an
 * `@oh-my-pi` scope folder at any depth, and a package whose installed manifest names an
 * `@oh-my-pi` package, so an alias folder cannot hide it.
 */
export function sdkBoundaryFindings(boundary: SdkBoundary): ReadonlyArray<string> {
  const declared = sdkDeclarations(boundary.packedManifest, PACKED_DEPENDENCY_SECTIONS);
  const packed = boundary.tarballMembers.filter((member) =>
    member.startsWith(PACKED_SDK_CHECK_PREFIX),
  );
  const scopes = boundary.consumerSdkScopes.map((path) => `the consumer has ${path}`);
  const installed = boundary.consumerPackages
    .filter(({ name }) => String(name).startsWith(`${SDK_SCOPE}/`))
    .map(({ path, name }) => `the consumer installs ${String(name)} at ${path}`);
  return [...declared, ...packed, ...scopes, ...installed];
}

/**
 * The consumer path of each `node_modules/@oh-my-pi` folder: in the root `node_modules` folder and
 * in the nested `node_modules` folder of each visited package, so a nested scope with an alias
 * name is also found.
 */
export function consumerSdkScopeFolders(
  consumerDir: string,
  packageDirs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return [join(consumerDir, "node_modules"), ...packageDirs.map((dir) => join(dir, "node_modules"))]
    .map((folder) => join(folder, SDK_SCOPE))
    .filter((scope) => existsSync(scope))
    .map((scope) => displayPath(consumerDir, scope));
}

function assertSdkBoundary(
  consumerDir: string,
  tarball: string,
  members: ReadonlyArray<string>,
  packageDirs: ReadonlyArray<string>,
  packages: ReadonlyArray<InstalledPackage>,
): void {
  const manifest = spawnSync("tar", ["-xzOf", tarball, "package/package.json"], {
    encoding: "utf8",
    env: CHILD_ENV,
  });
  requireSuccess("tar -xzOf package/package.json", manifest);
  const findings = sdkBoundaryFindings({
    packedManifest: JSON.parse(manifest.stdout),
    tarballMembers: members,
    consumerSdkScopes: consumerSdkScopeFolders(consumerDir, packageDirs),
    consumerPackages: packages,
  });
  if (findings.length > 0) {
    fail(
      `assertion "no ${SDK_SCOPE} package or SDK check folder in the package or the consumer install" failed: ` +
        `observed ${findings.join(", ")}. Repair: keep the omp SDK in cli/sdk-check/package.json only, never in ` +
        `a root dependency section, and keep cli/sdk-check out of package.json files.`,
    );
  }
  console.log(
    `[package-smoke] no ${SDK_SCOPE} package or SDK check folder in the package or the consumer install`,
  );
}

function assertBinTarget(consumerDir: string): string {
  const binaryPath = join(consumerDir, "node_modules", ".bin", "docks-kit");
  if (!existsSync(binaryPath)) {
    fail(
      `assertion "installed binary exists" failed: observed no executable at ${displayPath(consumerDir, binaryPath)}. ` +
        `Repair: keep the "docks-kit" bin entry in the root package.json and keep ${BUNDLE_PATH} in its files.`,
    );
  }
  const packageDir = realpathSync(join(consumerDir, "node_modules", "docks-kit"));
  const target = relative(packageDir, realpathSync(binaryPath)).split(sep).join("/");
  if (target !== BUNDLE_PATH) {
    fail(
      `assertion "the installed bin runs the bundle" failed: observed ${target}, expected ${BUNDLE_PATH}. ` +
        `Repair: point package.json bin.docks-kit at ${BUNDLE_PATH}.`,
    );
  }
  console.log(`[package-smoke] bin target: ${target}`);
  return binaryPath;
}

// An unrelated folder proves that the bundle finds its package root from its
// own location, not from the working directory.
function assertUnrelatedFolderRuns(workDir: string, binaryPath: string, expected: string): void {
  const unrelatedDir = join(workDir, "unrelated");
  mkdirSync(unrelatedDir, { recursive: true });
  for (const args of UNRELATED_FOLDER_COMMANDS) {
    const label = `docks-kit ${args.join(" ")}`;
    const run = spawnSync(binaryPath, args, {
      cwd: unrelatedDir,
      encoding: "utf8",
      env: CHILD_ENV,
    });
    requireSuccess(`installed ${label} from an unrelated folder`, run);
    if (args[0] === "--version" && run.stdout.trim() !== expected) {
      fail(
        `assertion "installed binary reports the packaged version" failed: observed ` +
          `${JSON.stringify(run.stdout.trim())}, expected ${expected}. Repair: rebuild the tarball from a clean tree ` +
          `so the packed bundle matches the root package.json version.`,
      );
    }
    console.log(`[package-smoke] ${label} (from an unrelated folder): exit ${run.status}`);
  }
}

/** An installed package folder of the parser or its types package, at any depth of the consumer install. */
const PARSER_PACKAGE_DIR = /(?:^|\/)node_modules\/@babel\/(?:parser|types)$/;
/** The manifest names of those packages, which an npm alias installs under another folder name. */
const PARSER_PACKAGE_NAMES: ReadonlySet<unknown> = new Set(["@babel/parser", "@babel/types"]);
const NOTICE_FILE = "THIRD_PARTY_NOTICES.md";
const BUNDLE_BANNER_LINES = 5;
const GUARD_FIXTURE = 'import { it } from "vitest";\nit.only("a", () => {});\n';
const GUARD_EXPECTED_STDOUT =
  "guard/a.test.ts:2:1: focus mark\ntests guard: checked 1 test file(s), 1 finding(s)\n";

/**
 * The bundle carries the parser of `docks-kit tests guard`, so the install holds no `@babel` package; the package
 * ships the license notice of the parser, and the bundle names it. The guard then runs from an unrelated folder.
 */
function assertTestGuardRuns(
  workDir: string,
  consumerDir: string,
  binaryPath: string,
  members: ReadonlyArray<string>,
  packages: ReadonlyArray<InstalledPackage>,
  packed: boolean,
): void {
  const installed = packages
    .filter(({ path, name }) => PARSER_PACKAGE_DIR.test(path) || PARSER_PACKAGE_NAMES.has(name))
    .map(({ path, name }) => (PARSER_PACKAGE_DIR.test(path) ? path : `${String(name)} at ${path}`));
  if (installed.length > 0) {
    fail(
      `assertion "the consumer install holds no @babel package" failed: observed ${installed.join(", ")}. ` +
        `Repair: keep @babel/parser and @babel/types in devDependencies; build:bundle inlines the parser.`,
    );
  }
  const tracked = readFileSync(join(REPO_DIR, NOTICE_FILE), "utf8");
  const installedNotice = join(consumerDir, "node_modules", "docks-kit", NOTICE_FILE);
  if (
    !members.includes(`package/${NOTICE_FILE}`) ||
    !existsSync(installedNotice) ||
    readFileSync(installedNotice, "utf8") !== tracked
  ) {
    fail(
      `assertion "the package ships the tracked ${NOTICE_FILE}" failed: observed a missing or different copy. ` +
        `Repair: keep "${NOTICE_FILE}" in package.json files and pack the tree again.`,
    );
  }
  const bundleHead = readFileSync(realpathSync(binaryPath), "utf8")
    .split("\n")
    .slice(0, BUNDLE_BANNER_LINES);
  if (!bundleHead.includes(BUNDLE_BANNER)) {
    fail(
      `assertion "the first ${BUNDLE_BANNER_LINES} lines of the bundle name the notice" failed: observed ` +
        `${JSON.stringify(bundleHead)}. Repair: keep the --banner argument in cli/scripts/build-bundle.ts.`,
    );
  }
  if (packed) {
    const license = readFileSync(
      join(REPO_DIR, "node_modules", "@babel", "parser", "LICENSE"),
      "utf8",
    );
    if (!tracked.includes(license)) {
      fail(
        `assertion "${NOTICE_FILE} holds the license of the installed @babel/parser" failed. Repair: copy ` +
          `node_modules/@babel/parser/LICENSE into ${NOTICE_FILE} after its heading.`,
      );
    }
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
    "[package-smoke] docks-kit tests guard (from the packed bundle, no @babel package installed, parser notice " +
      "shipped): exit 1, 1 finding",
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
function inspectSourceMap(map: unknown, bundleId: string): SourceMapInspection {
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

/** The findings of the source map check (`inspectSourceMap`); none for a map of the bundle that build:bundle wrote. */
export function sourceMapFindings(map: unknown, bundleId: string): ReadonlyArray<string> {
  return inspectSourceMap(map, bundleId).findings;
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
): number {
  const start = performance.now();
  const run = spawnSync(command, args, { cwd, encoding: "utf8", env: CHILD_ENV });
  const elapsed = performance.now() - start;
  requireSuccess(label, run);
  return elapsed;
}

// The runs alternate, so a slow phase of the host affects every form alike.
function assertStartTime(consumerDir: string, binaryPath: string): void {
  const sourceEntry = join(consumerDir, "node_modules", "docks-kit", "cli", "src", "main.ts");
  const bundleSamples: Array<number> = [];
  const sourceSamples: Array<number> = [];
  const bunSamples: Array<number> = [];
  for (let run = 0; run < START_TIME_RUNS; run++) {
    bundleSamples.push(timedRun("installed bin --version", binaryPath, ["--version"], consumerDir));
    sourceSamples.push(
      timedRun(
        "installed cli/src/main.ts --version",
        process.execPath,
        [sourceEntry, "--version"],
        consumerDir,
      ),
    );
    bunSamples.push(timedRun("bun -e 0", process.execPath, ["-e", "0"], consumerDir));
  }
  const medians: StartTimeMedians = {
    bundle: median(bundleSamples),
    source: median(sourceSamples),
    bun: median(bunSamples),
  };
  const limit = medians.bun + START_TIME_MAX_RATIO * (medians.source - medians.bun);
  console.log(
    `[package-smoke] start time, median of ${START_TIME_RUNS} runs: bundle --version ${medians.bundle.toFixed(1)} ms, ` +
      `source --version ${medians.source.toFixed(1)} ms, bun -e 0 ${medians.bun.toFixed(1)} ms ` +
      `(bundle limit ${limit.toFixed(1)} ms)`,
  );
  if (!startTimeWithinLimit(medians)) {
    fail(
      `assertion "the bundle's start above Bun's is at most half the source's" failed: observed ` +
        `${medians.bundle.toFixed(1)} ms against ${medians.source.toFixed(1)} ms, with Bun's start at ` +
        `${medians.bun.toFixed(1)} ms. Repair: check that bin runs ${BUNDLE_PATH} and that the build still ` +
        `bundles the dependencies.`,
    );
  }
}

function smoke(workDir: string, manifest: Manifest, pins: ReadonlyArray<Pin>): void {
  const { path: tarball, packed } = resolveTarball(workDir, manifest.version);
  const consumerDir = installConsumer(workDir, tarball);
  console.log(`[package-smoke] consumer install: ${consumerDir}`);

  // Each check below reads the same install and the same tarball, so each is read once.
  const packageDirs = installedPackageDirs(join(consumerDir, "node_modules"));
  const members = tarballMembers(tarball);
  assertPinnedVersions(consumerDir, pins);
  assertNoNestedDuplicates(consumerDir, pins, packageDirs);
  const binaryPath = assertBinTarget(consumerDir);
  assertTarballContents(members);
  const packages = installedPackages(consumerDir, packageDirs);
  assertSdkBoundary(consumerDir, tarball, members, packageDirs, packages);
  assertUnrelatedFolderRuns(workDir, binaryPath, manifest.version);
  assertTestGuardRuns(workDir, consumerDir, binaryPath, members, packages, packed);
  // Only a map built for the tarball under test can match its bundle: the checkout's map when this run packed, or
  // the release asset that DOCKS_KIT_SMOKE_MAP names.
  const mapPath = packed
    ? join(REPO_DIR, `${BUNDLE_PATH}.map`)
    : process.env.DOCKS_KIT_SMOKE_MAP || undefined;
  if (mapPath !== undefined) {
    assertMapMatchesBundle(mapPath, readFileSync(realpathSync(binaryPath), "utf8"));
  }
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
  const pins: ReadonlyArray<Pin> = Object.entries(manifest.dependencies ?? {}).map(
    ([name, range]) => ({
      name,
      range,
    }),
  );
  if (pins.length === 0) {
    fail(
      `assertion "root package.json declares dependencies" failed: observed an empty dependency set. ` +
        `Repair: declare the runtime dependencies with exact pins in the root package.json.`,
    );
  }
  console.log(
    `[package-smoke] root pins: ${pins.map((pin) => `${pin.name}@${pin.range}`).join(", ")}`,
  );

  // An exported but empty RUNNER_TEMP is not a directory: joining it would
  // build the clean-room tree relative to the current working directory.
  const runnerTemp = process.env.RUNNER_TEMP;
  const workRoot = runnerTemp !== undefined && runnerTemp.length > 0 ? runnerTemp : tmpdir();
  const workDir = mkdtempSync(join(workRoot, "docks-kit-package-smoke-"));
  try {
    smoke(workDir, manifest, pins);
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
