/**
 * Plan records: parse, normalize, and render a plan body, the export provenance digest, the line diff, the status
 * derivation, and the advice that depends only on the body. Pure: no process, file, or GitHub access.
 */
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
export const PLAN_LABELS = [
  "plan",
  "plan:drafting",
  "plan:planned",
  "plan:ongoing",
  "plan:blocked",
] as const;
// A machine path points into a user or root home, a mount, a named temporary or runtime directory,
// a Windows drive, or a network share. URL routes, slash prose, and portable system paths such as
// /usr/bin/env or a bare /tmp do not match (#71). The match runs to the next space or delimiter.
// Emphasis does not hide a path: a star run before a path counts as a boundary when the same run closes right after the
// path (`**/tmp/x**`). This reading skips code spans (a backtick run up to the next run of the same length on the same
// line), so a glob such as `src/**/tmp/x`, `**/tmp/*.log`, or `` `echo **/tmp/cache/**` `` gives no advice. Limits: a
// path that opens a longer bold phrase, as in `**/tmp/x is stale**`, gives none either, and a code span that runs over
// two lines is read as text (#213, R7).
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

/** A code span of one line: its bounds in the line and the text between its backtick runs. */
export interface CodeSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

// The length of the backtick run that starts at `at`.
function runLength(line: string, at: number): number {
  let end = at;
  while (line[end] === "`") end += 1;
  return end - at;
}

// The start of the first run of exactly `run` backticks at or after `from`, or -1.
function closingRun(line: string, from: number, run: number): number {
  let index = line.indexOf("`", from);
  while (index >= 0) {
    const length = runLength(line, index);
    if (length === run) return index;
    index = line.indexOf("`", index + length);
  }
  return -1;
}

// Calls `visit` with the bounds and the backtick run length of each code span of one line (GFM): outside a span, a
// backslash escapes the next backtick; a backtick run opens a span that the next run of the same length on the line
// closes, with no escape inside the span; a run without a closer is literal. It reads offsets only.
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

// The code spans of one line (`forEachCodeSpan`).
export function codeSpans(line: string): Array<CodeSpan> {
  const spans: Array<CodeSpan> = [];
  forEachCodeSpan(line, (start, end, run) =>
    spans.push({ start, end, text: line.slice(start + run, end - run) }),
  );
  return spans;
}

// Code spans blanked to spaces, line by line (`forEachCodeSpan`). Other characters stay, so a path read on the result
// is the path of the text.
function blankCodeSpans(text: string): string {
  if (!text.includes("`")) return text;
  // The result has the length of `text`, so an offset into it is an offset into `text`.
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
// Budgets above the largest plan of this repository (41,607 characters, 17 steps, 22 comments). A plan that passes
// one gets the advice to split into child plans (E4).
const BODY_BYTE_BUDGET = 50_000;
const STEP_BUDGET = 20;
const COMMENT_BUDGET = 60;
const RETIRED_SECTIONS: ReadonlySet<string> = new Set(["review"]);
// A drafted plan holds this placeholder until research is published (#78).
export const RESEARCH_PLACEHOLDER = "_Not researched yet._";
// A plan-review pass covers the body that the reviewer read (#78). In a yolo or ultra-yolo plan, the Mode line and
// the delegation line record what the invocation decided, not reviewed work, so they need no new round (#111).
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
// A reopen that races GitHub's close can leave an issue closed with reason REOPENED, and GitHub then refuses every
// state change on it, also in the web page (#90). The derived status stays `unreadable`.
export const STUCK_ADVICE =
  "GitHub left this issue closed with reason REOPENED and refuses every state change; ask GitHub Support to repair it, and record step results in an issue comment until then";
// The Done when cell of a parent row (E1).
const CHILD_ROW = /^child #([1-9]\d*) finished$/;

/** One row of the Steps table, with its cells in table order. */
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
  // The Steps section without the rows of its table, read by the parse that read `steps`; undefined without a table.
  readonly stepsFrame: string | undefined;
  readonly acceptance: Array<Array<string>>;
}

export interface NormalizeOptions {
  readonly mode?: string | undefined;
  readonly marker?: string;
}

/** A fence that the strict scan holds open: its character, its run length, and its 1-based line. */
export interface OpenFence {
  readonly char: string;
  readonly length: number;
  readonly line: number;
}

/** The strict fence scan of the disposition gate, one line at a time. */
export interface StrictFenceScan {
  /** The fence that is open after the lines so far, if any. */
  readonly open: () => OpenFence | undefined;
  /** Reads line `index` (0-based); true when the line opens or closes a fence. */
  readonly step: (line: string, index: number) => boolean;
}

const STRICT_FENCE = /^(`{3,}|~{3,})(.*)$/;
const LEGACY_OPENER = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The one fence grammar of the disposition gate (contract, Disposition gate): a fence opens only at column 0 with three
 * or more backticks or tildes and an info string (a backtick opener holds no other backtick, GFM) and closes only at
 * column 0 with a run of its character at least as long and only spaces and tabs after it. The gate checks, the Goal
 * mask, and the section reader all read fences by this scan, so they agree.
 */
export function strictFenceScan(): StrictFenceScan {
  let open: OpenFence | undefined;
  return {
    open: () => open,
    step: (line, index) => {
      const run = STRICT_FENCE.exec(line);
      if (run === null) return false;
      const [, marks, after] = run;
      if (open === undefined) {
        if (marks[0] === "`" && after.includes("`")) return false;
        open = { char: marks[0], length: marks.length, line: index + 1 };
        return true;
      }
      if (marks[0] !== open.char || marks.length < open.length || !/^[ \t]*$/.test(after))
        return false;
      open = undefined;
      return true;
    },
  };
}

const blankLine = (line: string): string => line.replace(/[^\r]/g, " ");

// With `strictInfo`, the reading of the disposition gate (`strictFenceScan`); the gate refuses every other fence-like
// line before it reads a plan, so this mask and its checks agree. The plan commands keep the reading of their
// contract: a fence after up to three spaces.
export function blankFencedRegions(text: string, strictInfo = false): string {
  const lines = text.split("\n");
  if (strictInfo) {
    const scan = strictFenceScan();
    return lines
      .map((line, index) => {
        const inside = scan.open() !== undefined;
        return scan.step(line, index) || inside ? blankLine(line) : line;
      })
      .join("\n");
  }
  let closer: RegExp | undefined;
  return lines
    .map((line) => {
      if (closer === undefined) {
        const opener = LEGACY_OPENER.exec(line);
        if (opener === null) return line;
        closer = new RegExp(`^ {0,3}${opener[1][0]}{${opener[1].length},}[ \\t]*$`);
      } else if (closer.test(line)) closer = undefined;
      return blankLine(line);
    })
    .join("\n");
}

// The content of a code span as CommonMark reads it: when it begins and ends with a U+0020 space and holds a character
// other than U+0020, one U+0020 goes from each end; a no-break space, a tab, or a line separator stays.
const spanContent = (content: string): string =>
  content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content)
    ? content.slice(1, -1)
    : content;

/** The text of a single-backtick code span as CommonMark reads it (`spanContent`). Other text stays as it is. */
export function unquoteCode(value: string): string {
  return /^`[^`]+`$/.test(value) ? spanContent(value.slice(1, -1)) : value;
}

export const token = (value: string): string => unquoteCode(value.trim()).trim().toLowerCase();
export const stepId = (value: string): string => token(value).replaceAll("-", "_");
export const terminal = (status: string | undefined): boolean =>
  status === "done" || status === "skipped";
const trimBlankLines = (text: string): string =>
  text.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
// The raw reader trims only blank lines (empty, or spaces and tabs), so a line of other white space stays as text.
const trimBlankLinesOnly = (text: string): string =>
  text.replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");

export function labelNames(labels: ReadonlyArray<NamedLabel> | undefined): Array<string> {
  return (labels ?? []).map((label) => token(label.name));
}

export const contractVersion = (body: string): number =>
  Number(CONTRACT_MARKER.exec(body)?.[1] ?? 0);

// The section headings of `body`, outside its fences. The raw reader (`strictInfo`) takes a heading only at column 0 and
// ends lines only at LF, so U+2028 and U+2029 end no heading line; the reading of the plan commands takes a heading
// after up to three spaces, at the start of any line that a multiline pattern sees, after CR, U+2028, or U+2029 too.
function sectionHeadings(body: string, strictInfo = false) {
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

// Split a table row on its delimiters. The legacy reading escapes a pipe only after an odd run of backslashes, so `\\|`
// is a literal backslash followed by a delimiter. In the strict reading of the disposition gate (`strict`), every pipe
// is a delimiter: the gate refuses a Steps or Acceptance table that holds a backslash right before a pipe, so it never
// reads an escaped pipe (`delimiterOffsets`).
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
  // The strict reader trims only spaces and tabs, as the GFM table rule does, so a no-break space stays cell text.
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

/** The cells of a step in table order. */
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

// Returns the step that a Depends entry names. An entry is a display, or a step id: normalizePlan keeps the id when
// the display holds a comma. A display match wins, as in normalizePlan. `steps` holds objects with display and id.
export const dependencyStep = <S extends StepRef>(
  steps: ReadonlyArray<S>,
  entry: string,
): S | undefined =>
  steps.find((step) => step.display === entry) ?? steps.find((step) => step.id === stepId(entry));

/**
 * The paths of a Files cell, read by the code spans of the cell (`codeSpans`). The cell splits only at commas outside
 * every span, so a comma inside backticks belongs to its path. A part that is exactly one span, of any backtick run,
 * reads as the span's content (`spanContent`): `` `src/a,b.ts` `` and ``` ``src/a,b.ts`` ``` name one path, and two paths
 * that differ only in a no-break space at an end stay two paths. One forward cursor walks the ordered spans for both
 * the commas and the paths, so the read is linear in the cell.
 */
export function filePaths(cell: string): Set<string> {
  const spans = codeSpans(cell);
  const paths = new Set<string>();
  // The next comma at or after `from`, or the end of the cell.
  const commaFrom = (from: number): number => {
    const comma = cell.indexOf(",", from);
    return comma < 0 ? cell.length : comma;
  };
  // The first span that no part so far holds.
  let next = 0;
  let from = 0;
  for (;;) {
    let to = commaFrom(from);
    const first = next;
    // Each span that starts before the end of the part belongs to it; a comma inside one moves the end past it.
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

// A blank line in Markdown is empty or holds only spaces and tabs; a no-break space is text.
export const isBlank = (line: string): boolean => /^[ \t]*$/.test(line);

// Steps that edit the same path need a Depends order, or parallel work collides (#78).
function sharedFilesAdvice(rows: ReadonlyArray<ReadonlyArray<string>>): Array<string> {
  const paths = rows.map((row) => filePaths(row[3]));
  const steps = rows.map(([display, id]) => ({ display, id }));
  const dependencies = new Map(
    rows.map((row) => [
      row[0],
      row[4] === "-"
        ? []
        : row[4]
            .split(",")
            .map((part) => dependencyStep(steps, part.trim())?.display ?? part.trim()),
    ]),
  );
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (seen.has(from)) return false;
    seen.add(from);
    return (dependencies.get(from) ?? []).some((next) => next === to || reaches(next, to, seen));
  };
  const advice: Array<string> = [];
  rows.forEach((row, index) => {
    for (let other = index + 1; other < rows.length; other += 1) {
      const shared = [...paths[index]].filter((entry) => paths[other].has(entry));
      if (shared.length && !reaches(row[0], rows[other][0]) && !reaches(rows[other][0], row[0]))
        advice.push(
          `steps ${row[1]} and ${rows[other][1]} share ${shared.join(", ")} with no Depends link`,
        );
    }
  });
  return advice;
}

// A line as a plan write cleans it: U+2014 becomes ` - ` with doubled spaces collapsed, and the end is trimmed.
const cleanLine = (line: string): string =>
  (line.includes("\u2014")
    ? line.replaceAll("\u2014", " - ").replace(/ {2,}/g, " ")
    : line
  ).trimEnd();

export function normalizePlan(
  text: string,
  { mode: explicitMode, marker = MARKER }: NormalizeOptions = {},
): { body: string; advice: Array<string> } {
  const advice: Array<string> = [];
  const cleaned = text.replace(/\r\n/g, "\n").split("\n").map(cleanLine).join("\n");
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
    // A done or skipped step does not run again, so it needs no ask.
    if (row[5] !== "local" && !terminal(row[6]))
      advice.push(`step ${row[1]} Effect ${row[5]} needs an in-session ask before it runs.`);
  }
  const numbers = new Map(rows.filter((row) => row.length === 8).map((row) => [row[1], row[0]]));
  const displays = new Set(numbers.values());
  const dependency = (part: string): string => {
    const trimmed = part.trim();
    if (displays.has(trimmed)) return trimmed;
    // Depends is a comma-separated list, so a display that holds a comma cannot replace an id: the next pass would
    // split it into new parts, and the cell would change again.
    const display = numbers.get(stepId(trimmed));
    return display === undefined || display.includes(",") ? trimmed : display;
  };
  for (const row of rows)
    if (row.length === 8)
      row[4] = row[4] === "-" ? "-" : row[4].split(",").map(dependency).join(", ");
  advice.push(...sharedFilesAdvice(rows.filter((row) => row.length === 8)));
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
      // A path ends before trailing sentence marks. Outside a code span, a trailing star run closes emphasis and goes,
      // as in `**stale /tmp/x**`; inside a code span it is literal and stays, as in `` `/tmp/log*` ``. Limit: a
      // literal trailing star outside a code span goes too.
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

export function parsePlan(text: string): ParsedPlan {
  return parsedSections(normalizePlan(text).body);
}

/**
 * The sections, the Steps rows, and the Acceptance rows of `text` as it is written, without the normalization of a
 * plan write: each cell keeps its text, trimmed at its ends.
 */
export function parseRawPlan(text: string): ParsedPlan {
  // Lines end at LF or CRLF; the text of each line stays as written.
  return parsedSections(text.replaceAll("\r\n", "\n"), true);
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

// Compare the whole section: research prose may quote the placeholder.
export function researchFilled(plan: ParsedPlan): boolean {
  const research = (plan.sections.get("Research") ?? "").trim();
  return research !== "" && research !== RESEARCH_PLACEHOLDER;
}

/** The advice lines that `printAdvice` of plan.mjs prints, without the `advice: ` prefix. */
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

/**
 * Whether the leading spaces and tabs of `line` reach column 4, where a tab moves to the next multiple of 4, as
 * CommonMark counts tab stops. The plan readers skip each such line as example text. The rule does not classify
 * Markdown blocks and is stricter than CommonMark: it also skips such a line right after a paragraph line, which
 * CommonMark reads as paragraph text.
 */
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

// The trimmed live lines of Goal text with their indexes: a fenced line or a line that indentedCodeLine skips is
// example text.
export const liveGoalLines = (
  goal: string,
): Array<{ readonly index: number; readonly text: string }> =>
  blankFencedRegions(goal)
    .split("\n")
    .flatMap((line, index) => (indentedCodeLine(line) ? [] : [{ index, text: line.trim() }]));
// The live delegation lines of Goal text: the fixed yolo and ultra-yolo lines and the `Delegated:` lines.
export const liveDelegationLines = (goal: string): Array<string> =>
  liveGoalLines(goal).flatMap(({ text }) => (isDelegationLine(text) ? [text] : []));
// The Goal text without each live line that `drop` selects, and without the Mode line unless `keepMode`. Each removed
// line goes with the blank line that separated it from the text before it, the blank lines that a leading removed
// line leaves at the start, and the blank lines at the end. Every other blank line and indentation stays, because
// example text can depend on them. A fenced or indented code line that quotes a delegation line is example text, so
// it stays reviewed work.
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

// The Mode line and one fixed line are exempt only when the edited Goal holds exactly that one live delegation
// line. So a fixed line added where no line was keeps the exemption, while a live line of another kind that the edit
// replaces, or a second line beside the first, stays a change of reviewed work.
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

// The offsets of the cell delimiters of a table row as the strict reading of `splitCells` reads them: each `|`.
function delimiterOffsets(row: string): Array<number> {
  const offsets: Array<number> = [];
  for (let index = row.indexOf("|"); index >= 0; index = row.indexOf("|", index + 1))
    offsets.push(index);
  return offsets;
}

// The Steps section as written, with only the text of the Status cell of each eight-cell table row left out, so that a
// step status edit is no change while every other character, the header and the delimiter row included, still counts.
// The section is read as the disposition gate reads it (`parseRawPlan`).
function stepsWithoutStatus(plan: ParsedPlan): string {
  const parsed = table(plan.sections.get("Steps") ?? "", STEPS_HEADER, true);
  if (parsed.start < 0) return plan.sections.get("Steps") ?? "";
  const first = parsed.end - parsed.rows.length;
  return parsed.lines
    .map((line, index) => {
      if (index < first || index >= parsed.end || parsed.rows[index - first].length !== 8)
        return line;
      // A row line starts with `|` after its indent, so the Status cell, the seventh, ends at delimiter 7.
      const offsets = delimiterOffsets(line);
      return `${line.slice(0, offsets[6] + 1)}${line.slice(offsets[7])}`;
    })
    .join("\n");
}

/**
 * Whether the Steps edit from `before` to `after` needs no plan-review round (contract, Phases and review comments):
 * each row of `before` stays at its index with its Id, display, Task, Done when, Depends, and Effect and a superset of
 * its Files paths, each other row follows them with Effect `local`, in any Status, and an Id that differs from every
 * Id before it as `plan edit` normalizes Ids, and the Steps text outside the table rows stays as it is. The advice and
 * the gate replay both read it; an appended step may have any Status, because the next code round reviews its work.
 */
function noRoundStepsEdit(before: ParsedPlan, after: ParsedPlan): boolean {
  if (before.malformedSteps.length > 0 || after.malformedSteps.length > 0) return false;
  if (before.stepsFrame === undefined || before.stepsFrame !== after.stepsFrame) return false;
  if (after.steps.length < before.steps.length) return false;
  const kept = before.steps.every((was, index) => {
    const now = after.steps[index];
    const paths = filePaths(now.files);
    return (
      now.id === was.id &&
      now.display === was.display &&
      now.task === was.task &&
      now.doneWhen === was.doneWhen &&
      now.depends === was.depends &&
      now.effect === was.effect &&
      [...filePaths(was.files)].every((path) => paths.has(path))
    );
  });
  if (!kept) return false;
  const ids = new Set(before.steps.map((step) => stepId(step.id)));
  for (const row of after.steps.slice(before.steps.length)) {
    if (row.effect !== "local" || ids.has(stepId(row.id))) return false;
    ids.add(stepId(row.id));
  }
  return true;
}

/**
 * The sections of reviewed work that differ from `before` to `after`: `plannedWorkChanges` with each Steps row compared
 * without its Status cell, without a Steps edit that needs no round, and without Goal when `goalExempt`.
 */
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

// A heading of level 1 to 3 at column 0 ends a Research subsection; the gate's pre-parse checks refuse every other
// heading there.
const SUBSECTION_END = /^#{1,3}(?:[ \t]|$)/;

/**
 * The heading count of `heading` in the fence-blanked `scan`, and the line range of the subsection after the first one,
 * to the next heading of level 1 to 3.
 */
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

/** A finding list of Research: no heading, one heading with its lines that are not blank, or an ambiguous list. */
type FindingList =
  | { readonly kind: "absent" }
  | { readonly kind: "unique"; readonly text: string }
  | { readonly kind: "duplicate" };

// A Research text as one finding-list reader reads it: its original lines, and the same lines with fences blanked, on
// which the reader finds the list headings and their ends.
interface ResearchText {
  readonly lines: ReadonlyArray<string>;
  readonly scan: ReadonlyArray<string>;
}

// The finding list under `heading`. The list readers of the gate skip blank lines, empty or of spaces and tabs only, so
// such a separator is no list content; a no-break space line is.
function findingList({ lines, scan }: ResearchText, heading: string): FindingList {
  const { count, first, end } = subsectionSpan(scan, heading);
  if (count === 0) return { kind: "absent" };
  if (count > 1) return { kind: "duplicate" };
  return {
    kind: "unique",
    text: lines
      .slice(first, end)
      .filter((line) => !isBlank(line))
      .join("\n"),
  };
}

// Whether two readings of a finding list agree; a duplicate heading makes a list ambiguous, so it never agrees.
function sameFindingList(was: FindingList, now: FindingList): boolean {
  if (was.kind === "unique" && now.kind === "unique") return was.text === now.text;
  return was.kind === "absent" && now.kind === "absent";
}

// Whether two Research texts hold the same finding inventory and Dispositions list.
const sameFindingLists = (before: ResearchText, after: ResearchText): boolean =>
  FINDING_LISTS.every((heading) =>
    sameFindingList(findingList(before, heading), findingList(after, heading)),
  );

// The Research section of a parsed plan as the disposition gate reads it, with its strict fences.
const gateResearch = (plan: ParsedPlan): ResearchText => {
  const research = plan.sections.get("Research") ?? "";
  return { lines: research.split("\n"), scan: blankFencedRegions(research, true).split("\n") };
};

/**
 * Whether `after` keeps the finding inventory and the Dispositions list of `before`: both absent, or each line that is
 * not blank as written and in order. A Research edit that keeps both changes no disposition that the gate replays, so
 * it needs its plan-review round only when a later step relies on it; any other change to a list, a duplicate heading
 * included, needs the round of Goal or Steps.
 */
export function keepsFindingLists(before: ParsedPlan, after: ParsedPlan): boolean {
  return sameFindingLists(gateResearch(before), gateResearch(after));
}

// The line breaks that end a line for a multiline pattern besides LF; the plan commands find headings after them too.
const INNER_BREAK = /[\r\u2028\u2029]/g;
const countBreaks = (text: string): number => text.match(INNER_BREAK)?.length ?? 0;
const countLf = (text: string): number => text.split("\n").length - 1;

// The offset in `line` right after its `count`th inner line break (`INNER_BREAK`), or 0 when `count` is 0.
function afterBreaks(line: string, count: number): number {
  let offset = 0;
  let seen = 0;
  for (const match of line.matchAll(INNER_BREAK)) {
    if (seen === count) break;
    seen += 1;
    offset = match.index + 1;
  }
  return offset;
}

/**
 * The Research section of `body`, with LF line ends, as `plan edit` bounds it: the section headings and the fences are
 * found on the lines as `cleanLine` cleans them (`sectionHeadings`, `blankFencedRegions`), so a heading after U+2028,
 * a `##` line with trailing spaces, and a fence closer with a trailing no-break space read as the plan commands read
 * them. The lines at those positions keep their original bytes, trailing spaces included; the inner line break that
 * starts the next heading is no Research text, and blank lines at the ends go, as in the reading of the gate. Without
 * the refusals of `sectionMap`, it refuses no body.
 */
function editResearch(body: string): ResearchText {
  const raw = body.split("\n");
  const cleanedLines = raw.map(cleanLine);
  const cleaned = cleanedLines.join("\n");
  const blanked = blankFencedRegions(cleaned).split("\n");
  const headings = sectionHeadings(cleaned);
  const at = headings.findIndex((heading) => heading[1].trim().toLowerCase() === "research");
  if (at < 0) return { lines: [], scan: [] };
  const lineOf = (offset: number): number => countLf(cleaned.slice(0, offset));
  // A heading runs to the end of its line, so the section starts on the next line.
  const first = lineOf(headings[at].index) + 1;
  const next = headings[at + 1];
  const last = next === undefined ? raw.length : lineOf(next.index);
  const lines = raw.slice(first, last);
  const scan = blanked.slice(first, last);
  // A next heading after an inner line break leaves the text before that break in Research.
  const column =
    next === undefined ? 0 : next.index - (cleaned.lastIndexOf("\n", next.index - 1) + 1);
  if (column > 0) {
    const breaks = countBreaks(cleanedLines[last].slice(0, column));
    lines.push(raw[last].slice(0, afterBreaks(raw[last], breaks) - 1));
    scan.push(blanked[last].slice(0, column - 1));
  }
  while (lines.length > 0 && isBlank(lines[0])) {
    lines.shift();
    scan.shift();
  }
  while (lines.length > 0 && isBlank(lines[lines.length - 1])) {
    lines.pop();
    scan.pop();
  }
  return { lines, scan };
}

/** The change of the finding lists from the issue body before an edit to the published body (`findingListChange`). */
export interface FindingListChange {
  /** The Research section differs as written. */
  readonly researchChanged: boolean;
  /** Both finding lists keep each line that is not blank, as written and in order. */
  readonly listsKept: boolean;
}

/**
 * The finding lists of the issue body `before` and the published body `after`: a CRLF line end reads as LF, as in
 * `parseRawPlan`, and every other byte stays, trailing spaces included, so a write that trims the hard-break spaces of
 * a list item changes the list, as the disposition gate reads it. The section, the fences, and the list headings are
 * found as `plan edit` finds them (`editResearch`), so a plan that `plan edit` takes is never refused here.
 */
export function findingListChange(before: string, after: string): FindingListChange {
  const was = editResearch(before.replaceAll("\r\n", "\n"));
  const now = editResearch(after.replaceAll("\r\n", "\n"));
  return {
    researchChanged: was.lines.join("\n") !== now.lines.join("\n"),
    listsKept: sameFindingLists(was, now),
  };
}

// The sections of a parent that keep a plan-review round after its plan pass; any other parent edit skips it.
const PARENT_REVIEWED_SECTIONS: ReadonlyArray<string> = ["Goal", "Acceptance", "Do not touch"];
const PASSED_ADVICE = "plan review passed before this edit";

/** The context of `postPassAdvice`. */
export interface PostPassOptions {
  /** The edited plan is a parent. */
  readonly parent: boolean;
  /** The finding lists from the issue body before the edit to the published body (`findingListChange`). */
  readonly lists: FindingListChange;
}

/**
 * The advice lines of an edit after a plan pass (contract, Phases and review comments), without the `advice: ` prefix;
 * call it only after a plan pass. `changedWork` holds the sections of `plannedWorkChanges` after the exemptions of the
 * delegation line. When the raw Research section changed and a finding list did not stay, Research counts as changed
 * even when the normalized reading of `changedWork` misses it, as when a write trims hard-break spaces. A Steps edit needs
 * no round when `noRoundStepsEdit` holds; a change to a finding list needs the round of Goal or Steps, also in a parent;
 * a parent keeps that round only for Goal, Acceptance, Do not touch, a finding list, and another Steps edit; any other
 * Research edit gets one round before landing.
 */
export function postPassAdvice(
  changedWork: ReadonlyArray<string>,
  before: ParsedPlan,
  after: ParsedPlan,
  { parent, lists }: PostPassOptions,
): ReadonlyArray<string> {
  const changed =
    lists.researchChanged && !lists.listsKept && !changedWork.includes("Research")
      ? PLANNED_WORK_SECTIONS.filter((name) => name === "Research" || changedWork.includes(name))
      : changedWork;
  if (changed.length === 0) return [];
  const stepsExempt = changed.includes("Steps") && noRoundStepsEdit(before, after);
  // The gate replays both finding lists, so a change to either keeps the round of Goal or Steps, in a parent too.
  const { listsKept } = lists;
  const roundAdvice = (sections: ReadonlyArray<string>): string =>
    `${PASSED_ADVICE}; changed sections: ${sections.join(", ")}; review all such edits in one plan-review round before code that depends on them or the next code-review round`;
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

// Whether a Steps edit that needs no round keeps the scope as it was: the same rows, each with the same Files paths,
// as when a path is rewrapped in another code span.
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

// Whether the edit only removes every live delegation line from Goal, with the Mode line and all other Goal text
// unchanged. After a parent event ends a child grant, that removal only removes authority (contract, Authority
// events), so it needs no plan-review round.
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

export function parseIssueNumber(value: string | undefined, kind = "plan issue"): number {
  const match = /^#?([1-9]\d*)$/.exec(String(value ?? ""));
  if (!match) return fail(`invalid ${kind}: ${value ?? "(missing)"}`);
  return Number(match[1]);
}

/** A plan target that `--repo <host>/<owner>/<repo>` names. */
export interface RepoTarget {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

/** The `--repo <host>/<owner>/<repo>` value of a command that names its plan target in full. */
export function parseRepoTarget(value: string): RepoTarget {
  const target = /^([^/\s]+)\/([^/\s]+)\/([^/\s]+)$/.exec(value);
  if (!target) return fail(`invalid --repo: ${value} (use <host>/<owner>/<repo>)`);
  const [, host, owner, name] = target;
  return { host, owner, name };
}

/** The flag values of `args`, read in pairs. A repeatable flag collects a list. */
export interface ParsedOptions {
  readonly values: ReadonlyMap<string, string>;
  readonly lists: ReadonlyMap<string, ReadonlyArray<string>>;
}

export function parseOptions(
  args: ReadonlyArray<string>,
  allowed: ReadonlySet<string>,
  repeatable: ReadonlySet<string> = new Set(),
): ParsedOptions {
  const values = new Map<string, string>();
  const lists = new Map<string, Array<string>>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!allowed.has(flag) || value === undefined || (!repeatable.has(flag) && values.has(flag))) {
      fail(`invalid option: ${flag ?? "(missing)"}`);
    }
    if (repeatable.has(flag)) {
      const list = lists.get(flag) ?? [];
      list.push(value);
      lists.set(flag, list);
    } else values.set(flag, value);
  }
  return { values, lists };
}

function statusFromLabels(labels: ReadonlyArray<NamedLabel>): string {
  const statuses = labelNames(labels)
    .filter((label) => label.startsWith("plan:") && PLAN_STATUSES.has(label.slice(5)))
    .map((label) => label.slice(5));
  if (statuses.length === 0) return "unlabelled";
  return statuses.length === 1 ? statuses[0] : "unreadable";
}

export function statusFromIssue(issue: StatusSource): string {
  if (String(issue.state).toUpperCase() !== "CLOSED") return statusFromLabels(issue.labels);
  switch (String(issue.stateReason).toUpperCase()) {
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
    String(issue.state).toUpperCase() === "CLOSED" &&
    String(issue.stateReason).toUpperCase() === "REOPENED"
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

/** The `plan:` labels to remove, all but `plan:<target>` when a target is given. */
export function labelsToRemove(labels: ReadonlyArray<NamedLabel>, target?: string): Array<string> {
  return labels
    .map((label) => label.name)
    .filter(
      (label) => token(label).startsWith("plan:") && (!target || token(label) !== `plan:${target}`),
    );
}

// Whether a label is a phase label: `plan:` and a plan status.
export const isPhaseLabel = (name: string): boolean =>
  token(name).startsWith("plan:") && PLAN_STATUSES.has(token(name).slice(5));

export function headerStrip(
  issue: { readonly number: number; readonly title: string; readonly url: string },
  status: string,
): string {
  return `#${issue.number} · ${status} · ${issue.title} · ${issue.url}`;
}

// Each budget that a plan passes gets one advice line (E4).
export function budgetAdvice(body: string, plan: ParsedPlan, comments: number): Array<string> {
  const bytes = Buffer.byteLength(body, "utf8");
  const steps = plan.steps.length + plan.malformedSteps.length;
  const reasons: Array<string> = [];
  if (bytes > BODY_BYTE_BUDGET) reasons.push(`body is ${bytes} bytes (budget ${BODY_BYTE_BUDGET})`);
  if (steps > STEP_BUDGET) reasons.push(`${steps} steps (budget ${STEP_BUDGET})`);
  if (comments > COMMENT_BUDGET) reasons.push(`${comments} comments (budget ${COMMENT_BUDGET})`);
  return reasons.map((reason) => `split into child plans: ${reason}`);
}

// The helper cannot tell new scope from a repair, so each change of this shape on a started v5 plan gets the advice to
// move new work into a child plan: a new step, a new path in the Files cell of a step, or a changed Task or Done when.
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

// The children that the Steps rows of a parent name: every row has Files `-` and Done when `child #<c> finished` (E1).
// Undefined for a plan without rows or with a row of its own landing work.
export function parentRowChildren(parsed: ParsedPlan): Array<number> | undefined {
  const named = parsed.steps.map((step) =>
    unquoteCode(step.files.trim()).trim() === "-"
      ? Number(CHILD_ROW.exec(step.doneWhen)?.[1])
      : Number.NaN,
  );
  return named.length > 0 && named.every((child) => !Number.isNaN(child)) ? named : undefined;
}

// A repository `<owner>/<repo>` as a closing reference or a finding ID names it. The owner allows `_`, as the username of
// a GitHub Enterprise managed user does (`<name>_<shortcode>`).
export const REPOSITORY_NAME = String.raw`[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+`;
// A closing reference: a keyword, an optional `:`, white space, then `#<x>` or `<owner>/<repo>#<x>`, in any case.
const CLOSING_REFERENCE = new RegExp(
  String.raw`\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved):?[ \t]+(?:(${REPOSITORY_NAME}))?#(\d+)(?![A-Za-z0-9_])`,
  "gi",
);

/**
 * The issues that the closing references of `text` name, as `<owner>/<repo>#<x>` with the owner and the repository in
 * lowercase, in the order of their first reference. A bare `#<x>` names an issue of `nameWithOwner`.
 */
export function closingReferences(text: string, nameWithOwner: string): Set<string> {
  const identities = new Set<string>();
  for (const match of text.matchAll(CLOSING_REFERENCE))
    identities.add(`${(match[1] ?? nameWithOwner).toLowerCase()}#${match[2]}`);
  return identities;
}

export function hasClosingKeyword(body: string, number: number, nameWithOwner: string): boolean {
  return closingReferences(body, nameWithOwner).has(`${nameWithOwner.toLowerCase()}#${number}`);
}
