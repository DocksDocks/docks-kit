/// <reference types="bun" />

// Builds the npm package's entry: one minified JavaScript bundle of the CLI
// and its external source map in cli/dist. Identifiers stay unminified so a
// stack trace keeps its names; the closing `//# debugId=` line ties a trace to
// the map, which the release attaches instead of the package shipping it. The
// map keeps the text of the cli/src sources only: the text of each dependency
// source is left out, so the release asset holds no copy of a dependency.

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** The bundle path relative to the package root, as `bin` names it. */
export const BUNDLE_PATH = "cli/dist/docks-kit.js";

/** The comment that names the license notice of the bundled parser; Bun puts it after the shebang. */
export const BUNDLE_BANNER =
  "// Bundles @babel/parser (MIT); its license notice is THIRD_PARTY_NOTICES.md in this package.";

/** A source map source with a `node_modules/` path segment: a dependency source. */
export const DEPENDENCY_SOURCE = /(?:^|\/)node_modules\//;

const REPO_DIR = resolve(import.meta.dirname, "..", "..");
const SHEBANG = "#!/usr/bin/env bun";
const DEBUG_ID_LINE = /^\/\/# debugId=([0-9A-Fa-f]+)$/;
const SOURCE_MAPPING_URL_LINE = /^\/\/# sourceMappingURL=/m;
const STRAY_OUTPUT = /\.js(\.map)?$/;

// `--outfile` with a source map writes next to the entry in cli/src, so the
// build names its output through `--outdir` and `--entry-naming`.
const BUILD_ARGS: ReadonlyArray<string> = [
  "build",
  "cli/src/main.ts",
  "--target=bun",
  "--minify-whitespace",
  "--minify-syntax",
  "--sourcemap=external",
  "--outdir",
  "cli/dist",
  "--entry-naming",
  "docks-kit.js",
  "--banner",
  BUNDLE_BANNER,
];

/** The parts of a source map that the build edits; the other fields are kept as they are. */
interface SourceMapSources {
  readonly sources: ReadonlyArray<string>;
  sourcesContent?: Array<string | null>;
}

/** Set the `sourcesContent` entry of each dependency source to null; give the count of those sources. */
function leaveOutDependencySources(map: SourceMapSources): number {
  let count = 0;
  map.sources.forEach((source, index) => {
    if (!DEPENDENCY_SOURCE.test(source) || map.sourcesContent === undefined) return;
    map.sourcesContent[index] = null;
    count += 1;
  });
  return count;
}

/** Every `.js` or `.js.map` file under `srcDir`, relative to it with `/`. The
 * source holds none, so each one is a misplaced build output that git ignores
 * and `bun pm pack` would ship. */
export function strayOutputs(srcDir: string): ReadonlyArray<string> {
  return readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .filter((entry) => STRAY_OUTPUT.test(entry) && statSync(join(srcDir, entry)).isFile())
    .map((entry) => entry.split(sep).join("/"))
    .sort();
}

/** The last line of a bundle: the text after its last newline, without one final newline. */
export function bundleLastLine(bundle: string): string {
  const end = bundle.endsWith("\n") ? bundle.length - 1 : bundle.length;
  return bundle.slice(bundle.lastIndexOf("\n", end - 1) + 1, end);
}

/**
 * The debug id of a bundle as build:bundle writes it: the hex of its last line `//# debugId=<hex>`; none for another
 * last line, a blank line after the debug id included.
 */
export function bundleDebugId(bundle: string): string | undefined {
  return DEBUG_ID_LINE.exec(bundleLastLine(bundle))?.[1];
}

/** The ways a bundle's text breaks the package contract; empty when it holds. */
export function bundleProblems(bundle: string): ReadonlyArray<string> {
  const problems: Array<string> = [];
  if (bundle.split("\n", 1)[0] !== SHEBANG) problems.push(`the first line is not "${SHEBANG}"`);
  if (bundleDebugId(bundle) === undefined) {
    problems.push('the last line is not "//# debugId=<hex>"');
  }
  if (SOURCE_MAPPING_URL_LINE.test(bundle))
    problems.push("the bundle holds a sourceMappingURL line");
  return problems;
}

function main(): void {
  const build = spawnSync(process.execPath, BUILD_ARGS, { cwd: REPO_DIR, stdio: "inherit" });
  if (build.error !== undefined || build.status !== 0) {
    console.error(
      `[build-bundle] bun ${BUILD_ARGS.join(" ")} failed: ${build.error?.message ?? `exit ${build.status ?? build.signal}`}`,
    );
    process.exit(1);
  }

  const bundle = readFileSync(join(REPO_DIR, BUNDLE_PATH), "utf8");
  const problems = [
    ...bundleProblems(bundle).map((problem) => `${BUNDLE_PATH}: ${problem}`),
    ...strayOutputs(join(REPO_DIR, "cli", "src")).map(
      (file) => `cli/src/${file}: a build output under the source; delete it`,
    ),
  ];
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[build-bundle] ${problem}`);
    process.exit(1);
  }
  // `bundleProblems` found the debug id line, so `bundleDebugId` gives it.
  console.log(
    `[build-bundle] ${BUNDLE_PATH} and ${BUNDLE_PATH}.map, debug id ${bundleDebugId(bundle) ?? ""}`,
  );
  // Bun has no option that leaves dependency source text out of a map, so the build edits the map it wrote.
  const mapPath = join(REPO_DIR, `${BUNDLE_PATH}.map`);
  const map = JSON.parse(readFileSync(mapPath, "utf8")) as SourceMapSources;
  const leftOut = leaveOutDependencySources(map);
  writeFileSync(mapPath, JSON.stringify(map));
  console.log(`[build-bundle] source map: dependency sources left out (${leftOut})`);
}

if (import.meta.main) main();
