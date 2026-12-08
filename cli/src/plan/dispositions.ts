/**
 * `docks-kit plan dispositions` (contract, Disposition gate). It checks the reviewed export against the issue, the
 * deciding plan pass and code pass records, the head, and a clean checkout, then lists the Acceptance rows that the
 * `### Dispositions` list maps (`--list`), or maps the exit statuses of those rows to the findings of each issue that
 * the Goal closes (`--results`). It starts no row command: the manager runs each row with the Bash tool.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";

import { Effect } from "effect";

import { argumentBytes } from "./bytes";
import { readGrantState } from "./grant";
import { OBJECT_ID } from "./objectId";
import { currentRepository, readSnapshot } from "./github";
import { printLine, refuse } from "./output";
import {
  ACCEPTANCE_HEADER,
  blankFencedRegions,
  closingReferences,
  codeSpans,
  contractVersion,
  delegationLinesRemovedOnly,
  isBlank,
  keepsFindingLists,
  LEGACY_MARKER,
  MARKER,
  parseIssueNumber,
  parseRawPlan,
  REPOSITORY_NAME,
  ROUND_NUMBER,
  reviewedWorkChanges,
  STEPS_HEADER,
  strictFenceScan,
  subsectionSpan,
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
  trustedComments,
  unsafeMarkup,
  type CommentSource,
  type Decision,
  type DecidingRecord,
  type ReviewedHead,
  type ReceiptCandidate,
  type ReviewKind,
} from "./reviews";
import { checkCheckout } from "./checkoutProof";
import {
  DISPOSITIONS_REFUSED,
  escapeControls,
  refusal,
  refused,
  requireGit,
  runGit,
} from "./gateGit";
import { attempt, fail, field, PlanRefusal, type IssueComment } from "./types";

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
  "--head": OBJECT_ID,
  "--export-blob": OBJECT_ID,
  "--round": ROUND_NUMBER,
};
// The pass items that file a follow-up issue: Plan pass item 3 and Code pass item 4 (contract, Plan pass and Code pass).
const PLAN_FILING_ITEM = 3;
const CODE_FILING_ITEM = 4;
// The Plan pass items that complete a plan pass, and the Code pass items that land.
const COMPLETING_PLAN_ITEMS: ReadonlySet<number> = new Set([1, PLAN_FILING_ITEM]);
const LANDING_CODE_ITEMS: ReadonlySet<number> = new Set([1, CODE_FILING_ITEM]);

/**
 * Whether the pass item `item` of a `phase` pass files a follow-up issue: its filing item, read as a number, so that
 * the gate and `record` read `item 03` alike.
 */
const filesFollowUp = (phase: ReviewKind, item: string): boolean =>
  Number(item) === (phase === "plan" ? PLAN_FILING_ITEM : CODE_FILING_ITEM);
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

// A prose line of the Finding inventory, before the first finding: its first character, at column 0, is a letter, a
// backtick, or `(`. Every other non-blank line, whatever its indentation or first character, is a finding item or
// refuses; the grammar takes no Markdown context.
const PROSE_LINE = /^[\p{L}`(]/u;
// The largest export and the largest results file that the gate reads, in bytes.
const EXPORT_LIMIT = 262_144;
const RESULTS_LIMIT = 65_536;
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
// A results line: a row ID, one space, and a status that is a canonical unpadded decimal from 0 to 255.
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

export interface GateArguments {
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

/** The closure set of a Goal: the identities that it closes, without plan `number` itself, by the strict fence scan. */
export function goalClosures(goal: string, number: number, nameWithOwner: string): Array<string> {
  const self = issueIdentity(undefined, String(number), nameWithOwner);
  return [...closingReferences(goalText(goal), nameWithOwner)].filter(
    (identity) => identity !== self,
  );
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
  const closures = goalClosures(exported.sections.get("Goal") ?? "", number, nameWithOwner);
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
  const response = completionResponse(deciding, record.comment, round);
  if (typeof response === "string")
    return refused(`${label} round ${round} has no single completion response before its record`);
  checkBreaks(response.body, `the pass response to ${phase} round ${round}`);
  const disagree = `the pass response to ${phase} round ${round} does not agree with its record`;
  if (unsafeMarkup(response.body) !== undefined) refused(disagree);
  // Decision evidence lines of both kinds count, so a line of the other phase cannot stand beside the record's line.
  const lines = decisionLines(response.body);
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
  const url = filingEvidence(
    response,
    receipts,
    decision === "Plan pass" ? "plan" : "code",
    String(round),
    `the pass response to ${phase} round ${round}`,
  );
  if (url === undefined)
    refused(
      `the pass response to ${phase} round ${round} files a follow-up issue, and no receipt For: ${response.fullDatabaseId} comes before its record`,
    );
  const named = record.lines.find((entry) => FOLLOW_UP_FIELD.test(entry));
  if (named !== undefined) issueUrl(named, `the record of ${phase} round ${round}`);
  if (named !== url)
    refused(
      `the record of ${phase} round ${round} names ${named ?? "no Follow-up issue line"}, not ${url}`,
    );
}

// Each `Follow-up issue:` candidate, found by its field name alone and its position, must hold one space and an issue
// URL; a malformed one refuses, so that it is never dropped before the count.
const issueUrl = (candidate: string, where: string): string => {
  if (followUpUrl(candidate) === undefined)
    refused(`${where} holds ${escapeControls(candidate)}, which names no issue URL`);
  return candidate;
};

/**
 * The one follow-up issue URL of the filing pass response `response` (`label` in reasons) of `phase` round `round`,
 * or undefined when it names none: its receipt candidates `receipts` and its inline evidence, the URL line of an
 * earlier docks-kit response outside every fence.
 */
function filingEvidence(
  response: IssueComment,
  receipts: ReadonlyArray<ReceiptCandidate>,
  phase: "plan" | "code",
  round: string,
  label: string,
): string | undefined {
  for (const receipt of receipts)
    checkReceipt(
      receipt,
      response.fullDatabaseId,
      `the receipt ${receipt.comment.fullDatabaseId} after ${label}`,
    );
  // A receipt-backed filing ran `plan follow-up`, so its response passes the same check; the inline URL line of an
  // earlier docks-kit response is the only other route.
  if (receipts.length > 0) {
    const mismatch = pendingResponseMismatch(response.body, phase, round);
    if (mismatch?.kind === "header")
      refused(`${label} does not start with the pending header (line ${mismatch.line})`);
    if (mismatch?.kind === "extra")
      refused(`${label} holds another pass or pending line (line ${mismatch.line})`);
  }
  const urls = new Set(receipts.map((receipt) => receipt.lines[0]));
  const inline = inlineFollowUps(response);
  for (const candidate of inline) urls.add(issueUrl(candidate, label));
  if (inline.length > 1) refused(`${label} holds ${inline.length} Follow-up issue lines`);
  if (urls.size > 1) refused(`${label} has receipts for ${urls.size} follow-up issues`);
  const [url] = urls;
  return url;
}

/** The line that binds a receipt to the pass response `id` (contract, Follow-up issues). */
export const receiptBinding = (id: string): string => `For: ${id}`;

/**
 * The receipt check of the replay: a receipt candidate, found by the start of its raw body alone, must be exactly the
 * `Follow-up issue:` line with an issue URL and the line `For: <id>` of the response `id`, with LF or CRLF line breaks
 * only; a malformed one refuses (`where` in the reason), never dropped. `land-check` checks the receipts of pending
 * responses with it too.
 */
export function checkReceipt(receipt: ReceiptCandidate, id: string, where: string): void {
  const bound = receiptBinding(id);
  checkBreaks(receipt.comment.body, where);
  if (receipt.lines.length !== 2 || receipt.lines[1] !== bound)
    refused(`${where} is not exactly its Follow-up issue line and the line ${bound}`);
  issueUrl(receipt.lines[0], where);
}

/**
 * The plan receipt (contract, Disposition gate): the deciding trusted plan review passed, and its one `Reviewed export:`
 * line, at the position of the review loop, names its round and the export `blob`. Returns that deciding record and
 * its round.
 */
export function checkPlanReceipt(
  issue: CommentSource,
  blob: string,
): { readonly deciding: DecidingRecord; readonly round: number } {
  const deciding = decidingRecord(issue, "plan");
  if (deciding?.verdict !== "pass")
    return refused(`plan review reads ${deciding?.verdict ?? "none"}, not pass`);
  const round = deciding.round ?? refused("the latest plan review names no round");
  planRoundReceipt(deciding.review.body, round, blob);
  return { deciding, round };
}

/**
 * The receipt of the plan review round comment `body` of round `round`: no unsafe markup or line break, one
 * `Reviewed export:` evidence line at the position of the review loop with a blank line before it, in its exact form,
 * and naming round `round`, and the export `blob` when it is given. Returns the blob that the line names.
 */
export function planRoundReceipt(body: string, round: number, blob?: string): string {
  checkMarkup(body, "plan review", round);
  // The field name decides what counts, so a malformed receipt is a second line, not prose.
  const receipts = evidenceLines(body).filter((entry) => entry.line.startsWith("Reviewed export:"));
  if (receipts.length !== 1)
    refused(`plan review round ${round} holds ${receipts.length} Reviewed export lines`);
  if (receiptIndex(body, round) !== receipts[0].index)
    refused(`plan review round ${round} holds its Reviewed export line at another position`);
  // The publisher puts a blank line before the receipt; an evidence line can also directly follow a heading.
  if (!isBlank(body.split(/\r\n|\r|\n/)[receipts[0].index - 1] ?? "x"))
    refused(
      `plan review round ${round} holds its Reviewed export line without a blank line before it`,
    );
  const receipt = RECEIPT_FIELD.exec(receipts[0].line);
  if (receipt === null)
    return refused(
      `plan review round ${round} holds a malformed Reviewed export line: ${receipts[0].line}`,
    );
  const [, reviewed, oid] = receipt;
  if (Number(reviewed) !== round || (blob !== undefined && oid !== blob))
    refused(
      blob === undefined
        ? `plan review round ${round} reviewed round ${reviewed} blob ${oid}, not round ${round}`
        : `plan review round ${round} reviewed round ${reviewed} blob ${oid}, not round ${round} blob ${blob}`,
    );
  return oid;
}

/** The plan record (contract, Disposition gate): the passing plan review of round k reviewed the export `blob`. */
function checkPlanRecord(issue: CommentSource, blob: string): void {
  const { deciding, round } = checkPlanReceipt(issue, blob);
  const record = singleRecord(
    deciding,
    `plan review round ${round} has no single record comment with a Plan pass line`,
    `the record of plan round ${round}`,
  );
  const pass = oneField(record.lines, PLAN_PASS_FIELD, "Plan pass");
  if (!COMPLETING_PLAN_ITEMS.has(Number(pass[1])) || Number(pass[2]) !== round)
    refused(`the Plan pass line reads item ${pass[1]}, round ${pass[2]}`);
  // A filing pass counts only from round 3 (contract, Plan pass item 3).
  if (filesFollowUp("plan", pass[1]) && round < 3)
    refused(`Plan pass item 3 counts only from round 3, not round ${round}`);
  checkResponse(
    deciding,
    record,
    round,
    "Plan pass",
    pass[0],
    "plan review",
    filesFollowUp("plan", pass[1]),
  );
}

/**
 * The code-review round comment `body` of round `round`: no unsafe markup or line break, and a `Reviewed head:` record
 * that names `head`. Returns that record.
 */
export function checkCodeRoundComment(body: string, round: number, head: string): ReviewedHead {
  checkMarkup(body, "code review", round);
  // The round comment names the head that it reviewed (contract, Code-review rounds); it must be the reviewed head.
  const reviewed =
    reviewedHead(body) ?? refused(`code review round ${round} holds no Reviewed head record`);
  if (reviewed.head !== head)
    refused(`code review round ${round} reviewed head ${reviewed.head}, not ${head}`);
  return reviewed;
}

/** The code record: the passing code review of round `round` landed `head` on the reviewed plan `blob`. */
function checkCodeRecord(
  issue: CommentSource,
  round: number,
  head: string,
  blob: string,
): ReadonlyArray<string> {
  const deciding = decidingRecord(issue, "code");
  if (deciding?.verdict !== "pass")
    return refused(`code review reads ${deciding?.verdict ?? "none"}, not pass`);
  const latest = deciding.round ?? refused("the latest code review names no round");
  if (latest !== round) refused(`the latest code review is round ${latest}, not ${round}`);
  checkCodeRoundComment(deciding.review.body, round, head);
  const record = singleRecord(
    deciding,
    `code review round ${round} has no single record comment with a Landing line`,
    `the record of code round ${round}`,
  );
  const landing = oneField(record.lines, LANDING_FIELD, "Landing");
  const reviewedPlan = oneField(record.lines, REVIEWED_PLAN_FIELD, "Reviewed plan");
  if (!LANDING_CODE_ITEMS.has(Number(landing[1])))
    refused(`the Landing line reads item ${landing[1]}, which does not land`);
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
    filesFollowUp("code", landing[1]),
  );
  return record.lines;
}

/** The lines of a Research subsection under `heading`, to the next heading of level 1 to 3. */
function subsection(research: string, heading: string): Array<string> {
  const raw = research.split("\n");
  const scan = blankFencedRegions(research, true).split("\n");
  const { count, first, end } = subsectionSpan(scan, heading);
  if (count === 0) refused(`the reviewed export has no ${heading}`);
  if (count > 1) refused(`the reviewed export has ${count} ${heading} headings`);
  const lines = raw.slice(first, end);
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
    if (isBlank(line) || (ids.length === 0 && PROSE_LINE.test(line))) return;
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

/** The reviewed export of the latest plan pass, from its blob, with the closures of its Goal in `nameWithOwner`. */
export interface PassExport {
  readonly plan: ParsedPlan;
  readonly blob: string;
  readonly closures: ReadonlyArray<string>;
  readonly nameWithOwner: string;
}

/** The field lines of a pass record, and the record comment of the window that already holds them. */
export interface PassRecord {
  readonly lines: ReadonlyArray<string>;
  readonly posted: IssueComment | undefined;
}

/**
 * Where the record lines `given` first differ from the built `lines`: `at line <n>, where the record reads <line>` or
 * `where the record ends`; undefined when they are the same.
 */
export function recordDifference(
  given: ReadonlyArray<string>,
  lines: ReadonlyArray<string>,
): string | undefined {
  const length = Math.max(given.length, lines.length);
  for (let index = 0; index < length; index += 1) {
    if (given[index] === lines[index]) continue;
    const built = lines[index];
    return built === undefined
      ? `at line ${index + 1}, where the record ends`
      : `at line ${index + 1}, where the record reads ${escapeControls(built)}`;
  }
  return undefined;
}

/**
 * The record comment of the `phase` pass of round `round` (contract, Disposition gate), built with the readers of the
 * gate: the one decision line of the completion response; for the code pass that lands, `Reviewed plan: blob <oid>` of
 * the reviewed export and one `Reopened: none (<id>)` line per rejected ID or part of its Dispositions list, in list
 * order; and the `Follow-up issue:` line of a filing pass. The record is returned only when the gate's own record checks
 * take it as the latest comment of `viewer`, appended unless the window holds it already; a record of the window with
 * other lines refuses, as it cannot be repaired.
 */
export function passRecord(
  source: CommentSource,
  viewer: string,
  phase: ReviewKind,
  round: number,
  exported: PassExport,
): PassRecord {
  const label = `${phase} review`;
  const deciding = decidingRecord(source, phase);
  if (deciding?.verdict !== "pass")
    return refused(`${label} reads ${deciding?.verdict ?? "none"}, not pass`);
  if (deciding.round !== round)
    refused(`the latest ${label} is round ${deciding.round ?? "none"}, not ${round}`);
  // The window of the review ends at the next review of either kind, so a record after that review counts for none.
  const trusted = trustedComments(source);
  if (trusted.length - trusted.indexOf(deciding.review) - 1 !== deciding.window.length)
    refused(`a later review follows ${label} round ${round}`);
  if (deciding.record === "ambiguous")
    return refused(`${label} round ${round} has two record candidates`);
  const posted = deciding.record === "none" ? undefined : deciding.record;
  const response = completionResponse(deciding, posted?.comment, round);
  if (typeof response === "string")
    return refused(`${label} round ${round} has no single completion response`);
  const decisions = decisionLines(response.body);
  if (decisions.length !== 1)
    refused(`the pass response to ${phase} round ${round} holds ${decisions.length} pass lines`);
  const [decision] = decisions;
  const lines = [decision];
  let files: boolean;
  let check: (checked: CommentSource) => void;
  if (phase === "plan") {
    const pass =
      PLAN_PASS_FIELD.exec(decision) ??
      refused(`the pass response to plan round ${round} holds no Plan pass line`);
    files = filesFollowUp("plan", pass[1]);
    check = (checked) => checkPlanRecord(checked, exported.blob);
  } else {
    const landing =
      LANDING_FIELD.exec(decision) ??
      refused(`the pass response to code round ${round} holds no Landing line`);
    files = filesFollowUp("code", landing[1]);
    const research = exported.plan.sections.get("Research") ?? "";
    const { closures, nameWithOwner } = exported;
    const inventory = findingInventory(research, closures, nameWithOwner);
    const list = dispositionList(research, inventory, closures, nameWithOwner);
    lines.push(`Reviewed plan: blob ${exported.blob}`);
    for (const entry of list)
      if (entry.kind === "rejected") lines.push(`Reopened: none (${entry.id})`);
    check = (checked) =>
      checkReopened(checkCodeRecord(checked, round, landing[2], exported.blob), list);
  }
  if (files) {
    const where = `the pass response to ${phase} round ${round}`;
    const receipts = filingReceipts(deciding, response, posted?.comment);
    lines.push(
      filingEvidence(response, receipts, phase, String(round), where) ??
        refused(`${where} files a follow-up issue, and no receipt names its URL`),
    );
  }
  if (posted !== undefined) {
    const difference = recordDifference(posted.lines, lines);
    if (difference !== undefined)
      refused(`comment ${posted.comment.fullDatabaseId} differs from the record ${difference}`);
    check(source);
    return { lines, posted: posted.comment };
  }
  // The record as the viewer's next comment: dated no earlier than any comment, and last in the thread order.
  const createdAt = source.comments.reduce(
    (latest, comment) =>
      Date.parse(comment.createdAt) > Date.parse(latest) ? comment.createdAt : latest,
    deciding.review.createdAt,
  );
  const next: IssueComment = {
    fullDatabaseId: "0",
    body: `${lines.join("\n")}\n`,
    createdAt,
    author: { login: viewer },
  };
  check({ assignees: source.assignees, comments: [...source.comments, next] });
  return { lines, posted: undefined };
}

/**
 * The exit status of each mapped row from the results file, whose lines end with LF or CRLF: one validated pair per row,
 * in the order of `rows`.
 */
function readResults(
  text: string,
  header: string,
  rows: ReadonlyArray<{ readonly id: string }>,
): Array<{ readonly id: string; readonly status: number }> {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== header) refused(`the results file is for ${lines[0]}, not ${header}`);
  const statuses = new Map<string, number>();
  const mapped = new Set(rows.map((entry) => entry.id));
  lines.forEach((line, index) => {
    // A blank line holds only spaces and tabs; a no-break space is text, so its line refuses.
    if (index === 0 || isBlank(line)) return;
    const match = RESULT_LINE.exec(line);
    if (match === null || Number(match[2]) > 255)
      return refused(`results line ${index + 1} is not <row> <status>: ${line}`);
    const [, row, status] = match;
    if (!mapped.has(row)) refused(`results name row ${row}, which the map lacks`);
    if (statuses.has(row)) refused(`results name row ${row} twice`);
    statuses.set(row, Number(status));
  });
  return rows.map(({ id }) => {
    const status = statuses.get(id);
    return status === undefined ? refused(`results miss row ${id}`) : { id, status };
  });
}

/**
 * The bytes of a file option, at most `limit` bytes. `bytes` is its path as one character per byte, as `plan export`
 * writes it, so a path that is not UTF-8 opens; `file` is its text for messages. The file opens without blocking where
 * the host supports it, so a named pipe without a writer refuses as no regular file and does not wait. A size above
 * the limit refuses before any read, and the read stops one byte after the limit, whatever size the file reported.
 */
export function readBoundedFile(file: string, bytes: string, limit: number): Buffer {
  let fd: number | undefined;
  try {
    const nonBlocking = process.platform === "win32" ? 0 : fs.constants.O_NONBLOCK;
    fd = fs.openSync(Buffer.from(bytes, "latin1"), fs.constants.O_RDONLY | nonBlocking);
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) refused(`${file} is not a regular file`);
    if (stats.size > limit)
      refused(`${file} holds ${stats.size} bytes, more than the ${limit} that the gate reads`);
    // The first buffer takes the reported size and one more byte; it grows only when more bytes arrive, and never past
    // one byte after the limit.
    let data = Buffer.allocUnsafe(stats.size + 1);
    let length = 0;
    for (;;) {
      if (length === data.length) {
        if (length > limit) break;
        const grown = Buffer.allocUnsafe(Math.min(length * 2, limit + 1));
        data.copy(grown, 0, 0, length);
        data = grown;
      }
      const read = fs.readSync(fd, data, length, data.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > limit) refused(`${file} holds more than the ${limit} bytes that the gate reads`);
    return data.subarray(0, length);
  } catch (error) {
    if (error instanceof PlanRefusal) throw error;
    return refused(
      `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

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

/**
 * The reviewed export `file` (its path as one character per byte in `bytes`), which must have the Git blob ID `blob`
 * in the object format whose ID length `blob` has, checked before any parsing and read as written.
 */
export function reviewedExport(file: string, bytes: string, blob: string): ParsedPlan {
  const exportBytes = readBoundedFile(file, bytes, EXPORT_LIMIT);
  // The Git blob ID of the export bytes, as `git hash-object --no-filters` gives it.
  const exportBlob = createHash(blob.length === 40 ? "sha1" : "sha256")
    .update(`blob ${exportBytes.length}\0`)
    .update(exportBytes)
    .digest("hex");
  if (exportBlob !== blob) refused(`${file} has blob ${exportBlob}, not ${blob}`);
  return strictPlan(exportBytes.toString("utf8"), "the reviewed export");
}

/**
 * A plan text as written, after the checks before any parsing: no line break that the line reader and GitHub can read
 * in different places and no HTML, so that no markup can hide its sections.
 */
export function strictPlan(text: string, label: string): ParsedPlan {
  checkPlanText(text, label);
  return rawPlan(text, label);
}

/**
 * The refusal of an edit or a plan round of a gated body that `strictPlan` refused with `message`: the reason that the
 * disposition gate would give, without the gate's own prefix.
 */
export function gatedBodyRefusal(message: string): string {
  const reason = message.startsWith(DISPOSITIONS_REFUSED)
    ? message.slice(DISPOSITIONS_REFUSED.length)
    : message;
  return `the disposition gate refuses this body: ${reason}`;
}

/** The outcome of one ID or rejected part of the Dispositions list, from the statuses of its mapped rows. */
export type DispositionOutcome =
  | { readonly id: string; readonly kind: "rejected"; readonly evidence: string }
  | { readonly id: string; readonly kind: "fixed" | "open"; readonly rows: ReadonlyArray<string> };

/**
 * The checks of `plan dispositions` (contract, Disposition gate), without output: the reviewed export, the plan and its
 * reviewed work, the plan and code records, the checkout, and the map. `paths` holds the file options as bytes, one
 * character per byte. Without a results file it returns the mapped rows; with one, also the status of each row and the
 * outcome of each ID and part, the open ones with their failed rows. Each failure is a refusal that `refusal` makes.
 */
export const replayDispositions = Effect.fn("plan.replayDispositions")(function* (
  gate: GateArguments,
  paths: GateArguments,
) {
  // Every git call reads the repository, work tree, and index of the working folder, so no variable may move them.
  const override = GIT_OVERRIDES.find((name) => process.env[name] !== undefined);
  if (override !== undefined)
    return yield* refusal(
      `the environment sets ${override}; run the gate without it, in the reviewed checkout`,
    );
  // Git 2.45 is the first that honors `GIT_NO_LAZY_FETCH`; an older Git could fetch a missing object of a partial clone
  // during a read, so it refuses before any other git call.
  yield* requireGit(45, "the disposition gate");
  // a. The reviewed export: its commands and reviewed work are the bytes that the blob ID names.
  const exported = yield* attempt(() =>
    reviewedExport(gate.exportFile, paths.exportFile, gate.blob),
  );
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
  const live = yield* attempt(() => strictPlan(issue.body, `plan #${issue.number}`));
  // c. The gate rule.
  const acceptance = acceptanceRows(exported, issue.number);
  const { closures, launcher } = yield* attempt(() =>
    gateClosures(exported, acceptance, issue.number, nameWithOwner),
  );
  if (launcher === CHECKOUT_LAUNCHER && !(yield* isKitCheckout()))
    return yield* refusal(
      `the gate row calls ${CHECKOUT_LAUNCHER}, which only the checkout of docks-kit holds; call the installed docks-kit`,
    );
  // d. No edit of reviewed work after the reviewed export, except a Steps edit that needs no round, a Research edit
  // that keeps the finding lists, and a delegation line removal after a parent event ended the grant.
  let changes = reviewedWorkChanges(exported, live, false);
  if (changes.includes("Goal") && delegationLinesRemovedOnly(exported, live)) {
    const grant = yield* readGrantState(issue, exported.sections.get("Goal") ?? "");
    if (grant.line.startsWith("grant: ended by parent "))
      changes = reviewedWorkChanges(exported, live, true);
  }
  if (changes.includes("Research") && keepsFindingLists(exported, live))
    changes = changes.filter((name) => name !== "Research");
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
  if (gate.resultsFile === undefined || paths.resultsFile === undefined)
    return { values, header, closures, rows, results: undefined };
  const { resultsFile } = gate;
  const resultsBytes = paths.resultsFile;
  const resultsText = (yield* attempt(() =>
    readBoundedFile(resultsFile, resultsBytes, RESULTS_LIMIT),
  )).toString("utf8");
  const statuses = yield* attempt(() => readResults(resultsText, header, rows));
  const statusOf = new Map(statuses.map(({ id, status }) => [id, status]));
  const outcomes: ReadonlyArray<DispositionOutcome> = entries.map((entry) => {
    if (entry.kind === "rejected") return entry;
    const failed = entry.rows.filter((row) => statusOf.get(row) !== 0);
    return failed.length > 0
      ? { id: entry.id, kind: "open", rows: failed }
      : { id: entry.id, kind: "fixed", rows: entry.rows };
  });
  return { values, header, closures, rows, results: { statuses, outcomes } };
});

export const dispositions = Effect.fn("plan.dispositions")(function* (args: ReadonlyArray<string>) {
  const gate = yield* attempt(() => parseArguments(args));
  // The file options as bytes, so that a path that is not UTF-8 opens.
  const recovered = yield* argumentBytes(args);
  if (!recovered.ok) return yield* refusal(recovered.cause);
  const paths = yield* attempt(() => parseArguments(recovered.value));
  const { values, header, closures, rows, results } = yield* replayDispositions(gate, paths);
  yield* printLine(`dispositions: ${values}`);
  yield* printLine(`closes: ${closures.join(", ")}`);
  if (results === undefined) {
    for (const row of rows) yield* printLine(`row ${row.id}: ${row.command}`);
    yield* printLine(RUN_INSTRUCTION);
    yield* printLine(header);
    return;
  }
  for (const { id, status } of results.statuses)
    yield* printLine(`row ${id}: ${status === 0 ? "pass" : `fail (status ${status})`}`);
  for (const outcome of results.outcomes)
    yield* printLine(
      outcome.kind === "rejected"
        ? `${outcome.id} rejected: ${escapeControls(outcome.evidence)}`
        : `${outcome.id} ${outcome.kind}: ${outcome.rows.join(", ")}`,
    );
  const { outcomes } = results;
  const open = outcomes.filter((outcome) => outcome.kind === "open").length;
  if (open > 0)
    return yield* refuse(`dispositions: ${open} of ${outcomes.length} IDs and parts open`);
  yield* printLine(
    `dispositions: ${outcomes.length} of ${outcomes.length} IDs and parts fixed or rejected`,
  );
});
