import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix, win32 } from "node:path";

const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;
const NOT_ON_PATH = "docks-kit is not on PATH; install docks-kit and run docks-kit sync";
const UNRELEASED_VERSION = "0.0.0";
const VERSION_CHECK_TIMEOUT_MS = 10_000;
const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
const PRERELEASE_IDENTIFIER = /^(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)$/;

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

function envSearchPath(env: NodeJS.ProcessEnv, windows: boolean): string {
  if (!windows) return env["PATH"] ?? "";
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && value !== undefined && value !== "") return value;
  }
  return "";
}

function windowsPathEntries(searchPath: string): Array<string> {
  const entries: Array<string> = [];
  let index = 0;
  while (index <= searchPath.length) {
    if (searchPath[index] === '"') {
      const close = searchPath.indexOf('"', index + 1);
      if (close !== -1 && (close + 1 === searchPath.length || searchPath[close + 1] === ";")) {
        entries.push(searchPath.slice(index + 1, close));
        if (close + 1 === searchPath.length) break;
        index = close + 2;
        continue;
      }
    }
    const next = searchPath.indexOf(";", index);
    if (next === -1) {
      entries.push(searchPath.slice(index).replaceAll('"', ""));
      break;
    }
    entries.push(searchPath.slice(index, next).replaceAll('"', ""));
    index = next + 1;
  }
  return entries;
}

function pathEntries(searchPath: string, windows: boolean): ReadonlyArray<string> {
  return windows ? windowsPathEntries(searchPath) : searchPath.split(":");
}

export function resolveDocksKit(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const windows = platform === "win32";
  const paths = windows ? win32 : posix;
  const searchPath = envSearchPath(env, windows);
  for (const directory of pathEntries(searchPath, windows)) {
    if (directory === "" || !paths.isAbsolute(directory)) continue;
    const candidate = paths.join(directory, windows ? "docks-kit.exe" : "docks-kit");
    if (isRunnableFile(candidate, windows)) return candidate;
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
  const root = realPathOf(packageRoot);
  if (root === undefined || root === realPathOf(join(home, ".docks-kit", "omp-plugin"))) {
    return undefined;
  }
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const version =
      typeof manifest === "object" && manifest !== null && "version" in manifest
        ? manifest.version
        : undefined;
    return typeof version === "string" && version !== UNRELEASED_VERSION ? version : undefined;
  } catch {
    return undefined;
  }
}

function parsePrerelease(raw: string | undefined): ReadonlyArray<string> | undefined {
  if (raw === undefined) return [];
  const parts = raw.slice(1).split(".");
  return parts.every((part) => PRERELEASE_IDENTIFIER.test(part)) ? parts : undefined;
}

function comparePrerelease(
  leftParts: ReadonlyArray<string>,
  rightParts: ReadonlyArray<string>,
): number {
  const limit = Math.min(leftParts.length, rightParts.length);
  for (let index = 0; index < limit; index += 1) {
    const a = leftParts[index] ?? "";
    const b = rightParts[index] ?? "";
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const aValue = BigInt(a);
      const bValue = BigInt(b);
      if (aValue !== bValue) return aValue < bValue ? -1 : 1;
      continue;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return Math.sign(leftParts.length - rightParts.length);
}

function compareVersions(left: string, right: string): number | undefined {
  const a = RELEASE_VERSION.exec(left);
  const b = RELEASE_VERSION.exec(right);
  if (a === null || b === null) return undefined;
  const aPre = parsePrerelease(a[4]);
  const bPre = parsePrerelease(b[4]);
  if (aPre === undefined || bPre === undefined) return undefined;
  for (const index of [1, 2, 3]) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  return comparePrerelease(aPre, bPre);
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

export async function cliVersionNotice(pluginVersion: string): Promise<string | undefined> {
  let docksKit: string;
  try {
    docksKit = resolveDocksKit();
  } catch {
    return versionNotice(pluginVersion, undefined);
  }
  let result: RunResult;
  try {
    result = await run(docksKit, ["--version"], { timeoutMs: VERSION_CHECK_TIMEOUT_MS });
  } catch {
    return undefined;
  }
  if (result.code !== 0) return undefined;
  return versionNotice(pluginVersion, result.stdout.trim().split("\n")[0]?.trim() ?? "");
}

export async function runDocksKit(
  args: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string> {
  const result = await run(resolveDocksKit(), args, { signal, timeoutMs });
  const output = [result.stdout.trim(), result.stderr.trim()].filter((text) => text !== "");
  if (result.code === 0) return result.stdout;
  const status = result.code === null ? "was stopped" : `exited with code ${result.code}`;
  throw new Error(output.length > 0 ? output.join("\n") : `docks-kit ${args.join(" ")} ${status}`);
}
