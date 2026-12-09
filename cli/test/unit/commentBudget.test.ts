import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  budgetFindings,
  commentBytes,
  lowerBudget,
  measure,
  readBudget,
} from "../../scripts/commentBudget";

const REPO = resolve(import.meta.dirname, "..", "..", "..");

describe("comment budget", () => {
  it("holds every code file of the repository at or under its budget, and the budget at its floor", () => {
    const budget = readBudget(REPO);
    expect(
      budget,
      "no comment budget: run bun cli/scripts/comment-budget.ts --write",
    ).toBeDefined();
    const findings = budgetFindings(measure(REPO), budget ?? {});
    expect(findings, findings.join("\n")).toEqual([]);
  });

  it.each([
    [
      "a comment in a file without a budget",
      { "a.ts": 12 },
      {},
      /a\.ts: 12 comment bytes over a budget of 0/,
    ],
    [
      "a file over its budget",
      { "a.ts": 30 },
      { "a.ts": 20 },
      /a\.ts: 30 comment bytes over a budget of 20/,
    ],
    [
      "a file under its budget",
      { "a.ts": 10 },
      { "a.ts": 20 },
      /a\.ts: 10 comment bytes under a budget of 20/,
    ],
    [
      "a budget for a file without comments",
      {},
      { "gone.ts": 20 },
      /gone\.ts: the budget names a file with no comments/,
    ],
  ])("reports %s", (_name, measured, budget, finding) => {
    const findings = budgetFindings(measured, budget);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(finding);
  });

  it("never raises a budget when it lowers it", () => {
    expect(lowerBudget({ "a.ts": 50, "b.ts": 10, "c.ts": 5 }, { "a.ts": 40, "c.ts": 9 })).toEqual({
      "a.ts": 40,
      "b.ts": 0,
      "c.ts": 5,
    });
  });

  it.each([
    ["a line comment", "const a = 1; // one\n", 6],
    ["a doc comment", "/** One. */\nconst a = 1;\n", 11],
    [
      "a lint directive like any comment",
      "// oxlint-disable-next-line no-console\nconsole.log(1);\n",
      38,
    ],
    ["a type directive like any comment", "// @ts-expect-error: test\nconst a: number = '';\n", 25],
    ["a pure annotation like any comment", "const a = /*#__PURE__*/ f();\n", 13],
    ["comment marks inside a string", "const url = 'https://example.com/*x*/';\n", 0],
  ])("counts %s", (_name, text, bytes) => {
    expect(commentBytes(text)).toBe(bytes);
  });

  it("counts only the comment of a .tsx text with JSX", () => {
    expect(commentBytes('// one\nexport const view = <div className="a">x</div>;\n', true)).toBe(6);
  });
});
