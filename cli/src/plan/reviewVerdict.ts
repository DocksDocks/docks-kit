import {
  isCommentDocument,
  isManagerResponseHeading,
  textLines,
  type CommentDocument,
} from "./commentDoc";
import { scanFences } from "./markdown";

export type ReviewKind = "plan" | "code";
export type Verdict = "pass" | "repair" | "fixes-required" | "blocked";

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
const LOOSE_ROUND_HEADING = /^(?:#+\s*)?(plan|code) review round (\d+)([\s\S]?)/i;

function looseRoundHeading(
  text: string,
): { readonly kind: string; readonly round: number; readonly bounded: boolean } | undefined {
  const match = LOOSE_ROUND_HEADING.exec(text);
  if (match === null) return undefined;
  const [, kind, round, next] = match;
  return { kind: kind.toLowerCase(), round: Number(round), bounded: /^(?:[,\s]|)$/.test(next) };
}

export const holdsRoundHeading = (body: string): boolean =>
  textLines(body).some((line) => looseRoundHeading(reviewText(line)) !== undefined);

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
  const heading = looseRoundHeading(lines[0] ?? "");
  return records === 0 || (heading?.kind === "plan" && heading.bounded && heading.round >= 3);
}

const RATED_PLAN_FINDING = new RegExp(
  String.raw`^\s*(?:>\s*|(?:[-+]|\d+[.)])\s+)*\[(blocking|critical|high|medium|low)\]\s*${PLAN_KIND}`,
  "i",
);
const BEFORE_RATING = /^[\s>*_`+\-\d.)]*$/;
const KIND_SPAN = "securityrisk".length + 1;
const AFTER_KIND = /^[*_`]*\s*(?:[*_`]*[-\u2013\u2014:](?:[*_`]+(?=\s))?\s*)?/;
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

export function blockHeadingKind(rawLine: string): string | undefined {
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

const RAW_HTML_START = /^ {0,3}<[A-Za-z/!?]/;

const fencedLines = (rawLines: ReadonlyArray<string>): Array<boolean> =>
  scanFences(rawLines, "comment").fenced;

export function parseReviewComment(
  input: unknown,
): { kind: ReviewKind; verdict: Verdict } | undefined {
  let body: string;
  let doc: CommentDocument | undefined;
  if (typeof input === "string") body = input;
  else if (isCommentDocument(input)) {
    body = input.body;
    doc = input;
  } else return undefined;

  let commentLines: ReadonlyArray<string>;
  let fencedComment: ReadonlyArray<boolean>;
  if (doc !== undefined && !/^\s/.test(body)) {
    let end = doc.lines.length;
    while (end > 1 && doc.lines[end - 1] === "") end -= 1;
    if (!/\s$/.test(doc.lines[end - 1] ?? "")) {
      commentLines = end === doc.lines.length ? doc.lines : doc.lines.slice(0, end);
      fencedComment = end === doc.fenced.length ? doc.fenced : doc.fenced.slice(0, end);
    } else {
      commentLines = body.trim().split(/\r\n|\r|\n/);
      fencedComment = fencedLines(commentLines);
    }
  } else {
    commentLines = body.trim().split(/\r\n|\r|\n/);
    fencedComment = fencedLines(commentLines);
  }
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
