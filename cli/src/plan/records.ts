import { createHash } from "node:crypto";

import { fail, type NamedLabel, type StatusSource } from "./types";

export const PLAN_STATUSES: ReadonlySet<string> = new Set([
  "drafting",
  "planned",
  "ongoing",
  "blocked",
]);
export const STEP_STATUSES: ReadonlySet<string> = new Set([
  "planned",
  "in-flight",
  "done",
  "blocked",
  "skipped",
]);
const STEP_EFFECTS: ReadonlySet<string> = new Set([
  "local",
  "probe",
  "production_access",
  "publish",
  "push",
  "release",
  "deploy",
]);
export const STEPS_HEADER = "| # | Id | Task | Files | Depends | Effect | Status | Done when |";
export const STEPS_SEPARATOR = "|---:|---|---|---|---|---|---|---|";
export const ACCEPTANCE_HEADER = "| ID | Command | Expected |";
export const ACCEPTANCE_SEPARATOR = "|---|---|---|";
export const PLAN_LABELS: ReadonlyArray<string> = [
  "plan",
  ...[...PLAN_STATUSES].map((status) => `plan:${status}`),
];

const MACHINE_PATH_BODY =
  String.raw`(?:\/(?:home|Users|root|mnt|media|Volumes|run\/(?:user|media))\/[^\s/` +
  "`" +
  String.raw`'")]|\/(?:private\/)?(?:tmp|var\/tmp)\/[^\s/` +
  "`" +
  String.raw`'")]|\/(?:private\/)?var\/folders\/|[A-Za-z]:[\\/]|\\\\[\w.$-]+\\[\w.$-])[^\s` +
  "`" +
  String.raw`'"()[\]{}|,;]*`;
const MACHINE_PATH_BOUNDARY = String.raw`^|[\s("'` + "`" + String.raw`[{=:;,>|]`;
const MACHINE_PATH = new RegExp(
  String.raw`(?<=${MACHINE_PATH_BOUNDARY}|file:\/\/)${MACHINE_PATH_BODY}`,
  "gm",
);
const EMPHASIZED_MACHINE_PATH = new RegExp(
  String.raw`(?<=(?:^|[\s("'[{=:;,>|])(\*{1,3}))${MACHINE_PATH_BODY}(?=\1(?!\*))`,
  "gm",
);

export interface CodeSpan {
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

function blankCodeSpans(text: string): string {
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
const SECTIONS = [
  "Goal",
  "Research",
  "Steps",
  "Acceptance",
  "Do not touch",
  "Open questions",
  "Verification Results",
];
export const MARKER = "<!-- plan-contract: v5 -->";
export const LEGACY_MARKER = "<!-- plan-contract: v4 -->";

const BODY_BYTE_BUDGET = 50_000;
const STEP_BUDGET = 20;
const COMMENT_BUDGET = 60;
const RETIRED_SECTIONS: ReadonlySet<string> = new Set(["review"]);

export const RESEARCH_PLACEHOLDER = "_Not researched yet._";

const PLANNED_WORK_SECTIONS = ["Goal", "Research", "Steps", "Acceptance", "Do not touch"];
export const YOLO_DELEGATION_LINE =
  "Yolo: the user delegated every decision except the merge to the agent.";
export const ULTRA_YOLO_DELEGATION_LINE =
  "Ultra-yolo: the user delegated every decision to the agent, the merge included.";
const FIXED_DELEGATION_LINES: ReadonlySet<string> = new Set([
  YOLO_DELEGATION_LINE,
  ULTRA_YOLO_DELEGATION_LINE,
]);
export const DELEGATED_LINE =
  /^Delegated: the user delegated the design and tradeoff decisions to the agent\. User: (.*)$/;
const isDelegationLine = (text: string): boolean =>
  FIXED_DELEGATION_LINES.has(text) || DELEGATED_LINE.test(text);
const CONTRACT_MARKER = /^\s*<!-- plan-contract: v([345]) -->/i;

export const STUCK_ADVICE =
  "GitHub left this issue closed with reason REOPENED and refuses every state change; ask GitHub Support to repair it, and record step results in an issue comment until then";

const CHILD_ROW = /^child #([1-9]\d*) finished$/;

export interface Step {
  display: string;
  id: string;
  task: string;
  files: string;
  depends: string;
  effect: string;
  status: string;
  doneWhen: string;
}

export interface ParsedPlan {
  readonly sections: Map<string, string>;
  readonly malformedSteps: ReadonlyArray<{ readonly line: number; readonly cells: number }>;
  readonly steps: Array<Step>;

  readonly stepsFrame: string | undefined;
  readonly acceptance: Array<Array<string>>;
}

export interface NormalizeOptions {
  readonly mode?: string | undefined;
  readonly marker?: string;
}

export type FenceRules = "strict" | "legacy" | "comment";

interface FenceRun {
  readonly char: string;
  readonly length: number;
}

interface OpenFence extends FenceRun {
  readonly line: number;
}

export interface FenceScan {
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

export const spanContent = (content: string): string =>
  content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content)
    ? content.slice(1, -1)
    : content;

function unquoteCode(value: string): string {
  return /^`[^`]+`$/.test(value) ? spanContent(value.slice(1, -1)) : value;
}

export const token = (value: string): string => unquoteCode(value.trim()).trim().toLowerCase();
export const stepId = (value: string): string => token(value).replaceAll("-", "_");
export const terminal = (status: string | undefined): boolean =>
  status === "done" || status === "skipped";
const trimBlankLines = (text: string): string =>
  text.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");

const trimBlankLinesOnly = (text: string): string =>
  text.replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");

function labelNames(labels: ReadonlyArray<NamedLabel> | undefined): Array<string> {
  return (labels ?? []).map((label) => token(label.name));
}

export const contractVersion = (body: string): number =>
  Number(CONTRACT_MARKER.exec(body)?.[1] ?? 0);

function sectionHeadings(body: string, strictInfo: boolean): Array<RegExpExecArray> {
  const headingLine = strictInfo
    ? /(?<=^|\n)##[ \t]+([^\n]+)(?=\n|$)/g
    : /^ {0,3}##[ \t]+([^\n]+)$/gm;
  return [...blankFencedRegions(body, strictInfo).matchAll(headingLine)];
}

function sectionMap(body: string, strictInfo = false): Map<string, string> {
  const headings = sectionHeadings(body, strictInfo);
  const sections = new Map<string, string>();
  headings.forEach((heading, index) => {
    const title = heading[1].trim();
    const name = SECTIONS.find((known) => known.toLowerCase() === title.toLowerCase());
    if (!name && !RETIRED_SECTIONS.has(title.toLowerCase()))
      fail(
        `unknown section heading: ${title}; use only ${SECTIONS.join(", ")} or write it below an existing section as ### or plain text`,
      );
    const key = name ?? title;
    if (sections.has(key)) fail(`duplicate section heading: ${key}`);
    const start = (heading.index ?? 0) + heading[0].length;
    const text = body.slice(start, headings[index + 1]?.index ?? body.length);
    sections.set(key, strictInfo ? trimBlankLinesOnly(text) : trimBlankLines(text));
  });
  return sections;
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

function table(text: string, header: string, strictInfo = false): Table {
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

export const render = (sections: ReadonlyMap<string, string>, marker = MARKER): string =>
  `${marker}\n\n${SECTIONS.map((name) => `## ${name}\n\n${sections.get(name) ?? ""}`.trimEnd()).join("\n\n")}\n`;

export function replaceTable(
  sections: Map<string, string>,
  name: string,
  header: string,
  separator: string,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): void {
  const parsed = table(sections.get(name) ?? "", header);
  if (parsed.start < 0) return;
  parsed.lines.splice(
    parsed.start,
    parsed.end - parsed.start,
    header,
    separator,
    ...rows.map((cells) => `| ${cells.join(" | ")} |`),
  );
  sections.set(name, parsed.lines.join("\n"));
}

export const stepCells = (step: Step): Array<string> => [
  step.display,
  step.id,
  step.task,
  step.files,
  step.depends,
  step.effect,
  step.status,
  step.doneWhen,
];

interface StepRef {
  readonly display: string;
  readonly id: string;
}

export const dependencyStep = <S extends StepRef>(
  steps: ReadonlyArray<S>,
  entry: string,
): S | undefined =>
  steps.find((step) => step.display === entry) ?? steps.find((step) => step.id === stepId(entry));

function filePaths(cell: string): Set<string> {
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

export const isBlank = (line: string): boolean => /^[ \t]*$/.test(line);

interface AdviceStep {
  lastRow: number;
  readonly needs: Array<AdviceStep>;
  readonly users: Array<AdviceStep>;
  visit: number;
}

function adviceSteps(rows: ReadonlyArray<ReadonlyArray<string>>): Array<AdviceStep> {
  const displays = new Map<string, AdviceStep>();
  const firstById = new Map<string, AdviceStep>();
  const steps = rows.map(([display, id], row) => {
    let step = displays.get(display);
    if (step === undefined) {
      step = { lastRow: row, needs: [], users: [], visit: 0 };
      displays.set(display, step);
    } else {
      step.lastRow = row;
    }
    if (!firstById.has(id)) firstById.set(id, step);
    return step;
  });

  for (const step of displays.values()) {
    const depends = rows[step.lastRow][4];
    if (depends === "-") continue;
    for (const part of depends.split(",")) {
      const entry = part.trim();
      const target = displays.get(entry) ?? firstById.get(stepId(entry));
      if (target === undefined) continue;
      step.needs.push(target);
      target.users.push(step);
    }
  }
  return steps;
}

function markReachableByEdge(
  source: AdviceStep,
  direction: "needs" | "users",
  visit: number,
  pending: Array<AdviceStep>,
): void {
  let step: AdviceStep | undefined = source;
  while (step !== undefined) {
    for (const next of step[direction]) {
      if (next.visit === visit) continue;
      next.visit = visit;
      pending.push(next);
    }
    step = pending.pop();
  }
}

function linkedThrough(
  steps: ReadonlyArray<AdviceStep>,
  first: number,
  direction: "needs" | "users",
): number {
  let last = first;
  while (last + 1 < steps.length && steps[last][direction].includes(steps[last + 1])) last += 1;
  return last;
}

function adviseSharedFiles(
  rows: ReadonlyArray<ReadonlyArray<string>>,
  advice: Array<string>,
): void {
  const lastUse = new Map<string, number>();
  const paths = rows.map((row, index) => {
    const files = filePaths(row[3]);
    for (const file of files) lastUse.set(file, index);
    return files;
  });
  const pending: Array<AdviceStep> = [];
  let steps: Array<AdviceStep> | undefined;
  let needsThrough = 0;
  let usersThrough = 0;
  for (let index = 0; index < rows.length; index += 1) {
    let last = index;
    for (const file of paths[index]) last = Math.max(last, lastUse.get(file) ?? index);
    if (last === index) continue;
    steps ??= adviceSteps(rows);
    if (needsThrough <= index) needsThrough = linkedThrough(steps, index, "needs");
    if (needsThrough >= last) continue;
    if (usersThrough <= index) usersThrough = linkedThrough(steps, index, "users");
    if (usersThrough >= last) continue;
    const visit = index * 2 + 1;
    markReachableByEdge(steps[index], "needs", visit, pending);
    markReachableByEdge(steps[index], "users", visit + 1, pending);
    for (let other = index + 1; other <= last; other += 1) {
      if (steps[other].visit >= visit) continue;
      let shared = "";
      for (const file of paths[index]) {
        if (paths[other].has(file)) shared += shared === "" ? file : `, ${file}`;
      }
      if (shared !== "")
        advice.push(
          `steps ${rows[index][1]} and ${rows[other][1]} share ${shared} with no Depends link`,
        );
    }
  }
}

export function normalizePlan(
  text: string,
  { mode: explicitMode, marker = MARKER }: NormalizeOptions = {},
): { body: string; advice: Array<string> } {
  const advice: Array<string> = [];
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      (line.includes("\u2014")
        ? line.replaceAll("\u2014", " - ").replace(/ {2,}/g, " ")
        : line
      ).trimEnd(),
    )
    .join("\n");
  const sections = sectionMap(cleaned);
  const goal = sections.get("Goal") ?? "";
  const goalLines = goal.split("\n");
  const modeLines = blankFencedRegions(goal)
    .split("\n")
    .map((line, index) => (/^ {0,3}Mode:/i.test(line) ? index : -1))
    .filter((index) => index >= 0);
  const mode = modeLines.length
    ? /^ {0,3}Mode:\s*(.*?)\s*$/i.exec(goalLines[modeLines[modeLines.length - 1]])
    : undefined;
  const value = (explicitMode ?? mode?.[1] ?? "").toLowerCase();
  const valid = ["plan-only", "plan-and-implement"].includes(value);
  if (!valid) advice.push("Mode defaulted to plan-only; implementation needs an explicit mode.");
  const goalWithoutMode = goalLines.filter((_, index) => !modeLines.includes(index)).join("\n");
  sections.set(
    "Goal",
    trimBlankLines(`${trimBlankLines(goalWithoutMode)}\n\nMode: ${valid ? value : "plan-only"}`),
  );
  const rows = table(sections.get("Steps") ?? "", STEPS_HEADER).rows;
  for (const row of rows) {
    if (row.length !== 8) continue;
    row[1] = stepId(row[1]);
    row[5] = token(row[5]);
    row[6] = token(row[6]);
    if (!STEP_EFFECTS.has(row[5])) advice.push(`unknown Effect: ${row[5]}`);
    if (!STEP_STATUSES.has(row[6])) advice.push(`unknown Status: ${row[6]}`);

    if (row[5] !== "local" && !terminal(row[6]))
      advice.push(`step ${row[1]} Effect ${row[5]} needs an in-session ask before it runs.`);
  }
  const numbers = new Map(rows.filter((row) => row.length === 8).map((row) => [row[1], row[0]]));
  const displays = new Set(numbers.values());
  const dependency = (part: string): string => {
    const trimmed = part.trim();
    if (displays.has(trimmed)) return trimmed;

    const display = numbers.get(stepId(trimmed));
    return display === undefined || display.includes(",") ? trimmed : display;
  };
  for (const row of rows)
    if (row.length === 8)
      row[4] = row[4] === "-" ? "-" : row[4].split(",").map(dependency).join(", ");
  adviseSharedFiles(
    rows.filter((row) => row.length === 8),
    advice,
  );
  replaceTable(sections, "Steps", STEPS_HEADER, STEPS_SEPARATOR, rows);
  replaceTable(
    sections,
    "Acceptance",
    ACCEPTANCE_HEADER,
    ACCEPTANCE_SEPARATOR,
    table(sections.get("Acceptance") ?? "", ACCEPTANCE_HEADER).rows,
  );
  const withoutCodeSpans = blankCodeSpans(cleaned);
  const machinePaths = new Set(
    [...cleaned.matchAll(MACHINE_PATH), ...withoutCodeSpans.matchAll(EMPHASIZED_MACHINE_PATH)]
      .sort((a, b) => a.index - b.index)

      .map(({ 0: match, index }) => {
        const path = match.replace(/[.:]+$/, "");
        const inSpan = withoutCodeSpans[index] !== cleaned[index];
        return inSpan ? path : path.replace(/\*+$/, "").replace(/[.:]+$/, "");
      }),
  );
  for (const machinePath of machinePaths)
    advice.push(`body contains an absolute machine path: ${machinePath}`);
  return { body: render(sections, marker), advice };
}

const BODY_CHARACTER_LIMIT = 65_536;

function codePointCount(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

export function writablePlan(
  text: string,
  options: NormalizeOptions = {},
): { body: string; advice: Array<string> } {
  const result = normalizePlan(text, options);
  if (result.body.length > BODY_CHARACTER_LIMIT) {
    const count = codePointCount(result.body);
    if (count > BODY_CHARACTER_LIMIT)
      fail(
        `the plan body holds ${count} characters; GitHub takes at most ${BODY_CHARACTER_LIMIT} in an issue body`,
      );
  }
  return result;
}

export function parsePlan(text: string): ParsedPlan {
  return parsedSections(normalizePlan(text).body);
}

export function parseRawPlan(text: string): ParsedPlan {
  return parsedSections(text.replaceAll("\r\n", "\n"), true);
}

export function rawPreamble(text: string): string {
  const body = text.replaceAll("\r\n", "\n");
  return body.slice(0, sectionHeadings(body, true)[0]?.index ?? body.length);
}

function parsedSections(body: string, strictInfo = false): ParsedPlan {
  const sections = sectionMap(body, strictInfo);
  const stepsTable = table(sections.get("Steps") ?? "", STEPS_HEADER, strictInfo);
  const steps = stepsTable.rows;
  const first = stepsTable.end - steps.length;
  return {
    sections,
    stepsFrame:
      stepsTable.start < 0
        ? undefined
        : [...stepsTable.lines.slice(0, first), ...stepsTable.lines.slice(stepsTable.end)].join(
            "\n",
          ),
    malformedSteps: steps
      .map((row, index) => ({ line: index + 1, cells: row.length }))
      .filter((row) => row.cells !== 8),
    steps: steps
      .filter((row) => row.length === 8)
      .map(([display, id, task, files, depends, effect, status, doneWhen]) => ({
        display,
        id,
        task,
        files,
        depends,
        effect,
        status,
        doneWhen,
      })),
    acceptance: table(sections.get("Acceptance") ?? "", ACCEPTANCE_HEADER, strictInfo).rows,
  };
}

export function researchFilled(plan: ParsedPlan): boolean {
  const research = (plan.sections.get("Research") ?? "").trim();
  return research !== "" && research !== RESEARCH_PLACEHOLDER;
}

export function adviceLines(
  text: string,
  status: string,
  extra: ReadonlyArray<string> = [],
  options: NormalizeOptions = {},
): Array<string> {
  const result = normalizePlan(text, options);
  if (status !== "drafting" && !researchFilled(parsePlan(text)))
    result.advice.push("Research is not filled after drafting.");
  return [...result.advice, ...extra];
}

function indentedCodeLine(line: string): boolean {
  let column = 0;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else return false;
    if (column >= 4) return true;
  }
  return false;
}

const liveGoalLines = (goal: string): Array<{ readonly index: number; readonly text: string }> =>
  blankFencedRegions(goal)
    .split("\n")
    .flatMap((line, index) => (indentedCodeLine(line) ? [] : [{ index, text: line.trim() }]));

export const liveDelegationLines = (goal: string): Array<string> =>
  liveGoalLines(goal).flatMap(({ text }) => (isDelegationLine(text) ? [text] : []));

function goalWork(goal: string, drop: (text: string) => boolean, keepMode: boolean): string {
  const lines = (keepMode ? goal : goal.replace(/(?:^|\n)Mode: [^\n]*$/, "")).split("\n");
  const live = new Set(
    liveGoalLines(lines.join("\n")).flatMap(({ index, text }) => (drop(text) ? [index] : [])),
  );
  const kept: Array<string> = [];
  let removedAtStart = false;
  lines.forEach((line, index) => {
    if (live.has(index)) {
      if (kept.length === 0) removedAtStart = true;
      else if (kept[kept.length - 1].trim() === "" && (lines[index + 1] ?? "").trim() === "")
        kept.pop();
    } else if (!(removedAtStart && kept.length === 0 && line.trim() === "")) kept.push(line);
  });
  return kept.join("\n").trimEnd();
}

export function plannedWorkChanges(before: ParsedPlan, after: ParsedPlan): Array<string> {
  const lines = liveDelegationLines(after.sections.get("Goal") ?? "");
  const fixed = lines.length === 1 && FIXED_DELEGATION_LINES.has(lines[0]) ? lines[0] : undefined;
  return PLANNED_WORK_SECTIONS.filter((name) => {
    const was = before.sections.get(name) ?? "";
    const now = after.sections.get(name) ?? "";
    return name === "Goal" && fixed !== undefined
      ? goalWork(was, (text) => text === fixed, false) !==
          goalWork(now, (text) => text === fixed, false)
      : was !== now;
  });
}

function delimiterOffsets(row: string): Array<number> {
  const offsets: Array<number> = [];
  for (let index = row.indexOf("|"); index >= 0; index = row.indexOf("|", index + 1))
    offsets.push(index);
  return offsets;
}

export function stepsWithoutStatus(plan: ParsedPlan): string {
  const parsed = table(plan.sections.get("Steps") ?? "", STEPS_HEADER, true);
  if (parsed.start < 0) return plan.sections.get("Steps") ?? "";
  const first = parsed.end - parsed.rows.length;
  return parsed.lines
    .map((line, index) => {
      if (index < first || index >= parsed.end || parsed.rows[index - first].length !== 8)
        return line;

      const offsets = delimiterOffsets(line);
      return `${line.slice(0, offsets[6] + 1)}${line.slice(offsets[7])}`;
    })
    .join("\n");
}

type StepRule = (was: Step, now: Step) => boolean;

const addsFilesOnly: StepRule = (was, now) => {
  const paths = filePaths(now.files);
  return (
    now.task === was.task &&
    now.doneWhen === was.doneWhen &&
    now.depends === was.depends &&
    now.effect === was.effect &&
    [...filePaths(was.files)].every((path) => paths.has(path))
  );
};

const keepsEffectScope: StepRule = (was, now) =>
  (was.effect === "local" && now.effect === "local") || addsFilesOnly(was, now);

function stepsEditKeeps(before: ParsedPlan, after: ParsedPlan, rule: StepRule): boolean {
  if (before.malformedSteps.length > 0 || after.malformedSteps.length > 0) return false;
  if (before.stepsFrame === undefined || before.stepsFrame !== after.stepsFrame) return false;
  if (after.steps.length < before.steps.length) return false;
  const kept = before.steps.every((was, index) => {
    const now = after.steps[index];
    return now.id === was.id && now.display === was.display && rule(was, now);
  });
  if (!kept) return false;
  const ids = new Set(before.steps.map((step) => stepId(step.id)));
  for (const row of after.steps.slice(before.steps.length)) {
    if (row.effect !== "local" || ids.has(stepId(row.id))) return false;
    ids.add(stepId(row.id));
  }
  return true;
}

const noRoundStepsEdit = (before: ParsedPlan, after: ParsedPlan): boolean =>
  stepsEditKeeps(before, after, addsFilesOnly);

export function reviewedWorkChanges(
  before: ParsedPlan,
  after: ParsedPlan,
  goalExempt: boolean,
): Array<string> {
  return plannedWorkChanges(before, after).filter((name) => {
    if (name === "Steps")
      return (
        stepsWithoutStatus(before) !== stepsWithoutStatus(after) && !noRoundStepsEdit(before, after)
      );
    return !(goalExempt && name === "Goal");
  });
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

const FINDING_LISTS: ReadonlyArray<string> = ["### Finding inventory", "### Dispositions"];

type FindingList =
  | { readonly kind: "absent" }
  | { readonly kind: "unique"; readonly text: string }
  | { readonly kind: "duplicate" };

function findingList(plan: ParsedPlan, heading: string): FindingList {
  const research = plan.sections.get("Research") ?? "";
  const { count, first, end } = subsectionSpan(
    blankFencedRegions(research, true).split("\n"),
    heading,
  );
  if (count === 0) return { kind: "absent" };
  if (count > 1) return { kind: "duplicate" };
  const lines = research.split("\n").slice(first, end);
  return { kind: "unique", text: lines.filter((line) => !isBlank(line)).join("\n") };
}

function sameFindingList(was: FindingList, now: FindingList): boolean {
  if (was.kind === "unique" && now.kind === "unique") return was.text === now.text;
  return was.kind === "absent" && now.kind === "absent";
}

export function holdsFindingList(plan: ParsedPlan): boolean {
  return FINDING_LISTS.some((heading) => findingList(plan, heading).kind !== "absent");
}

export function keepsFindingLists(before: ParsedPlan, after: ParsedPlan): boolean {
  return FINDING_LISTS.every((heading) =>
    sameFindingList(findingList(before, heading), findingList(after, heading)),
  );
}

export interface FindingListChange {
  readonly researchChanged: boolean;

  readonly listsKept: boolean;
}

export type ReplayReading =
  | { readonly kind: "read"; readonly before: ParsedPlan; readonly after: ParsedPlan }
  | { readonly kind: "publishedRefused"; readonly before: ParsedPlan; readonly after: ParsedPlan }
  | { readonly kind: "preEditRefused" };

export function findingListChange(reading: ReplayReading): FindingListChange {
  let change: FindingListChange;
  switch (reading.kind) {
    case "read":
      change = {
        researchChanged: reviewedWorkChanges(reading.before, reading.after, false).includes(
          "Research",
        ),
        listsKept: keepsFindingLists(reading.before, reading.after),
      };
      break;
    case "publishedRefused":
      change = {
        researchChanged: false,
        listsKept: keepsFindingLists(reading.before, reading.after),
      };
      break;
    case "preEditRefused":
      change = { researchChanged: true, listsKept: false };
      break;
  }
  return change;
}

const PARENT_REVIEWED_SECTIONS: ReadonlyArray<string> = ["Goal", "Acceptance", "Do not touch"];
const SCOPE_SECTIONS: ReadonlyArray<string> = ["Goal", "Do not touch"];
const PASSED_ADVICE = "plan review passed before this edit";

const roundAdvice = (sections: ReadonlyArray<string>): string =>
  `${PASSED_ADVICE}; changed sections: ${sections.join(", ")}; review all such edits in one plan-review round before code that depends on them or the next code-review round`;

export interface PostPassOptions {
  readonly parent: boolean;

  readonly narrow: boolean;

  readonly lists: FindingListChange;
}

function scopeAdvice(
  changed: ReadonlyArray<string>,
  before: ParsedPlan,
  after: ParsedPlan,
  listsKept: boolean,
): ReadonlyArray<string> {
  const round = changed.filter(
    (name) =>
      SCOPE_SECTIONS.includes(name) ||
      (name === "Steps" && !stepsEditKeeps(before, after, keepsEffectScope)) ||
      (name === "Research" && !listsKept),
  );
  const kept = changed.filter((name) => !round.includes(name));
  return [
    ...(round.length > 0 ? [roundAdvice(round)] : []),
    ...(kept.length > 0
      ? [
          `${PASSED_ADVICE}; changed sections: ${kept.join(", ")}; these edits keep the goal and the scope, so they need no plan-review round; the next code-review round checks the plan diff`,
        ]
      : []),
  ];
}

export function postPassAdvice(
  changedWork: ReadonlyArray<string>,
  before: ParsedPlan,
  after: ParsedPlan,
  { parent, narrow, lists }: PostPassOptions,
): ReadonlyArray<string> {
  const changed =
    lists.researchChanged && !lists.listsKept && !changedWork.includes("Research")
      ? PLANNED_WORK_SECTIONS.filter((name) => name === "Research" || changedWork.includes(name))
      : changedWork;
  if (changed.length === 0) return [];
  const { listsKept } = lists;
  if (!parent && !narrow) return scopeAdvice(changed, before, after, listsKept);
  const stepsExempt = changed.includes("Steps") && noRoundStepsEdit(before, after);

  const reviewed = changed.filter(
    (name) =>
      !(name === "Steps" && stepsExempt) &&
      (!parent ||
        name === "Steps" ||
        PARENT_REVIEWED_SECTIONS.includes(name) ||
        (name === "Research" && !listsKept)),
  );
  if (parent)
    return reviewed.length > 0
      ? [roundAdvice(reviewed)]
      : [
          `${PASSED_ADVICE}; the parent keeps its Goal, Acceptance, and Do not touch, so it needs no plan-review round`,
        ];
  const advice: Array<string> = [];
  if (reviewed.some((name) => name !== "Research" || !listsKept))
    advice.push(roundAdvice(reviewed));
  else if (reviewed.includes("Research"))
    advice.push(
      `${PASSED_ADVICE}; changed sections: Research; review the Research edits that a later step relies on in one plan-review round before the landing pull request`,
    );
  if (stepsExempt)
    advice.push(
      stepsScopeKept(before, after)
        ? `${PASSED_ADVICE}; the Steps edit keeps the existing Steps scope, so it needs no plan-review round; the next code-review round checks the plan diff`
        : `${PASSED_ADVICE}; the Steps edit only adds Files paths or appended local steps, so it needs no plan-review round; the next code-review round checks the plan diff`,
    );
  return advice;
}

function stepsScopeKept(before: ParsedPlan, after: ParsedPlan): boolean {
  return (
    before.steps.length === after.steps.length &&
    before.steps.every((was, index) => {
      const paths = filePaths(after.steps[index].files);
      const wasPaths = filePaths(was.files);
      return paths.size === wasPaths.size && [...wasPaths].every((path) => paths.has(path));
    })
  );
}

export function delegationLinesRemovedOnly(before: ParsedPlan, after: ParsedPlan): boolean {
  const was = before.sections.get("Goal") ?? "";
  const now = after.sections.get("Goal") ?? "";
  return (
    liveDelegationLines(was).length > 0 &&
    liveDelegationLines(now).length === 0 &&
    goalWork(was, isDelegationLine, true) === goalWork(now, isDelegationLine, true)
  );
}

export function bodyDigest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

export function changedLines(before: string, after: string): Array<string> {
  const left = before.split("\n");
  const right = after.split("\n");
  const lengths = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      lengths[i][j] =
        left[i] === right[j]
          ? lengths[i + 1][j + 1] + 1
          : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const changes: Array<string> = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      i += 1;
      j += 1;
    } else if (i < left.length && (j === right.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
      changes.push(`-${left[i]}`);
      i += 1;
    } else {
      changes.push(`+${right[j]}`);
      j += 1;
    }
  }
  return changes;
}

function statusFromLabels(labels: ReadonlyArray<NamedLabel>): string {
  const statuses = labelNames(labels)
    .filter((label) => label.startsWith("plan:") && PLAN_STATUSES.has(label.slice(5)))
    .map((label) => label.slice(5));
  if (statuses.length === 0) return "unlabelled";
  return statuses.length === 1 ? statuses[0] : "unreadable";
}

const issueStateText = (value: string | null): string => String(value).toUpperCase();

export function statusFromIssue(issue: StatusSource): string {
  if (issueStateText(issue.state) !== "CLOSED") return statusFromLabels(issue.labels);
  switch (issueStateText(issue.stateReason)) {
    case "COMPLETED":
      return "finished";
    case "NOT_PLANNED":
      return "retired";
    case "DUPLICATE":
      return "duplicate";
    default:
      return "unreadable";
  }
}

export function stuckClosed(issue: Pick<StatusSource, "state" | "stateReason">): boolean {
  return (
    issueStateText(issue.state) === "CLOSED" && issueStateText(issue.stateReason) === "REOPENED"
  );
}

export function refuseStuck(
  issue: Pick<StatusSource, "state" | "stateReason"> & { readonly number: number },
): void {
  if (stuckClosed(issue))
    fail(
      `GitHub left plan #${issue.number} closed with reason REOPENED and refuses every state change; ask GitHub Support to repair it`,
    );
}

export function labelsToRemove(labels: ReadonlyArray<NamedLabel>, target?: string): Array<string> {
  return labels
    .map((label) => label.name)
    .filter(
      (label) => token(label).startsWith("plan:") && (!target || token(label) !== `plan:${target}`),
    );
}

export const isPhaseLabel = (name: string): boolean =>
  token(name).startsWith("plan:") && PLAN_STATUSES.has(token(name).slice(5));

export function headerStrip(
  issue: { readonly number: number; readonly title: string; readonly url: string },
  status: string,
): string {
  return `#${issue.number} · ${status} · ${issue.title} · ${issue.url}`;
}

export function budgetAdvice(body: string, plan: ParsedPlan, comments: number): Array<string> {
  const bytes = Buffer.byteLength(body, "utf8");
  const steps = plan.steps.length + plan.malformedSteps.length;
  const reasons: Array<string> = [];
  if (bytes > BODY_BYTE_BUDGET) reasons.push(`body is ${bytes} bytes (budget ${BODY_BYTE_BUDGET})`);
  if (steps > STEP_BUDGET) reasons.push(`${steps} steps (budget ${STEP_BUDGET})`);
  if (comments > COMMENT_BUDGET) reasons.push(`${comments} comments (budget ${COMMENT_BUDGET})`);
  return reasons.map((reason) => `split into child plans: ${reason}`);
}

export function scopeChanged(before: ParsedPlan, after: ParsedPlan): boolean {
  return after.steps.some((row) => {
    const was = before.steps.find((step) => step.id === row.id);
    if (!was) return true;
    const paths = filePaths(was.files);
    return (
      row.task !== was.task ||
      row.doneWhen !== was.doneWhen ||
      [...filePaths(row.files)].some((entry) => !paths.has(entry))
    );
  });
}

export function refuseMalformedSteps(plan: ParsedPlan): void {
  const [first] = plan.malformedSteps;
  if (first)
    fail(
      `Steps row ${first.line} has ${first.cells} cells; expected 8. Escape a literal pipe as \\| so the row is preserved.`,
    );
}

export function parentRowChildren(parsed: ParsedPlan): Array<number> | undefined {
  const named = parsed.steps.map((step) =>
    unquoteCode(step.files.trim()).trim() === "-"
      ? Number(CHILD_ROW.exec(step.doneWhen)?.[1])
      : Number.NaN,
  );
  return named.length > 0 && named.every((child) => !Number.isNaN(child)) ? named : undefined;
}

export const REPOSITORY_NAME = String.raw`[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+`;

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
