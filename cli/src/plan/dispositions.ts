import { createHash } from "node:crypto";
import fs from "node:fs";

import { Effect } from "effect";

import {
  isFlagProblem,
  NO_VALUE,
  parseIssueNumber,
  readFlags,
  ROUND_NUMBER,
  valuesAt,
  type FlagRules,
  type FlagValues,
} from "./args";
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
  parseRawPlan,
  REPOSITORY_NAME,
  reviewedWorkChanges,
  STEPS_HEADER,
  fenceOpener,
  fenceScan,
  subsectionSpan,
  token,
  spanContent,
  type ParsedPlan,
} from "./records";
import {
  commentDoc,
  completionResponse,
  decidingRecord,
  decisionLines,
  documentOf,
  filingReceipts,
  FOLLOW_UP_FIELD,
  followUpUrl,
  inlineFollowUps,
  isField,
  LANDING_FIELD,
  lineBreakCharacter,
  parseReceipt,
  pendingResponseMismatch,
  PLAN_PASS_FIELD,
  RECEIPT_FIELD,
  receiptBinding,
  receiptIndex,
  reviewedHead,
  REOPENED_FIELD,
  REVIEWED_PLAN_FIELD,
  trustedComments,
  unsafeMarkup,
  type CommentDocument,
  type CommentSource,
  type Decision,
  type DecidingRecord,
  type ReviewedHead,
  type ReceiptCandidate,
  type ReviewKind,
} from "./reviews";
import { checkCheckout } from "./checkoutProof";
import { escapeControls, gateReason, refusal, refused, requireGit, runGit } from "./gateGit";
import { attempt, field, PlanRefusal, type IssueComment, type PlanIssue } from "./types";

const USAGE =
  "dispositions requires an issue, --export, --head, --export-blob, --round, and --list or --results";
export const DISPOSITIONS_FLAGS: FlagRules = {
  "--export": { required: true },
  "--head": { format: OBJECT_ID, required: true },
  "--export-blob": { format: OBJECT_ID, required: true },
  "--round": { format: ROUND_NUMBER, required: true },
  "--results": {},
  "--list": { takesNoValue: true },
};

const PLAN_FILING_ITEM = 3;
const CODE_FILING_ITEM = 4;

const COMPLETING_PLAN_ITEMS: ReadonlySet<number> = new Set([1, PLAN_FILING_ITEM]);
const LANDING_CODE_ITEMS: ReadonlySet<number> = new Set([1, CODE_FILING_ITEM]);

const filesFollowUp = (phase: ReviewKind, item: string): boolean =>
  Number(item) === (phase === "plan" ? PLAN_FILING_ITEM : CODE_FILING_ITEM);

export const completesPlanPass = (item: string, round: number): boolean =>
  COMPLETING_PLAN_ITEMS.has(Number(item)) && !(filesFollowUp("plan", item) && round < 3);

const SINGLE_FIELDS: ReadonlyArray<readonly [string, RegExp]> = [
  ["Reviewed export", RECEIPT_FIELD],
  ["Plan pass", PLAN_PASS_FIELD],
  ["Landing", LANDING_FIELD],
  ["Reviewed plan", REVIEWED_PLAN_FIELD],
  ["Follow-up issue", FOLLOW_UP_FIELD],
];
const RUN_INSTRUCTION =
  "run these rows with the Bash tool and write the results file: the header line, then one <row> <status> line per row";

const PROSE_LINE = /^[\p{L}`(]/u;

const EXPORT_LIMIT = 262_144;
const RESULTS_LIMIT = 65_536;
const INVENTORY_ITEM = /^- `([^`]+)` \S/;
const ISSUE = String.raw`(?:(${REPOSITORY_NAME}))?#(\d+)`;
const FINDING_ID = new RegExp(String.raw`^${ISSUE}-[A-Za-z0-9._/-]+$`);
const REJECTED_PART = new RegExp(String.raw`^${ISSUE}/[A-Za-z0-9._-]+$`);

const ROW = "[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?";
const PLAIN_ID = new RegExp(`^${ROW}$`);
const DISPOSITION = new RegExp(
  String.raw`^- \x60([^\x60]+)\x60 (?:fixed: (${ROW}(?:, ${ROW})*)|rejected: (\S.*))$`,
);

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

const gateCommand = (number: number, launcher: string): string =>
  `(: "\${R:?reviewed head}" "\${S:?export blob}" "\${K:?code round}"; D=$(git rev-parse --git-path docks-review) && ${launcher} plan dispositions ${number} --export "$D/plan-${number}-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-${number}-results.txt")`;
const CHECKOUT_LAUNCHER = "./docks-kit";
const GATE_LAUNCHERS = ["docks-kit", CHECKOUT_LAUNCHER];

const HELPER_NAME = /docks-kit\s+plan\s+dispositions/;

const CONTAINER_RUN = /^(?:[ \t]|>|(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t]|$))*/;

const holdsFence = (line: string): boolean =>
  fenceOpener(line.replace(CONTAINER_RUN, ""), "strict") !== undefined;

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

function checkBreaks(text: string, label: string): void {
  const line = lineBreakCharacter(text);
  if (line !== undefined)
    refused(`${label} holds a line break other than LF or CRLF: line ${line}`);
}

export interface GateArguments {
  readonly issue: string;
  readonly exportFile: string;
  readonly head: string;

  readonly blob: string;
  readonly round: number;

  readonly resultsFile: string | undefined;
}

function gateArguments(issue: string, { values }: FlagValues): GateArguments {
  return {
    issue,
    exportFile: values.get("--export") ?? "",
    head: values.get("--head") ?? "",
    blob: values.get("--export-blob") ?? "",
    round: Number(values.get("--round")),
    resultsFile: values.get("--results"),
  };
}

export function cellCommand(cell: string): string | undefined {
  const spans = codeSpans(cell);
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === cell.length
    ? spanContent(spans[0].text)
    : undefined;
}

interface AcceptanceRow {
  readonly id: string;
  readonly cell: string;
  readonly command: string | undefined;
  readonly launcher: string | undefined;
}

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

const rowId = (row: ReadonlyArray<string>): string => row[0] ?? "";

const issueIdentity = (owner: string | undefined, number: string, nameWithOwner: string): string =>
  `${(owner ?? nameWithOwner).toLowerCase()}#${number}`;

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

function gateClosures(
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

function oneField(lines: ReadonlyArray<string>, pattern: RegExp, name: string): RegExpExecArray {
  const matches = lines
    .map((line) => pattern.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  if (matches.length !== 1) refused(`the record holds ${matches.length} ${name} lines`);
  return matches[0];
}

function checkMarkup(body: string | CommentDocument, label: string, round: number): void {
  const doc = documentOf(body);
  checkBreaks(doc.body, `${label} round ${round}`);
  const markup = unsafeMarkup(doc);
  if (markup !== undefined)
    refused(`${label} round ${round} holds markup that can hide an example: line ${markup}`);
}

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
  const responseDoc = commentDoc(response);
  checkBreaks(response.body, `the pass response to ${phase} round ${round}`);
  const disagree = `the pass response to ${phase} round ${round} does not agree with its record`;
  if (unsafeMarkup(responseDoc) !== undefined) refused(disagree);

  const lines = decisionLines(responseDoc);
  if (lines.length !== 1 || lines[0] !== line) refused(disagree);

  const receipts = filingReceipts(deciding, response, record.comment);
  const receiptLabel = (receipt: { readonly comment: IssueComment }): string =>
    `the receipt ${receipt.comment.fullDatabaseId} after the pass response to ${phase} round ${round}`;
  if (!files) {
    if (receipts.length > 0)
      refused(`${receiptLabel(receipts[0])} follows a pass that files no follow-up issue`);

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

const issueUrl = (candidate: string, where: string): string => {
  if (followUpUrl(candidate) === undefined)
    refused(`${where} holds ${escapeControls(candidate)}, which names no issue URL`);
  return candidate;
};

export function verifiedReceipts(
  receipts: ReadonlyArray<ReceiptCandidate>,
  id: string,
  whereOf: (receipt: ReceiptCandidate) => string,
  multipleMessage: (count: number) => string,
): { readonly first: ReceiptCandidate | undefined; readonly lines: Set<string> } {
  const lines = new Set<string>();
  for (const receipt of receipts) {
    checkReceipt(receipt, id, whereOf(receipt));
    lines.add(receipt.lines[0]);
  }
  if (lines.size > 1) refused(multipleMessage(lines.size));
  return { first: receipts[0], lines };
}

function filingEvidence(
  response: IssueComment,
  receipts: ReadonlyArray<ReceiptCandidate>,
  phase: "plan" | "code",
  round: string,
  label: string,
): string | undefined {
  const { lines: urls } = verifiedReceipts(
    receipts,
    response.fullDatabaseId,
    (receipt) => `the receipt ${receipt.comment.fullDatabaseId} after ${label}`,
    (count) => `${label} has receipts for ${count} follow-up issues`,
  );

  if (receipts.length > 0) {
    const mismatch = pendingResponseMismatch(response.body, phase, round);
    if (mismatch?.kind === "header")
      refused(`${label} does not start with the pending header (line ${mismatch.line})`);
    if (mismatch?.kind === "extra")
      refused(`${label} holds another pass or pending line (line ${mismatch.line})`);
  }
  const inline = inlineFollowUps(response);
  for (const candidate of inline) urls.add(issueUrl(candidate, label));
  if (inline.length > 1) refused(`${label} holds ${inline.length} Follow-up issue lines`);
  if (urls.size > 1) refused(`${label} has receipts for ${urls.size} follow-up issues`);
  const [url] = urls;
  return url;
}

function checkReceipt(receipt: ReceiptCandidate, id: string, where: string): void {
  const parsed = parseReceipt(receipt, id);
  switch (parsed.kind) {
    case "line-break":
      refused(`${where} holds a line break other than LF or CRLF: line ${parsed.line}`);
      break;
    case "malformed-shape":
      refused(
        `${where} is not exactly its Follow-up issue line and the line ${receiptBinding(id)}`,
      );
      break;
    case "malformed-url":
      refused(`${where} holds ${escapeControls(parsed.candidate)}, which names no issue URL`);
      break;
    case "valid":
      break;
  }
}

export function checkPlanReceipt(
  issue: CommentSource,
  blob: string,
): { readonly deciding: DecidingRecord; readonly round: number } {
  const deciding = decidingRecord(issue, "plan");
  if (deciding?.verdict !== "pass")
    return refused(`plan review reads ${deciding?.verdict ?? "none"}, not pass`);
  const round = deciding.round ?? refused("the latest plan review names no round");
  planRoundReceipt(commentDoc(deciding.review), round, blob);
  return { deciding, round };
}

export function planRoundReceipt(
  body: string | CommentDocument,
  round: number,
  blob?: string,
): string {
  const doc = documentOf(body);
  checkMarkup(doc, "plan review", round);

  const receipts = doc.evidence.filter((entry) => entry.line.startsWith("Reviewed export:"));
  if (receipts.length !== 1)
    refused(`plan review round ${round} holds ${receipts.length} Reviewed export lines`);
  if (receiptIndex(doc, round) !== receipts[0].index)
    refused(`plan review round ${round} holds its Reviewed export line at another position`);

  if (!isBlank(doc.lines[receipts[0].index - 1] ?? "x"))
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

export function checkCodeRoundComment(
  body: string | CommentDocument,
  round: number,
  head: string,
): ReviewedHead {
  const doc = documentOf(body);
  checkMarkup(doc, "code review", round);

  const reviewed =
    reviewedHead(doc) ?? refused(`code review round ${round} holds no Reviewed head record`);
  if (reviewed.head !== head)
    refused(`code review round ${round} reviewed head ${reviewed.head}, not ${head}`);
  return reviewed;
}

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
  checkCodeRoundComment(commentDoc(deciding.review), round, head);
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
      throw refusal(`inventory line ${index + 1} is not a finding item: ${line}`);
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
      throw refusal(`Dispositions line ${index + 1} is not a disposition: ${line}`);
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

function mappedRows(
  exported: ParsedPlan,
  rows: ReadonlyArray<AcceptanceRow>,
  entries: ReadonlyArray<Disposition>,
): Array<{ readonly id: string; readonly command: string }> {
  const named = new Set(entries.flatMap((entry) => (entry.kind === "fixed" ? entry.rows : [])));

  const byId = new Map<string, Array<AcceptanceRow>>();
  for (const row of rows) {
    const same = byId.get(row.id);
    if (same === undefined) byId.set(row.id, [row]);
    else same.push(row);
  }
  const stepsById = new Map<string, Array<ParsedPlan["steps"][number]>>();
  for (const step of exported.steps)
    for (const id of new Set(codeSpans(step.doneWhen).map((span) => spanContent(span.text)))) {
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

function checkReopened(
  recordLines: ReadonlyArray<string>,
  entries: ReadonlyArray<Disposition>,
): void {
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

export interface PassExport {
  readonly plan: ParsedPlan;
  readonly blob: string;
  readonly closures: ReadonlyArray<string>;
  readonly nameWithOwner: string;
}

export interface PassRecord {
  readonly lines: ReadonlyArray<string>;
  readonly posted: IssueComment | undefined;
}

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

  const trusted = trustedComments(source);
  if (trusted.length - trusted.indexOf(deciding.review) - 1 !== deciding.window.length)
    refused(`a later review follows ${label} round ${round}`);
  if (deciding.record === "ambiguous")
    return refused(`${label} round ${round} has two record candidates`);
  const posted = deciding.record === "none" ? undefined : deciding.record;
  const response = completionResponse(deciding, posted?.comment, round);
  if (typeof response === "string")
    return refused(`${label} round ${round} has no single completion response`);
  const decisions = decisionLines(commentDoc(response));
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
    if (index === 0 || isBlank(line)) return;
    const match = RESULT_LINE.exec(line);
    if (match === null || Number(match[2]) > 255)
      throw refusal(`results line ${index + 1} is not <row> <status>: ${line}`);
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

export function readBoundedFile(file: string, bytes: string, limit: number): Buffer {
  let fd: number | undefined;
  try {
    const nonBlocking = process.platform === "win32" ? 0 : fs.constants.O_NONBLOCK;
    fd = fs.openSync(Buffer.from(bytes, "latin1"), fs.constants.O_RDONLY | nonBlocking);
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) refused(`${file} is not a regular file`);
    if (stats.size > limit)
      refused(`${file} holds ${stats.size} bytes, more than the ${limit} that the gate reads`);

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

const checkoutRoot = Effect.fn("plan.dispositions.checkoutRoot")(function* () {
  return Buffer.from(
    (yield* runGit(["rev-parse", "--show-toplevel"], "latin1")).replace(/\n$/, ""),
    "latin1",
  );
});

const isKitCheckout = Effect.fn("plan.dispositions.isKitCheckout")(function* (root: Buffer) {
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

export function reviewedExport(file: string, bytes: string, blob: string): string {
  const exportBytes = readBoundedFile(file, bytes, EXPORT_LIMIT);

  const exportBlob = createHash(blob.length === 40 ? "sha1" : "sha256")
    .update(`blob ${exportBytes.length}\0`)
    .update(exportBytes)
    .digest("hex");
  if (exportBlob !== blob) refused(`${file} has blob ${exportBlob}, not ${blob}`);
  return exportBytes.toString("utf8");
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

type DispositionOutcome =
  | { readonly id: string; readonly kind: "rejected"; readonly evidence: string }
  | { readonly id: string; readonly kind: "fixed" | "open"; readonly rows: ReadonlyArray<string> };

export interface VerifiedDispositionsContext {
  readonly issue: PlanIssue;
  readonly nameWithOwner: string;
  readonly exported: ParsedPlan;
  readonly live: ParsedPlan;
  readonly closures: ReadonlyArray<string>;
}

export const replayDispositions = Effect.fn("plan.replayDispositions")(function* (
  gate: GateArguments,
  paths: GateArguments,
  verified?: VerifiedDispositionsContext,
) {
  const override = GIT_OVERRIDES.find((name) => process.env[name] !== undefined);
  if (override !== undefined)
    return yield* refusal(
      `the environment sets ${override}; run the gate without it, in the reviewed checkout`,
    );

  yield* requireGit(45, "the disposition gate");

  const exported =
    verified?.exported ??
    (yield* attempt(() =>
      strictPlan(
        reviewedExport(gate.exportFile, paths.exportFile, gate.blob),
        "the reviewed export",
      ),
    ));

  let issue: PlanIssue;
  let nameWithOwner: string;
  let live: ParsedPlan;
  if (verified !== undefined) {
    ({ issue, nameWithOwner, live } = verified);
  } else {
    const number = yield* attempt(() => parseIssueNumber(gate.issue)).pipe(
      Effect.mapError((error) => refusal(error.message)),
    );
    ({ issue } = yield* readSnapshot(number, { comments: true, parent: true }).pipe(
      Effect.catchTags({
        GhError: (error) => Effect.fail(refusal(error.message)),
        GraphqlError: (error) => Effect.fail(refusal(error.message)),
      }),
    ));
    if (!contractVersion(issue.body))
      return yield* refusal(`unreadable plan contract: #${issue.number}`);
    ({ nameWithOwner } = yield* currentRepository());
    live = yield* attempt(() => strictPlan(issue.body, `plan #${issue.number}`));
  }

  const acceptance = acceptanceRows(exported, issue.number);
  const { closures, launcher } = yield* attempt(() =>
    gateClosures(exported, acceptance, issue.number, nameWithOwner),
  );
  let sharedTop: Buffer | undefined;
  if (launcher === CHECKOUT_LAUNCHER) {
    sharedTop = yield* checkoutRoot();
    if (!(yield* isKitCheckout(sharedTop)))
      return yield* refusal(
        `the gate row calls ${CHECKOUT_LAUNCHER}, which only the checkout of docks-kit holds; call the installed docks-kit`,
      );
  }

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

  yield* attempt(() => checkPlanRecord(issue, gate.blob));
  const codeRecord = yield* attempt(() => checkCodeRecord(issue, gate.round, gate.head, gate.blob));

  yield* checkCheckout(gate.head, sharedTop);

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
  const [issue, ...rest] = args;
  const flags = readFlags(rest, DISPOSITIONS_FLAGS);
  if (issue === undefined || issue.startsWith("--")) return yield* refuse(USAGE);
  if (isFlagProblem(flags) && flags.kind === "no value")
    return yield* refuse(`dispositions: ${flags.flag} ${NO_VALUE}`);
  if (
    isFlagProblem(flags) ||
    flags.missing.length > 0 ||
    flags.switches.has("--list") === flags.values.has("--results")
  )
    return yield* refuse(USAGE);
  if (flags.firstMalformed !== undefined)
    return yield* refuse(`dispositions: ${flags.firstMalformed} is malformed`);
  const gate = gateArguments(issue, flags);

  const recovered = yield* argumentBytes(args);
  if (!recovered.ok) return yield* refusal(recovered.cause);
  const paths = gateArguments(recovered.value[0], valuesAt(flags, recovered.value.slice(1)));
  const { values, header, closures, rows, results } = yield* replayDispositions(gate, paths);
  yield* printLine(`dispositions: ${values}`);
  yield* printLine(`closes: ${closures.join(", ")}`);
  if (results === undefined) {
    for (const row of rows) yield* printLine(`row ${row.id}: ${row.command}`);
    yield* printLine(RUN_INSTRUCTION);
    yield* printLine(header);
    return undefined;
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
  return undefined;
});
