/**
 * `docks-kit plan dispositions` (contract, Disposition gate). It checks the reviewed export against the issue, the
 * deciding plan pass and code pass records, the head, and a clean checkout, then lists the Acceptance rows that the
 * `### Dispositions` list maps (`--list`), or maps the exit statuses of those rows to the findings of each issue that
 * the Goal closes (`--results`). It starts no row command: the manager runs each row with the Bash tool.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Effect, Exit } from "effect";

import { argumentBytes } from "./bytes";
import { readGrantState } from "./grant";
import { currentRepository, readSnapshot } from "./github";
import { printLine, refuse } from "./output";
import {
  ACCEPTANCE_HEADER,
  blankFencedRegions,
  closingReferences,
  codeSpans,
  contractVersion,
  delegationLinesRemovedOnly,
  LEGACY_MARKER,
  MARKER,
  parseIssueNumber,
  parseRawPlan,
  REPOSITORY_NAME,
  reviewedWorkChanges,
  STEPS_HEADER,
  strictFenceScan,
  token,
  type CodeSpan,
  type ParsedPlan,
} from "./records";
import {
  completionResponse,
  decidingRecord,
  decisionLines,
  evidenceLines,
  filingReceipts,
  FOLLOW_UP_FIELD,
  followUpUrl,
  inlineFollowUps,
  isBlank,
  isField,
  LANDING_FIELD,
  lineBreakCharacter,
  pendingResponseMismatch,
  PLAN_PASS_FIELD,
  RECEIPT_FIELD,
  receiptIndex,
  reviewedHead,
  REOPENED_FIELD,
  REVIEWED_PLAN_FIELD,
  unsafeMarkup,
  type Decision,
  type DecidingRecord,
} from "./reviews";
import { PlanProcess } from "./services";
import { attempt, fail, field, PlanRefusal, type IssueComment, type PlanIssue } from "./types";

const USAGE =
  "dispositions requires an issue, --export, --head, --export-blob, --round, and --list or --results";
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--export",
  "--head",
  "--export-blob",
  "--round",
  "--results",
]);
const FLAG_FORMATS: Readonly<Record<string, RegExp>> = {
  "--head": /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/,
  "--export-blob": /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/,
  "--round": /^[1-9][0-9]{0,5}$/,
};
// The Plan pass items that complete a plan pass, and the Code pass items that land.
const COMPLETING_PLAN_ITEMS: ReadonlySet<number> = new Set([1, 3]);
const LANDING_CODE_ITEMS: ReadonlySet<number> = new Set([1, 4, 5]);
// The record fields that a record holds at most once. `Reopened:` repeats, once per rejected ID or part.
const SINGLE_FIELDS: ReadonlyArray<readonly [string, RegExp]> = [
  ["Reviewed export", RECEIPT_FIELD],
  ["Plan pass", PLAN_PASS_FIELD],
  ["Landing", LANDING_FIELD],
  ["Reviewed plan", REVIEWED_PLAN_FIELD],
  ["Follow-up issue", FOLLOW_UP_FIELD],
];
const RUN_INSTRUCTION =
  "run these rows with the Bash tool and write the results file: the header line, then one <row> <status> line per row";

// A list item line in GFM: a bullet or an ordered marker, then white space or the line end, at any indent.
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/;
const INVENTORY_ITEM = /^- `([^`]+)` \S/;
const ISSUE = String.raw`(?:(${REPOSITORY_NAME}))?#(\d+)`;
const FINDING_ID = new RegExp(String.raw`^${ISSUE}-[A-Za-z0-9._/-]+$`);
const REJECTED_PART = new RegExp(String.raw`^${ISSUE}/[A-Za-z0-9._-]+$`);
// A row ID: an Acceptance ID cell holds exactly one, and a Done when reference is one in a single-backtick code span. It
// starts and ends with a letter or a digit, so no spelling of it renders as emphasis.
const ROW = "[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?";
const PLAIN_ID = new RegExp(`^${ROW}$`);
const DISPOSITION = new RegExp(
  String.raw`^- \x60([^\x60]+)\x60 (?:fixed: (${ROW}(?:, ${ROW})*)|rejected: (\S.*))$`,
);
// A heading of level 1 to 3 at column 0 ends a Research subsection; the pre-parse checks refuse every other heading.
const SUBSECTION_END = /^#{1,3}(?:[ \t]|$)/;
// The variables that point git at another repository, work tree, or index than the one of the working folder, or at
// other configuration than the repository reads, so that the `core.worktree` lookup and the later commands agree.
const GIT_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
];
const RESULT_LINE = /^(\S+) (0|[1-9][0-9]{0,2})$/;
// The gate row form (contract, Disposition gate), exactly so, with `<n>` the issue number of the plan in digits. A
// wrapper checks that the reviewed head, the blob ID of the export, and the code round are set. The call reads the export in
// the review folder of the checkout and, with `--results`, the results file there, which the manager writes after
// running the rows that `--list` printed. `launcher` is the installed `docks-kit`, the standard form, or
// `CHECKOUT_LAUNCHER`, which only the checkout of docks-kit itself holds.
const gateCommand = (number: number, launcher: string): string =>
  `(: "\${R:?reviewed head}" "\${S:?export blob}" "\${K:?code round}"; D=$(git rev-parse --git-path docks-review) && ${launcher} plan dispositions ${number} --export "$D/plan-${number}-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-${number}-results.txt")`;
const CHECKOUT_LAUNCHER = "./docks-kit";
const GATE_LAUNCHERS = ["docks-kit", CHECKOUT_LAUNCHER];
// A Command cell that names the helper, in a code span or in plain text. Only the gate row may, so no other spelling
// can stand in for it.
const HELPER_NAME = /docks-kit\s+plan\s+dispositions/;
// The environment of each git call of the helper: git reads no replacement object, so the reviewed head names the
// tree that the checkout check compares with, and no inherited pathspec mode changes what a listing covers.
const PATHSPEC_ENV = [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
];
// Git takes no optional lock and so writes no index refresh or cache update for a read of the gate, and it fetches no
// missing object of a partial clone: a missing object fails the call.
const GIT_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries({
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
  }).filter(([name]) => !PATHSPEC_ENV.includes(name)),
);
// A leading run of Markdown container prefixes: spaces and tabs, `>`, and list markers (`-`, `*`, `+`, or one to nine
// digits with `.` or `)`), a list marker only when a space, a tab, or the line end follows it, so `-## note` is text.
const CONTAINER_RUN = /^(?:[ \t]|>|(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t]|$))*/;

// A fence line of a Research list: after any indent, blockquote markers, and list markers, a run of three or more
// backticks or tildes. A backtick run whose line holds another backtick later is an inline code span (GFM).
function holdsFence(line: string): boolean {
  const run = /^(`{3,}|~{3,})(.*)$/.exec(line.replace(CONTAINER_RUN, ""));
  return run !== null && !(run[1][0] === "`" && run[2].includes("`"));
}

// A Goal line that holds a run of three or more backticks or tildes anywhere.
const FENCE_RUN = /`{3,}|~{3,}/;

/**
 * The Goal with each fence blanked, by the strict fence scan (contract, Disposition gate): each line that holds a run
 * of three or more backticks or tildes must open or close a fence of that scan. Any other such line, a run inside a
 * line included, and an unclosed fence refuse, so no Markdown container can hide or show a closure.
 */
function goalText(goal: string): string {
  const scan = strictFenceScan();
  const masked = goal.split("\n").map((line, index) => {
    const inside = scan.open() !== undefined;
    if (scan.step(line, index)) return "";
    if (FENCE_RUN.test(line))
      return refused(`the reviewed export holds an unsupported fence in Goal: line ${index + 1}`);
    return inside ? "" : line;
  });
  const open = scan.open();
  if (open !== undefined)
    refused(`the reviewed export holds an unsupported fence in Goal: line ${open.line}`);
  return masked.join("\n");
}

/** Refuses `text` when it holds a line break other than LF or CRLF (contract, Disposition gate). */
function checkBreaks(text: string, label: string): void {
  const line = lineBreakCharacter(text);
  if (line !== undefined)
    refused(`${label} holds a line break other than LF or CRLF: line ${line}`);
}

// A control character of a file name or of a results line, printed as `\xNN` so that it cannot drive the terminal.
function escapeControls(text: string): string {
  let escaped = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    escaped +=
      code < 0x20 || (code >= 0x7f && code <= 0x9f)
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : char;
  }
  return escaped;
}

const refusal = (reason: string): PlanRefusal =>
  refuse(`dispositions: refused: ${escapeControls(reason)}`);
const refused = (reason: string): never => {
  throw refusal(reason);
};

interface GateArguments {
  readonly issue: string;
  readonly exportFile: string;
  readonly head: string;
  /** The Git blob ID of the reviewed export, the `<oid>` of its `Reviewed export:` line. */
  readonly blob: string;
  readonly round: number;
  /** The results file, or undefined for `--list`. */
  readonly resultsFile: string | undefined;
}

function parseArguments(args: ReadonlyArray<string>): GateArguments {
  const [issue, ...flags] = args;
  const values = new Map<string, string>();
  let list = false;
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === "--list" && !list) list = true;
    else if (VALUE_FLAGS.has(flag) && !values.has(flag) && flags[index + 1] !== undefined) {
      values.set(flag, flags[index + 1]);
      index += 1;
    } else fail(USAGE);
  }
  const exportFile = values.get("--export");
  const head = values.get("--head");
  const blob = values.get("--export-blob");
  const round = values.get("--round");
  const resultsFile = values.get("--results");
  if (
    issue === undefined ||
    issue.startsWith("--") ||
    exportFile === undefined ||
    head === undefined ||
    blob === undefined ||
    round === undefined ||
    list === (resultsFile !== undefined)
  )
    return fail(USAGE);
  for (const [flag, format] of Object.entries(FLAG_FORMATS))
    if (!format.test(values.get(flag) ?? "")) fail(`dispositions: ${flag} is malformed`);
  return { issue, exportFile, head, blob, round: Number(round), resultsFile };
}

/** The text of a code span, without the one space at each end that GFM strips when both are there. */
function spanText(span: CodeSpan): string {
  const { text } = span;
  return text.length > 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim() !== ""
    ? text.slice(1, -1)
    : text;
}

/** The command of a cell that is one code span, or undefined. */
function cellCommand(cell: string): string | undefined {
  const spans = codeSpans(cell);
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === cell.length
    ? spanText(spans[0])
    : undefined;
}

/** An Acceptance row: its ID, the cell text and the command of its Command cell, and its launcher when it is the gate row. */
interface AcceptanceRow {
  readonly id: string;
  readonly cell: string;
  readonly command: string | undefined;
  readonly launcher: string | undefined;
}

/** Each Acceptance row of the export, classified once, with the gate commands of plan `number` built once. */
function acceptanceRows(exported: ParsedPlan, number: number): Array<AcceptanceRow> {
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

// An Acceptance ID cell is a plain ID (`rawPlan`), so the ID is the cell.
const rowId = (row: ReadonlyArray<string>): string => row[0] ?? "";

const issueIdentity = (owner: string | undefined, number: string, nameWithOwner: string): string =>
  `${(owner ?? nameWithOwner).toLowerCase()}#${number}`;

// The text that can open inline markup outside a code span: an HTML tag, a link, an image, an escape, or an autolink
// (a scheme separator or a word that starts with `www.`). In a strict table cell, each is outside the closed grammar,
// so only code spans can carry a reference.
const MARKUP_OPENERS = /[<[\]!\\]|:\/\/|(?:^|[^A-Za-z0-9])www\./i;

/** Whether `cell` holds a markup opener outside its code spans. */
function markupOutsideSpans(cell: string): boolean {
  let from = 0;
  for (const span of codeSpans(cell)) {
    if (MARKUP_OPENERS.test(cell.slice(from, span.start))) return true;
    from = span.end;
  }
  return MARKUP_OPENERS.test(cell.slice(from));
}

/**
 * A strict table section (contract, Disposition gate): exactly the canonical `header`, a delimiter row of `width` cells,
 * then rows, each a line that starts with `|` and ends with `|` and only spaces or tabs, with `width` cells, and no other
 * line, so the rows that the gate reads are every row that GitHub shows. No row holds a backslash right before a pipe,
 * so every pipe is a delimiter, and no cell holds `<`, `[`, `]`, `!`, or `\` outside its code spans, so each code span
 * of a cell is one that GitHub shows. `rows` is the number of rows that the table reader read.
 */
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

/** The plan as written, with its Steps and Acceptance sections each one strict table, or a refusal that names `label`. */
function rawPlan(text: string, label: string): ParsedPlan {
  let plan: ParsedPlan;
  try {
    plan = parseRawPlan(text);
  } catch (error) {
    return refused(
      `${label} cannot be read: ${error instanceof PlanRefusal ? error.message : String(error)}`,
    );
  }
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
  // Each Acceptance ID is a plain ID, and each code span of a Done when is a single-backtick span of exactly one ID, so
  // two spellings of one ID cannot be two keys.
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

/**
 * The closure set of the reviewed Goal, without the plan itself, and the launcher of the gate row, which must be the
 * only row that names the helper.
 */
function gateClosures(
  exported: ParsedPlan,
  rows: ReadonlyArray<AcceptanceRow>,
  number: number,
  nameWithOwner: string,
): { readonly closures: Array<string>; readonly launcher: string } {
  const self = issueIdentity(undefined, String(number), nameWithOwner);
  const goal = exported.sections.get("Goal") ?? "";
  const closures = [...closingReferences(goalText(goal), nameWithOwner)].filter(
    (identity) => identity !== self,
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

/**
 * The text holds no HTML, whose end the line reader and GitHub can see in different places (contract, Disposition
 * gate): after a leading run of container prefixes, no line starts with `<`, and no line holds `<!--`, except a
 * supported contract marker (v5 or v4) as line 1.
 */
function checkHtml(text: string, label: string): void {
  text.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    if (index === 0 && (line === MARKER || line === LEGACY_MARKER)) return;
    if (line.replace(CONTAINER_RUN, "").startsWith("<") || line.includes("<!--"))
      refused(`${label} holds HTML on line ${index + 1}`);
  });
}

// A line that starts with a run of three or more backticks or tildes.
const FENCE_START = /^(?:`{3,}|~{3,})/;

/**
 * The text holds only fences that the line reader and GitHub read alike (contract, Disposition gate): every fence line
 * opens or closes a fence of the strict scan (`strictFenceScan`), which the raw reader masks too. Any other line whose
 * text, after a leading run of container prefixes, starts with three or more backticks or tildes refuses, and so does
 * an unclosed fence.
 */
function checkFences(text: string, label: string): void {
  const scan = strictFenceScan();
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

/**
 * The text holds no heading that the line reader and GitHub can read in different places (contract, Disposition
 * gate). Outside the column-0 fences, an ATX heading line that is not at column 0 (after a leading run of container
 * prefixes) refuses; a line of only `=` after container prefixes refuses; and a contiguous run of `-` after `>` and
 * spaces refuses when the line before it is not blank. A `- - -` line stays a thematic break. Only column-0 headings
 * are boundaries.
 */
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

/**
 * The checks of a plan text before any parsing: line breaks, HTML, fences, and headings (contract, Disposition gate).
 */
function checkPlanText(text: string, label: string): void {
  checkBreaks(text, label);
  checkHtml(text, label);
  checkFences(text, label);
  checkHeadings(text, label);
}

/**
 * The one record comment of a deciding round, or a refusal with `missing`. The record refuses a line break other than LF
 * or CRLF anywhere in its body and a non-blank line that is not a field in its exact form.
 */
function singleRecord(
  deciding: DecidingRecord,
  missing: string,
  label: string,
): { readonly comment: IssueComment; readonly lines: ReadonlyArray<string> } {
  if (typeof deciding.record === "string") return refused(missing);
  const { comment, lines } = deciding.record;
  checkBreaks(comment.body, label);
  const other = lines.find((line) => !isField(line));
  if (other !== undefined)
    refused(`${label} holds a line that is no field: ${escapeControls(other)}`);
  for (const [name, pattern] of SINGLE_FIELDS) {
    const count = lines.filter((line) => pattern.test(line)).length;
    if (count > 1) refused(`the record holds ${count} ${name} lines`);
  }
  return deciding.record;
}

/** The one line of the field `pattern` in the record lines, as its match. */
function oneField(lines: ReadonlyArray<string>, pattern: RegExp, name: string): RegExpExecArray {
  const matches = lines
    .map((line) => pattern.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  if (matches.length !== 1) refused(`the record holds ${matches.length} ${name} lines`);
  return matches[0];
}

/** A review round comment holds only LF or CRLF line breaks and no markup that can hide an example. */
function checkMarkup(body: string, label: string, round: number): void {
  checkBreaks(body, `${label} round ${round}`);
  const markup = unsafeMarkup(body);
  if (markup !== undefined)
    refused(`${label} round ${round} holds markup that can hide an example: line ${markup}`);
}

/**
 * The completion response must hold the record's decision line as its only decision evidence line. A pass that files no
 * follow-up issue holds no `Follow-up issue:` field in its response or record. A pass that files one (Plan pass item 3,
 * Code pass item 4) also needs its receipt before the record, with a response that starts with the pending header as
 * `plan follow-up` checks it, or the URL line of an earlier docks-kit response, and the record must name that URL.
 */
function checkResponse(
  deciding: DecidingRecord,
  record: { readonly comment: IssueComment; readonly lines: ReadonlyArray<string> },
  round: number,
  decision: Decision,
  line: string,
  label: string,
  files: boolean,
): void {
  const phase = label.replace(" review", "");
  const response = completionResponse(deciding, record.comment, round, decision);
  if (typeof response === "string")
    return refused(`${label} round ${round} has no single completion response before its record`);
  checkBreaks(response.body, `the pass response to ${phase} round ${round}`);
  const disagree = `the pass response to ${phase} round ${round} does not agree with its record`;
  if (unsafeMarkup(response.body) !== undefined) refused(disagree);
  const lines = decisionLines(response.body, decision);
  if (lines.length !== 1 || lines[0] !== line) refused(disagree);
  // Receipt candidates are found after every pass response, filing or not, so that none is skipped.
  const receipts = filingReceipts(deciding, response, record.comment);
  const receiptLabel = (receipt: { readonly comment: IssueComment }): string =>
    `the receipt ${receipt.comment.fullDatabaseId} after the pass response to ${phase} round ${round}`;
  if (!files) {
    if (receipts.length > 0)
      refused(`${receiptLabel(receipts[0])} follows a pass that files no follow-up issue`);
    // Any line that holds the field refuses, whatever its position, so no example or prose can hide a filing.
    const followUp = [...response.body.split(/\r?\n/), ...record.lines].find((entry) =>
      entry.includes("Follow-up issue:"),
    );
    if (followUp !== undefined)
      refused(
        `the ${phase} pass of round ${round} files no follow-up issue, but it holds ${escapeControls(followUp.trim())}`,
      );
    return;
  }
  // Each `Follow-up issue:` candidate, found by its field name alone and its position, must hold one space and an issue
  // URL; a malformed one refuses, so that it is never dropped before the count.
  const issueUrl = (candidate: string, where: string): string => {
    if (followUpUrl(candidate) === undefined)
      refused(`${where} holds ${escapeControls(candidate)}, which names no issue URL`);
    return candidate;
  };
  // Each receipt candidate, found by the start of its raw body alone, must be exactly the `Follow-up issue:` line and
  // the line `For: <c>` of this response, with LF or CRLF line breaks only; a malformed one refuses, never dropped.
  const bound = `For: ${response.fullDatabaseId}`;
  for (const receipt of receipts) {
    const where = receiptLabel(receipt);
    checkBreaks(receipt.comment.body, where);
    if (receipt.lines.length !== 2 || receipt.lines[1] !== bound)
      refused(`${where} is not exactly its Follow-up issue line and the line ${bound}`);
    issueUrl(receipt.lines[0], where);
  }
  // A receipt-backed filing ran `plan follow-up`, so its response passes the same check; the inline URL line of an
  // earlier docks-kit response is the only other route.
  if (receipts.length > 0) {
    const mismatch = pendingResponseMismatch(
      response.body,
      decision === "Plan pass" ? "plan" : "code",
      String(round),
    );
    if (mismatch?.kind === "header")
      refused(
        `the pass response to ${phase} round ${round} does not start with the pending header (line ${mismatch.line})`,
      );
    if (mismatch?.kind === "extra")
      refused(
        `the pass response to ${phase} round ${round} holds another pass or pending line (line ${mismatch.line})`,
      );
  }
  const urls = new Set(receipts.map((receipt) => receipt.lines[0]));
  const inline = inlineFollowUps(response);
  for (const candidate of inline)
    urls.add(issueUrl(candidate, `the pass response to ${phase} round ${round}`));
  if (inline.length > 1)
    refused(
      `the pass response to ${phase} round ${round} holds ${inline.length} Follow-up issue lines`,
    );
  if (urls.size === 0)
    refused(
      `the pass response to ${phase} round ${round} files a follow-up issue, and no receipt For: ${response.fullDatabaseId} comes before its record`,
    );
  if (urls.size > 1)
    refused(
      `the pass response to ${phase} round ${round} has receipts for ${urls.size} follow-up issues`,
    );
  const [url] = urls;
  const named = record.lines.find((entry) => FOLLOW_UP_FIELD.test(entry));
  if (named !== undefined) issueUrl(named, `the record of ${phase} round ${round}`);
  if (named !== url)
    refused(
      `the record of ${phase} round ${round} names ${named ?? "no Follow-up issue line"}, not ${url}`,
    );
}

/** The plan record (contract, Disposition gate): the passing plan review of round k reviewed the export `blob`. */
function checkPlanRecord(issue: PlanIssue, blob: string): void {
  const deciding = decidingRecord(issue, "plan");
  if (deciding?.verdict !== "pass")
    return refused(`plan review reads ${deciding?.verdict ?? "none"}, not pass`);
  const round = deciding.round ?? refused("the latest plan review names no round");
  const body = deciding.review.body;
  checkMarkup(body, "plan review", round);
  // The field name decides what counts, so a malformed receipt is a second line, not prose.
  const receipts = evidenceLines(body).filter((entry) => entry.line.startsWith("Reviewed export:"));
  if (receipts.length !== 1)
    refused(`plan review round ${round} holds ${receipts.length} Reviewed export lines`);
  if (receiptIndex(body, round) !== receipts[0].index)
    refused(`plan review round ${round} holds its Reviewed export line at another position`);
  const receipt = RECEIPT_FIELD.exec(receipts[0].line);
  if (receipt === null)
    return refused(
      `plan review round ${round} holds a malformed Reviewed export line: ${receipts[0].line}`,
    );
  const [, reviewed, oid] = receipt;
  if (Number(reviewed) !== round || oid !== blob)
    refused(
      `plan review round ${round} reviewed round ${reviewed} blob ${oid}, not round ${round} blob ${blob}`,
    );
  const record = singleRecord(
    deciding,
    `plan review round ${round} has no single record comment with a Plan pass line`,
    `the record of plan round ${round}`,
  );
  const pass = oneField(record.lines, PLAN_PASS_FIELD, "Plan pass");
  if (!COMPLETING_PLAN_ITEMS.has(Number(pass[1])) || Number(pass[2]) !== round)
    refused(`the Plan pass line reads item ${pass[1]}, round ${pass[2]}`);
  // A filing pass counts only from round 3 (contract, Plan pass item 3).
  if (Number(pass[1]) === 3 && round < 3)
    refused(`Plan pass item 3 counts only from round 3, not round ${round}`);
  checkResponse(
    deciding,
    record,
    round,
    "Plan pass",
    pass[0],
    "plan review",
    Number(pass[1]) === 3,
  );
}

/** The code record: the passing code review of round `round` landed `head` on the reviewed plan `blob`. */
function checkCodeRecord(
  issue: PlanIssue,
  round: number,
  head: string,
  blob: string,
): ReadonlyArray<string> {
  const deciding = decidingRecord(issue, "code");
  if (deciding?.verdict !== "pass")
    return refused(`code review reads ${deciding?.verdict ?? "none"}, not pass`);
  const latest = deciding.round ?? refused("the latest code review names no round");
  if (latest !== round) refused(`the latest code review is round ${latest}, not ${round}`);
  checkMarkup(deciding.review.body, "code review", round);
  // The round comment names the head that it reviewed (contract, Code-review rounds); it must be the reviewed head.
  const reviewed = reviewedHead(deciding.review.body);
  if (reviewed === undefined) refused(`code review round ${round} holds no Reviewed head record`);
  if (reviewed !== head)
    refused(`code review round ${round} reviewed head ${reviewed}, not ${head}`);
  const record = singleRecord(
    deciding,
    `code review round ${round} has no single record comment with a Landing line`,
    `the record of code round ${round}`,
  );
  const landing = oneField(record.lines, LANDING_FIELD, "Landing");
  const reviewedPlan = oneField(record.lines, REVIEWED_PLAN_FIELD, "Reviewed plan");
  if (!LANDING_CODE_ITEMS.has(Number(landing[1])))
    refused(`the Landing line reads item ${landing[1]}, which does not land`);
  // A filing pass counts only from round 3 (contract, Code pass item 4).
  if (Number(landing[1]) === 4 && round < 3)
    refused(`Code pass item 4 counts only from round 3, not round ${round}`);
  if (landing[2] !== head) refused(`the Landing line names ${landing[2]}, not ${head}`);
  if (reviewedPlan[1] !== blob)
    refused(`code round ${round} evaluated reviewed plan ${reviewedPlan[1]}, not ${blob}`);
  checkResponse(
    deciding,
    record,
    round,
    "Landing",
    landing[0],
    "code review",
    Number(landing[1]) === 4,
  );
  return record.lines;
}

/** The lines of a Research subsection under `heading`, to the next heading of level 1 to 3. */
function subsection(research: string, heading: string): Array<string> {
  const raw = research.split("\n");
  const scan = blankFencedRegions(research, true).split("\n");
  const starts = scan.flatMap((line, index) => (line.trimEnd() === heading ? [index] : []));
  if (starts.length === 0) refused(`the reviewed export has no ${heading}`);
  if (starts.length > 1) refused(`the reviewed export has ${starts.length} ${heading} headings`);
  const first = starts[0] + 1;
  const end = scan.findIndex((line, index) => index >= first && SUBSECTION_END.test(line));
  const lines = raw.slice(first, end < 0 ? undefined : end);
  lines.forEach((line, index) => {
    if (holdsFence(line) || (line.trim() !== "" && scan[first + index].trim() === ""))
      refused(`the reviewed export holds a fence in ${heading}: line ${index + 1}`);
  });
  return lines;
}

/** The finding IDs of the inventory, in list order. */
function findingInventory(
  research: string,
  closures: ReadonlyArray<string>,
  nameWithOwner: string,
): Array<string> {
  const ids: Array<string> = [];
  const seen = new Set<string>();
  const closing = new Set(closures);
  const covered = new Set<string>();
  subsection(research, "### Finding inventory").forEach((line, index) => {
    if (isBlank(line) || (ids.length === 0 && !LIST_ITEM.test(line))) return;
    const id = INVENTORY_ITEM.exec(line)?.[1];
    const finding = id === undefined ? null : FINDING_ID.exec(id);
    if (id === undefined || finding === null)
      return refused(`inventory line ${index + 1} is not a finding item: ${line}`);
    if (seen.has(id)) refused(`ID ${id} appears twice`);
    const identity = issueIdentity(finding[1], finding[2], nameWithOwner);
    if (!closing.has(identity)) refused(`ID ${id} names an issue that the Goal does not close`);
    seen.add(id);
    covered.add(identity);
    ids.push(id);
  });
  for (const closure of closures)
    if (!covered.has(closure)) refused(`closure ${closure} has no inventory ID`);
  return ids;
}

type Disposition =
  | { readonly id: string; readonly kind: "fixed"; readonly rows: ReadonlyArray<string> }
  | { readonly id: string; readonly kind: "rejected"; readonly evidence: string };

/**
 * The Dispositions list: one line per inventory ID, then the rejected parts, in list order. Each line that is not
 * blank must be a disposition line, so that no disposition drops out of the gate.
 */
function dispositionList(
  research: string,
  inventory: ReadonlyArray<string>,
  closures: ReadonlyArray<string>,
  nameWithOwner: string,
): Array<Disposition> {
  const entries: Array<Disposition> = [];
  const listed = new Set<string>();
  const known = new Set(inventory);
  const closing = new Set(closures);
  subsection(research, "### Dispositions").forEach((line, index) => {
    if (isBlank(line)) return;
    const match = DISPOSITION.exec(line);
    if (match === null)
      return refused(`Dispositions line ${index + 1} is not a disposition: ${line}`);
    const [, id, rows, evidence] = match;
    const part = REJECTED_PART.exec(id);
    if (
      !known.has(id) &&
      !(
        evidence !== undefined &&
        part !== null &&
        closing.has(issueIdentity(part[1], part[2], nameWithOwner))
      )
    )
      refused(`ID ${id} is not in the inventory`);
    if (listed.has(id)) refused(`ID ${id} appears twice`);
    listed.add(id);
    entries.push(
      evidence === undefined
        ? { id, kind: "fixed", rows: rows.split(", ") }
        : { id, kind: "rejected", evidence },
    );
  });
  for (const id of inventory) if (!listed.has(id)) refused(`inventory ID ${id} has no disposition`);
  return entries;
}

/** The mapped rows in Acceptance order, each with its command as the reviewed export holds it. */
function mappedRows(
  exported: ParsedPlan,
  rows: ReadonlyArray<AcceptanceRow>,
  entries: ReadonlyArray<Disposition>,
): Array<{ readonly id: string; readonly command: string }> {
  const named = new Set(entries.flatMap((entry) => (entry.kind === "fixed" ? entry.rows : [])));
  // One pass over each table: the classified Acceptance rows of each ID, and the steps that each row ID names in their
  // Done when.
  const byId = new Map<string, Array<AcceptanceRow>>();
  for (const row of rows) {
    const same = byId.get(row.id);
    if (same === undefined) byId.set(row.id, [row]);
    else same.push(row);
  }
  const stepsById = new Map<string, Array<ParsedPlan["steps"][number]>>();
  for (const step of exported.steps)
    for (const id of new Set(codeSpans(step.doneWhen).map(spanText))) {
      const naming = stepsById.get(id);
      if (naming === undefined) stepsById.set(id, [step]);
      else naming.push(step);
    }
  for (const id of named) {
    const matches = byId.get(id) ?? [];
    if (matches.length !== 1) refused(`row ${id} appears ${matches.length} times in Acceptance`);
    const { command, launcher } = matches[0];
    if (launcher !== undefined || command === undefined)
      return refused(`row ${id} holds no single code span`);
    // The manager runs the command as the export holds it, so the helper never prints a changed command: a command
    // with a control character, which `escapeControls` would change, refuses.
    if (escapeControls(command) !== command)
      refused(`row ${id} holds a control character in its command`);
    const steps = stepsById.get(id) ?? [];
    if (steps.length === 0) refused(`row ${id} is named by no step`);
    for (const step of steps)
      if (token(step.effect) !== "local")
        refused(`row ${id} belongs to step ${step.id} with effect ${token(step.effect)}`);
  }
  return rows.flatMap(({ id, command }) =>
    named.has(id) && command !== undefined ? [{ id, command }] : [],
  );
}

/** The `Reopened: none (<id>)` lines of the code record name exactly the rejected IDs and parts, each once. */
function checkReopened(
  recordLines: ReadonlyArray<string>,
  entries: ReadonlyArray<Disposition>,
): void {
  // One pass counts the Reopened lines of each ID.
  const counts = new Map<string, number>();
  for (const line of recordLines) {
    const id = REOPENED_FIELD.exec(line)?.[1];
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const rejected = new Set(
    entries.flatMap((entry) => (entry.kind === "rejected" ? [entry.id] : [])),
  );
  for (const id of rejected) {
    const count = counts.get(id) ?? 0;
    if (count !== 1) refused(`the code record has ${count} lines Reopened: none (${id})`);
  }
  for (const id of counts.keys())
    if (!rejected.has(id))
      refused(`the code record reopens nothing for ${id}, which the map does not reject`);
}

/** The exit status of each mapped row from the results file, whose lines end with LF or CRLF. */
function readResults(
  text: string,
  header: string,
  rows: ReadonlyArray<{ readonly id: string }>,
): Map<string, number> {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== header) refused(`the results file is for ${lines[0]}, not ${header}`);
  const statuses = new Map<string, number>();
  const mapped = new Set(rows.map((entry) => entry.id));
  lines.forEach((line, index) => {
    if (index === 0 || line.trim() === "") return;
    const match = RESULT_LINE.exec(line);
    if (match === null || Number(match[2]) > 255)
      return refused(`results line ${index + 1} is not <row> <status>: ${line}`);
    const [, row, status] = match;
    if (!mapped.has(row)) refused(`results name row ${row}, which the map lacks`);
    if (statuses.has(row)) refused(`results name row ${row} twice`);
    statuses.set(row, Number(status));
  });
  for (const { id } of rows) if (!statuses.has(id)) refused(`results miss row ${id}`);
  return statuses;
}

/**
 * The bytes of a file option. `bytes` is its path as one character per byte, as `plan export` writes it, so a path
 * that is not UTF-8 opens; `file` is its text for messages. The path goes to the file system as given, as for `plan
 * edit`, whose file service takes no raw path for a byte read.
 */
function readFile(file: string, bytes: string): Buffer {
  try {
    return fs.readFileSync(Buffer.from(bytes, "latin1"));
  } catch (error) {
    return refused(
      `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// The settings of every git call of the gate: no filesystem monitor and no hook runs, so the gate starts no program
// of the repository (D16).
const NO_PROGRAMS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
];

/**
 * A git call whose exit status is one of `accepted` and whose stderr is empty, or a refusal that names the call and its
 * last error line or its diagnostic. Every call runs with `NO_PROGRAMS`; `env` is the environment of the child, and the
 * gate never changes its own.
 */
const gitResult = Effect.fn("plan.dispositions.gitResult")(function* (
  args: ReadonlyArray<string>,
  encoding: "utf8" | "latin1",
  accepted: ReadonlyArray<number>,
  env: NodeJS.ProcessEnv = GIT_ENV,
) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", [...NO_PROGRAMS, ...args], { env, encoding });
  const stderr = Buffer.from(result.stderr, encoding).toString("utf8");
  if (result.error !== undefined || result.status === null || !accepted.includes(result.status)) {
    const detail =
      result.error?.message ??
      stderr
        .split("\n")
        .filter((line) => line.trim() !== "")
        .at(-1) ??
      `exit ${result.status}`;
    return yield* refusal(`git ${args.join(" ")} failed: ${detail.trim()}`);
  }
  // Any stderr byte, a lone line break included, is a diagnostic, so no warning passes with a result.
  if (stderr.length > 0) {
    const line =
      stderr
        .split("\n")
        .find((entry) => entry.trim() !== "")
        ?.trim() ?? stderr;
    return yield* refusal(`git ${args.join(" ")} reported: ${line}`);
  }
  return result;
});

const runGit = Effect.fn("plan.dispositions.runGit")(function* (
  args: ReadonlyArray<string>,
  encoding: "utf8" | "latin1" = "utf8",
) {
  return (yield* gitResult(args, encoding, [0])).stdout;
});

/**
 * Whether the checkout is the one of docks-kit itself, which holds the launcher `./docks-kit`: its root holds a
 * `package.json` whose name is `docks-kit` and the launcher file `docks-kit`. The root is read as bytes, so a path
 * that is not UTF-8 names the same folder.
 */
const isKitCheckout = Effect.fn("plan.dispositions.isKitCheckout")(function* () {
  const root = Buffer.from(
    (yield* runGit(["rev-parse", "--show-toplevel"], "latin1")).replace(/\n$/, ""),
    "latin1",
  );
  const inRoot = (name: string): Buffer => Buffer.concat([root, Buffer.from(`/${name}`)]);
  return yield* Effect.sync(() => {
    try {
      const manifest: unknown = JSON.parse(fs.readFileSync(inRoot("package.json"), "utf8"));
      return field(manifest, "name") === "docks-kit" && fs.lstatSync(inRoot("docks-kit")).isFile();
    } catch {
      return false;
    }
  });
});

/** The first of `paths` and the count of the others, for a refusal. */
const pathList = (paths: ReadonlyArray<string>): string =>
  `${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ""}`;

/** A path as git printed it with one character per byte, as text for a refusal. */
const shownPath = (bytes: string): string => Buffer.from(bytes, "latin1").toString("utf8");

/** The mode and object ID of one tree or index entry. */
interface Entry {
  readonly mode: string;
  readonly oid: string;
}

/** The NUL-separated `<fields>\t<path>` records of a git listing, with the fields split at spaces. */
function listingEntries(
  listing: string,
): Array<{ readonly fields: Array<string>; readonly file: string }> {
  return listing
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const tab = entry.indexOf("\t");
      return { fields: entry.slice(0, tab).split(" "), file: entry.slice(tab + 1) };
    });
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Each reviewed path holds its reviewed bytes, read in process (D16): each name of the path is an entry of its parent
 * folder with the same bytes, read from the folder itself and so free of any ignore rule or case folding; its folders
 * are folders, not links; a regular file holds the blob bytes, with the executable bit of its mode on hosts other than
 * Windows; a symbolic link holds the blob bytes as its target. `format` is the object format of the repository, `top`
 * the work tree as bytes.
 */
function checkWorkTree(
  top: Buffer,
  reviewed: ReadonlyMap<string, Entry>,
  format: "sha1" | "sha256",
  head: string,
): void {
  const at = (file: string): Buffer =>
    Buffer.concat([top, Buffer.from("/"), Buffer.from(file, "latin1")]);
  const differs = (file: string): never =>
    refused(`the checkout differs from ${head}: ${shownPath(file)}`);
  const folders = new Set<string>();
  const listings = new Map<string, Set<string>>();
  const holds = (parent: string, name: string): boolean => {
    let names = listings.get(parent);
    if (names === undefined) {
      const entries = fs.readdirSync(parent === "" ? top : at(parent), { encoding: "buffer" });
      names = new Set(entries.map((entry) => entry.toString("latin1")));
      listings.set(parent, names);
    }
    return names.has(name);
  };
  for (const [file, entry] of reviewed) {
    try {
      let parent = "";
      for (const name of file.split("/")) {
        const current = parent === "" ? name : `${parent}/${name}`;
        if (!holds(parent, name)) differs(current);
        if (current !== file && !folders.has(current)) {
          if (fs.lstatSync(at(current), { throwIfNoEntry: false })?.isDirectory() !== true)
            differs(current);
          folders.add(current);
        }
        parent = current;
      }
      const stat = fs.lstatSync(at(file), { throwIfNoEntry: false });
      if (stat === undefined) return differs(file);
      let bytes: Buffer;
      if (entry.mode === "120000") {
        if (!stat.isSymbolicLink()) differs(file);
        bytes = fs.readlinkSync(at(file), { encoding: "buffer" });
      } else if (entry.mode === "100644" || entry.mode === "100755") {
        if (!stat.isFile()) differs(file);
        if (
          process.platform !== "win32" &&
          ((stat.mode & 0o100) !== 0) !== (entry.mode === "100755")
        )
          differs(file);
        bytes = fs.readFileSync(at(file));
      } else return differs(file);
      const oid = createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (oid !== entry.oid) differs(file);
    } catch (error) {
      if (error instanceof PlanRefusal) throw error;
      refused(`cannot read ${shownPath(file)} of the checkout: ${errorText(error)}`);
    }
  }
}

/**
 * The flags of the index file `file` from its bytes (index format versions 2 to 4): whether it holds the `link`
 * extension of a split index, and the first entry with the intent-to-add flag. Reading the bytes in process keeps git
 * from refreshing a shared index file before the gate refuses it.
 */
function indexFlags(
  file: Buffer,
  format: "sha1" | "sha256",
): { readonly split: boolean; readonly intentToAdd: string | undefined } {
  const oidLength = format === "sha1" ? 20 : 32;
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.toString("latin1", 0, 4) !== "DIRC")
      return refused("the index file has no index header");
    const version = bytes.readUInt32BE(4);
    if (version < 2 || version > 4)
      return refused(`the index file has version ${version}, which the gate does not read`);
    // Each entry: 40 bytes of stat data, the object ID, 2 bytes of flags, 2 bytes of extended flags when the flags say
    // so, then the path: NUL-terminated and padded to 8 bytes (versions 2 and 3), or prefix-compressed (version 4).
    const fixed = 40 + oidLength;
    let offset = 12;
    let previous = "";
    let intentToAdd: string | undefined;
    for (let count = bytes.readUInt32BE(8); count > 0; count -= 1) {
      const flags = bytes.readUInt16BE(offset + fixed);
      let at = offset + fixed + 2;
      const extended = (flags & 0x4000) === 0 ? 0 : bytes.readUInt16BE(at);
      if ((flags & 0x4000) !== 0) at += 2;
      let name: string;
      if (version === 4) {
        let byte = bytes[at];
        let drop = byte & 0x7f;
        at += 1;
        while ((byte & 0x80) !== 0) {
          byte = bytes[at];
          drop = ((drop + 1) << 7) + (byte & 0x7f);
          at += 1;
        }
        const end = bytes.indexOf(0, at);
        name = previous.slice(0, previous.length - drop) + bytes.toString("latin1", at, end);
        offset = end + 1;
      } else {
        const end = bytes.indexOf(0, at);
        name = bytes.toString("latin1", at, end);
        offset += (end - offset + 8) & ~7;
      }
      // The intent-to-add bit of the extended flags.
      if ((extended & 0x2000) !== 0 && intentToAdd === undefined) intentToAdd = name;
      previous = name;
    }
    // The extensions: a 4-byte signature and a 4-byte size each, up to the trailing checksum.
    let split = false;
    while (offset + 8 <= bytes.length - oidLength) {
      if (bytes.toString("latin1", offset, offset + 4) === "link") split = true;
      offset += 8 + bytes.readUInt32BE(offset + 4);
    }
    return { split, intentToAdd };
  } catch (error) {
    if (error instanceof PlanRefusal) throw error;
    return refused(`cannot read the index file: ${errorText(error)}`);
  }
}
/**
 * The checkout is the reviewed commit `head`, proven read-only (contract, Disposition gate; D16). It refuses a
 * `core.worktree` key and a sparse checkout (`core.sparseCheckout`, any value). The index (`ls-files -s`, stage 0 only)
 * lists exactly the entries of the tree of `head` (`ls-tree -r`), so a staged change or an unmerged entry refuses; each
 * reviewed path holds its reviewed bytes (`checkWorkTree`); the files that are not ignored, listed against an empty
 * index in a new private folder, are reviewed paths, with the exact spelling. No call writes an index or an object or
 * runs a filter, a hook, or a monitor, and every call's stderr is empty. HEAD is read last.
 */
const checkCheckout = Effect.fn("plan.dispositions.checkCheckout")(function* (head: string) {
  // A configured work tree can make `git -C` find another repository than the gate reads, and a sparse checkout leaves
  // reviewed paths out of the work tree, so each key refuses when it is present at all: `git config --get-all` exits 0
  // when it is set and 1 when it is not. The gate has refused every variable that points git at other configuration.
  for (const [key, advice] of [
    ["core.worktree", "run the gate in a checkout without it"],
    ["core.sparseCheckout", "run the gate in a full checkout"],
    ["core.splitIndex", "run the gate without a split index"],
  ] as const) {
    const lookup = yield* gitResult(["config", "--get-all", key], "utf8", [0, 1]);
    if (lookup.status === 0) return yield* refusal(`the repository sets ${key}; ${advice}`);
  }
  const format = (yield* runGit(["rev-parse", "--show-object-format"])).trim();
  if (format !== "sha1" && format !== "sha256")
    return yield* refusal(
      `the repository uses the object format ${format}, which the gate does not read`,
    );
  const reviewed = new Map<string, Entry>();
  const gitlinks: Array<string> = [];
  for (const { fields, file } of listingEntries(
    yield* runGit(["ls-tree", "-r", "-z", "--full-tree", head], "latin1"),
  )) {
    if (fields[0] === "160000") gitlinks.push(escapeControls(shownPath(file)));
    reviewed.set(file, { mode: fields[0], oid: fields[2] });
  }
  if (gitlinks.length > 0)
    return yield* refusal(
      `the checkout holds the submodule ${pathList(gitlinks)}; the disposition gate supports no submodule`,
    );
  const cdup = (yield* runGit(["rev-parse", "--show-cdup"])).replace(/\n$/, "");
  const atTop = ["-C", cdup === "" ? "." : cdup];
  // The index file, read in process before git opens it: git would refresh a shared index file of a split index, and
  // `ls-files -s` shows no intent-to-add flag.
  const indexFile = Buffer.from(
    (yield* runGit(["rev-parse", "--git-path", "index"], "latin1")).replace(/\n$/, ""),
    "latin1",
  );
  const { split, intentToAdd } = yield* attempt(() => indexFlags(indexFile, format));
  if (split) return yield* refusal("the index is a split index; run the gate without it");
  if (intentToAdd !== undefined)
    return yield* refusal(`the index holds an intent-to-add entry: ${shownPath(intentToAdd)}`);
  // The real index: stage 0 only, and exactly the reviewed entries.
  const indexed = new Map<string, Entry>();
  for (const { fields, file } of listingEntries(
    yield* runGit([...atTop, "ls-files", "-s", "-z"], "latin1"),
  )) {
    if (fields[2] !== "0")
      return yield* refusal(`the index holds an unmerged entry: ${shownPath(file)}`);
    indexed.set(file, { mode: fields[0], oid: fields[1] });
  }
  const indexDiffers = (file: string) =>
    refusal(`the index differs from ${head}: ${shownPath(file)}`);
  for (const [file, entry] of indexed) {
    const tree = reviewed.get(file);
    if (tree === undefined || tree.mode !== entry.mode || tree.oid !== entry.oid)
      return yield* indexDiffers(file);
  }
  for (const file of reviewed.keys()) if (!indexed.has(file)) return yield* indexDiffers(file);
  // The work tree bytes.
  const top = Buffer.from(
    (yield* runGit(["rev-parse", "--show-toplevel"], "latin1")).replace(/\n$/, ""),
    "latin1",
  );
  yield* attempt(() => checkWorkTree(top, reviewed, format, head));
  // The files that are not ignored, listed against a missing index file in a new 0700 folder, so no user index state
  // hides one; the folder is removed after the listing, and a failure to remove it refuses after the listing result.
  const folder = yield* attempt(() => {
    try {
      return fs.mkdtempSync(path.join(os.tmpdir(), "docks-kit-gate-"));
    } catch (error) {
      return refused(`cannot create the private folder of the checkout proof: ${errorText(error)}`);
    }
  });
  const listing = yield* Effect.exit(
    gitResult([...atTop, "ls-files", "--others", "--exclude-standard", "-z"], "latin1", [0], {
      ...GIT_ENV,
      GIT_INDEX_FILE: path.join(folder, "index"),
    }),
  );
  const removal = yield* Effect.exit(
    attempt(() => {
      try {
        fs.rmdirSync(folder);
      } catch (error) {
        refused(`cannot remove the private folder ${folder}: ${errorText(error)}`);
      }
    }),
  );
  if (Exit.isFailure(listing)) return yield* Effect.failCause(listing.cause);
  if (Exit.isFailure(removal)) return yield* Effect.failCause(removal.cause);
  for (const other of listing.value.stdout.split("\0"))
    if (other !== "" && !reviewed.has(other))
      return yield* refusal(`the checkout differs from ${head}: ${shownPath(other)}`);
  // HEAD is read after the proof, so a switch during the proof refuses too.
  const current = (yield* runGit(["rev-parse", "HEAD"])).trim();
  if (current !== head) return yield* refusal(`HEAD is ${current}, not ${head}`);
});

export const dispositions = Effect.fn("plan.dispositions")(function* (args: ReadonlyArray<string>) {
  const gate = yield* attempt(() => parseArguments(args));
  // The file options as bytes, so that a path that is not UTF-8 opens.
  const recovered = yield* argumentBytes(args);
  if (!recovered.ok) return yield* refusal(recovered.cause);
  const paths = yield* attempt(() => parseArguments(recovered.value));
  // Every git call reads the repository, work tree, and index of the working folder, so no variable may move them.
  const override = GIT_OVERRIDES.find((name) => process.env[name] !== undefined);
  if (override !== undefined)
    return yield* refusal(
      `the environment sets ${override}; run the gate without it, in the reviewed checkout`,
    );
  // Git 2.45 is the first that honors `GIT_NO_LAZY_FETCH`; an older Git could fetch a missing object of a partial clone
  // during a read, so it refuses before any other git call.
  const version = (yield* runGit(["--version"])).trim();
  const found = /^git version (\d+)\.(\d+)/.exec(version);
  if (found === null || Number(found[1]) * 1000 + Number(found[2]) < 2045)
    return yield* refusal(
      `the disposition gate needs Git 2.45 or later, and git reports ${version === "" ? "no version" : version}`,
    );
  // a. The reviewed export.
  const exportBytes = yield* attempt(() => readFile(gate.exportFile, paths.exportFile));
  // The Git blob ID of the export bytes, as `git hash-object --no-filters` gives it: the object format of the repository
  // is the one whose ID length `--export-blob` has.
  const exportBlob = createHash(gate.blob.length === 40 ? "sha1" : "sha256")
    .update(`blob ${exportBytes.length}\0`)
    .update(exportBytes)
    .digest("hex");
  if (exportBlob !== gate.blob)
    return yield* refusal(`${gate.exportFile} has blob ${exportBlob}, not ${gate.blob}`);
  // The export as written: its commands and reviewed work are the bytes that the blob ID names. Before any parsing, it
  // holds no line break that the line reader and GitHub can read in different places and no HTML.
  const exportText = exportBytes.toString("utf8");
  yield* attempt(() => checkPlanText(exportText, "the reviewed export"));
  const exported = yield* attempt(() => rawPlan(exportText, "the reviewed export"));
  // b. The plan and its repository, read without the plan normalization: the live body is parsed as the export is.
  // An issue read that fails refuses as each check of the helper does.
  const number = yield* attempt(() => parseIssueNumber(gate.issue)).pipe(
    Effect.mapError((error) => refusal(error.message)),
  );
  const { issue } = yield* readSnapshot(number, { comments: true, parent: true }).pipe(
    Effect.catchTags({
      GhError: (error) => Effect.fail(refusal(error.message)),
      GraphqlError: (error) => Effect.fail(refusal(error.message)),
    }),
  );
  if (!contractVersion(issue.body))
    return yield* refusal(`unreadable plan contract: #${issue.number}`);
  const { nameWithOwner } = yield* currentRepository();
  // The live body gets the same checks before any parsing, so no HTML can hide its sections either.
  yield* attempt(() => checkPlanText(issue.body, `plan #${issue.number}`));
  const live = yield* attempt(() => rawPlan(issue.body, `plan #${issue.number}`));
  // c. The gate rule.
  const acceptance = acceptanceRows(exported, issue.number);
  const { closures, launcher } = yield* attempt(() =>
    gateClosures(exported, acceptance, issue.number, nameWithOwner),
  );
  if (launcher === CHECKOUT_LAUNCHER && !(yield* isKitCheckout()))
    return yield* refusal(
      `the gate row calls ${CHECKOUT_LAUNCHER}, which only the checkout of docks-kit holds; call the installed docks-kit`,
    );
  // d. No edit of reviewed work after the reviewed export, except a delegation line removal after a parent event ended
  // the grant.
  let changes = reviewedWorkChanges(exported, live, false);
  if (changes.includes("Goal") && delegationLinesRemovedOnly(exported, live)) {
    const grant = yield* readGrantState(issue, exported.sections.get("Goal") ?? "");
    if (grant.line.startsWith("grant: ended by parent "))
      changes = reviewedWorkChanges(exported, live, true);
  }
  if (changes.length > 0)
    return yield* refusal(
      `the plan changed after its reviewed export in ${changes.join(", ")}; review those edits first`,
    );
  // e, f. The plan record and the code record.
  yield* attempt(() => checkPlanRecord(issue, gate.blob));
  const codeRecord = yield* attempt(() => checkCodeRecord(issue, gate.round, gate.head, gate.blob));
  // g. The checkout.
  yield* checkCheckout(gate.head);
  // h, i, j. The finding inventory, the Dispositions list, the mapped rows, and the reopened rejections.
  const { entries, rows } = yield* attempt(() => {
    const research = exported.sections.get("Research") ?? "";
    const inventory = findingInventory(research, closures, nameWithOwner);
    const list = dispositionList(research, inventory, closures, nameWithOwner);
    const mapped = mappedRows(exported, acceptance, list);
    checkReopened(codeRecord, list);
    return { entries: list, rows: mapped };
  });
  const values = `plan #${issue.number} head ${gate.head} export ${gate.blob} code round ${gate.round}`;
  const header = `results for ${values}`;
  if (gate.resultsFile === undefined || paths.resultsFile === undefined) {
    yield* printLine(`dispositions: ${values}`);
    yield* printLine(`closes: ${closures.join(", ")}`);
    for (const row of rows) yield* printLine(`row ${row.id}: ${row.command}`);
    yield* printLine(RUN_INSTRUCTION);
    yield* printLine(header);
    return;
  }
  const { resultsFile } = gate;
  const resultsBytes = paths.resultsFile;
  const resultsText = (yield* attempt(() => readFile(resultsFile, resultsBytes))).toString("utf8");
  const statuses = yield* attempt(() => readResults(resultsText, header, rows));
  yield* printLine(`dispositions: ${values}`);
  yield* printLine(`closes: ${closures.join(", ")}`);
  for (const row of rows) {
    const status = statuses.get(row.id) ?? 0;
    yield* printLine(`row ${row.id}: ${status === 0 ? "pass" : `fail (status ${status})`}`);
  }
  let open = 0;
  for (const entry of entries) {
    if (entry.kind === "rejected") {
      yield* printLine(`${entry.id} rejected: ${escapeControls(entry.evidence)}`);
      continue;
    }
    const failed = entry.rows.filter((row) => statuses.get(row) !== 0);
    if (failed.length > 0) open += 1;
    yield* printLine(
      failed.length > 0
        ? `${entry.id} open: ${failed.join(", ")}`
        : `${entry.id} fixed: ${entry.rows.join(", ")}`,
    );
  }
  if (open > 0)
    return yield* refuse(`dispositions: ${open} of ${entries.length} IDs and parts open`);
  yield* printLine(
    `dispositions: ${entries.length} of ${entries.length} IDs and parts fixed or rejected`,
  );
});
