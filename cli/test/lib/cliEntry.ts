/**
 * The CLI entry that spawning suites launch, and the Bun runtime that runs it.
 *
 * Several suites launch the public CLI as a child process. Bun transpiles the
 * entry's whole import graph on every launch, and that graph is 271 modules.
 * Measured warm on a developer machine: 0.13 s per source spawn, against
 * 0.045 s for a prebuilt bundle of the same entry. A full `test:ci` performs
 * about 160 launches. A shared `BUN_RUNTIME_TRANSPILER_CACHE_PATH` recovers
 * 0.01 s of that, because Bun caches only modules above a size threshold.
 * Building the bundle costs 0.3 s. The build runs once per process, or once
 * per `test:unit` run through the shared entry below. It never reuses an
 * earlier run's bundle, so the child can never execute stale source.
 *
 * The bundle is written inside the checkout, under `cli/dist-test/`.
 * `kitHome()` resolves the kit by walking up from `import.meta.dir`. The walk
 * stops at the nearest `package.json` named `docks-kit`. At this depth it
 * lands on the repository root, exactly as it does from `cli/src/main.ts`.
 * A bundle in a temporary directory would resolve through the environment
 * source or the working-directory fallback instead. The child would then
 * exercise a resolution the shipped CLI never performs.
 *
 * Source mode stays reachable and stays covered. Set `DOCKS_KIT_TEST_CLI_ENTRY`
 * to `cli/src/main.ts` to run every spawning suite against the TypeScript
 * entry. Use the same variable to read a real stack trace, because the bundle
 * carries no source map. `payload.test.ts` boots the source entry on every
 * run. `smoke:package` runs the published bundle `cli/dist/docks-kit.js` out
 * of an installed tarball.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";

import { hostOs } from "../../src/engine-native/os";
import { REPO_DIR, isExitFileRetained, processIsAlive, removeAtExit } from "./goldenResources";

/** Env var naming the entry to spawn; set by the shared build, or by hand. */
export const CLI_ENTRY_ENV = "DOCKS_KIT_TEST_CLI_ENTRY";

export const GH_STUB_ENTRY_ENV = "DOCKS_KIT_TEST_GH_STUB_ENTRY";

const BUILD_SCRIPT = join(REPO_DIR, "cli", "scripts", "build-bundle.ts");

const CLI_SOURCE = join(REPO_DIR, "cli", "src", "main.ts");

export const GH_STUB_SOURCE = join(REPO_DIR, "cli", "test", "fixtures", "gh-stub", "ghStub.ts");

export const GOLDEN_ENGINE_SOURCE = join(REPO_DIR, "cli", "test", "lib", "goldenEngineEntry.ts");

const BUILD_DIR = join(REPO_DIR, "cli", "dist-test");

function locateBunRuntime(): string {
  if (process.versions["bun"] !== undefined) return resolve(process.execPath);
  const { executableSuffixes } = hostOs();
  for (const directory of (process.env["PATH"] ?? "").split(delimiter)) {
    for (const suffix of executableSuffixes) {
      const candidate = join(directory, `bun${suffix}`);
      if (existsSync(candidate)) return resolve(candidate);
    }
  }
  throw new Error("unable to locate the Bun runtime");
}

export const BUN_RUNTIME = locateBunRuntime();

/**
 * Bundle `source` to `outFile`. Returns the path so a caller hands it to a
 * child. A build failure throws with the bundler's own output: a silent
 * fallback to source would hide a bundling defect behind a slow green run.
 */
export function buildCliEntry(outFile: string, source = CLI_SOURCE): string {
  mkdirSync(BUILD_DIR, { recursive: true });
  sweepDeadCliEntries();
  const result = spawnSync(
    BUN_RUNTIME,
    [BUILD_SCRIPT, "--test-entry", outFile, "--source", source],
    {
      cwd: REPO_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error !== undefined) {
    throw new Error(`bundling the CLI failed to spawn: ${String(result.error)}`);
  }
  if (result.status !== 0 || !existsSync(outFile)) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`bundling the CLI failed (exit ${String(result.status)}):\n${detail}`);
  }
  return outFile;
}

export function buildGhStubEntry(outFile: string, source = GH_STUB_SOURCE): string {
  mkdirSync(BUILD_DIR, { recursive: true });
  sweepDeadCliEntries();
  const result = spawnSync(BUN_RUNTIME, ["build", source, "--target=bun", "--outfile", outFile], {
    cwd: REPO_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    throw new Error(`bundling the gh stub failed to spawn: ${String(result.error)}`);
  }
  if (result.status !== 0 || !existsSync(outFile)) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`bundling the gh stub failed (exit ${String(result.status)}):\n${detail}`);
  }
  const text = readFileSync(outFile, "utf8");
  if (!text.startsWith("#!")) {
    writeFileSync(outFile, `#!/usr/bin/env bun\n${text}`);
  }
  if (process.platform !== "win32") chmodSync(outFile, 0o755);
  return outFile;
}

/** Path for a bundle owned by one process; the pid keeps parallel workers apart. */
export const processCliEntryPath = (source = CLI_SOURCE): string =>
  join(BUILD_DIR, `${basename(source, ".ts")}-${process.pid}.js`);

/**
 * Remove one bundle and leave the build directory in place. Removing the
 * directory would race a parallel lane that sits between its own
 * `mkdirSync` and the bundler's write. Git ignores `cli/dist-test/`, and an
 * empty directory carries no cost.
 */
export function removeCliEntry(outFile: string): void {
  if (isExitFileRetained(outFile)) return;
  rmSync(outFile, { force: true });
}

/**
 * Reclaim bundles left by runs that died before their exit handler ran.
 * A bundle whose owner process is still alive belongs to a parallel lane,
 * so this sweep leaves it untouched.
 */
function sweepDeadCliEntries(): void {
  let names: ReadonlyArray<string>;
  try {
    names = readdirSync(BUILD_DIR);
  } catch {
    // The first build creates the directory; nothing can be stale yet.
    return;
  }
  for (const name of names) {
    const owner = /^[A-Za-z]+-(\d+)\.js$/.exec(name);
    if (owner === null) continue;
    const pid = Number(owner[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (pid === process.pid || processIsAlive(pid)) continue;
    rmSync(join(BUILD_DIR, name), { force: true });
  }
}

const entries = new Map<string, string>();

/**
 * The bundle of `source`, built at most once per process. The environment
 * names the unit run's CLI bundle, or the CLI source: then all run as source.
 */
export function testEntry(source: string): string {
  const known = entries.get(source);
  if (known !== undefined) return known;
  const named = process.env[CLI_ENTRY_ENV];
  if (named !== undefined && named !== "") {
    const shared = resolve(named);
    if (!existsSync(shared)) {
      throw new Error(`${CLI_ENTRY_ENV} names '${named}', which does not exist`);
    }
    if (shared === CLI_SOURCE) return source;
    if (source === CLI_SOURCE) return shared;
  }
  const owned = buildCliEntry(processCliEntryPath(source), source);
  removeAtExit(owned);
  entries.set(source, owned);
  return owned;
}

export const cliEntry = (): string => testEntry(CLI_SOURCE);

export type CliResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type CliRunOptions = { readonly cwd: string; readonly env: NodeJS.ProcessEnv };

const BYTE_EXACT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const outputText = (bytes: Uint8Array): string => BYTE_EXACT_UTF8.decode(bytes);

export function runCli(words: ReadonlyArray<string>, options: CliRunOptions): CliResult {
  const result = spawnSync(BUN_RUNTIME, [cliEntry(), ...words], {
    cwd: options.cwd,
    env: options.env,
  });
  if (result.error !== undefined) throw result.error;
  return {
    status: result.status,
    stdout: outputText(result.stdout),
    stderr: outputText(result.stderr),
  };
}
