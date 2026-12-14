/**
 * `bun run check:sdk`: checks the omp extension adapters of the kit plugin against the pinned omp
 * SDK in the check package `cli/sdk-check/`. The SDK stays out of the root manifest, so a checkout,
 * `docks-kit update`, and a package install never get it or its `omp` executable.
 *
 * 1. `cli/sdk-check/bun.lock` must exist: without it, `bun install --frozen-lockfile` resolves a
 *    fresh dependency set instead of the locked one.
 * 2. `bun install --frozen-lockfile --cwd cli/sdk-check` installs the locked SDK.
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
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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

/** Run the check in the checkout `checkout`; true when each result passed. */
export function sdkCheck(checkout: string): boolean {
  const checkPackage = join(checkout, "cli", "sdk-check");
  /** Run Bun in the checkout and return the exit status and the output. */
  const bun = (args: ReadonlyArray<string>): { ok: boolean; stdout: string; output: string } => {
    const { error, status, stdout, stderr } = spawnSync(process.execPath, [...args], {
      cwd: checkout,
      encoding: "utf8",
    });
    if (error !== undefined) throw error;
    return { ok: status === 0, stdout, output: `${stdout}\n${stderr}`.trim() };
  };

  const lockfile = join(checkPackage, "bun.lock");
  const locked = existsSync(lockfile);
  const lockLine = locked
    ? "cli/sdk-check/bun.lock exists, so the install is locked"
    : "cli/sdk-check/bun.lock is missing, so no install ran";
  if (!report(locked, lockLine)) return false;
  const install = bun(["install", "--frozen-lockfile", "--cwd", checkPackage]);
  if (!report(install.ok, "install of the locked cli/sdk-check packages", install.output)) {
    return false;
  }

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

  const types = bun(["check", "--no-script", "-b", "-p", checkPackage]);
  const typesOk = report(
    types.ok,
    `type check of the extensions and the witness against ${SDK} ${String(fields(sdkManifest).version)}`,
    types.output,
  );

  const schemas = bun([join(checkPackage, "tool-schemas.ts")]);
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
    const run = bun([join(checkPackage, `${name}-check.ts`)]);
    const summary = countResult(name, run.ok, run.stdout);
    return report(summary.ok, summary.line, run.output);
  };
  const approvalOk = countCheck("approval");
  const catalogOk = countCheck("catalog");

  return pinsOk && typesOk && schemasOk && approvalOk && catalogOk;
}

if (import.meta.main && !sdkCheck(resolve(import.meta.dirname, "../.."))) process.exit(1);
