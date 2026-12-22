import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix, win32 } from "node:path";

const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;
const NOT_ON_PATH = "docks-kit is not on PATH; install docks-kit and run docks-kit sync";
const UNRELEASED_VERSION = "0.0.0";
const VERSION_CHECK_TIMEOUT_MS = 10_000;
const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

class DocksKitNotOnPath extends Error {
  constructor() {
    super(NOT_ON_PATH);
  }
}

export interface RunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function run(
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
): Promise<RunResult> {
  const { promise, resolve: resolveRun, reject: rejectRun } = Promise.withResolvers<RunResult>();
  execFile(
    command,
    [...args],
    {
      encoding: "utf8",
      env: options.env,
      maxBuffer: OUTPUT_LIMIT_BYTES,
      shell: false,
      signal: options.signal,
      timeout: options.timeoutMs,
      windowsHide: true,
    },
    (error, stdout, stderr) => {
      if (error === null) resolveRun({ code: 0, stdout, stderr });
      else if (typeof error.code === "number") resolveRun({ code: error.code, stdout, stderr });
      else if (
        error.name !== "AbortError" &&
        (error.killed === true || (error.signal ?? null) !== null)
      ) {
        resolveRun({ code: null, stdout, stderr });
      } else rejectRun(error);
    },
  );
  return promise;
}

const MAX_INSTALL_VERSION_CACHE = 64;

let cachedDocksKit: { readonly pathKey: string; readonly resolved: string } | undefined;
const installVersionCache = new Map<string, string | undefined>();

export function resolveDocksKit(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const useCache = env === process.env && platform === process.platform;
  const searchPath = env["PATH"] ?? env["Path"] ?? "";
  if (useCache && cachedDocksKit !== undefined && cachedDocksKit.pathKey === searchPath) {
    return cachedDocksKit.resolved;
  }
  const windows = platform === "win32";
  const paths = windows ? win32 : posix;
  for (const entry of searchPath.split(windows ? ";" : ":")) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (directory === "" || !paths.isAbsolute(directory)) continue;
    const candidate = paths.join(directory, windows ? "docks-kit.exe" : "docks-kit");
    if (isRunnableFile(candidate, windows)) {
      if (useCache) cachedDocksKit = { pathKey: searchPath, resolved: candidate };
      return candidate;
    }
  }
  throw new DocksKitNotOnPath();
}

function isRunnableFile(path: string, windows: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (!windows) accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export function toError(error: unknown, npmVersion?: string): Error {
  if (error instanceof DocksKitNotOnPath || errorCode(error) === "ENOENT") {
    return new Error(notOnPath(npmVersion));
  }
  return error instanceof Error ? error : new Error(String(error));
}

function cliInstallCommand(version: string): string {
  return `bun add -g docks-kit@${version}`;
}

function notOnPath(npmVersion: string | undefined): string {
  return npmVersion === undefined
    ? NOT_ON_PATH
    : `docks-kit is not on PATH; tell the user to install it with: ${cliInstallCommand(npmVersion)}`;
}

function realPathOf(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

export function npmInstallVersion(packageRoot: string, home: string): string | undefined {
  const key = `${packageRoot}\0${home}`;
  if (installVersionCache.has(key)) return installVersionCache.get(key);
  let resolved: string | undefined;
  const root = realPathOf(packageRoot);
  if (root !== undefined && root !== realPathOf(join(home, ".docks-kit", "omp-plugin"))) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const version =
        typeof manifest === "object" && manifest !== null && "version" in manifest
          ? manifest.version
          : undefined;
      resolved =
        typeof version === "string" && version !== UNRELEASED_VERSION ? version : undefined;
    } catch {
      resolved = undefined;
    }
  }
  installVersionCache.set(key, resolved);
  while (installVersionCache.size > MAX_INSTALL_VERSION_CACHE) {
    const oldest = installVersionCache.keys().next().value;
    if (oldest === undefined) break;
    installVersionCache.delete(oldest);
  }
  return resolved;
}

function compareVersions(left: string, right: string): number | undefined {
  const a = RELEASE_VERSION.exec(left);
  const b = RELEASE_VERSION.exec(right);
  if (a === null || b === null) return undefined;
  for (const index of [1, 2, 3]) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  if ((a[4] === undefined) === (b[4] === undefined)) return 0;
  return a[4] === undefined ? 1 : -1;
}

function versionNotice(pluginVersion: string, cliVersion: string | undefined): string | undefined {
  if (cliVersion === undefined) {
    return `The docks-kit-omp plugin ${pluginVersion} needs the docks-kit CLI on PATH for its plan, scratch, and tidy commands. Tell the user to install the CLI with: ${cliInstallCommand(pluginVersion)}`;
  }
  const order = compareVersions(cliVersion, pluginVersion);
  if (order === undefined || order === 0) return undefined;
  return order < 0
    ? `The docks-kit CLI on PATH is ${cliVersion}, older than the docks-kit-omp plugin ${pluginVersion}. Tell the user to update the CLI with: ${cliInstallCommand(pluginVersion)}`
    : `The docks-kit-omp plugin is ${pluginVersion}, older than the docks-kit CLI ${cliVersion} on PATH. Tell the user to update the plugin with: omp plugin upgrade docks-kit-omp`;
}

async function runResolvedDocksKit(
  args: ReadonlyArray<string>,
  options: RunOptions,
): Promise<RunResult> {
  const first = resolveDocksKit();
  try {
    return await run(first, args, options);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    cachedDocksKit = undefined;
    const second = resolveDocksKit();
    if (second === first) throw error;
    return await run(second, args, options);
  }
}

export async function cliVersionNotice(pluginVersion: string): Promise<string | undefined> {
  let result: RunResult;
  try {
    result = await runResolvedDocksKit(["--version"], { timeoutMs: VERSION_CHECK_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof DocksKitNotOnPath) return versionNotice(pluginVersion, undefined);
    throw error;
  }
  if (result.code !== 0) return undefined;
  return versionNotice(pluginVersion, result.stdout.trim().split("\n")[0]?.trim() ?? "");
}

export async function runDocksKit(
  args: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string> {
  const result = await runResolvedDocksKit(args, { signal, timeoutMs });
  const output = [result.stdout.trim(), result.stderr.trim()].filter((text) => text !== "");
  if (result.code === 0) return result.stdout;
  const status = result.code === null ? "was stopped" : `exited with code ${result.code}`;
  throw new Error(output.length > 0 ? output.join("\n") : `docks-kit ${args.join(" ")} ${status}`);
}
