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
 * 4. `bun check --no-script -b -p cli/sdk-check` type-checks the extensions and the witness,
 *    which assigns each default export to `ExtensionFactory` and binds the event fields that the
 *    adapters read, and the approval check of step 6.
 * 5. `cli/sdk-check/tool-schemas.ts` prints the label, the description, and the wire schema of each
 *    hygiene tool, and the output must equal `cli/sdk-check/hygiene-tools.json`.
 * 6. `cli/sdk-check/approval-check.ts` evaluates each bash approval case of
 *    `cli/sdk-check/approval-cases.ts` with the SDK and finds no difference from its expectation.
 * 7. `cli/sdk-check/catalog-check.ts` finds each model of the shipped `modelRoles` and
 *    `retry.fallbackChains`, and its effort, in the bundled catalog of the SDK release.
 *
 * The script prints one line for each result and exits 1 when a result fails.
 */
import { spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SDK = "@oh-my-pi/pi-coding-agent";
/** The packages of the SDK release that `tool-schemas.ts` imports directly. */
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
  readonly run: (call: BunCall) => BunResult;
}

export const CHILD_TIMEOUT_MS = 300_000;

export function bunRunner(timeoutMs: number): BunRunner {
  return {
    execPath: process.execPath,
    run: ({ args, cwd, env }) => {
      const { error, status, stdout, stderr } = spawnSync(process.execPath, [...args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      });
      const output = `${stdout}\n${stderr}`.trim();
      if (error !== undefined && "code" in error && error.code === "ETIMEDOUT") {
        const limit = `bun ${args.join(" ")} did not end within ${timeoutMs / 1000} s`;
        return { ok: false, stdout, output: `${limit}\n${output}`.trim() };
      }
      if (error !== undefined) throw error;
      return { ok: status === 0, stdout, output };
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

export const RUN_LOCK = join("cli", "sdk-check", "check-sdk.lock");

type Cleanup = readonly [name: string, remove: () => void];

/** Run the check in the checkout `checkout`; true when each result passed. */
export function sdkCheck(checkout: string, runner: BunRunner = spawnBun): boolean {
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
    const held = error instanceof Error && "code" in error && error.code === "EEXIST";
    return report(
      false,
      held
        ? `another check:sdk run holds ${RUN_LOCK}; remove it when no run is active`
        : `could not create ${RUN_LOCK}: ${message(error)}`,
    );
  }
  const cleanups: Array<Cleanup> = [[RUN_LOCK, () => rmSync(runLock, { force: true })]];
  let passed: boolean;
  try {
    passed = installAndCheck(checkout, checkPackage, runner, cleanups);
  } catch (error) {
    passed = report(false, `the temporary install failed: ${message(error)}`);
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

function installAndCheck(
  checkout: string,
  checkPackage: string,
  runner: BunRunner,
  cleanups: Array<Cleanup>,
): boolean {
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
  const install = runner.run({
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

function runChecks(
  checkout: string,
  checkPackage: string,
  bun: (args: ReadonlyArray<string>) => BunResult,
): boolean {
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

  const types = bun([
    "--no-env-file",
    "--no-install",
    "check",
    "--no-script",
    "-b",
    "-p",
    checkPackage,
  ]);
  const typesOk = report(
    types.ok,
    `type check of the extensions and the witness against ${SDK} ${String(fields(sdkManifest).version)}`,
    types.output,
  );

  const schemas = bun(["--no-env-file", "--no-install", join(checkPackage, "tool-schemas.ts")]);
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

  const countCheck = (name: "approval" | "catalog"): boolean => {
    const run = bun(["--no-env-file", "--no-install", join(checkPackage, `${name}-check.ts`)]);
    const summary = countResult(name, run.ok, run.stdout);
    return report(summary.ok, summary.line, run.output);
  };
  const approvalOk = countCheck("approval");
  const catalogOk = countCheck("catalog");

  return pinsOk && typesOk && schemasOk && approvalOk && catalogOk;
}

if (import.meta.main && !sdkCheck(resolve(import.meta.dirname, "../.."))) process.exit(1);
