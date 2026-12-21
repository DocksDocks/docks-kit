import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACT_REFERENCES, contractFiles, contractFilesOf } from "../../lib/contractFiles";

const BUDGETS = [
  { file: "plan-contract.md", budget: 56_000 },
  { file: "contract-landing.md", budget: 37_000 },
  { file: "contract-grants.md", budget: 15_000 },
];

const contractWith = (...rows: ReadonlyArray<string>): string =>
  [
    "# Plan contract",
    "",
    "## Contents",
    "",
    "| Section | File | Subsections |",
    "|---|---|---|",
    "| [Record](#record) | `plan-contract.md` | none |",
    ...rows,
    "",
    "## Record",
    "",
    "| [Examples](contract-examples.md) | `contract-examples.md` | none |",
  ].join("\n");

describe("plan contract size", () => {
  it.each([
    "| [Rounds](review-loop.md#rounds) | `review-loop.md` | Repairs |",
    "| **[Rounds](review-loop.md#rounds)** | `review-loop.md` | none |",
    "|  Rounds  |  `review-loop.md`  |  none  |",
    "  | [Rounds](review-loop.md#rounds) | `review-loop.md` | none",
  ])("takes the file of every data row of the Contents table: %s", (row) => {
    expect(contractFilesOf(contractWith(row, row))).toEqual(["plan-contract.md", "review-loop.md"]);
  });

  it.each([
    "| [Rounds](review-loop.md#rounds) | review-loop.md | none |",
    "| [Rounds](review-loop.md#rounds) | `review-loop.md` |",
    "| [Rounds](review-loop.md#rounds) | `review-loop.md` | a | b |",
    "[Rounds](review-loop.md#rounds) | `review-loop.md` | none",
    "The table ends without an empty line.",
  ])("refuses a malformed row of the Contents table: %s", (row) => {
    expect(() => contractFilesOf(contractWith(row))).toThrow("malformed row of the Contents table");
  });

  it.each([
    "# Plan contract\n\n## Contents\n\n- [Record](#record)\n",
    "# Plan contract\n\n## Contents\n\n| Section | File |\n| [Record](#record) | `plan-contract.md` |\n",
    "# Plan contract\n\n| Section | File |\n|---|---|\n| [Record](#record) | `plan-contract.md` |\n",
  ])("refuses a contract without a Contents table: %j", (contract) => {
    expect(() => contractFilesOf(contract)).toThrow("no table with a File column");
  });

  it("gives every file of the Contents table a budget", () => {
    expect(
      contractFiles(),
      "give each file that the Contents table of plan-contract.md names a budget in BUDGETS (#507)",
    ).toEqual(BUDGETS.map(({ file }) => file).sort());
  });

  it.each(BUDGETS)("keeps $file at or under $budget characters", ({ file, budget }) => {
    let size = 0;
    for (const _ of readFileSync(join(CONTRACT_REFERENCES, file), "utf8")) size += 1;
    expect(
      size,
      `${file} holds ${size} characters, over the budget of ${budget}: remove text before you add text (#507)`,
    ).toBeLessThanOrEqual(budget);
  });
});
