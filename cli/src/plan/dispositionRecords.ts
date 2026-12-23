import {
  commentDoc,
  documentOf,
  receiptIndex,
  unsafeMarkup,
  type CommentDocument,
} from "./commentDoc";
import {
  DISPOSITIONS_REFUSED,
  escapeControls,
  refusal as makeRefusal,
  refused,
  REPOSITORY_NAME,
  spanContent,
  token,
} from "./core";
import { blankFencedRegions, codeSpans, fenceOpener, isBlank, subsectionSpan } from "./markdown";
import type { ParsedPlan } from "./records";
import type { ReviewKind } from "./reviewVerdict";
import {
  completionResponse,
  decidingRecord,
  decisionLines,
  filingReceipts,
  FOLLOW_UP_FIELD,
  followUpUrl,
  inlineFollowUps,
  isField,
  LANDING_FIELD,
  parseReceipt,
  pendingResponseMismatch,
  PLAN_PASS_FIELD,
  RECEIPT_FIELD,
  receiptBinding,
  REOPENED_FIELD,
  REVIEWED_PLAN_FIELD,
  reviewedHead,
  trustedComments,
  type CommentSource,
  type DecidingRecord,
  type Decision,
  type ReceiptCandidate,
  type ReviewedHead,
} from "./reviews";
import { checkBreaks, issueIdentity, type AcceptanceRow } from "./strictPlan";
import type { IssueComment } from "./types";

const refusal = (reason: string) => makeRefusal(reason, DISPOSITIONS_REFUSED);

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

const PROSE_LINE = /^[\p{L}`(]/u;
const INVENTORY_ITEM = /^- `([^`]+)` \S/;
const ISSUE = String.raw`(?:(${REPOSITORY_NAME}))?#(\d+)`;
const FINDING_ID = new RegExp(String.raw`^${ISSUE}-[A-Za-z0-9._/-]+$`);
const REJECTED_PART = new RegExp(String.raw`^${ISSUE}/[A-Za-z0-9._-]+$`);

const ROW = "[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?";
const DISPOSITION = new RegExp(
  String.raw`^- \x60([^\x60]+)\x60 (?:fixed: (${ROW}(?:, ${ROW})*)|rejected: (\S.*))$`,
);

const RESULT_LINE = /^(\S+) (0|[1-9][0-9]{0,2})$/;
const CONTAINER_RUN = /^(?:[ \t]|>|(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t]|$))*/;

const holdsFence = (line: string): boolean =>
  fenceOpener(line.replace(CONTAINER_RUN, ""), "strict") !== undefined;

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
  const urls = new Set<string>();
  for (const receipt of receipts) {
    checkReceipt(
      receipt,
      response.fullDatabaseId,
      `the receipt ${receipt.comment.fullDatabaseId} after ${label}`,
    );
    urls.add(receipt.lines[0]);
  }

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

export function checkPlanRecord(issue: CommentSource, blob: string): void {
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

export function checkCodeRecord(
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

export function findingInventory(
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

export function dispositionList(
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

export function mappedRows(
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

export function checkReopened(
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

interface PassRecord {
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

export function readResults(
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
