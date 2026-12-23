import { PLAN_STATUSES, sha256Hex, stepId, token, unquoteCode } from "./core";
import {
  blankCodeSpans,
  blankFencedRegions,
  filePaths,
  indentedCodeLine,
  table,
  trimBlankLines,
  trimBlankLinesOnly,
} from "./markdown";
import { fail, type NamedLabel, type StatusSource } from "./types";

export { PLAN_LABELS } from "./core";
export { hasClosingKeyword, scanFences, type FenceRules } from "./markdown";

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

export const PLANNED_WORK_SECTIONS = ["Goal", "Research", "Steps", "Acceptance", "Do not touch"];
export const YOLO_DELEGATION_LINE =
  "Yolo: the user delegated every decision except the merge to the agent.";
export const ULTRA_YOLO_DELEGATION_LINE =
  "Ultra-yolo: the user delegated every decision to the agent, the merge included.";
export const FIXED_DELEGATION_LINES: ReadonlySet<string> = new Set([
  YOLO_DELEGATION_LINE,
  ULTRA_YOLO_DELEGATION_LINE,
]);
export const DELEGATED_LINE =
  /^Delegated: the user delegated the design and tradeoff decisions to the agent\. User: (.*)$/;
export const isDelegationLine = (text: string): boolean =>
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

export const terminal = (status: string | undefined): boolean =>
  status === "done" || status === "skipped";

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

const liveGoalLines = (goal: string): Array<{ readonly index: number; readonly text: string }> =>
  blankFencedRegions(goal)
    .split("\n")
    .flatMap((line, index) => (indentedCodeLine(line) ? [] : [{ index, text: line.trim() }]));

export const liveDelegationLines = (goal: string): Array<string> =>
  liveGoalLines(goal).flatMap(({ text }) => (isDelegationLine(text) ? [text] : []));

export function goalWork(goal: string, drop: (text: string) => boolean, keepMode: boolean): string {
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

export function bodyDigest(body: string): string {
  return sha256Hex(body);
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
