/**
 * `bun run check:sdk`: checks the omp extension adapters of the kit plugin against the pinned omp
 * SDK in the check package `cli/sdk-check/`. The SDK stays out of the root manifest, so a checkout,
 * `docks-kit update`, and a package install never get it or its `omp` executable.
 *
 * 1. `cli/sdk-check/bun.lock` must exist: without it, `bun install --frozen-lockfile` resolves a
 *    fresh dependency set instead of the locked one.
 * 2. A frozen install in a temporary project with an allow-list environment installs the
 *    locked SDK; `cli/sdk-check/node_modules` links to it.
 * 3. The check package declares `@oh-my-pi/omptype` and `@oh-my-pi/pi-ai`, which
 *    `tool-schemas.ts` imports, at the versions that the installed SDK requires.
 * 4. `bun check --no-script -p cli/sdk-check` checks extension factories, adapter event fields
 *    and the approval check against the SDK.
 * 5. `cli/sdk-check/tool-schemas.ts` prints the label, the description, and the wire schema of each
 *    hygiene tool, and the output must equal `cli/sdk-check/hygiene-tools.json`.
 * 6. `cli/sdk-check/approval-check.ts` evaluates each bash approval case of `approval-cases.ts`
 *    with the SDK and finds no difference from its expectation.
 * 7. `cli/sdk-check/catalog-check.ts` finds each model of the shipped `modelRoles` and
 *    `retry.fallbackChains`, and its effort, in the bundled catalog of the SDK.
 * 8. Bun lints the repository with type information while the SDK link exists.
 *
 * The script prints one line per result and exits 1 when a result fails, 130 or 143 on SIGINT
 * or SIGTERM.
 */
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SDK = "@oh-my-pi/pi-coding-agent";
/** The SDK packages that `tool-schemas.ts` imports directly. */
export const SDK_COMPANIONS = ["@oh-my-pi/omptype", "@oh-my-pi/pi-ai"] as const;
const SNAPSHOT = "cli/sdk-check/hygiene-tools.json";
const SDK_SCOPE = "@oh-my-pi";

// The fields of a JSON value; `Object` gives no fields for a missing section.
const fields = (value: unknown): Readonly<Record<string, unknown>> => Object(value);

export function sdkDeclarations(
  manifest: unknown,
  sections: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const manifestFields = fields(manifest);
  return sections.flatMap((section) =>
    Object.entries(fields(manifestFields[section])).flatMap(([name, range]) => {
      if (name.startsWith(`${SDK_SCOPE}/`)) return [`${section} names ${name}`];
      if (String(range).startsWith(`npm:${SDK_SCOPE}/`)) {
        return [`${section} aliases ${name} to ${String(range)}`];
      }
      return [];
    }),
  );
}

/**
 * Each companion package that the check package does not declare at the exact version that the
 * installed SDK manifest requires.
 */
export function companionPinMismatches(
  checkManifest: unknown,
  sdkManifest: unknown,
): ReadonlyArray<string> {
  const declared = fields(fields(checkManifest).devDependencies);
  const required = fields(fields(sdkManifest).dependencies);
  return SDK_COMPANIONS.filter(
    (name) => typeof required[name] !== "string" || declared[name] !== required[name],
  ).map((name) => `${name} ${String(declared[name])}, ${SDK} requires ${String(required[name])}`);
}

function report(ok: boolean, line: string, output = ""): boolean {
  if (!ok && output !== "") console.error(output);
  console.log(`[check:sdk] ${ok ? "ok" : "FAIL"} ${line}`);
  return ok;
}

/**
 * The JSON text of `text` without its layout, and the keys of its top-level object. The text keeps
 * the key order, which the tool definitions in a cached prompt prefix depend on.
 */
function canonical(text: string): { json: string; names: ReadonlyArray<string> } {
  const value: unknown = JSON.parse(text);
  const names = typeof value === "object" && value !== null ? Object.keys(value) : [];
  return { json: JSON.stringify(value), names };
}

export function countResult(
  name: "approval" | "catalog",
  exitOk: boolean,
  stdout: string,
): { ok: boolean; line: string } {
  const line = stdout.trim().split("\n").at(-1) || `${name}: the check printed no count`;
  const summary = new RegExp(`^${name}: (\\d+) cases, 0 differences$`, "u").exec(line);
  return { ok: exitOk && summary !== null && Number(summary[1]) > 0, line };
}

export interface BunCall {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface BunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly output: string;
}

export interface BunRunner {
  readonly execPath: string;
  readonly run: (call: BunCall) => Promise<BunResult>;
}

export const CHILD_TIMEOUT_MS = 300_000;

export class Stopped extends Error {
  constructor(readonly signal: "SIGINT" | "SIGTERM") {
    super(`check:sdk stopped by ${signal}`);
  }
}

export function stopOnSignal(
  stop: AbortController,
  name: Stopped["signal"],
  setExitCode: (code: number) => void,
): void {
  if (stop.signal.aborted) return;
  setExitCode(128 + constants.signals[name]);
  stop.abort(new Stopped(name));
}

export function bunRunner(timeoutMs: number, stop?: AbortSignal): BunRunner {
  return {
    execPath: process.execPath,
    run: ({ args, cwd, env }) => {
      if (stop?.aborted) return Promise.reject(stop.reason);
      const { promise, resolve: done, reject } = Promise.withResolvers<BunResult>();
      const child = spawn(process.execPath, [...args], { cwd, env, stdio: "pipe" });
      child.stdin.end();
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      let timedOut = false;
      const kill = (): boolean => child.kill("SIGKILL");
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      stop?.addEventListener("abort", kill, { once: true });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        stop?.removeEventListener("abort", kill);
        if (stop?.aborted) {
          reject(stop.reason);
          return;
        }
        const output = `${stdout}\n${stderr}`.trim();
        if (timedOut) {
          const limit = `bun ${args.join(" ")} did not end within ${timeoutMs / 1000} s`;
          done({ ok: false, stdout, output: `${limit}\n${output}`.trim() });
          return;
        }
        done({ ok: status === 0, stdout, output });
      });
      return promise;
    },
  };
}

const spawnBun = bunRunner(CHILD_TIMEOUT_MS);

export const INSTALL_LINE = "locked install in a temporary project with an allow-list environment";

export function nativeAddon(platform: string, arch: string): { leaf: string; file: string } {
  return {
    leaf: `@oh-my-pi/pi-natives-${platform}-${arch}`,
    file: `pi_natives.${platform}-${arch}.node`,
  };
}

export function allowListEnv(root: string): Readonly<Record<string, string>> {
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  return {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    PI_NATIVES_DIR: join(root, "natives"),
    BUN_INSTALL_CACHE_DIR: join(root, "cache"),
  };
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const errorCode = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

export const RUN_LOCK = join("cli", "sdk-check", "check-sdk.lock");

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function lockRefusal(runLock: string): string {
  const remove = `When no check:sdk run is active, remove ${RUN_LOCK}`;
  let text: string;
  try {
    text = readFileSync(runLock, "utf8");
  } catch (error) {
    return `could not read ${RUN_LOCK}: ${message(error)}`;
  }
  if (!/^[1-9]\d*\n$/u.test(text)) return `${RUN_LOCK} names no PID. ${remove}`;
  const pid = text.slice(0, -1);
  return Number.isSafeInteger(Number(pid)) && pidExists(Number(pid))
    ? `${RUN_LOCK} names PID ${pid}, and a process with PID ${pid} exists; it can be another program, or a process that ended and was not yet reaped. ${remove}`
    : `${RUN_LOCK} names PID ${pid}, and no process with PID ${pid} exists. ${remove}`;
}

type Cleanup = readonly [name: string, remove: () => void];

/** Run the check in the checkout `checkout`; true when each result passed. */
export async function sdkCheck(checkout: string, runner: BunRunner = spawnBun): Promise<boolean> {
  const checkPackage = join(checkout, "cli", "sdk-check");
  const lockfile = join(checkPackage, "bun.lock");
  const locked = existsSync(lockfile);
  const lockLine = locked
    ? "cli/sdk-check/bun.lock exists, so the install is locked"
    : "cli/sdk-check/bun.lock is missing, so no install ran";
  if (!report(locked, lockLine)) return false;

  const runLock = join(checkout, RUN_LOCK);
  try {
    writeFileSync(runLock, `${process.pid}\n`, { flag: "wx" });
  } catch (error) {
    return report(
      false,
      errorCode(error) === "EEXIST"
        ? lockRefusal(runLock)
        : `could not create ${RUN_LOCK}: ${message(error)}`,
    );
  }
  const cleanups: Array<Cleanup> = [[RUN_LOCK, () => rmSync(runLock, { force: true })]];
  let passed: boolean;
  try {
    passed = await installAndCheck(checkout, checkPackage, runner, cleanups);
  } catch (error) {
    passed = report(
      false,
      error instanceof Stopped ? error.message : `the temporary install failed: ${message(error)}`,
    );
  }
  let cleaned = true;
  for (const [name, remove] of cleanups.reverse()) {
    try {
      remove();
    } catch (error) {
      cleaned = report(false, `could not remove ${name}: ${message(error)}`) && cleaned;
    }
  }
  return passed && cleaned;
}

async function installAndCheck(
  checkout: string,
  checkPackage: string,
  runner: BunRunner,
  cleanups: Array<Cleanup>,
): Promise<boolean> {
  let root: string;
  try {
    root = mkdtempSync(join(tmpdir(), "docks-kit-sdk-check-"));
  } catch (error) {
    return report(false, `could not create the temporary project: ${message(error)}`);
  }
  cleanups.push([
    `the temporary project ${root}`,
    () => rmSync(root, { recursive: true, force: true }),
  ]);
  const linked = join(checkPackage, "node_modules");
  const lockfile = join(checkPackage, "bun.lock");
  const project = join(root, "project");
  const env = allowListEnv(root);
  for (const dir of ["project", "home", "tmp", "natives"]) mkdirSync(join(root, dir));
  copyFileSync(join(checkPackage, "package.json"), join(project, "package.json"));
  copyFileSync(lockfile, join(project, "bun.lock"));
  const install = await runner.run({
    args: ["install", "--frozen-lockfile", "--linker", "hoisted", "--no-env-file"],
    cwd: project,
    env,
  });
  if (!install.ok) {
    return report(false, "the locked install of cli/sdk-check failed", install.output);
  }
  const addon = nativeAddon(process.platform, process.arch);
  const leafAddon = join(project, "node_modules", addon.leaf, addon.file);
  if (!lstatSync(leafAddon, { throwIfNoEntry: false })?.isFile()) {
    return report(
      false,
      `the verified native addon ${addon.leaf}/${addon.file} is not in the install`,
    );
  }
  const besideBun = join(dirname(runner.execPath), addon.file);
  if (lstatSync(besideBun, { throwIfNoEntry: false }) !== undefined) {
    return report(false, `${besideBun} could load in place of the verified native addon`);
  }
  rmSync(linked, { recursive: true, force: true });
  if (lstatSync(linked, { throwIfNoEntry: false }) !== undefined) {
    return report(false, "cli/sdk-check/node_modules is still present");
  }
  symlinkSync(join(project, "node_modules"), linked, "junction");
  cleanups.push([join("cli", "sdk-check", "node_modules"), () => rmSync(linked, { force: true })]);
  report(true, INSTALL_LINE);
  return runChecks(checkout, checkPackage, (args) => runner.run({ args, cwd: checkout, env }));
}

async function runChecks(
  checkout: string,
  checkPackage: string,
  bun: (args: ReadonlyArray<string>) => Promise<BunResult>,
): Promise<boolean> {
  const checkManifest: unknown = JSON.parse(
    readFileSync(join(checkPackage, "package.json"), "utf8"),
  );
  const sdkManifest: unknown = JSON.parse(
    readFileSync(join(checkPackage, "node_modules", SDK, "package.json"), "utf8"),
  );
  const mismatches = companionPinMismatches(checkManifest, sdkManifest);
  const pinsOk = report(
    mismatches.length === 0,
    mismatches.length === 0
      ? `${SDK_COMPANIONS.join(" and ")} are pinned at the versions that ${SDK} requires`
      : `cli/sdk-check/package.json pins differ from the SDK: ${mismatches.join("; ")}`,
  );

  const start = (args: ReadonlyArray<string>): Promise<BunResult> => {
    try {
      return bun(args);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const settled = await Promise.allSettled([
    start(["--no-env-file", "--no-install", "check", "--no-script", "-p", checkPackage]),
    start(["--no-env-file", "--no-install", join(checkPackage, "tool-schemas.ts")]),
    start(["--no-env-file", "--no-install", join(checkPackage, "approval-check.ts")]),
    start(["--no-env-file", "--no-install", join(checkPackage, "catalog-check.ts")]),
    start([
      "--no-env-file",
      "--no-install",
      "lint",
      "--no-script",
      "--type-aware",
      "--max-warnings",
      "0",
    ]),
  ]);
  const [typesSettled, schemasSettled, approvalSettled, catalogSettled, lintSettled] = settled;
  const stopped = settled.find(
    (entry): entry is PromiseRejectedResult =>
      entry.status === "rejected" && entry.reason instanceof Stopped,
  );
  const unwrap = (entry: PromiseSettledResult<BunResult>): BunResult => {
    if (entry.status === "rejected") throw stopped?.reason ?? entry.reason;
    return entry.value;
  };
  const types = unwrap(typesSettled);
  const typesOk = report(
    types.ok,
    `type check of the extensions and the witness against ${SDK} ${String(fields(sdkManifest).version)}`,
    types.output,
  );

  const schemas = unwrap(schemasSettled);
  let schemasOk = false;
  let schemaLine = `the hygiene tool definitions differ from ${SNAPSHOT}`;
  let schemaOutput = schemas.ok ? `tool-schemas.ts printed:\n${schemas.stdout}` : schemas.output;
  try {
    const expected = canonical(readFileSync(join(checkout, SNAPSHOT), "utf8"));
    schemasOk = schemas.ok && canonical(schemas.stdout).json === expected.json;
    if (schemasOk) {
      schemaLine = `label, description, and wire schema of ${expected.names.join(", ")} match ${SNAPSHOT}`;
    }
  } catch (error) {
    // A missing or malformed snapshot or output still gets its FAIL line.
    schemaLine = `the hygiene tool definitions could not be compared with ${SNAPSHOT}`;
    schemaOutput = `${schemaOutput}\n${error instanceof Error ? error.message : String(error)}`;
  }
  report(schemasOk, schemaLine, schemaOutput);

  const reportCount = (name: "approval" | "catalog", run: BunResult): boolean => {
    const summary = countResult(name, run.ok, run.stdout);
    return report(summary.ok, summary.line, run.output);
  };
  const approvalOk = reportCount("approval", unwrap(approvalSettled));
  const catalogOk = reportCount("catalog", unwrap(catalogSettled));

  const lint = unwrap(lintSettled);
  const lintOk = report(lint.ok, "type-aware lint of the repository", lint.output);

  return pinsOk && typesOk && schemasOk && approvalOk && catalogOk && lintOk;
}

async function main(): Promise<void> {
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.on(name, () =>
      stopOnSignal(stop, name, (code) => {
        process.exitCode = code;
      }),
    );
  }
  const passed = await sdkCheck(
    resolve(import.meta.dirname, "../.."),
    bunRunner(CHILD_TIMEOUT_MS, stop.signal),
  );
  if (!passed && process.exitCode === undefined) process.exitCode = 1;
}

if (import.meta.main) await main();
