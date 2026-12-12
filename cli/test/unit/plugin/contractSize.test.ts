import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../../src/skills/config.json" with { type: "json" };

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
const CONTRACT = join(
  REPO_ROOT,
  config.pluginDir,
  "skills",
  "plan-manager",
  "references",
  "plan-contract.md",
);
const BUDGET = 100_000;

describe("plan contract size", () => {
  it(`keeps plan-contract.md at or under ${BUDGET} characters`, () => {
    const size = [...readFileSync(CONTRACT, "utf8")].length;
    expect(
      size,
      `plan-contract.md holds ${size} characters, over the budget of ${BUDGET}: remove text before you add text (#507)`,
    ).toBeLessThanOrEqual(BUDGET);
  });
});
