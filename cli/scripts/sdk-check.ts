/**
 * `bun run check:sdk`: checks the omp extension adapters of the kit plugin against the pinned omp
 * SDK in the check package `cli/sdk-check/`. The SDK stays out of the root manifest, so a checkout,
 * `docks-kit update`, and a package install never get it or its `omp` executable.
 *
 * 1. `bun install --frozen-lockfile --cwd cli/sdk-check` installs the locked SDK.
 * 2. `bun check --no-script -b -p cli/sdk-check` type-checks the three adapters and the witness,
 *    which assigns each default export to `ExtensionFactory`.
 * 3. `cli/sdk-check/tool-schemas.ts` prints the label, the description, and the wire schema of each
 *    hygiene tool, and the output must equal `cli/sdk-check/hygiene-tools.json`.
 *
 * The script prints one line for each result and exits 1 when a result fails.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import checkManifest from "../sdk-check/package.json" with { type: "json" };

const checkout = resolve(import.meta.dirname, "../..");
const checkPackage = join(checkout, "cli", "sdk-check");
const SDK = "@oh-my-pi/pi-coding-agent";
const SNAPSHOT = "cli/sdk-check/hygiene-tools.json";

/** Run Bun in the checkout and return the exit status and the output. */
function bun(args: ReadonlyArray<string>): { ok: boolean; stdout: string; output: string } {
  const { error, status, stdout, stderr } = spawnSync(process.execPath, [...args], {
    cwd: checkout,
    encoding: "utf8",
  });
  if (error !== undefined) throw error;
  return { ok: status === 0, stdout, output: `${stdout}\n${stderr}`.trim() };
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

const install = bun(["install", "--frozen-lockfile", "--cwd", checkPackage]);
if (!report(install.ok, "install of the locked cli/sdk-check packages", install.output)) {
  process.exit(1);
}

const types = bun(["check", "--no-script", "-b", "-p", checkPackage]);
const typesOk = report(
  types.ok,
  `type check of the three adapters and the witness against ${SDK} ${checkManifest.devDependencies[SDK]}`,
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

if (!typesOk || !schemasOk) process.exit(1);
