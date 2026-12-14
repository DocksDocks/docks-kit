import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import config from "../../scripts/pluginContent/config.json" with { type: "json" };

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const FILE_CELL = /^`([^`]+\.md)`$/;

export const CONTRACT_REFERENCES = join(
  REPO_ROOT,
  config.pluginDir,
  "skills",
  "plan-manager",
  "references",
);

function cellsOf(line: string): Array<string> | undefined {
  const row = line.trim();
  if (!row.startsWith("|")) return undefined;
  return row
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

export function contractFilesOf(contract: string): Array<string> {
  const contents =
    contract.split(/^## /m).find((section) => section.startsWith("Contents\n")) ?? "";
  const lines = contents.split("\n");
  const header = lines.findIndex((line) => cellsOf(line)?.[1] === "File");
  const separator = cellsOf(lines[header + 1] ?? "");
  if (header === -1 || separator?.every((cell) => /^:?-+:?$/.test(cell)) !== true)
    throw new Error("the Contents section has no table with a File column");
  const width = separator.length;
  const files: Array<string> = [];
  for (const line of lines.slice(header + 2)) {
    if (line.trim() === "") break;
    const cells = cellsOf(line);
    const file = FILE_CELL.exec(cells?.[1] ?? "")?.[1];
    if (cells?.length !== width || file === undefined)
      throw new Error(`malformed row of the Contents table: ${line}`);
    files.push(file);
  }
  return [...new Set(files)].sort();
}

export const contractFiles = (): Array<string> =>
  contractFilesOf(readFileSync(join(CONTRACT_REFERENCES, "plan-contract.md"), "utf8"));
