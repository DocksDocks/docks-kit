import { Effect } from "effect";

import { lineBreakCharacter } from "./commentDoc";
import { escapeControls, gateReason, refused, spanContent } from "./core";
import { blankFencedRegions, closingReferences, codeSpans, fenceScan, isBlank } from "./markdown";
import {
  ACCEPTANCE_HEADER,
  LEGACY_MARKER,
  MARKER,
  parseRawPlan,
  STEPS_HEADER,
  type ParsedPlan,
} from "./records";
import { attempt, PlanRefusal } from "./types";

export const ROW = "[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?";
const PLAIN_ID = new RegExp(`^${ROW}$`);

const gateCommand = (number: number, launcher: string): string =>
  `(: "\${R:?reviewed head}" "\${S:?export blob}" "\${K:?code round}"; D=$(git rev-parse --git-path docks-review) && ${launcher} plan dispositions ${number} --export "$D/plan-${number}-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-${number}-results.txt")`;
export const CHECKOUT_LAUNCHER = "./docks-kit";
const GATE_LAUNCHERS = ["docks-kit", CHECKOUT_LAUNCHER];

const HELPER_NAME = /docks-kit\s+plan\s+dispositions/;
export const CONTAINER_RUN = /^(?:[ \t]|>|(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t]|$))*/;
const FENCE_RUN = /`{3,}|~{3,}/;

function goalText(goal: string, label: string): string {
  const scan = fenceScan("strict");
  const masked = goal.split("\n").map((line, index) => {
    const inside = scan.open() !== undefined;
    if (scan.step(line, index)) return "";
    if (FENCE_RUN.test(line))
      return refused(`${label} holds an unsupported fence in Goal: line ${index + 1}`);
    return inside ? "" : line;
  });
  const open = scan.open();
  if (open !== undefined) refused(`${label} holds an unsupported fence in Goal: line ${open.line}`);
  return masked.join("\n");
}

export function checkBreaks(text: string, label: string): void {
  const line = lineBreakCharacter(text);
  if (line !== undefined)
    refused(`${label} holds a line break other than LF or CRLF: line ${line}`);
}

export function cellCommand(cell: string): string | undefined {
  const spans = codeSpans(cell);
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === cell.length
    ? spanContent(spans[0].text)
    : undefined;
}

export interface AcceptanceRow {
  readonly id: string;
  readonly cell: string;
  readonly command: string | undefined;
  readonly launcher: string | undefined;
}

const rowId = (row: ReadonlyArray<string>): string => row[0] ?? "";

export function acceptanceRows(exported: ParsedPlan, number: number): Array<AcceptanceRow> {
  const launchers = new Map(
    GATE_LAUNCHERS.map((launcher) => [gateCommand(number, launcher), launcher] as const),
  );
  return exported.acceptance.map((row) => {
    const cell = row[1] ?? "";
    const command = cellCommand(cell);
    return {
      id: rowId(row),
      cell,
      command,
      launcher: command === undefined ? undefined : launchers.get(command),
    };
  });
}

export const issueIdentity = (
  owner: string | undefined,
  number: string,
  nameWithOwner: string,
): string => `${(owner ?? nameWithOwner).toLowerCase()}#${number}`;

const MARKUP_OPENERS = /[<[\]!\\]|:\/\/|(?:^|[^A-Za-z0-9])www\./i;

function markupOutsideSpans(cell: string): boolean {
  let from = 0;
  for (const span of codeSpans(cell)) {
    if (MARKUP_OPENERS.test(cell.slice(from, span.start))) return true;
    from = span.end;
  }
  return MARKUP_OPENERS.test(cell.slice(from));
}

function checkTable(
  text: string,
  name: string,
  header: string,
  width: number,
  rows: number,
  label: string,
): void {
  const delimiter = new RegExp(String.raw`^\|(?:[ \t]*:?-+:?[ \t]*\|){${width}}$`);
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    if (index > 1 && line.includes("\\|"))
      refused(`${label} holds an escaped pipe in ${name} row ${index - 1}`);
    const closed = line.replace(/[ \t]+$/, "");
    const canonical =
      index === 0
        ? closed === header
        : index === 1
          ? delimiter.test(closed)
          : /^\|.*\|$/.test(closed);
    if (!canonical)
      refused(
        `${label} holds ${name} line ${index + 1}, which is not a row of its one table: ${escapeControls(line)}`,
      );
    const cells = closed.split("|");
    if (index > 1 && cells.length - 2 !== width)
      refused(
        `${label} holds ${name} row ${index - 1} with ${cells.length - 2} cells, not ${width}`,
      );
    if (index > 1 && cells.some(markupOutsideSpans))
      refused(`${label} holds inline markup in ${name} row ${index - 1}`);
  });
  if (lines.length - 2 !== rows)
    refused(`${label} holds ${lines.length - 2} ${name} rows, and the table reader read ${rows}`);
}

function rawSections(text: string, label: string): ParsedPlan {
  try {
    return parseRawPlan(text);
  } catch (error) {
    return refused(
      `${label} cannot be read: ${error instanceof PlanRefusal ? error.message : String(error)}`,
    );
  }
}

function rawPlan(text: string, label: string): ParsedPlan {
  const plan = rawSections(text, label);
  const steps = plan.steps.length + plan.malformedSteps.length;
  checkTable(plan.sections.get("Steps") ?? "", "Steps", STEPS_HEADER, 8, steps, label);
  checkTable(
    plan.sections.get("Acceptance") ?? "",
    "Acceptance",
    ACCEPTANCE_HEADER,
    3,
    plan.acceptance.length,
    label,
  );

  plan.acceptance.forEach((row, index) => {
    if (!PLAIN_ID.test(rowId(row)))
      refused(
        `${label} holds Acceptance row ${index + 1}, whose ID is not a plain ID: ${rowId(row)}`,
      );
  });
  plan.steps.forEach((step, index) => {
    for (const span of codeSpans(step.doneWhen))
      if (span.end - span.start !== span.text.length + 2 || !PLAIN_ID.test(span.text))
        refused(
          `${label} holds Steps row ${index + 1}, whose Done when holds a code span that is no row ID: ${step.doneWhen.slice(span.start, span.end)}`,
        );
  });
  return plan;
}

export function bodyClosures(
  text: string,
  label: string,
  number: number,
  nameWithOwner: string,
): Array<string> {
  const goal = rawSections(text, label).sections.get("Goal");
  if (goal === undefined) return refused(`${label} holds no Goal section at column 0`);
  return goalClosures(goal, label, number, nameWithOwner);
}

export function goalClosures(
  goal: string,
  label: string,
  number: number,
  nameWithOwner: string,
): Array<string> {
  const self = issueIdentity(undefined, String(number), nameWithOwner);
  return [...closingReferences(goalText(goal, label), nameWithOwner)].filter(
    (identity) => identity !== self,
  );
}

export function gateClosures(
  exported: ParsedPlan,
  rows: ReadonlyArray<AcceptanceRow>,
  number: number,
  nameWithOwner: string,
): { readonly closures: Array<string>; readonly launcher: string } {
  const closures = goalClosures(
    exported.sections.get("Goal") ?? "",
    "the reviewed export",
    number,
    nameWithOwner,
  );
  if (closures.length === 0)
    refused(`plan #${number} closes no other issue in its Goal, so it has no disposition gate`);
  for (const row of rows)
    if (row.launcher === undefined && HELPER_NAME.test(row.cell))
      refused(`row ${row.id} names plan dispositions outside the gate-row form`);
  const launchers = rows.flatMap((row) => row.launcher ?? []);
  if (launchers.length !== 1) refused(`the reviewed export has ${launchers.length} gate rows`);
  return { closures, launcher: launchers[0] };
}

function checkHtml(text: string, label: string): void {
  text.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    if (index === 0 && (line === MARKER || line === LEGACY_MARKER)) return;
    if (line.replace(CONTAINER_RUN, "").startsWith("<") || line.includes("<!--"))
      refused(`${label} holds HTML on line ${index + 1}`);
  });
}

const FENCE_START = /^(?:`{3,}|~{3,})/;

function checkFences(text: string, label: string): void {
  const scan = fenceScan("strict");
  text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .forEach((line, index) => {
      if (!scan.step(line, index) && FENCE_START.test(line.replace(CONTAINER_RUN, "")))
        refused(`${label} holds an unsupported fence on line ${index + 1}`);
    });
  const open = scan.open();
  if (open !== undefined) refused(`${label} holds an unclosed fence on line ${open.line}`);
}

function checkHeadings(text: string, label: string): void {
  const lines = blankFencedRegions(text.replaceAll("\r\n", "\n"), true).split("\n");
  lines.forEach((line, index) => {
    const rest = line.replace(CONTAINER_RUN, "");
    if (rest !== line && /^#{1,6}(?:[ \t]|$)/.test(rest))
      refused(`${label} holds a heading that is not at column 0 on line ${index + 1}`);
    const before = lines[index - 1];
    const dashes = /^-+[ \t]*$/.test(line.replace(/^(?:[ \t]|>)*/, ""));
    if (/^=+[ \t]*$/.test(rest) || (dashes && before !== undefined && !isBlank(before)))
      refused(`${label} holds a setext heading on line ${index + 1}`);
  });
}

function checkPlanText(text: string, label: string): void {
  checkBreaks(text, label);
  checkHtml(text, label);
  checkFences(text, label);
  checkHeadings(text, label);
}

export function strictPlan(text: string, label: string): ParsedPlan {
  checkPlanText(text, label);
  return rawPlan(text, label);
}

export const gatedBodyReason = Effect.fn("plan.gatedBodyReason")(function* (
  body: string,
  label: string,
  number: number,
  nameWithOwner: string,
) {
  const strict = yield* Effect.result(attempt(() => strictPlan(body, label)));
  if (strict._tag === "Success") return undefined;
  const closures = yield* Effect.result(
    attempt(() => bodyClosures(body, label, number, nameWithOwner)),
  );
  return closures._tag === "Success" && closures.success.length > 0
    ? `the disposition gate refuses this body: ${gateReason(strict.failure.message)}`
    : undefined;
});
