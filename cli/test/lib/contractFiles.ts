import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import config from "../../scripts/pluginContent/config.json" with { type: "json" };

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const FILE_CELL = /^`([^`]+\.md)`$/;
const LINKED_SECTION = /\[([^\]]+)\]/;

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

interface ContentsRow {
  readonly cells: ReadonlyArray<string>;
  readonly file: string;
}

function contentsRowsOf(contract: string): Array<ContentsRow> {
  const contents =
    contract.split(/^## /m).find((section) => section.startsWith("Contents\n")) ?? "";
  const lines = contents.split("\n");
  const header = lines.findIndex((line) => cellsOf(line)?.[1] === "File");
  const separator = cellsOf(lines[header + 1] ?? "");
  if (header === -1 || separator?.every((cell) => /^:?-+:?$/.test(cell)) !== true)
    throw new Error("the Contents section has no table with a File column");
  const width = separator.length;
  const rows: Array<ContentsRow> = [];
  for (const line of lines.slice(header + 2)) {
    if (line.trim() === "") break;
    const cells = cellsOf(line);
    const file = FILE_CELL.exec(cells?.[1] ?? "")?.[1];
    if (cells === undefined || cells.length !== width || file === undefined)
      throw new Error(`malformed row of the Contents table: ${line}`);
    rows.push({ cells, file });
  }
  return rows;
}

export function contractFilesOf(contract: string): Array<string> {
  return [...new Set(contentsRowsOf(contract).map(({ file }) => file))].sort();
}

export function contractSectionsOf(
  contract: string,
): Array<{ readonly section: string; readonly file: string }> {
  return contentsRowsOf(contract).flatMap(({ cells, file }) => {
    const sectionCell = cells[0] ?? "";
    const section = LINKED_SECTION.exec(sectionCell)?.[1] ?? sectionCell;
    const subsections = cells[2] === "none" ? [] : (cells[2] ?? "").split(", ");
    return [section, ...subsections].map((name) => ({ section: name, file }));
  });
}

const SKILL_REFERENCE = /^skill:\/\/([a-z0-9][a-z0-9-]*)((?:\/[^/#]+)*)$/;

export function skillReferencePath(reference: string): string | undefined {
  const skill = SKILL_REFERENCE.exec(reference);
  return skill === null
    ? undefined
    : join(CONTRACT_REFERENCES, "..", "..", skill[1]!, skill[2] || "SKILL.md");
}

export const contractText = (): string =>
  readFileSync(join(CONTRACT_REFERENCES, "plan-contract.md"), "utf8");

export const contractFiles = (): Array<string> => contractFilesOf(contractText());
