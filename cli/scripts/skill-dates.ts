import { resolve } from "node:path";
import { skillDateFindings, stampSkillDates } from "./skillDates.ts";

const USAGE = "usage: bun cli/scripts/skill-dates.ts [--write]";
const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--write")) {
  console.error(USAGE);
  process.exit(2);
}
const root = resolve(import.meta.dirname, "..", "..");

if (args.includes("--write")) {
  const { dated, failures } = stampSkillDates(root);
  for (const name of dated) console.log(`dated ${name}`);
  for (const failure of failures) console.error(failure);
  process.exit(failures.length === 0 ? 0 : 1);
}
const findings = skillDateFindings(root);
for (const finding of findings) console.error(finding);
process.exit(findings.length === 0 ? 0 : 1);
