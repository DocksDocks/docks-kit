import { REPOSITORY_NAME, spanContent, token } from "./core";

interface CodeSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function runLength(line: string, at: number): number {
  let end = at;
  while (line[end] === "`") end += 1;
  return end - at;
}

function closingRun(line: string, from: number, run: number): number {
  let index = line.indexOf("`", from);
  while (index >= 0) {
    const length = runLength(line, index);
    if (length === run) return index;
    index = line.indexOf("`", index + length);
  }
  return -1;
}

function forEachCodeSpan(
  line: string,
  visit: (start: number, end: number, run: number) => void,
): void {
  let index = 0;
  while (index < line.length) {
    if (line[index] === "\\" && (line[index + 1] === "`" || line[index + 1] === "\\")) {
      index += 2;
      continue;
    }
    if (line[index] !== "`") {
      index += 1;
      continue;
    }
    const run = runLength(line, index);
    const close = closingRun(line, index + run, run);
    if (close < 0) {
      index += run;
      continue;
    }
    visit(index, close + run, run);
    index = close + run;
  }
}

export function codeSpans(line: string): Array<CodeSpan> {
  const spans: Array<CodeSpan> = [];
  forEachCodeSpan(line, (start, end, run) =>
    spans.push({ start, end, text: line.slice(start + run, end - run) }),
  );
  return spans;
}

export function blankCodeSpans(text: string): string {
  if (!text.includes("`")) return text;

  let changed = false;
  const lines = text.split("\n").map((line) => {
    if (!line.includes("`")) return line;
    let blanked = "";
    let copied = 0;
    forEachCodeSpan(line, (start, end) => {
      blanked += line.slice(copied, start) + " ".repeat(end - start);
      copied = end;
    });
    if (copied === 0) return line;
    changed = true;
    return blanked + line.slice(copied);
  });
  return changed ? lines.join("\n") : text;
}

export type FenceRules = "strict" | "legacy" | "comment";

interface FenceRun {
  readonly char: string;
  readonly length: number;
}

interface OpenFence extends FenceRun {
  readonly line: number;
}

interface FenceScan {
  readonly open: () => OpenFence | undefined;
  readonly step: (line: string, index: number) => boolean;
}

const FENCE_OPENER = /^( {0,3})(`{3,}|~{3,})([\s\S]*)$/;
const FENCE_CLOSER = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

export function fenceOpener(line: string, rules: FenceRules): FenceRun | undefined {
  const run = FENCE_OPENER.exec(line);
  if (run === null) return undefined;
  const [, indent, marks, info] = run;
  const opens =
    rules === "legacy" ||
    (indent === "" &&
      !(marks[0] === "`" && info.includes("`")) &&
      (rules === "comment" || !LINE_TERMINATOR.test(info)));
  return opens ? { char: marks[0], length: marks.length } : undefined;
}

export function fenceScan(rules: FenceRules): FenceScan {
  let open: OpenFence | undefined;
  return {
    open: () => open,
    step: (line, index) => {
      if (open === undefined) {
        const opener = fenceOpener(line, rules);
        if (opener === undefined) return false;
        open = { ...opener, line: index + 1 };
        return true;
      }
      const closer = FENCE_CLOSER.exec(line);
      if (
        closer === null ||
        (rules === "strict" && closer[1] !== "") ||
        closer[2][0] !== open.char ||
        closer[2].length < open.length
      )
        return false;
      open = undefined;
      return true;
    },
  };
}

export function scanFences(
  lines: ReadonlyArray<string>,
  rules: FenceRules,
): { readonly fenced: Array<boolean>; readonly open: OpenFence | undefined } {
  const scan = fenceScan(rules);
  const fenced = lines.map((line, index) => {
    const inside = scan.open() !== undefined;
    return scan.step(line, index) || inside;
  });
  return { fenced, open: scan.open() };
}

const blankLine = (line: string): string => line.replace(/[^\r]/g, " ");

export function blankFencedRegions(text: string, strictInfo = false): string {
  const lines = text.split("\n");
  const { fenced } = scanFences(lines, strictInfo ? "strict" : "legacy");
  return lines.map((line, index) => (fenced[index] ? blankLine(line) : line)).join("\n");
}

export const isBlank = (line: string): boolean => /^[ \t]*$/.test(line);

export const trimBlankLines = (text: string): string =>
  text.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");

export const trimBlankLinesOnly = (text: string): string =>
  text.replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");

export function indentedCodeLine(line: string): boolean {
  let column = 0;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else return false;
    if (column >= 4) return true;
  }
  return false;
}

function splitCells(row: string, strict = false): Array<string> {
  const cells: Array<string> = [];
  let cell = "";
  let backslashes = 0;
  for (const char of row) {
    if (char === "|" && (strict || backslashes % 2 === 0)) {
      cells.push(cell);
      cell = "";
    } else cell += char;
    backslashes = char === "\\" ? backslashes + 1 : 0;
  }
  cells.push(cell);
  if (cells.length > 1 && cells[0].trim() === "") cells.shift();
  if (cells.length > 1 && (cells.at(-1) ?? "").trim() === "") cells.pop();
  return cells;
}

interface Table {
  readonly lines: Array<string>;
  readonly start: number;
  readonly end: number;
  readonly rows: Array<Array<string>>;
}

export function table(text: string, header: string, strictInfo = false): Table {
  const lines = text.split("\n");
  const scan = blankFencedRegions(text, strictInfo)
    .split("\n")
    .map((line) => (indentedCodeLine(line) ? "" : line));

  const trimmed = strictInfo
    ? (value: string): string => value.replace(/^[ \t]+|[ \t]+$/g, "")
    : (value: string): string => value.trim();
  const cells = (line: string): Array<string> => splitCells(trimmed(line), strictInfo).map(trimmed);
  const headerKey = cells(header).map(token).join("|");
  const start = scan.findIndex((line) => cells(line).map(token).join("|") === headerKey);
  if (start < 0) return { lines, start, end: start, rows: [] };
  const isSeparator = (line: string): boolean => cells(line).every((cell) => /^:?-+:?$/.test(cell));
  const first = start + 1 + (scan[start + 1] !== undefined && isSeparator(scan[start + 1]) ? 1 : 0);
  let end = first;
  while (end < scan.length && scan[end].trim().startsWith("|")) end++;
  return { lines, start, end, rows: lines.slice(first, end).map(cells) };
}

export function delimiterOffsets(row: string): Array<number> {
  const offsets: Array<number> = [];
  for (let index = row.indexOf("|"); index >= 0; index = row.indexOf("|", index + 1))
    offsets.push(index);
  return offsets;
}

export function filePaths(cell: string): Set<string> {
  const spans = codeSpans(cell);
  const paths = new Set<string>();

  const commaFrom = (from: number): number => {
    const comma = cell.indexOf(",", from);
    return comma < 0 ? cell.length : comma;
  };

  let next = 0;
  let from = 0;
  for (;;) {
    let to = commaFrom(from);
    const first = next;

    while (next < spans.length && spans[next].start < to) {
      if (spans[next].end > to) to = commaFrom(spans[next].end);
      next += 1;
    }
    const part = cell.slice(from, to);
    const start = from + part.length - part.trimStart().length;
    const end = to - (part.length - part.trimEnd().length);
    const whole = next - first === 1 && spans[first].start === start && spans[first].end === end;
    const path = whole ? spanContent(spans[first].text) : cell.slice(start, end);
    if (path && path !== "-") paths.add(path);
    if (to === cell.length) return paths;
    from = to + 1;
  }
}

const SUBSECTION_END = /^#{1,3}(?:[ \t]|$)/;

export function subsectionSpan(
  scan: ReadonlyArray<string>,
  heading: string,
): { readonly count: number; readonly first: number; readonly end: number | undefined } {
  const starts = scan.flatMap((line, index) => (line.trimEnd() === heading ? [index] : []));
  const first = (starts[0] ?? -1) + 1;
  const end = scan.findIndex((line, index) => index >= first && SUBSECTION_END.test(line));
  return { count: starts.length, first, end: end < 0 ? undefined : end };
}

const CLOSING_REFERENCE = new RegExp(
  String.raw`\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved):?[ \t]+(?:(${REPOSITORY_NAME}))?#(\d+)(?![A-Za-z0-9_])`,
  "gi",
);

export function closingReferences(text: string, nameWithOwner: string): Set<string> {
  const identities = new Set<string>();
  for (const match of text.matchAll(CLOSING_REFERENCE))
    identities.add(`${(match[1] ?? nameWithOwner).toLowerCase()}#${match[2]}`);
  return identities;
}

export function hasClosingKeyword(body: string, number: number, nameWithOwner: string): boolean {
  return closingReferences(body, nameWithOwner).has(`${nameWithOwner.toLowerCase()}#${number}`);
}
