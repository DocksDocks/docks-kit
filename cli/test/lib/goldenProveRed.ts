import { existsSync, readFileSync } from "node:fs";

interface Golden {
  readonly version: 1;
  readonly cases: Record<string, unknown>;
}

function isGolden(value: unknown): value is Golden {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "version" in value &&
    value.version === 1 &&
    "cases" in value &&
    typeof value.cases === "object" &&
    value.cases !== null &&
    !Array.isArray(value.cases)
  );
}

export function readGolden(goldenPath: string): Golden {
  if (!existsSync(goldenPath)) {
    console.error(`${goldenPath} does not exist; run with --update-goldens first`);
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(goldenPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${goldenPath}: malformed golden JSON: ${message}`, { cause: error });
  }

  if (!isGolden(parsed)) {
    throw new Error(`${goldenPath}: expected a version-1 object with object-valued cases`);
  }

  return parsed;
}

export function selectProveRedMismatch<Case>(goldenCases: Readonly<Record<string, Case>>) {
  let comparedCases = 0;
  let comparatorMismatches = 0;

  return {
    expectedFor(label: string): Case {
      const other = Object.keys(goldenCases).find((candidate) => candidate !== label);
      if (other === undefined) throw new Error("prove-red needs at least two golden cases");
      return goldenCases[other];
    },
    recordComparison(mismatched: boolean): void {
      comparedCases++;
      if (mismatched) comparatorMismatches++;
    },
    result(): {
      readonly comparedCases: number;
      readonly comparatorMismatches: number;
      readonly succeeded: boolean;
    } {
      return {
        comparedCases,
        comparatorMismatches,
        succeeded: comparedCases > 0 && comparatorMismatches > 0,
      };
    },
  };
}
