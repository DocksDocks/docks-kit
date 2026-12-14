import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACT_REFERENCES, contractFiles, contractFilesOf } from "../../lib/contractFiles";

const BUDGETS = [
  { file: "plan-contract.md", budget: 56_000 },
  { file: "contract-landing.md", budget: 37_000 },
  { file: "contract-grants.md", budget: 15_000 },
];

describe("plan contract size", () => {
  it("takes the contract files from the File column of the Contents table, whatever their names", () => {
    const contract = [
      "# Plan contract",
      "",
      "## Contents",
      "",
      "| Section | File | Subsections |",
      "|---|---|---|",
      "| [Record](#record) | `plan-contract.md` | none |",
      "| [Rounds](review-loop.md#rounds) | `review-loop.md` | Repairs |",
      "| [Passes](review-loop.md#passes) | `review-loop.md` | none |",
      "",
      "## Record",
      "",
      "| [Examples](contract-examples.md) | `contract-examples.md` | none |",
    ].join("\n");
    expect(contractFilesOf(contract)).toEqual(["plan-contract.md", "review-loop.md"]);
  });

  it("gives every file of the Contents table a budget", () => {
    expect(
      contractFiles(),
      "give each file that the Contents table of plan-contract.md names a budget in BUDGETS (#507)",
    ).toEqual(BUDGETS.map(({ file }) => file).sort());
  });

  it.each(BUDGETS)("keeps $file at or under $budget characters", ({ file, budget }) => {
    const size = [...readFileSync(join(CONTRACT_REFERENCES, file), "utf8")].length;
    expect(
      size,
      `${file} holds ${size} characters, over the budget of ${budget}: remove text before you add text (#507)`,
    ).toBeLessThanOrEqual(budget);
  });
});
