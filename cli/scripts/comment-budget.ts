import { resolve } from "node:path";
import { budgetFindings } from "./commentBudget.ts";

const findings = budgetFindings(resolve(import.meta.dirname, "..", ".."));
for (const finding of findings) console.error(finding);
process.exit(findings.length === 0 ? 0 : 1);
