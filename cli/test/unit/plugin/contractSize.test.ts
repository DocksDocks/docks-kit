import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../../src/skills/config.json" with { type: "json" };

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
const REFERENCES = join(REPO_ROOT, config.pluginDir, "skills", "plan-manager", "references");
const BUDGETS = [
  { file: "plan-contract.md", budget: 56_000 },
  { file: "contract-landing.md", budget: 37_000 },
  { file: "contract-grants.md", budget: 15_000 },
];

describe("plan contract size", () => {
  it.each(BUDGETS)("keeps $file at or under $budget characters", ({ file, budget }) => {
    const size = [...readFileSync(join(REFERENCES, file), "utf8")].length;
    expect(
      size,
      `${file} holds ${size} characters, over the budget of ${budget}: remove text before you add text (#507)`,
    ).toBeLessThanOrEqual(budget);
  });
});
