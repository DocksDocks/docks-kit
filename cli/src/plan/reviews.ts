import { OBJECT_ID_SOURCE } from "./objectId";
import {
  DELEGATED_LINE,
  isBlank,
  REPOSITORY_NAME,
  ULTRA_YOLO_DELEGATION_LINE,
  YOLO_DELEGATION_LINE,
} from "./records";
import type { IssueComment, ParentLink } from "./types";

export type ReviewKind = "plan" | "code";
export type Verdict = "pass" | "repair" | "fixes-required" | "blocked";

export interface CommentSource {
  readonly assignees: ReadonlyArray<{ readonly login: string }>;
  readonly comments: ReadonlyArray<IssueComment>;
}

function reviewText(line: string): string {
  return line
    .replace(/[*_`]/g, "")
    .trim()
    .replace(/^(?:>\s*)+/, "")
    .replace(/^(?:[-+]|\d+[.)])\s+/, "")
    .trim();
}
const REVIEW_HEADING = /^(?:#+\s*)?(plan|code) review/i;

const REVIEW_VERDICT = /^(plan|code)[- ]review:/i;
const LINE_PREFIX = /^\s*(?:>\s*)*(?:(?:[-+*]|\d+[.)])\s+)?/;
const MARKS = "([*_`]*)";
const VERDICT_GRAMMAR = new RegExp(
  String.raw`^${MARKS}(?:plan|code)${MARKS}[- ]${MARKS}review${MARKS}:${MARKS}[ \t]+(\S*)`,
  "i",
);
const CLOSING_PUNCTUATION = /[.,;:!?)\]]+$/;
const WORD = String.raw`[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*`;

const TOKEN = new RegExp(
  String.raw`^([*_]*)(` + "`?" + String.raw`)(${WORD})(` + "`?" + String.raw`)([*_]*)$`,
  "u",
);
function verdictWord(rawLine: string): string {
  const line = VERDICT_GRAMMAR.exec(rawLine.replace(LINE_PREFIX, ""));
  const token = line ? TOKEN.exec(line[6].replace(CLOSING_PUNCTUATION, "")) : null;
  if (!line || !token || token[2] !== token[4]) return "";
  const runs = [...line.slice(1, 6), token[1], token[5]].filter(Boolean);
  for (let index = 0; index < runs.length; index += 2)
    if (runs[index] !== runs[index + 1]) return "";
  return token[3].toLowerCase();
}
const severeFinding = (text: string): boolean =>
  /\[(?:critical|high)\]/i.test(text) ||
  /^(?:critical|high)\s*:/i.test(text) ||
  /^severity\s*:\s*(?:critical|high)\b/i.test(text);

const PLAN_RECORD =
  /^(?:\[|(?:goalfit|researchgap|securityrisk)\b|(?:critical|high|medium|low|severity)\s*:)/i;

const NESTED_MARKERS = /^(?:>\s*|(?:[-+]|\d+[.)])\s+)+/;

const PLAN_KIND = String.raw`(goalfit|researchgap|securityrisk)(?=[\s:]|$)`;
const PLAN_PREFIX = new RegExp(String.raw`^\[(critical|high|medium|low)\]\s*${PLAN_KIND}`, "i");

const PLAN_ROUND = /^(?:#+\s*)?plan review round (\d+)(?=[,\s]|$)/i;
function planPassStands(lines: ReadonlyArray<string>): boolean {
  let records = 0;
  for (const line of lines) {
    const text = line.replace(NESTED_MARKERS, "");
    if (!PLAN_RECORD.test(text)) continue;
    const prefix = PLAN_PREFIX.exec(text);
    if (!prefix || prefix[1].toLowerCase() !== "low" || prefix[2].toLowerCase() === "securityrisk")
      return false;
    records += 1;
  }
  const round = PLAN_ROUND.exec(lines[0] ?? "");
  return records === 0 || (round !== null && Number(round[1]) >= 3);
}
const RATED_PLAN_FINDING = new RegExp(
  String.raw`^\s*(?:>\s*|(?:[-+]|\d+[.)])\s+)*\[(blocking|critical|high|medium|low)\]\s*${PLAN_KIND}`,
  "i",
);

const BEFORE_RATING = /^[\s>*_`+\-\d.)]*$/;

const KIND_SPAN = "securityrisk".length + 1;

const AFTER_KIND = /^[*_`]*\s*(?:[*_`]*[-–—:](?:[*_`]+(?=\s))?\s*)?/;
const PLAN_KINDS: Readonly<Record<string, string>> = {
  goalfit: "goal_fit",
  researchgap: "research_gap",
  securityrisk: "security_risk",
};

export function ratedPlanFinding(
  rawLine: string,
): { readonly severity: string; readonly kind: string; readonly rest: string } | undefined {
  const open = rawLine.indexOf("[");
  if (open < 0 || !BEFORE_RATING.test(rawLine.slice(0, open))) return undefined;
  const close = rawLine.indexOf("]", open);
  if (close < 0) return undefined;
  const at: Array<number> = [];
  let plain = "";
  let kindChars = 0;
  for (let index = 0; index < rawLine.length && kindChars < KIND_SPAN; index += 1) {
    const char = rawLine[index];
    if ("*_`".includes(char)) continue;
    at.push(index);
    plain += char;
    if (index > close && !/\s/.test(char)) kindChars += 1;
  }
  const match = RATED_PLAN_FINDING.exec(plain);
  if (!match) return undefined;
  const kindEnd = at[match[0].length - 1] + 1;
  const after = AFTER_KIND.exec(rawLine.slice(kindEnd))?.[0] ?? "";
  return {
    severity: match[1].toUpperCase(),
    kind: PLAN_KINDS[match[2].toLowerCase()],
    rest: rawLine.slice(kindEnd + after.length),
  };
}

function blockHeadingKind(rawLine: string): string | undefined {
  const heading = /^ {0,3}#{1,6}(?:[ \t]([\s\S]*))?$/.exec(rawLine);
  if (!heading) return undefined;
  return /^\s*(plan|code) review/i
    .exec((heading[1] ?? "").replace(/[*_`]/g, ""))?.[1]
    .toLowerCase();
}

export const VERDICT_SEVERITY: Readonly<Record<Verdict, number>> = {
  pass: 0,
  repair: 1,
  "fixes-required": 1,
  blocked: 2,
};
function verdictFor(kind: ReviewKind, alias: string): Verdict | undefined {
  if (["pass", "ok", "approved"].includes(alias)) return "pass";
  if (["repair", "changes", "fixes-required"].includes(alias))
    return kind === "plan" ? "repair" : "fixes-required";
  return alias === "blocked" ? "blocked" : undefined;
}

const MANAGER_RESPONSE_HEADING = /^#### Manager response to round \d+[ \t]*$/;

export const isManagerResponseHeading = (line: string): boolean =>
  MANAGER_RESPONSE_HEADING.test(line);

const FENCE_OPEN = /^(`{3,}|~{3,})([\s\S]*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

const RAW_HTML_START = /^ {0,3}<[A-Za-z/!?]/;

function scanFences(rawLines: ReadonlyArray<string>): {
  readonly fenced: Array<boolean>;
  readonly open: number | undefined;
} {
  let open: { readonly char: string; readonly length: number; readonly line: number } | undefined;
  const fenced: Array<boolean> = [];
  for (const [index, line] of rawLines.entries()) {
    if (open !== undefined) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === open.char && close[1].length >= open.length) open = undefined;
      fenced.push(true);
      continue;
    }
    const fence = FENCE_OPEN.exec(line);
    const opens = fence !== null && !(fence[1][0] === "`" && fence[2].includes("`"));
    if (opens) open = { char: fence[1][0], length: fence[1].length, line: index };
    fenced.push(opens);
  }
  return { fenced, open: open?.line };
}

const fencedLines = (rawLines: ReadonlyArray<string>): Array<boolean> =>
  scanFences(rawLines).fenced;

export function parseReviewComment(
  body: unknown,
): { kind: ReviewKind; verdict: Verdict } | undefined {
  if (typeof body !== "string") return undefined;
  const commentLines = body.trim().split(/\r\n|\r|\n/);

  const fencedComment = fencedLines(commentLines);
  const response = commentLines.findIndex(
    (line, index) => index > 0 && !fencedComment[index] && isManagerResponseHeading(line),
  );
  const rawLines = response < 0 ? commentLines : commentLines.slice(0, response);
  const fenced = fencedComment.slice(0, rawLines.length);
  const allLines = rawLines.map(reviewText);
  const lines = allLines.map((line, index) => (fenced[index] ? "" : line));
  const heading = REVIEW_HEADING.exec(lines[0]);
  if (!heading) return undefined;
  const kind: ReviewKind = heading[1].toLowerCase() === "plan" ? "plan" : "code";

  if (rawLines.some((line) => RAW_HTML_START.test(line)) && (response >= 0 || fenced.some(Boolean)))
    return { kind, verdict: "blocked" };
  const blocks: Array<Array<number>> = [[]];
  for (const index of lines.keys()) {
    if (index === 0) continue;
    if (!fenced[index] && blockHeadingKind(rawLines[index]) === kind) blocks.push([]);
    else blocks[blocks.length - 1].push(index);
  }
  const isVerdictLine = (index: number): boolean =>
    REVIEW_VERDICT.exec(allLines[index])?.[1].toLowerCase() === kind;

  const verdictOf = (index: number): Verdict =>
    verdictFor(kind, verdictWord(rawLines[index])) ?? "blocked";

  let masked: Verdict | undefined;
  for (const index of allLines.keys()) {
    if (!fenced[index] || !isVerdictLine(index)) continue;
    const example = verdictOf(index);
    if (masked === undefined || VERDICT_SEVERITY[example] > VERDICT_SEVERITY[masked])
      masked = example;
  }

  const firsts = blocks
    .map((block) => block.find((index) => !fenced[index] && isVerdictLine(index)))
    .filter((index): index is number => index !== undefined);
  if (firsts.length === 0)
    return masked === undefined || masked === "pass" ? undefined : { kind, verdict: masked };
  let verdict = firsts
    .map(verdictOf)
    .reduce((worst, next) => (VERDICT_SEVERITY[next] > VERDICT_SEVERITY[worst] ? next : worst));
  if (masked !== undefined && VERDICT_SEVERITY[masked] > VERDICT_SEVERITY[verdict])
    verdict = masked;
  if (kind === "code" && verdict === "pass" && allLines.some(severeFinding))
    verdict = "fixes-required";
  if (kind === "plan" && verdict === "pass" && !planPassStands(allLines)) verdict = "repair";
  return { kind, verdict };
}

export function reviewGrammarLine(line: string): boolean {
  const text = reviewText(line).replace(NESTED_MARKERS, "");
  return (
    REVIEW_HEADING.test(text) ||
    REVIEW_VERDICT.test(text) ||
    PLAN_RECORD.test(text) ||
    severeFinding(text) ||
    ratedPlanFinding(line) !== undefined ||
    blockHeadingKind(line) !== undefined
  );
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
    const review = parseReviewComment(comment.body);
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

const textLines = (text: string): Array<string> => text.split(/\r\n|\r|\n/);

const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;

const RECORD_DISCOVERY = /(?:^|[\n\r\u2028\u2029\u0085])(?:Plan pass:|Landing:)/;

const RESPONSE_HEADING = /^#### Manager response to round ([1-9][0-9]*)(?:\r?\n|$)/;
export const responseRound = (body: string): string | undefined => RESPONSE_HEADING.exec(body)?.[1];

export const holdsRoundHeading = (body: string): boolean =>
  textLines(body).some((line) =>
    /^(?:#+\s*)?(?:plan|code) review round [0-9]/i.test(reviewText(line)),
  );

export const recordLines = (text: string): Array<string> =>
  textLines(text).filter((line) => !isBlank(line));

function recordCandidate(body: string): Array<string> | undefined {
  return responseRound(body) === undefined && RECORD_DISCOVERY.test(body)
    ? recordLines(body)
    : undefined;
}

export function evidenceLines(
  text: string,
): Array<{ readonly index: number; readonly line: string }> {
  const lines = textLines(text);
  const fenced = fencedLines(lines);
  return lines.flatMap((line, index) => {
    if (fenced[index] || /^[ \t]/.test(line)) return [];
    const before = lines[index - 1];
    const starts =
      before === undefined || isBlank(before) || (!fenced[index - 1] && ATX_HEADING.test(before));
    return starts ? [{ index, line }] : [];
  });
}

function markupLine(
  lines: ReadonlyArray<string>,
  fenced: ReadonlyArray<boolean>,
): number | undefined {
  const indentedFence = (line: string): boolean => {
    const run = /^ {1,3}(`{3,}|~{3,})(.*)$/.exec(line);
    return run !== null && !(run[1][0] === "`" && run[2].includes("`"));
  };
  const index = lines.findIndex(
    (line, position) => !fenced[position] && (/^ {0,3}</.test(line) || indentedFence(line)),
  );
  return index < 0 ? undefined : index + 1;
}

export function unsafeMarkup(text: string): number | undefined {
  const lines = textLines(text);
  return markupLine(lines, fencedLines(lines));
}

export type HiddenExample =
  | { readonly kind: "markup"; readonly line: number }
  | { readonly kind: "open fence"; readonly line: number };

export function blockHiddenExample(text: string): HiddenExample | undefined {
  const lines = textLines(text);
  const { fenced, open } = scanFences(lines);
  const markup = markupLine(lines, fenced);
  if (markup !== undefined) return { kind: "markup", line: markup };
  return open === undefined ? undefined : { kind: "open fence", line: open + 1 };
}

export function receiptIndex(text: string, round: number): number | undefined {
  const lines = textLines(text);
  const fenced = fencedLines(lines);
  const heading =
    round >= 2
      ? lines.findIndex(
          (line, index) => !fenced[index] && line === `#### Manager response to round ${round - 1}`,
        )
      : -1;
  const end = heading < 0 ? lines.length : heading;
  let last = end - 1;
  while (last >= 0 && isBlank(lines[last])) last -= 1;
  if (last < 0) return undefined;
  return evidenceLines(text).some((entry) => entry.index === last) ? last : undefined;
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
        parseReviewComment(comment.body)?.kind === kind &&
        reviewRound(comment.body, kind)?.round === round,
    )
    .at(-1);
}

export function decidingRecord(issue: CommentSource, kind: ReviewKind): DecidingRecord | undefined {
  const trusted = trustedComments(issue);
  const reviews = trusted.map((comment) => parseReviewComment(comment.body));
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
        responseRound(comment.body) === String(round) && decisionLines(comment.body).length > 0,
    );
  if (responses.length === 0) return "none";
  return responses.length === 1 ? responses[0] : "ambiguous";
}

const isDecisionLine = (line: string): boolean =>
  PLAN_PASS_FIELD.test(line) || LANDING_FIELD.test(line);

export const decisionLines = (text: string): Array<string> =>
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

export function reviewedHead(body: string): ReviewedHead | undefined {
  const lines = textLines(body);
  const fenced = fencedLines(lines);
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

const responseBoundary = (lines: ReadonlyArray<string>, fenced: ReadonlyArray<boolean>): number =>
  lines.findIndex((line, index) => index > 0 && !fenced[index] && isManagerResponseHeading(line));

export function reviewPart(body: string): string {
  const lines = textLines(body);
  const boundary = responseBoundary(lines, fencedLines(lines));
  if (boundary < 0) return body;
  const breaks = /\r\n|\r|\n/g;
  let offset = 0;
  for (let line = 0; line < boundary; line += 1) {
    const found = breaks.exec(body);
    if (found === null) return body;
    offset = found.index + found[0].length;
  }
  return body.slice(0, offset);
}

export function managerOwnedLine(body: string): number | undefined {
  const lines = textLines(body);
  const fenced = fencedLines(lines);
  const first = lines.findIndex((line) => line.trim() !== "");
  const evidence = new Set(
    evidenceLines(body)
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

const LINE_BREAK_CHARACTER = /\r(?!\n)|[\u0085\u2028\u2029]/;

export function lineBreakCharacter(text: string): number | undefined {
  const index = text.search(LINE_BREAK_CHARACTER);
  return index < 0 ? undefined : text.slice(0, index).split("\n").length;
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

const receiptCandidates = (comments: ReadonlyArray<IssueComment>): Array<ReceiptCandidate> =>
  comments.flatMap((comment) => receiptCandidate(comment) ?? []);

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

export const isPendingFilingLine = (line: string): boolean => line.trim() === PENDING_LINE;

export interface PendingMismatch {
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
    (line) => line === undefined || line === "",
  ];
  const header = checks.findIndex((check, at) => !check(lines[at]));
  if (header >= 0) return { kind: "header", line: header + 1 };
  const extra = lines.findIndex(
    (line, index) => index >= 5 && (isDecisionLine(line.trim()) || isPendingFilingLine(line)),
  );
  return extra < 0 ? undefined : { kind: "extra", line: extra + 1 };
}

export function inlineFollowUps(response: IssueComment): Array<string> {
  if (textLines(response.body).some(isPendingFilingLine)) return [];
  return evidenceLines(response.body)
    .map((entry) => entry.line)
    .filter((line) => FOLLOW_UP_FIELD.test(line));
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

const GRANT_EVENT = /^Delegation grant: (?:(yolo): )?(.*\S)$/;

const ULTRA_YOLO_GRANT_EVENT = /^Ultra-yolo grant: (.*\S)$/;
const PARENT_EVENT = /^Parent event:(.*)$/;
const ULTRA_YOLO_PARENT_EVENT = /^Parent event: (\d+)$/;
const PRIOR_EVENT = /^Prior event: (\d+|none)$/;
const RUN_START = /^Run start: (.*)$/;

type GrantEvent = {
  readonly id: string;
  readonly createdAt: string;

  readonly body: string;
  readonly quote: string;
  readonly parentEvent: string | undefined;
};

export type AuthorityEvent =
  | {
      readonly id: string;
      readonly createdAt: string;
      readonly body: string;
      readonly kind: "revocation";
    }
  | (GrantEvent & { readonly kind: "yolo" | "delegated" })
  | (GrantEvent & {
      readonly kind: "ultra-yolo";

      readonly priorEvent: string | null | undefined;

      readonly runStart: number | undefined;

      readonly exactForm: boolean;
    });

type UltraYoloEvent = Extract<AuthorityEvent, { readonly kind: "ultra-yolo" }>;

function delegationQuote(quote: string): string {
  const text = quote.trim();
  return /^".*"$/s.test(text) ? text.slice(1, -1) : text;
}

function runStartTime(line: string): number | undefined {
  const value = RUN_START.exec(line)?.[1];
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) || new Date(time).toUTCString() !== value ? undefined : time;
}

function authorityEvent(comment: IssueComment): AuthorityEvent | undefined {
  const { fullDatabaseId: id, createdAt, body } = comment;
  const revocation = body.trim().split(/\r?\n/)[0].replace(/[*_`]/g, "").trim().toLowerCase();
  if (revocation === "delegation revoked") return { id, createdAt, body, kind: "revocation" };

  const ultra = ULTRA_YOLO_GRANT_EVENT.exec(body.split(/\r?\n/)[0]);
  if (ultra) {
    const [, second = "", third = "", ...rest] = body.replace(/\r?\n$/, "").split(/\r?\n/);
    const prior = PRIOR_EVENT.exec(second)?.[1];
    const parentEvent = rest.length === 1 ? ULTRA_YOLO_PARENT_EVENT.exec(rest[0])?.[1] : undefined;
    return {
      id,
      createdAt,
      body,
      kind: "ultra-yolo",
      quote: ultra[1],
      parentEvent,
      priorEvent: prior === "none" ? null : prior,
      runStart: runStartTime(third),
      exactForm: rest.length === 0 || parentEvent !== undefined,
    };
  }
  const [first, second = ""] = body.split(/\r?\n/);

  const grant = GRANT_EVENT.exec(first);
  if (!grant) return undefined;
  return {
    id,
    createdAt,
    body,
    kind: grant[1] ? "yolo" : "delegated",
    quote: grant[2],
    parentEvent: PARENT_EVENT.exec(second)?.[1].trim(),
  };
}

export const authorityEvents = (issue: CommentSource): Array<AuthorityEvent> =>
  trustedComments(issue).flatMap((comment) => authorityEvent(comment) ?? []);

function priorEventFailure(
  events: ReadonlyArray<AuthorityEvent>,
  grant: UltraYoloEvent,
): string | undefined {
  const { id, priorEvent, runStart } = grant;
  if (priorEvent === undefined) return `comment ${id} has no valid Prior event line`;
  if (runStart === undefined) return `comment ${id} has no valid Run start line`;
  if (!grant.exactForm)
    return `comment ${id} has a line after its Run start line that is not one exact Parent event line`;
  const earlier = events.slice(0, events.indexOf(grant));
  const before = earlier.at(-1);
  if (priorEvent === null && before)
    return `comment ${id} names no prior event, but comment ${before.id} came before it`;
  if (priorEvent !== null && before?.id !== priorEvent)
    return before && earlier.some((event) => event.id === priorEvent)
      ? `comment ${id} names prior event ${priorEvent}, but comment ${before.id} came between`
      : `comment ${id} names prior event ${priorEvent}, which is not an earlier trusted authority event`;
  if (before && Date.parse(before.createdAt) >= runStart)
    return `comment ${id} names prior event ${priorEvent}, which is not older than its run start`;
  if (Date.parse(grant.createdAt) <= runStart)
    return `comment ${id} is not newer than its run start`;
  return undefined;
}

export interface GrantState {
  readonly line: string;
  readonly advice: ReadonlyArray<string>;
}

export interface GrantSource extends CommentSource {
  readonly parent: ParentLink | null | undefined;
}

export type ParentRead =
  | {
      readonly kind: "read";
      readonly events: ReadonlyArray<AuthorityEvent>;
      readonly hasParent: boolean;
    }
  | { readonly kind: "unreadable" };

export type GrantingEvent = Exclude<AuthorityEvent, { readonly kind: "revocation" }>;

export type Authority =
  | { readonly kind: "none" }
  | { readonly kind: "revoked"; readonly id: string }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "ended"; readonly parent: number; readonly id: string }
  | { readonly kind: "parentUnreadable"; readonly parent: number }
  | {
      readonly kind: "event";
      readonly event: GrantingEvent;

      readonly parent?: AuthorityEvent;
    };

const invalid = (reason: string): Authority => ({ kind: "invalid", reason });

export function resolveAuthority(
  issue: GrantSource,
  repositoryName: string,
  events: ReadonlyArray<AuthorityEvent>,
): Authority | { readonly readParent: number; readonly event: GrantingEvent } {
  const latest = events.at(-1);
  if (!latest) return { kind: "none" };
  if (latest.kind === "revocation") return { kind: "revoked", id: latest.id };
  const failure = latest.kind === "ultra-yolo" ? priorEventFailure(events, latest) : undefined;
  if (failure) return invalid(failure);
  const { parent } = issue;
  if (!parent)
    return latest.parentEvent === undefined
      ? { kind: "event", event: latest }
      : invalid(`comment ${latest.id} names a parent event, but the plan has no parent`);
  if (parent.repository.nameWithOwner !== repositoryName)
    return invalid(
      `parent #${parent.number} is in another repository (${parent.repository.nameWithOwner})`,
    );
  return { readParent: parent.number, event: latest };
}

export function parentAuthority(
  event: GrantingEvent,
  parent: number,
  parentRead: ParentRead,
): Authority {
  if (parentRead.kind === "unreadable") return { kind: "parentUnreadable", parent };
  const parentLatest = parentRead.events.at(-1);

  const ended =
    event.parentEvent === undefined
      ? parentLatest !== undefined &&
        Date.parse(parentLatest.createdAt) >= Date.parse(event.createdAt)
      : parentLatest?.id !== event.parentEvent;
  if (ended)
    return parentLatest
      ? { kind: "ended", parent, id: parentLatest.id }
      : invalid(`parent #${parent} has no trusted authority event`);

  if (event.kind === "ultra-yolo" && parentLatest && event.parentEvent !== undefined) {
    if (
      parentLatest.kind !== "ultra-yolo" ||
      delegationQuote(parentLatest.quote) !== delegationQuote(event.quote)
    )
      return invalid(`parent #${parent} comment ${parentLatest.id} is not an ultra-yolo grant`);
    if (parentRead.hasParent)
      return invalid(`parent #${parent} has a parent, so its ultra-yolo grant does not pass down`);
    const parentFailure = priorEventFailure(parentRead.events, parentLatest);
    if (parentFailure) return invalid(`parent #${parent}: ${parentFailure}`);
  }
  return {
    kind: "event",
    event,
    ...(event.parentEvent !== undefined && parentLatest ? { parent: parentLatest } : {}),
  };
}

export function formatGrant(authority: Authority, lines: ReadonlyArray<string>): GrantState {
  const none = (reason?: string): GrantState => ({
    line: reason ? `grant: none; ${reason}` : "grant: none",
    advice: [],
  });
  switch (authority.kind) {
    case "none":
      return none(
        lines.length ? "the Goal delegation line has no trusted authority event" : undefined,
      );
    case "revoked":
      return { line: `grant: ended by revocation comment ${authority.id}`, advice: [] };
    case "invalid":
      return none(authority.reason);
    case "parentUnreadable":
      return none(`parent #${authority.parent} cannot be read`);
    case "ended":
      return {
        line: `grant: ended by parent #${authority.parent} comment ${authority.id}`,
        advice: lines.length
          ? [
              `parent #${authority.parent} comment ${authority.id} ended the grant; remove the delegation line from Goal, with no new event`,
            ]
          : [],
      };
    case "event": {
      const { event } = authority;
      if (lines.length !== 1)
        return none(
          lines.length
            ? `the Goal has ${lines.length} delegation lines for comment ${event.id}`
            : `the Goal has no delegation line for comment ${event.id}`,
        );
      const quote = DELEGATED_LINE.exec(lines[0])?.[1];
      const matches =
        event.kind === "yolo"
          ? lines[0] === YOLO_DELEGATION_LINE
          : event.kind === "ultra-yolo"
            ? lines[0] === ULTRA_YOLO_DELEGATION_LINE
            : quote !== undefined && delegationQuote(quote) === delegationQuote(event.quote);
      if (!matches) return none(`the Goal delegation line does not match comment ${event.id}`);
      return { line: `grant: in force (${event.kind}) by comment ${event.id}`, advice: [] };
    }
  }
}
