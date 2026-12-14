import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import config from "../../src/skills/config.json" with { type: "json" };

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

export const CONTRACT_REFERENCES = join(
  REPO_ROOT,
  config.pluginDir,
  "skills",
  "plan-manager",
  "references",
);

export function contractFilesOf(contract: string): Array<string> {
  const contents =
    contract.split(/^## /m).find((section) => section.startsWith("Contents\n")) ?? "";
  const files = contents
    .split("\n")
    .filter((line) => line.startsWith("| ["))
    .map((line) => (line.split("|")[2] ?? "").trim().replaceAll("`", ""));
  return [...new Set(files)].sort();
}

export const contractFiles = (): Array<string> =>
  contractFilesOf(readFileSync(join(CONTRACT_REFERENCES, "plan-contract.md"), "utf8"));
