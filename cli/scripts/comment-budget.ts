import { resolve } from "node:path";
import { budgetFindings, lowerBudget, measure, readBudget, writeBudget } from "./commentBudget.ts";

const USAGE = "usage: bun cli/scripts/comment-budget.ts --check|--write";
const root = resolve(import.meta.dirname, "..", "..");
const mode = process.argv.slice(2);

if (mode.length !== 1 || (mode[0] !== "--check" && mode[0] !== "--write")) {
  console.error(USAGE);
  process.exit(2);
}

const measured = measure(root);
const budget = readBudget(root);

if (mode[0] === "--write") {
  const lowered = lowerBudget(measured, budget);
  writeBudget(root, lowered);
  const over = budgetFindings(measured, lowered);
  for (const finding of over) console.error(finding);
  process.exit(over.length === 0 ? 0 : 1);
}

const findings =
  budget === undefined
    ? ["no comment budget: run bun cli/scripts/comment-budget.ts --write"]
    : budgetFindings(measured, budget);
for (const finding of findings) console.error(finding);
process.exit(findings.length === 0 ? 0 : 1);
