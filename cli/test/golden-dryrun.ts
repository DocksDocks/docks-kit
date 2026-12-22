/**
 * Golden dry-run regression suite.
 *
 * Records normalized EngineNative `sync --dry-run` output per fixture and
 * command. `--prove-red` intentionally compares each run to a mismatched
 * golden and exits non-zero after proving the suite can fail.
 *
 *   bun cli/test/golden-dryrun.ts --update-goldens
 *   bun cli/test/golden-dryrun.ts
 *   bun cli/test/golden-dryrun.ts --prove-red
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { hostOs } from "../src/engine-native/os";
import { banner, labelSelected, parseArgs } from "./lib/goldenCli";
import {
  GOLDEN_CONCURRENCY,
  cleanup,
  runBounded,
  runEngineAsync,
  runPublicCliAsync,
} from "./lib/goldenExecution";
import { REPO_DIR, makeStubDir } from "./lib/goldenResources";
import { diffText, stableStringify } from "./lib/goldenSnapshot";
import { readGolden, selectProveRedMismatch } from "./lib/goldenProveRed";

interface DryRunCaseGolden {
  readonly fixture: string;
  readonly command: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly output: string;
}

const FIXTURES = ["home-fresh", "home-drift", "home-retired-depth"];
const COMMANDS: Array<Array<string>> = [["sync", "--dry-run"]];

/**
 * Public-CLI characterization. These rows run the real effect/cli parser and
 * pin root, help, version, and the read-only listing commands so the Effect v4
 * migration can prove it changed nothing outside the accepted help rendering.
 */
const PUBLIC_COMMANDS: Array<Array<string>> = [
  [],
  ["--help"],
  ["--version"],
  ["docs"],
  ["update", "--help"],
  // Read-only success contract: the toolchain doctor table.
  ["toolchain", "check"],
  // The flag-less public sync dry run: it plans omp writes only.
  ["sync", "--dry-run"],
  // These rows pin the kit's argument-rejection diagnostics so they cannot drift.
  ["update", "--no-no-sync"],
  ["sync", "--bogus"],
  ["docs", "constructor"],
];
interface DryRunMatrixRow {
  readonly fixture: string;
  readonly cmd: Array<string>;
  readonly public?: boolean;
}

const MATRIX: Array<DryRunMatrixRow> = [
  ...FIXTURES.flatMap((fixture) => COMMANDS.map((cmd) => ({ fixture, cmd }))),
  ...PUBLIC_COMMANDS.map((cmd) => ({ fixture: "home-fresh", cmd, public: true })),
];

const GOLDEN_PATH = join(REPO_DIR, "cli", "test", "goldens", "dryrun.json");
const options = parseArgs(process.argv);
const hostExecutableSuffixes = hostOs().executableSuffixes;
if (hostExecutableSuffixes.length !== 1 || !hostExecutableSuffixes.includes("")) {
  console.error(
    "golden-dryrun: unsupported host: snapshots are Linux-canonical and run only in the Linux snapshot lane. On Windows, run `bun run typecheck` and `bun run test:unit` instead; the CI job `portable (windows-2025) checks` proves the global install of the bundle on Windows.",
  );
  process.exit(2);
}

function labelFor(fixture: string, cmd: ReadonlyArray<string>, usePublic: boolean): string {
  const channel = usePublic ? "public" : "engine";
  return `cli=${channel} fixture=${fixture} cmd=${cmd.join(" ")}`;
}

async function runCaseAsync(
  fixture: string,
  cmd: ReadonlyArray<string>,
  usePublic = false,
): Promise<DryRunCaseGolden> {
  if (usePublic) {
    const run = await runPublicCliAsync(cmd, fixture, stubs);
    try {
      return {
        fixture,
        command: [...cmd],
        exitCode: run.exitCode,
        output: `${run.stdout}${run.stderr}`,
      };
    } finally {
      cleanup([run]);
    }
  }

  const run = await runEngineAsync(cmd, fixture, stubs);
  try {
    return { fixture, command: [...cmd], exitCode: run.exitCode, output: run.output };
  } finally {
    cleanup([run]);
  }
}

const matrixLabels = new Set<string>();
for (const { fixture, cmd, public: usePublic = false } of MATRIX) {
  const label = labelFor(fixture, cmd, usePublic);
  if (matrixLabels.has(label)) throw new Error(`duplicate dry-run matrix label ${label}`);
  matrixLabels.add(label);
}
const stubs = makeStubDir();

const selectedRows = MATRIX.flatMap((row) => {
  const usePublic = row.public ?? false;
  const label = labelFor(row.fixture, row.cmd, usePublic);
  return labelSelected(label, options.filter) ? [{ ...row, usePublic, label }] : [];
});

if (options.updateGoldens) {
  if (options.filter !== undefined && selectedRows.length === 0) {
    console.error("GOLDEN_FILTER matched no cases");
    process.exit(2);
  }
  const executed = await runBounded(
    selectedRows,
    GOLDEN_CONCURRENCY,
    ({ fixture, cmd, usePublic }) => runCaseAsync(fixture, cmd, usePublic),
  );
  const selectedCases: Record<string, DryRunCaseGolden> = {};
  for (let index = 0; index < selectedRows.length; index += 1) {
    selectedCases[selectedRows[index].label] = executed[index];
  }

  const cases =
    options.filter === undefined
      ? selectedCases
      : { ...readGolden(GOLDEN_PATH).cases, ...selectedCases };
  mkdirSync(dirname(GOLDEN_PATH), { recursive: true });
  writeFileSync(
    GOLDEN_PATH,
    stableStringify({ version: 1, cases } satisfies ReturnType<typeof readGolden>),
  );
  console.log(
    `golden-dryrun: updated ${Object.keys(selectedCases).length} case(s) at ${GOLDEN_PATH}`,
  );
  console.log(
    "run 'bun run format' before committing; the golden writer does not match bun fmt output",
  );
  process.exit(0);
}

const goldens = readGolden(GOLDEN_PATH);
let failures = 0;
let checked = 0;
const proveRed = options.proveRed ? selectProveRedMismatch(goldens.cases) : undefined;

const planned = selectedRows.map((row) => ({
  row,
  expected: proveRed?.expectedFor(row.label) ?? goldens.cases[row.label],
}));
const runnable = planned.filter(
  (entry): entry is { row: (typeof selectedRows)[number]; expected: unknown } =>
    entry.expected !== undefined,
);
const actuals = await runBounded(runnable, GOLDEN_CONCURRENCY, ({ row }) =>
  runCaseAsync(row.fixture, row.cmd, row.usePublic),
);
const actualByLabel = new Map<string, DryRunCaseGolden>();
for (let index = 0; index < runnable.length; index += 1) {
  actualByLabel.set(runnable[index].row.label, actuals[index]);
}

for (const { row, expected } of planned) {
  const { label } = row;
  if (expected === undefined) {
    failures++;
    banner(`MISSING GOLDEN ${label}`);
    console.log("  run with --update-goldens to record this case");
    continue;
  }
  const actual = actualByLabel.get(label)!;
  checked++;
  if (
    typeof expected !== "object" ||
    expected === null ||
    !("output" in expected) ||
    typeof expected.output !== "string"
  ) {
    throw new TypeError(`${GOLDEN_PATH}: expected text output for ${label}`);
  }
  const exitCode = "exitCode" in expected ? expected.exitCode : undefined;
  const problems = [
    ...(actual.exitCode === exitCode
      ? []
      : [`  exit codes differ: actual=${actual.exitCode} expected=${String(exitCode)}`]),
    ...diffText("dry-run output", actual.output, expected.output),
  ];
  proveRed?.recordComparison(problems.length > 0);
  if (problems.length > 0) {
    failures++;
    banner(`GOLDEN MISMATCH ${label}`);
    for (const p of problems) console.log(p);
  }
}

if (options.filter !== undefined && selectedRows.length === 0) {
  console.error("GOLDEN_FILTER matched no cases");
  process.exit(2);
}

if (proveRed !== undefined) {
  const result = proveRed.result();
  if (!result.succeeded) {
    console.error(
      `prove-red FAILED: golden-dryrun compared ${result.comparedCases} case(s) and detected ${result.comparatorMismatches} comparator mismatch(es)`,
    );
    process.exit(1);
  }
  console.error(
    `prove-red OK: golden-dryrun compared ${result.comparedCases} case(s) and detected ${result.comparatorMismatches} planted comparator mismatch(es); intentionally exiting 1`,
  );
  process.exit(1);
}

if (failures > 0) {
  console.error(
    `\ngolden-dryrun: ${failures} mismatch(es); when the change is intended, run bun cli/test/golden-dryrun.ts --update-goldens and review the golden diff`,
  );
  process.exit(1);
}
console.log(`golden-dryrun: OK (${checked} case(s))`);
