import {
  commentDoc,
  documentOf,
  evidenceLines,
  isManagerResponseHeading,
  lineBreakCharacter,
  recordLines,
  responseBoundary,
  textLines,
  type CommentDocument,
} from "./commentDoc";
import { REPOSITORY_NAME } from "./core";
import { isBlank } from "./markdown";
import { OBJECT_ID_SOURCE } from "./objectId";
import {
  blockHeadingKind,
  parseReviewComment,
  type ReviewKind,
  type Verdict,
} from "./reviewVerdict";
import type { IssueComment } from "./types";

export {
  blockHiddenExample,
  commentDocument,
  evidenceLines,
  receiptIndex,
  reviewPart,
  unsafeMarkup,
} from "./commentDoc";
export {
  parseReviewComment,
  ratedPlanFinding,
  type ReviewKind,
  type Verdict,
} from "./reviewVerdict";

export interface CommentSource {
  readonly assignees: ReadonlyArray<{ readonly login: string }>;
  readonly comments: ReadonlyArray<IssueComment>;
}

export function trustedComments(issue: CommentSource): Array<IssueComment> {
  const owners = issue.assignees;
  if (owners.length !== 1) return [];
  return issue.comments
    .map((comment, index) => ({ comment, index }))
    .sort(
      (a, b) =>
        Date.parse(a.comment.createdAt) - Date.parse(b.comment.createdAt) || a.index - b.index,
    )
    .map(({ comment }) => comment)
    .filter((comment) => comment.author?.login === owners[0].login);
}

export function reviewVerdicts(issue: CommentSource): Partial<Record<ReviewKind, Verdict>> {
  const verdicts: Partial<Record<ReviewKind, Verdict>> = {};
  for (const comment of trustedComments(issue)) {
    const review = parseReviewComment(commentDoc(comment));
    if (review) verdicts[review.kind] = review.verdict;
  }
  return verdicts;
}

export const RECEIPT_FIELD = new RegExp(
  `^Reviewed export: plan-review round ([0-9]+) blob (${OBJECT_ID_SOURCE})$`,
);
export const PLAN_PASS_FIELD = /^Plan pass: item ([0-9]+), round ([0-9]+)$/;
export const LANDING_FIELD = new RegExp(
  `^Landing: Code pass item ([0-9]+), reviewed head (${OBJECT_ID_SOURCE})$`,
);
export const REVIEWED_PLAN_FIELD = new RegExp(`^Reviewed plan: blob (${OBJECT_ID_SOURCE})$`);
export const REOPENED_FIELD = /^Reopened: none \(([A-Za-z0-9#/._-]+)\)$/;

export const FOLLOW_UP_FIELD = /^Follow-up issue:/;
const FOLLOW_UP_PREFIX = "Follow-up issue: ";

export function followUpUrl(line: string): string | undefined {
  if (!line.startsWith(FOLLOW_UP_PREFIX)) return undefined;
  const value = line.slice(FOLLOW_UP_PREFIX.length);
  return /[\u2028\u2029]/.test(value) || !isIssueUrl(value) ? undefined : value;
}

const ISSUE_PATH = new RegExp(String.raw`^\/${REPOSITORY_NAME}\/issues\/[1-9][0-9]*$`);

export function isIssueUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.href === value &&
    value === `https://${url.hostname}${url.pathname}` &&
    ISSUE_PATH.test(url.pathname)
  );
}

const FIELDS = [
  RECEIPT_FIELD,
  PLAN_PASS_FIELD,
  LANDING_FIELD,
  REVIEWED_PLAN_FIELD,
  REOPENED_FIELD,
  FOLLOW_UP_FIELD,
];

export const isField = (line: string): boolean => FIELDS.some((pattern) => pattern.test(line));

export type Decision = "Plan pass" | "Landing";

const RECORD_DISCOVERY = /(?:^|[\n\r\u2028\u2029\u0085])(?:Plan pass:|Landing:)/;
const RESPONSE_HEADING = /^#### Manager response to round ([1-9][0-9]*)(?:\r?\n|$)/;
export const responseRound = (body: string): string | undefined => RESPONSE_HEADING.exec(body)?.[1];

function recordCandidate(body: string): Array<string> | undefined {
  return responseRound(body) === undefined && RECORD_DISCOVERY.test(body)
    ? recordLines(body)
    : undefined;
}

export interface DecidingRecord {
  readonly review: IssueComment;
  readonly verdict: Verdict;
  readonly round: number | undefined;
  readonly window: ReadonlyArray<IssueComment>;
  readonly record:
    | { readonly comment: IssueComment; readonly lines: ReadonlyArray<string> }
    | "none"
    | "ambiguous";
}

export function reviewRound(
  body: string,
  kind: ReviewKind,
): { readonly round: number; readonly suffix: string } | undefined {
  const firstLine = textLines(body).find((line) => !isBlank(line)) ?? "";
  const match = new RegExp(`^### ${kind} review round ([1-9][0-9]*)(?=,|[ \\t]*$)`, "i").exec(
    firstLine,
  );
  return match ? { round: Number(match[1]), suffix: firstLine.slice(match[0].length) } : undefined;
}

export function priorReview(
  issue: CommentSource,
  kind: ReviewKind,
  round: number,
): IssueComment | undefined {
  return trustedComments(issue)
    .filter(
      (comment) =>
        parseReviewComment(commentDoc(comment))?.kind === kind &&
        reviewRound(comment.body, kind)?.round === round,
    )
    .at(-1);
}

export function highestReviewRound(
  issue: CommentSource,
  kind: ReviewKind,
): { readonly round: number; readonly comment: IssueComment } | undefined {
  let highest: { readonly round: number; readonly comment: IssueComment } | undefined;
  for (const comment of trustedComments(issue)) {
    if (parseReviewComment(commentDoc(comment))?.kind !== kind) continue;
    const numbered = reviewRound(comment.body, kind);
    if (numbered === undefined) continue;
    if (highest === undefined || numbered.round >= highest.round)
      highest = { round: numbered.round, comment };
  }
  return highest;
}

export function decidingRecord(issue: CommentSource, kind: ReviewKind): DecidingRecord | undefined {
  const trusted = trustedComments(issue);
  const reviews = trusted.map((comment) => parseReviewComment(commentDoc(comment)));
  const at = reviews.reduce(
    (latest, review, index) => (review?.kind === kind ? index : latest),
    -1,
  );
  const parsed = reviews[at];
  if (parsed === undefined) return undefined;
  const review = trusted[at];
  const next = reviews.findIndex((entry, index) => index > at && entry !== undefined);
  const window = trusted.slice(at + 1, next < 0 ? undefined : next);
  const round = reviewRound(review.body, kind)?.round;
  const records = window.flatMap((comment) => {
    const lines = recordCandidate(comment.body);
    return lines === undefined ? [] : [{ comment, lines }];
  });
  return {
    review,
    verdict: parsed.verdict,
    round,
    window,
    record: records.length === 0 ? "none" : records.length === 1 ? records[0] : "ambiguous",
  };
}

export function completionResponse(
  deciding: DecidingRecord,
  record: IssueComment | undefined,
  round: number,
): IssueComment | "none" | "ambiguous" {
  const end = record === undefined ? -1 : deciding.window.indexOf(record);
  const responses = deciding.window
    .slice(0, end < 0 ? undefined : end)
    .filter(
      (comment) =>
        responseRound(comment.body) === String(round) &&
        decisionLines(commentDoc(comment)).length > 0,
    );
  if (responses.length === 0) return "none";
  return responses.length === 1 ? responses[0] : "ambiguous";
}

const isDecisionLine = (line: string): boolean =>
  PLAN_PASS_FIELD.test(line) || LANDING_FIELD.test(line);

export const decisionLines = (text: string | CommentDocument): Array<string> =>
  evidenceLines(text)
    .map((entry) => entry.line)
    .filter(isDecisionLine);

const REVIEWED_HEAD_LINE = new RegExp(
  `^Reviewed head: (${OBJECT_ID_SOURCE}) base tip (${OBJECT_ID_SOURCE})(?: plan copy (${OBJECT_ID_SOURCE}))?$`,
);

export interface ReviewedHead {
  readonly head: string;
  readonly baseTip: string;
  readonly planCopy: string | undefined;
  readonly index: number;
}

export function reviewedHead(body: string | CommentDocument): ReviewedHead | undefined {
  const { lines, fenced } = documentOf(body);
  const candidates = lines.flatMap((line, index) => {
    const match = fenced[index] ? null : REVIEWED_HEAD_LINE.exec(line);
    const before = lines[index - 1];
    const after = lines[index + 1];
    return match &&
      (before === undefined || isBlank(before)) &&
      (after === undefined || isBlank(after))
      ? [{ index, head: match[1], baseTip: match[2], planCopy: match[3] }]
      : [];
  });
  if (candidates.length !== 1) return undefined;
  const boundary = responseBoundary(lines, fenced);
  const end = boundary < 0 ? lines.length : boundary;
  const [candidate] = candidates;
  return candidate.index < end && lines.slice(candidate.index + 1, end).every(isBlank)
    ? candidate
    : undefined;
}

export function managerOwnedLine(input: string | CommentDocument): number | undefined {
  const { lines, fenced, evidence: evidenceList } = documentOf(input);
  const first = lines.findIndex((line) => line.trim() !== "");
  const evidence = new Set(
    evidenceList
      .filter(
        (entry) =>
          entry.line.startsWith("Reviewed export:") || entry.line.startsWith("Reviewed head:"),
      )
      .map((entry) => entry.index),
  );
  const index = lines.findIndex(
    (line, position) =>
      (!fenced[position] && isManagerResponseHeading(line)) ||
      evidence.has(position) ||
      RECORD_DISCOVERY.test(line) ||
      (position > first && !fenced[position] && blockHeadingKind(line) !== undefined),
  );
  return index < 0 ? undefined : index + 1;
}

export interface ReceiptCandidate {
  readonly comment: IssueComment;
  readonly lines: ReadonlyArray<string>;
}

export const receiptCandidate = (comment: IssueComment): ReceiptCandidate | undefined =>
  FOLLOW_UP_FIELD.test(comment.body)
    ? { comment, lines: comment.body.replace(/\r?\n$/, "").split(/\r?\n/) }
    : undefined;

export const receiptBinding = (id: string): string => `For: ${id}`;

const receiptBoundId = (line: string): string | undefined => /^For: (.+)$/.exec(line)?.[1];

type ParsedReceipt =
  | {
      readonly kind: "valid";
      readonly comment: IssueComment;
      readonly line: string;
      readonly url: string;
      readonly pendingId: string;
    }
  | {
      readonly kind: "line-break";
      readonly comment: IssueComment;
      readonly line: number;
    }
  | {
      readonly kind: "malformed-shape";
      readonly comment: IssueComment;
    }
  | {
      readonly kind: "malformed-url";
      readonly comment: IssueComment;
      readonly candidate: string;
    };

export function parseReceipt(receipt: ReceiptCandidate, expectedId?: string): ParsedReceipt {
  const breaks = lineBreakCharacter(receipt.comment.body);
  if (breaks !== undefined) return { kind: "line-break", comment: receipt.comment, line: breaks };
  if (receipt.lines.length !== 2) return { kind: "malformed-shape", comment: receipt.comment };
  const boundId = receiptBoundId(receipt.lines[1]);
  if (boundId === undefined || (expectedId !== undefined && boundId !== expectedId))
    return { kind: "malformed-shape", comment: receipt.comment };
  const url = followUpUrl(receipt.lines[0]);
  if (url === undefined)
    return { kind: "malformed-url", comment: receipt.comment, candidate: receipt.lines[0] };
  return {
    kind: "valid",
    comment: receipt.comment,
    line: receipt.lines[0],
    url,
    pendingId: boundId,
  };
}

const receiptCandidates = (comments: ReadonlyArray<IssueComment>): Array<ReceiptCandidate> =>
  comments.flatMap((comment) => receiptCandidate(comment) ?? []);

export function receiptsByPending(
  trusted: ReadonlyArray<IssueComment>,
): (pending: string) => Array<ReceiptCandidate> {
  const positions = new Map<string, number>();
  const bound = new Map<
    string,
    Array<{ readonly at: number; readonly receipt: ReceiptCandidate }>
  >();
  trusted.forEach((comment, at) => {
    if (!positions.has(comment.fullDatabaseId)) positions.set(comment.fullDatabaseId, at);
    const receipt = receiptCandidate(comment);
    if (receipt === undefined) return;
    for (const id of new Set(receipt.lines.flatMap((line) => receiptBoundId(line) ?? []))) {
      const entries = bound.get(id) ?? [];
      entries.push({ at, receipt });
      bound.set(id, entries);
    }
  });
  return (pending) => {
    const from = positions.get(pending) ?? -1;
    return (bound.get(pending) ?? [])
      .filter((entry) => entry.at > from)
      .map((entry) => entry.receipt);
  };
}

export function filingReceipts(
  deciding: DecidingRecord,
  response: IssueComment,
  record: IssueComment | undefined,
): Array<ReceiptCandidate> {
  const from = deciding.window.indexOf(response);
  const to = record === undefined ? -1 : deciding.window.indexOf(record);
  return receiptCandidates(deciding.window.slice(from + 1, to < 0 ? undefined : to));
}

const PENDING_LINE = "Follow-up issue: pending";
const FILING_LOCK_LINE = "Filing lock: rocket";

export const holdsFilingLock = (body: string): boolean =>
  body.split(/\r\n|\r|\n/)[5] === FILING_LOCK_LINE;

export const isPendingFilingLine = (line: string): boolean => line.trim() === PENDING_LINE;

interface PendingMismatch {
  readonly kind: "header" | "extra";
  readonly line: number;
}

export function pendingResponseMismatch(
  body: string,
  phase: "plan" | "code",
  round: string,
): PendingMismatch | undefined {
  const lines = body.split(/\r\n|\r|\n/);

  const passLine = (line: string | undefined) => {
    if (phase === "code") return LANDING_FIELD.exec(line ?? "")?.[1] === "4";
    const pass = PLAN_PASS_FIELD.exec(line ?? "");
    return pass?.[1] === "3" && pass[2] === round;
  };
  const checks: ReadonlyArray<(line: string | undefined) => boolean> = [
    (line) => line === `#### Manager response to round ${round}`,
    (line) => line === "",
    passLine,
    (line) => line === "",
    (line) => line === PENDING_LINE,
    (line) => line === undefined || line === "" || line === FILING_LOCK_LINE,
  ];
  const header = checks.findIndex((check, at) => !check(lines[at]));
  if (header >= 0) return { kind: "header", line: header + 1 };
  const extra = lines.findIndex(
    (line, index) => index >= 5 && (isDecisionLine(line.trim()) || isPendingFilingLine(line)),
  );
  return extra < 0 ? undefined : { kind: "extra", line: extra + 1 };
}

export function inlineFollowUps(response: IssueComment): Array<string> {
  const doc = commentDoc(response);
  if (doc.lines.some(isPendingFilingLine)) return [];
  return doc.evidence.map((entry) => entry.line).filter((line) => FOLLOW_UP_FIELD.test(line));
}

export const parentRecord = (children: ReadonlyArray<{ readonly number: number }>): string =>
  `Archived as parent: children ${children.map((child) => `#${child.number}`).join(", ")}`;
export const landingRecord = (pr: number): string => `Archived with landing pull request #${pr}`;

const isReopenComment = (comment: IssueComment): boolean =>
  comment.body.trim().startsWith("Reopened: ");

function isArchiveRecordLine(line: string): "parent" | "landing" | undefined {
  const text = line.trim();
  if (/^Archived as parent: children #\d+(?:, #\d+)*$/.test(text)) return "parent";
  return /^Archived with landing pull request #\d+$/.test(text) ? "landing" : undefined;
}

export function filingOrArchiveLine(text: string): number | undefined {
  const index = textLines(text).findIndex(
    (line) =>
      isPendingFilingLine(line) ||
      isArchiveRecordLine(line) !== undefined ||
      FOLLOW_UP_FIELD.test(line.trim()),
  );
  return index < 0 ? undefined : index + 1;
}

export function archiveKind(issue: CommentSource): "parent" | "landing" | undefined {
  let kind: "parent" | "landing" | undefined;
  for (const comment of trustedComments(issue)) {
    const kinds = comment.body.split(/\r?\n/).map(isArchiveRecordLine);
    if (isReopenComment(comment)) kind = undefined;
    if (kinds.includes("parent")) kind = "parent";
    if (kinds.includes("landing")) kind = "landing";
  }
  return kind;
}

export function cycleComments(issue: CommentSource): Array<IssueComment> {
  const trusted = trustedComments(issue);
  let reopened = -1;
  trusted.forEach((comment, index) => {
    if (isReopenComment(comment)) reopened = index;
  });
  return trusted.slice(reopened + 1);
}

export const recorded = (issue: CommentSource, record: string): boolean =>
  cycleComments(issue).some((comment) =>
    comment.body.split(/\r?\n/).some((line) => line.trim() === record),
  );
