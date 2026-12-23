/// <reference types="bun" />

// The launcher uses the JavaScript bundle in cli/dist. Keep identifier names
// for stack traces. The last debugId line links the bundle to the release map,
// which includes our source text but omits dependency source text.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { Result } from "effect";
import * as YAML from "yaml";
import { prepareConfig } from "../src/omp/ompYaml";
import {
  CONFIG_PATH,
  PLUGIN_SOURCE_PREFIX,
  readPayloadFiles,
  type PayloadFiles,
} from "../src/payloadSource";
import {
  MissingLicenseError,
  duplicatePackageProblems,
  packageOfInput,
  readPackageLicense,
  type ContributingPackage,
  type LicenseSection,
} from "./bundleLicenses";

export { duplicatePackageProblems };

export const LAUNCHER_PATH = "cli/launch.ts";
export const BUNDLE_PATH = "cli/dist/docks-kit.js";

export const NOTICE_FILE = "THIRD_PARTY_NOTICES.md";

/** The comment that names the license notices; Bun puts it after the shebang. */
export const BUNDLE_BANNER = `// Bundles third-party packages; their license notices are ${NOTICE_FILE} in this package.`;

const NOTICE_HEADING = /^## `([^`\n]+)`$/m;

/** A source map source with a `node_modules/` path segment: a dependency source. */
export const DEPENDENCY_SOURCE = /(?:^|\/)node_modules\//;

const REPO_DIR = resolve(import.meta.dirname, "..", "..");
const SHEBANG = "#!/usr/bin/env bun";
const DEBUG_ID_LINE = /^\/\/# debugId=([0-9A-Fa-f]+)$/;
const SOURCE_MAPPING_URL_LINE = /^\/\/# sourceMappingURL=/m;
const STRAY_OUTPUT = /\.js(\.map)?$/;

const CLI_ENTRY = join(REPO_DIR, "cli", "src", "main.ts");
const PAYLOAD_SOURCE_PATH = "cli/src/payloadSource.ts";
const PAYLOAD_SOURCE_FILE = new RegExp(
  `[\\\\/]${PAYLOAD_SOURCE_PATH.replaceAll(".", "\\.").replaceAll("/", "[\\\\/]")}$`,
);

interface CliBuild {
  readonly config: Bun.BuildConfig;
  readonly payloadModule: string;
}

function configIsStable(text: string | undefined): boolean {
  if (text === undefined) return false;
  for (const deployed of [undefined, text]) {
    const result = prepareConfig(text, deployed);
    if (Result.isFailure(result)) return false;
    const { text: prepared, pruned, mergeChanged, hadMapping } = result.success;
    if (
      prepared !== text ||
      pruned.length !== 0 ||
      mergeChanged !== (deployed === undefined) ||
      hadMapping !== (deployed !== undefined)
    ) {
      return false;
    }
  }
  return true;
}

export function embeddedPayloadModule(files: PayloadFiles): string {
  const blocks: [fixed: Buffer[], plugin: Buffer[]] = [[], []];
  const ends: [number, number] = [0, 0];
  const index: Array<[path: string, span: [block: number, start: number, end: number]]> = [];
  for (const [path, text] of files) {
    const block = path.startsWith(PLUGIN_SOURCE_PREFIX) ? 1 : 0;
    const bytes = Buffer.from(text, "utf8");
    const start = ends[block];
    blocks[block].push(bytes);
    ends[block] += bytes.byteLength;
    index.push([path, [block, start, ends[block]]]);
  }
  const encoded = blocks.map((parts) =>
    Bun.zstdCompressSync(Buffer.concat(parts), { level: 19 }).toString("base64"),
  );
  return `export const CONFIG_PATH = ${JSON.stringify(CONFIG_PATH)};
export const CONFIG_IS_STABLE = ${configIsStable(files.get(CONFIG_PATH))};
export const PLUGIN_SOURCE_PREFIX = ${JSON.stringify(PLUGIN_SOURCE_PREFIX)};
export const payloadFiles = () => {
  const index = new Map(${JSON.stringify(index)});
  const encoded = ${JSON.stringify(encoded)};
  const decoded = [];
  const decodeBlock = (block) => {
    if (decoded[block] === undefined) {
      const raw = Bun.zstdDecompressSync(Buffer.from(encoded[block], "base64"));
      decoded[block] = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    return decoded[block];
  };
  return {
    keys: () => index.keys(),
    get(path) {
      const span = index.get(path);
      if (span === undefined) return undefined;
      const [block, start, end] = span;
      return decodeBlock(block).toString("utf8", start, end);
    },
    getBytes(path) {
      const span = index.get(path);
      if (span === undefined) return undefined;
      const [block, start, end] = span;
      return Buffer.from(decodeBlock(block).subarray(start, end));
    },
  };
};
`;
}

const DOCS_DIR = join(REPO_DIR, "cli", "docs");
const DOCS_FILE = /[/\\]cli[/\\]docs[/\\][^/\\]+\.md$/;

function embeddedDocsPlugin(docsDir: string): Bun.BunPlugin {
  const names = readdirSync(docsDir)
    .filter((name) => name.endsWith(".md"))
    .sort();
  const parts: Array<Buffer> = [];
  const index: Array<[name: string, span: [start: number, end: number]]> = [];
  let end = 0;
  for (const name of names) {
    const bytes = readFileSync(join(docsDir, name));
    const start = end;
    parts.push(bytes);
    end += bytes.byteLength;
    index.push([name, [start, end]]);
  }
  const encoded = Bun.zstdCompressSync(Buffer.concat(parts), { level: 19 }).toString("base64");
  const modulePath = join(dirname(CLI_ENTRY), "bundledDocs.js");
  const contents = `const index = new Map(${JSON.stringify(index)});
const encoded = ${JSON.stringify(encoded)};
let decoded;
export function docText(name) {
  const span = index.get(name);
  if (span === undefined) throw new Error(\`unknown doc \${name}\`);
  if (decoded === undefined) {
    const raw = Bun.zstdDecompressSync(Buffer.from(encoded, "base64"));
    decoded = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return decoded.toString("utf8", span[0], span[1]);
}
`;
  return {
    name: "compress-docs",
    setup(builder) {
      builder.onResolve({ filter: /[/\\]bundledDocs\.js$/ }, ({ path }) =>
        path === modulePath ? { path } : undefined,
      );
      builder.onLoad({ filter: /[/\\]bundledDocs\.js$/ }, ({ path }) =>
        path === modulePath ? { contents, loader: "js" } : undefined,
      );
      builder.onLoad({ filter: DOCS_FILE }, ({ path }) => {
        if (dirname(resolve(path)) !== docsDir) return undefined;
        const name = basename(path);
        return {
          contents: `import { docText } from ${JSON.stringify(modulePath)};\nexport default docText(${JSON.stringify(name)});\n`,
          loader: "js",
        };
      });
    },
  };
}

const lazyYaml: Bun.BunPlugin = {
  name: "lazy-yaml",
  setup(builder) {
    const modulePath = join(dirname(CLI_ENTRY), "bundledYaml.cjs");
    builder.onResolve({ filter: /^yaml$/ }, ({ kind }) =>
      kind === "import-statement" ? { path: modulePath } : undefined,
    );
    builder.onLoad({ filter: /[/\\]bundledYaml\.cjs$/ }, ({ path }) => {
      if (path !== modulePath) return undefined;
      return {
        loader: "js",
        contents: `for (const name of ${JSON.stringify(Object.keys(YAML).sort())}) {
  Object.defineProperty(exports, name, { enumerable: true, get: () => require("yaml")[name] });
}`,
      };
    });
  },
};

function cliBuild(entry: string): CliBuild {
  const payloadModule = embeddedPayloadModule(readPayloadFiles(REPO_DIR));
  const embedPayload: Bun.BunPlugin = {
    name: "embedded-payload",
    setup(builder) {
      builder.onLoad({ filter: PAYLOAD_SOURCE_FILE }, () => ({
        contents: payloadModule,
        loader: "js",
      }));
    },
  };
  return {
    config: {
      entrypoints: [entry],
      target: "bun",
      optimizeImports: ["effect"],
      sourcemap: "external",
      plugins: [embedPayload, embeddedDocsPlugin(DOCS_DIR), lazyYaml],
    },
    payloadModule,
  };
}

class BuildBundleError extends Error {
  override readonly name = "BuildBundleError";
  constructor(readonly messages: ReadonlyArray<string>) {
    super(messages.join("\n"));
  }
}

async function build(config: Bun.BuildConfig): Promise<Bun.BuildOutput> {
  const result = await Bun.build({ ...config, throw: false });
  if (!result.success) {
    throw new BuildBundleError(result.logs.map(String));
  }
  return result;
}

function requireEmbeddedPayload(
  bundlePath: string,
  map: unknown,
  mapDir: string,
  payloadModule: string,
): asserts map is SourceMapSources {
  if (!isSourceMap(map)) throw new TypeError(`${bundlePath}: invalid source map`);
  const problem = embeddedPayloadProblem(
    map.sourcesContent === null ? { sources: map.sources } : map,
    mapDir,
    REPO_DIR,
    payloadModule,
  );
  if (problem === undefined) return;
  throw new BuildBundleError([`${bundlePath}: ${problem}`]);
}

/** The parts of a source map that the build edits; the other fields are kept as they are. */
interface SourceMapSources {
  readonly sources: ReadonlyArray<string>;
  sourcesContent?: Array<string | null>;
}

function isSourceMap(
  map: unknown,
): map is SourceMapSources | { readonly sources: ReadonlyArray<string>; sourcesContent: null } {
  return (
    typeof map === "object" &&
    map !== null &&
    "sources" in map &&
    Array.isArray(map.sources) &&
    map.sources.every((source: unknown) => typeof source === "string") &&
    (!("sourcesContent" in map) ||
      map.sourcesContent === null ||
      (Array.isArray(map.sourcesContent) &&
        map.sourcesContent.every((text: unknown) => text === null || typeof text === "string")))
  );
}

export function embeddedPayloadProblem(
  map: SourceMapSources,
  mapDir: string,
  root: string,
  payloadModule: string,
): string | undefined {
  const payloadSource = join(root, ...PAYLOAD_SOURCE_PATH.split("/"));
  const contents = map.sources.flatMap((source, index) =>
    resolve(mapDir, source) === payloadSource ? [map.sourcesContent?.[index]] : [],
  );
  if (contents.length !== 1) {
    return `the source map lists ${contents.length} sources ${PAYLOAD_SOURCE_PATH}, not 1`;
  }
  if (contents[0] !== payloadModule) {
    return `the bundle holds the disk reader ${PAYLOAD_SOURCE_PATH}, not the embedded SoT/ payload: the embedded-payload plugin of cli/scripts/build-bundle.ts did not replace that module`;
  }
  return undefined;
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
 * source holds none, so each one is a misplaced build output. */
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

export function bundledPackages(
  sources: ReadonlyArray<string>,
  mapDir: string,
): ReadonlyArray<ContributingPackage> {
  const byDir = new Map<string, ContributingPackage>();
  for (const source of sources) {
    const found = packageOfInput(source, mapDir);
    if (found !== undefined && !byDir.has(found.dir)) byDir.set(found.dir, found);
  }
  return [...byDir.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
}

export function noticeProblems(
  notices: string,
  licenses: ReadonlyArray<LicenseSection>,
): ReadonlyArray<string> {
  const parts = notices.replaceAll("\r\n", "\n").split(NOTICE_HEADING);
  const sections = new Map<string, string>();
  const duplicates = new Set<string>();
  for (let at = 1; at < parts.length; at += 2) {
    const heading = parts[at] ?? "";
    const body = parts[at + 1] ?? "";
    if (sections.has(heading)) duplicates.add(heading);
    else sections.set(heading, body);
  }
  const problems: Array<string> = [...duplicates].map(
    (heading) => `${NOTICE_FILE} has duplicate section "## \`${heading}\`"`,
  );
  for (const { source, text } of licenses) {
    const expected = text.replaceAll("\r\n", "\n").trim();
    if (!(sections.get(source)?.includes(expected) ?? false)) {
      problems.push(
        `${NOTICE_FILE} lacks the license of ${source}, whose code the bundle holds: add a section "## \`${source}\`" with the text of its LICENSE file`,
      );
    }
  }
  return problems;
}

function bundlePackageProblems(
  map: SourceMapSources,
  mapDir: string,
  noticeFile: string,
): ReadonlyArray<string> {
  const packages = bundledPackages(map.sources, mapDir);
  const duplicates = duplicatePackageProblems(packages);
  if (duplicates.length > 0) return duplicates;
  try {
    const licenses = packages.map((found) => ({
      source: found.name,
      text: readPackageLicense(found, basename(BUNDLE_PATH)),
    }));
    return noticeProblems(readFileSync(noticeFile, "utf8"), licenses);
  } catch (error) {
    if (error instanceof MissingLicenseError) return [error.message];
    throw error;
  }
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

const USAGE = "usage: bun cli/scripts/build-bundle.ts [--test-entry <path> [--source <path>]]";

export interface BuildReleaseOptions {
  readonly entry?: string;
  readonly outDir?: string;
  readonly noticeFile?: string;
  readonly srcDir?: string;
  readonly rename?: (from: string, to: string) => void;
}

export async function buildReleaseBundle(
  options: BuildReleaseOptions = {},
): Promise<{ readonly debugId: string; readonly leftOut: number }> {
  const entry = options.entry ?? CLI_ENTRY;
  const outDir = options.outDir ?? dirname(join(REPO_DIR, BUNDLE_PATH));
  const noticeFile = options.noticeFile ?? join(REPO_DIR, NOTICE_FILE);
  const srcDir = options.srcDir ?? join(REPO_DIR, "cli", "src");
  const renameFile = options.rename ?? renameSync;
  const bundleName = basename(BUNDLE_PATH);
  const stageParent = dirname(outDir);
  mkdirSync(stageParent, { recursive: true });
  const stageDir = mkdtempSync(join(stageParent, ".dist-build-"));
  try {
    const release = cliBuild(entry);
    await build({
      ...release.config,
      outdir: stageDir,
      naming: { entry: bundleName },
      minify: { whitespace: true, syntax: true },
      banner: BUNDLE_BANNER,
    });

    const stagedBundlePath = join(stageDir, bundleName);
    const stagedMapPath = join(stageDir, `${bundleName}.map`);
    const bundle = readFileSync(stagedBundlePath, "utf8");
    const problems = [
      ...bundleProblems(bundle).map((problem) => `${BUNDLE_PATH}: ${problem}`),
      ...strayOutputs(srcDir).map(
        (file) => `cli/src/${file}: a build output under the source; delete it`,
      ),
    ];
    if (problems.length > 0) throw new BuildBundleError(problems);

    // Bun has no option that leaves dependency source text out of a map, so the build edits the map it wrote.
    const map: unknown = JSON.parse(readFileSync(stagedMapPath, "utf8"));
    requireEmbeddedPayload(BUNDLE_PATH, map, stageDir, release.payloadModule);
    const leftOut = leaveOutDependencySources(map);
    writeFileSync(stagedMapPath, JSON.stringify(map));

    const notices = bundlePackageProblems(map, stageDir, noticeFile);
    if (notices.length > 0) throw new BuildBundleError(notices);

    mkdirSync(outDir, { recursive: true });
    const outMapPath = join(outDir, `${bundleName}.map`);
    const outBundlePath = join(outDir, bundleName);
    const hadPriorMap = existsSync(outMapPath);
    const backupMapPath = join(stageDir, "prior.map");
    if (hadPriorMap) copyFileSync(outMapPath, backupMapPath);
    renameFile(stagedMapPath, outMapPath);
    try {
      renameFile(stagedBundlePath, outBundlePath);
    } catch (error) {
      try {
        if (hadPriorMap) {
          renameFile(backupMapPath, outMapPath);
        } else {
          rmSync(outMapPath, { force: true });
        }
      } catch (rollbackError) {
        const publishMessage = error instanceof Error ? error.message : String(error);
        const rollbackMessage =
          rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new AggregateError(
          [error, rollbackError],
          `failed to publish ${bundleName} (${publishMessage}) and failed to roll back ${bundleName}.map (${rollbackMessage}); ${bundleName} and ${bundleName}.map may be mismatched`,
          { cause: rollbackError },
        );
      }
      throw error;
    }
    // `bundleProblems` found the debug id line, so `bundleDebugId` gives it.
    return { debugId: bundleDebugId(bundle) ?? "", leftOut };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  let values: { "test-entry"?: string | undefined; source?: string | undefined };
  try {
    values = parseArgs({
      options: { "test-entry": { type: "string" }, source: { type: "string" } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[build-bundle] ${message}; ${USAGE}`);
    process.exit(2);
  }
  const { "test-entry": testEntry, source } = values;
  if (testEntry === undefined && source !== undefined) {
    console.error(`[build-bundle] --source names the source of a --test-entry build; ${USAGE}`);
    process.exit(2);
  }
  try {
    if (testEntry !== undefined) {
      const test = cliBuild(resolve(source ?? CLI_ENTRY));
      const outputs = (await build(test.config)).outputs;
      const mapOutput = outputs.find((output) => output.kind === "sourcemap");
      const entryOutput = outputs.find((output) => output.kind === "entry-point");
      if (mapOutput === undefined || entryOutput === undefined) {
        throw new BuildBundleError(["the test build gave no entry point or no source map"]);
      }
      const map: unknown = JSON.parse(await mapOutput.text());
      requireEmbeddedPayload(testEntry, map, process.cwd(), test.payloadModule);
      await Bun.write(resolve(testEntry), entryOutput);
      return;
    }
    const { debugId, leftOut } = await buildReleaseBundle();
    console.log(`[build-bundle] ${BUNDLE_PATH} and ${BUNDLE_PATH}.map, debug id ${debugId}`);
    console.log(`[build-bundle] ${BUNDLE_PATH}: the embedded SoT/ payload`);
    console.log(`[build-bundle] source map: dependency sources left out (${leftOut})`);
    console.log(`[build-bundle] ${NOTICE_FILE}: the license of each bundled package`);
  } catch (error) {
    if (error instanceof BuildBundleError) {
      for (const message of error.messages) console.error(`[build-bundle] ${message}`);
      process.exit(1);
    }
    throw error;
  }
}

if (import.meta.main) await main();
