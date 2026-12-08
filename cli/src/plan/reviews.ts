/**
 * Review comments, trusted comments, archive records, and delegation grants. Pure: no process, file, or GitHub
 * access.
 */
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

/** The fields of a plan issue that the trust rule reads. */
export interface CommentSource {
  readonly assignees: ReadonlyArray<{ readonly login: string }>;
  readonly comments: ReadonlyArray<IssueComment>;
}

// Reviewers write Markdown: read review keywords through emphasis, code marks, quotes, and list markers (#49). The
// verdict word itself is read on the raw line (`verdictWord`), so this reading may drop every mark.
function reviewText(line: string): string {
  return line
    .replace(/[*_`]/g, "")
    .trim()
    .replace(/^(?:>\s*)+/, "")
    .replace(/^(?:[-+]|\d+[.)])\s+/, "")
    .trim();
}
const REVIEW_HEADING = /^(?:#+\s*)?(plan|code) review/i;
// A verdict line is found on the review text of a line; its word is read on the raw line by one anchored grammar.
// After quote and list markers, the line must start with the label, `plan` or `code`, `-` or a space, `review`, `:`,
// with only `*`, `_`, or backtick runs between those parts and no white space; then white space and the token. The
// token, without closing punctuation, is a word (letters and digits joined by single hyphens), a word inside a run
// on both sides, or a word with a closing run. The runs of the label and of the token must pair up in order, each with
// the next run of the same marks. Any other line has no verdict word and reads as `blocked`: `Code-review:_pass`,
// `Code-review:_ pass`, `** Code-review: pass**`, `pass2`, `pa_ss`, `` `pass_` ``, `` `pass`2 ``, and `_`.
const REVIEW_VERDICT = /^(plan|code)[- ]review:/i;
const LINE_PREFIX = /^\s*(?:>\s*)*(?:(?:[-+*]|\d+[.)])\s+)?/;
const MARKS = "([*_`]*)";
const VERDICT_GRAMMAR = new RegExp(
  String.raw`^${MARKS}(?:plan|code)${MARKS}[- ]${MARKS}review${MARKS}:${MARKS}[ \t]+(\S*)`,
  "i",
);
const CLOSING_PUNCTUATION = /[.,;:!?)\]]+$/;
const WORD = String.raw`[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*`;
// Emphasis runs outside, one backtick pair right around the word: a code span keeps its content, so `` _`pass_` `` has
// no verdict word.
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
// Contract, Plan pass: each finding record (fenced too) needs the prefix `[LOW] <kind>`, kind not security_risk, and a
// record needs round 3 or later. `reviewText` drops `_`, so the kinds read `goalfit`, `researchgap`, `securityrisk`.
const PLAN_RECORD =
  /^(?:\[|(?:goalfit|researchgap|securityrisk)\b|(?:critical|high|medium|low|severity)\s*:)/i;
// Quote and list markers in any nesting order, such as `- > ` in a list item that holds a quote. `reviewText` strips
// quote markers and then one list marker, so a record reads through the rest of them here.
const NESTED_MARKERS = /^(?:>\s*|(?:[-+]|\d+[.)])\s+)+/;
// A kind is a whole token: white space, `:`, or the line end follows it, so `goal_fit-extra` is no kind.
const PLAN_KIND = String.raw`(goalfit|researchgap|securityrisk)(?=[\s:]|$)`;
const PLAN_PREFIX = new RegExp(String.raw`^\[(critical|high|medium|low)\]\s*${PLAN_KIND}`, "i");
// A whole round number: `,`, white space, or the line end follows it, so `round 3.5` names no round.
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
// Before the `[` of the rating, a rated line holds only white space, marks, and quote and list markers.
const BEFORE_RATING = /^[\s>*_`+\-\d.)]*$/;
// The prefix ends within the longest kind and the character after it, counted without white space after the `]`.
const KIND_SPAN = "securityrisk".length + 1;
// After the kind: its closing marks, the separator (`-`, an en or em dash, or `:`) with the marks around it, and the
// closing marks right after the separator that end a marked prefix, as in `- **[LOW] goal_fit -** Goal` or
// `` - [LOW] goal_fit `-` Goal ``. A mark after white space opens the locator and stays, as in
// `` - [LOW] goal_fit - `_config.ts:9` ``.
const AFTER_KIND = /^[*_`]*\s*(?:[*_`]*[-–—:](?:[*_`]+(?=\s))?\s*)?/;
const PLAN_KINDS: Readonly<Record<string, string>> = {
  goalfit: "goal_fit",
  researchgap: "research_gap",
  securityrisk: "security_risk",
};
/**
 * A rated plan finding, `- [SEVERITY] <kind> - <rest>`, where a V2 plan finding has the severity `blocking`. The
 * severity and the kind are read as `reviewText` reads a line: through `*`, `_`, backticks, and quote and list markers
 * in any nesting order. `rest` is the raw text after the prefix (`AFTER_KIND`), so a locator such as
 * `` `_config.ts:9` `` keeps its marks. The scan reads only the prefix. The review benchmark's `score.mjs` reads plan
 * findings with it, and `escapes.mjs` holds a copy.
 */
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
// One comment can hold several blocks of the same kind, such as the lens blocks of one code-review round (#98).
// A block starts at the first line or at a later Markdown heading line that names the comment's review kind. A
// quoted or list-item heading is prose, so a block that quotes an earlier round cannot open a block of its own. A
// block's verdict is its first verdict line of that kind; later verdict-like lines are prose, such as a quoted
// verdict of an earlier round. The most severe block verdict wins, so no block can hide another's failure.
// A heading line has `#` after at most three spaces, so a `*` list marker is not emphasis here; only the title after
// the `#` markers is read through emphasis and code marks.
function blockHeadingKind(rawLine: string): string | undefined {
  // GFM: one to six `#`, then a space, a tab, or the line end; `[\s\S]` keeps U+2028 and U+2029 in the title.
  const heading = /^ {0,3}#{1,6}(?:[ \t]([\s\S]*))?$/.exec(rawLine);
  if (!heading) return undefined;
  return /^\s*(plan|code) review/i
    .exec((heading[1] ?? "").replace(/[*_`]/g, ""))?.[1]
    .toLowerCase();
}
/** The strictness of each verdict: the most severe block verdict of a comment is its verdict. */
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
// The manager's response to round k follows the review blocks of round k+1 in the same comment (E5). The response
// quotes findings, so the parser reads no block heading, verdict, or severity from its heading line to the end. The
// manager writes the heading at the first column, outside a fence: so only such a line counts, and a heading that a
// block quotes in a quote, in a list item, indented, or in a first-column fence cannot cut off a later block.
const MANAGER_RESPONSE_HEADING = /^#### Manager response to round \d+[ \t]*$/;
/** Whether `line` is a manager response heading, the line at which the review parser stops reading review text. */
export const isManagerResponseHeading = (line: string): boolean =>
  MANAGER_RESPONSE_HEADING.test(line);

// A fence that opens at the first column of a line is top-level, so the GFM rules for it are short: it opens with three
// or more backticks or tildes (a backtick fence has no backtick in its info string), and it closes at a line of at
// least as many of the same character after at most three spaces, with nothing after them. The lines from the opening
// fence to the closing fence are examples. A fence inside a quote or a list item, or indented, is read as text. The
// mask can still misread a fence, for example a fence line inside raw HTML; the reading stays safe because a masked
// verdict that is stricter keeps the stricter verdict, and raw HTML with a fence reads as `blocked`. Lines end at `\n`,
// `\r\n`, or `\r`, as in GFM; the info string is the rest of the line, also with U+2028 or U+2029 in it.
const FENCE_OPEN = /^(`{3,}|~{3,})([\s\S]*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

// A line that can open a raw HTML block in GFM: `<` at the first four columns, then a tag name, `/`, `!`, or `?`.
const RAW_HTML_START = /^ {0,3}<[A-Za-z/!?]/;
/** The fence mask of `rawLines`, and the index of the opening line of a fence that is still open after the last line. */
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
  // A fenced example holds no heading or verdict. Severity still reads every line, as the contract says.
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
  // Raw HTML changes where a fence opens and closes and can hold a line that looks like the response heading (GFM), and
  // this parser reads no HTML. So review text above the response cut that holds a line that can open raw HTML reads as
  // `blocked` when it also holds a first-column fence that the mask opened, or when the comment has a response cut: no
  // misread fence or cut can then produce a pass, and the reviewer posts the record again without the HTML. The mask
  // and the cut of a line depend only on the lines above it, so review text without raw HTML has a certain cut.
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
  // A word outside the verdict table reads as `blocked`, in a block and in a fence alike: a block, or prose that the
  // scan takes for a block, can then not make the comment unreadable and keep an older pass.
  const verdictOf = (index: number): Verdict =>
    verdictFor(kind, verdictWord(rawLines[index])) ?? "blocked";
  // Like the severity scan, a fenced verdict line of the comment's kind that is stricter keeps the stricter verdict. So
  // a fence that the mask misreads, such as a fence line inside raw HTML, can hide no live `blocked` or
  // `fixes-required`, also when it hides every live verdict line; a fenced example of a stricter verdict only makes the
  // reading stricter. A comment whose only verdict lines are fenced passes is no review record.
  let masked: Verdict | undefined;
  for (const index of allLines.keys()) {
    if (!fenced[index] || !isVerdictLine(index)) continue;
    const example = verdictOf(index);
    if (masked === undefined || VERDICT_SEVERITY[example] > VERDICT_SEVERITY[masked])
      masked = example;
  }
  // A block without a verdict line is a heading inside the block before it, also the first block when a heading that
  // the scan takes for a block split it off: the verdict lines of the other blocks still count. A comment with no live
  // verdict line keeps a stricter masked one, and otherwise is no review record.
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

/**
 * Whether a line is one that the review grammar reads: after `reviewText` and the nested quote and list markers, a
 * review heading, a verdict line, a plan finding record, a severe finding, or a rated plan finding, or a block heading
 * of either kind. A manager response that `round-comment` posts holds no such line after its heading.
 */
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

// The comments that the trust rule accepts, oldest first: the issue has one assignee, and that assignee wrote them.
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

// The record fields of a pass (contract, Disposition gate): whole lines at column 0 of plain values, so that no value
// can hold a backtick or another Markdown character. They are read without Markdown parsing.
export const RECEIPT_FIELD = new RegExp(
  `^Reviewed export: plan-review round ([0-9]+) blob (${OBJECT_ID_SOURCE})$`,
);
export const PLAN_PASS_FIELD = /^Plan pass: item ([0-9]+), round ([0-9]+)$/;
export const LANDING_FIELD = new RegExp(
  `^Landing: Code pass item ([0-9]+), reviewed head (${OBJECT_ID_SOURCE})$`,
);
export const REVIEWED_PLAN_FIELD = new RegExp(`^Reviewed plan: blob (${OBJECT_ID_SOURCE})$`);
export const REOPENED_FIELD = /^Reopened: none \(([A-Za-z0-9#/._-]+)\)$/;
// A `Follow-up issue:` field line, found by the field name alone at the start of the line, whatever follows, so that a
// missing separator, a line break inside the value, or a malformed URL refuses and is never dropped: each caller
// checks the line with `followUpUrl`.
export const FOLLOW_UP_FIELD = /^Follow-up issue:/;
const FOLLOW_UP_PREFIX = "Follow-up issue: ";

/**
 * The issue URL of a `Follow-up issue:` field line: the value after exactly one space, when it holds no U+2028 or
 * U+2029 and `isIssueUrl` accepts it; undefined otherwise.
 */
export function followUpUrl(line: string): string | undefined {
  if (!line.startsWith(FOLLOW_UP_PREFIX)) return undefined;
  const value = line.slice(FOLLOW_UP_PREFIX.length);
  return /[\u2028\u2029]/.test(value) || !isIssueUrl(value) ? undefined : value;
}
const ISSUE_PATH = new RegExp(String.raw`^\/${REPOSITORY_NAME}\/issues\/[1-9][0-9]*$`);

/**
 * Whether `value` is the URL of an issue, `https://<host>/<owner>/<repo>/issues/<n>`, as the URL Standard parser writes
 * it back byte for byte: no user, password, port, query, or fragment, and no dot segment, default port, or case change.
 * The one check of a filing URL for `plan follow-up`, a receipt, the inline evidence of a legacy response, and a
 * record; it makes no network request.
 */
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
// Whether `line` is a field line in its exact form.
export const isField = (line: string): boolean => FIELDS.some((pattern) => pattern.test(line));
/** The line that decides a pass: `Plan pass` for a plan review, `Landing` for a code review. */
export type Decision = "Plan pass" | "Landing";

const textLines = (text: string): Array<string> => text.split(/\r\n|\r|\n/);
// An ATX heading line at column 0 (GFM): one to six `#`, then a space, a tab, or the line end.
const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;

// A line start of a raw body is its start or the position after LF, CR, U+2028, U+2029, or U+0085, so that no line break
// form can hide a field from discovery; the caller refuses every break other than LF or CRLF.
const RECORD_DISCOVERY = /(?:^|[\n\r\u2028\u2029\u0085])(?:Plan pass:|Landing:)/;
// A manager response: its raw body starts with exactly `#### Manager response to round <n>`, `<n>` a positive decimal
// with no leading zero, then LF, CRLF, or the end of the body. Its round, or undefined for another comment;
// `completionResponse`, record discovery, and `round-comment` use this one matcher, and only a record candidate is
// split into lines.
const RESPONSE_HEADING = /^#### Manager response to round ([1-9][0-9]*)(?:\r?\n|$)/;
export const responseRound = (body: string): string | undefined => RESPONSE_HEADING.exec(body)?.[1];

/**
 * Whether a line of `body` (at CRLF, LF, or a bare CR) is a review round heading in the grammar of `parseReviewComment`,
 * with or without a verdict: the comment that marks the ownership cutoff of the filing check.
 */
export const holdsRoundHeading = (body: string): boolean =>
  textLines(body).some((line) =>
    /^(?:#+\s*)?(?:plan|code) review round [0-9]/i.test(reviewText(line)),
  );

/**
 * The record lines of `text`, as the gate reads a record: its lines at CRLF, CR, and LF, without the blank ones, which
 * hold only spaces and tabs (`isBlank`); a line of any other space, a no-break space included, stays.
 */
export const recordLines = (text: string): Array<string> =>
  textLines(text).filter((line) => !isBlank(line));

/**
 * The non-blank lines of a record candidate: a comment that is no manager response (`responseRound`) and in whose raw
 * body a line start begins with `Plan pass:` or `Landing:`, of either phase. Discovery reads the raw body before any
 * split or trim, so no line break form or field value can hide a candidate; the caller checks its line breaks, that
 * every line is a field, and that it holds the decision field of its phase.
 */
function recordCandidate(body: string): Array<string> | undefined {
  return responseRound(body) === undefined && RECORD_DISCOVERY.test(body)
    ? recordLines(body)
    : undefined;
}

/**
 * The evidence lines of `text`, with their indexes: a line at column 0 that no top-level fence masks and that is the
 * first line, follows a blank line, or directly follows an unmasked ATX heading line. GFM ends a quote, a list item,
 * and a paragraph at a blank line, and no lazy continuation reaches past a heading, so an evidence line starts a
 * block of its own.
 */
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

// The first line outside every top-level fence of the scanned `lines` that can hide an example (`unsafeMarkup`).
function markupLine(
  lines: ReadonlyArray<string>,
  fenced: ReadonlyArray<boolean>,
): number | undefined {
  // An indented backtick run whose line holds another backtick is an inline code span, not a fence (GFM).
  const indentedFence = (line: string): boolean => {
    const run = /^ {1,3}(`{3,}|~{3,})(.*)$/.exec(line);
    return run !== null && !(run[1][0] === "`" && run[2].includes("`"));
  };
  const index = lines.findIndex(
    (line, position) => !fenced[position] && (/^ {0,3}</.test(line) || indentedFence(line)),
  );
  return index < 0 ? undefined : index + 1;
}

/**
 * The 1-based number of the first line outside every top-level fence that can hide an example: a line that starts an
 * HTML block, which can cross blank lines, or a fence after one to three spaces, which `fencedLines` reads as text.
 */
export function unsafeMarkup(text: string): number | undefined {
  const lines = textLines(text);
  return markupLine(lines, fencedLines(lines));
}

/** What can hide an example of a review block, with its 1-based line. */
export type HiddenExample =
  | { readonly kind: "markup"; readonly line: number }
  | { readonly kind: "open fence"; readonly line: number };

/**
 * The first thing in the review block `text` that can hide an example, from one fence scan: markup as `unsafeMarkup`
 * reads it first, else the first-column fence that the block leaves open at its end, which would hide the text that
 * the round comment joins after the block. Undefined when the block holds neither.
 */
export function blockHiddenExample(text: string): HiddenExample | undefined {
  const lines = textLines(text);
  const { fenced, open } = scanFences(lines);
  const markup = markupLine(lines, fenced);
  if (markup !== undefined) return { kind: "markup", line: markup };
  return open === undefined ? undefined : { kind: "open fence", line: open + 1 };
}

/**
 * The index of the receipt of review round `round` in its comment `text`: the last non-blank line before the first
 * unmasked heading line `#### Manager response to round <round - 1>` from round 2 on, else the last non-blank line. A
 * round of 2 or later without that heading, whose response to the previous round was posted as its own comment, reads
 * as round 1. Undefined when that line is no evidence line.
 */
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

/** The record comment that decides a review round, with the comments of its window. */
export interface DecidingRecord {
  readonly review: IssueComment;
  readonly verdict: Verdict;
  /** The first `round <k>` of the first non-blank line of the review comment. */
  readonly round: number | undefined;
  /** The trusted comments after the review, up to the next trusted review record of either kind. */
  readonly window: ReadonlyArray<IssueComment>;
  readonly record:
    | { readonly comment: IssueComment; readonly lines: ReadonlyArray<string> }
    | "none"
    | "ambiguous";
}

/**
 * The round and the suffix of a review comment of `kind`: the round number at its one position of the first non-blank
 * line, right after `### Plan review round ` or `### Code review round `, a positive decimal with no leading zero, then
 * the line end or a documented suffix such as `, delta`, `, full`, or `, lens <name>`; the suffix is the rest of that
 * line. `round 3.5` names no round, also when a suffix names another. Undefined when the line names no round.
 */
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

/** The latest trusted comment that `parseReviewComment` reads as `kind` and whose `reviewRound` is `round`. */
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

/**
 * The latest trusted review of `kind` and the one record candidate of its window, of either phase (`recordCandidate`);
 * two candidates are ambiguous. Undefined when the plan has no such review.
 */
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

/**
 * The completion response of a deciding record: among the comments of its window before the record whose first line is
 * exactly `#### Manager response to round <round>`, the one with a decision evidence line of either kind. A pending
 * response without such a line is skipped. Without a record, as before its post, the whole window counts.
 */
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

// A decision line of either kind, `Plan pass:` or `Landing:`, by the record field patterns: the one grammar of a pass
// line for the completion response, the pending response, and the filing header.
const isDecisionLine = (line: string): boolean =>
  PLAN_PASS_FIELD.test(line) || LANDING_FIELD.test(line);

/** The evidence lines of `text` that match a decision field of either kind. */
export const decisionLines = (text: string): Array<string> =>
  evidenceLines(text)
    .map((entry) => entry.line)
    .filter(isDecisionLine);

// Since 0.33.29 a code round names the blob of its plan copy (`plan copy <oid>`); an older footer has no such field.
const REVIEWED_HEAD_LINE = new RegExp(
  `^Reviewed head: (${OBJECT_ID_SOURCE}) base tip (${OBJECT_ID_SOURCE})(?: plan copy (${OBJECT_ID_SOURCE}))?$`,
);

/** The `Reviewed head:` record of a code-review round comment, with its 0-based line index. */
export interface ReviewedHead {
  readonly head: string;
  readonly baseTip: string;
  // The blob ID of the plan copy that the round reviewed, undefined for a footer without it.
  readonly planCopy: string | undefined;
  readonly index: number;
}

/**
 * The `Reviewed head:` record of a code-review round comment, as the contract's Code-review rounds reads it: of all
 * lines, exactly one candidate, a whole unfenced line with blank lines or the comment bounds around it, and that
 * candidate is the footer, with only blank lines after it up to the end of the comment or up to the first unfenced
 * `#### Manager response to round <j>` heading. Its head, its base tip, its plan copy, and its 0-based line index;
 * undefined when the comment has no record.
 */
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

// The index of the first unfenced `#### Manager response to round <j>` heading after the first line, or -1.
const responseBoundary = (lines: ReadonlyArray<string>, fenced: ReadonlyArray<boolean>): number =>
  lines.findIndex((line, index) => index > 0 && !fenced[index] && isManagerResponseHeading(line));

/** The raw text of `body` above its first unfenced manager response heading, or the whole body without one. */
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

/**
 * The 1-based number of the first line of a review block that only the manager writes: an unfenced manager response
 * heading, an evidence line that starts `Reviewed export:` or `Reviewed head:`, a line that starts `Plan pass:` or
 * `Landing:` at any line start that record discovery reads, or an unfenced line after the first nonblank line that
 * opens a block of either review kind. The fence mask and the first line are those of `parseReviewComment`, which
 * reads the trimmed comment, so a heading that a first-column fence quotes opens no block. Undefined when the block
 * holds none.
 */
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

// A line break that the JavaScript line match and GitHub can read in different ways (contract, Disposition gate):
// U+2028, U+2029, U+0085, or a CR that no LF follows. The gate refuses text that holds one.
const LINE_BREAK_CHARACTER = /\r(?!\n)|[\u0085\u2028\u2029]/;

/** The 1-based line, counted at LF, of the first line break character of `text` other than LF and CRLF. */
export function lineBreakCharacter(text: string): number | undefined {
  const index = text.search(LINE_BREAK_CHARACTER);
  return index < 0 ? undefined : text.slice(0, index).split("\n").length;
}

/** A receipt candidate: a comment whose raw body starts with `Follow-up issue:`, with its lines. */
export interface ReceiptCandidate {
  readonly comment: IssueComment;
  readonly lines: ReadonlyArray<string>;
}

/**
 * The receipt candidate of `comment` when its raw body starts with `Follow-up issue:`, with its lines: the raw body
 * without at most one terminal line ending, split at LF or CRLF, with no line trimmed or dropped. The caller refuses a
 * candidate whose line breaks, shape, binding, or field is not that of the receipt of its response.
 */
export const receiptCandidate = (comment: IssueComment): ReceiptCandidate | undefined =>
  FOLLOW_UP_FIELD.test(comment.body)
    ? { comment, lines: comment.body.replace(/\r?\n$/, "").split(/\r?\n/) }
    : undefined;

/** The receipt candidates of `comments`, in order (`receiptCandidate`). */
export const receiptCandidates = (comments: ReadonlyArray<IssueComment>): Array<ReceiptCandidate> =>
  comments.flatMap((comment) => receiptCandidate(comment) ?? []);

/**
 * The receipt candidates after a pass response (contract, Follow-up issues): those of the trusted comments of the
 * window after `response` and before `record`, or to the window end without a record.
 */
export function filingReceipts(
  deciding: DecidingRecord,
  response: IssueComment,
  record: IssueComment | undefined,
): Array<ReceiptCandidate> {
  const from = deciding.window.indexOf(response);
  const to = record === undefined ? -1 : deciding.window.indexOf(record);
  return receiptCandidates(deciding.window.slice(from + 1, to < 0 ? undefined : to));
}

// The line of a pending response, which `follow-up` requires in the comment that `--pending` names, and which the
// filing check of `land-check` reads on trimmed lines.
const PENDING_LINE = "Follow-up issue: pending";
/** Whether a line, trimmed, is the pending line of a filing pass response. */
export const isPendingFilingLine = (line: string): boolean => line.trim() === PENDING_LINE;
/** Where a pending response breaks its form: in the pending header, or with a later pass or pending line. */
export interface PendingMismatch {
  readonly kind: "header" | "extra";
  /** The 1-based line. */
  readonly line: number;
}

/**
 * The one check of a pending response (D20), which `plan follow-up` and the disposition gate share. The comment starts
 * with the pending header: line 1 the response heading of round `round`, line 3 the pass line of `phase` (for code with
 * a 40- or 64-hex reviewed head), line 5 the pending line, and lines 2, 4, and 6 blank (or the comment ends after line
 * 5); a header that starts the comment is in no list, quote, code block, or HTML block. After the header, no line holds
 * another pass line or pending line. Lines end at CRLF, LF, or a bare CR, as `parseReviewComment` splits a comment.
 */
export function pendingResponseMismatch(
  body: string,
  phase: "plan" | "code",
  round: string,
): PendingMismatch | undefined {
  const lines = body.split(/\r\n|\r|\n/);
  // The filing pass line of `phase`, read by the record field pattern with its item checked on the parsed match.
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

/**
 * The `Follow-up issue:` evidence lines of a response as earlier docks-kit versions wrote it, whatever their values,
 * in a response that holds no `Follow-up issue: pending` line, so that no pending response counts. The caller checks
 * that there is one and that its value is an issue URL.
 */
export function inlineFollowUps(response: IssueComment): Array<string> {
  if (textLines(response.body).some(isPendingFilingLine)) return [];
  return evidenceLines(response.body)
    .map((entry) => entry.line)
    .filter((line) => FOLLOW_UP_FIELD.test(line));
}

// The archive record that `archive` posts with each successful archive, so that a later recovery knows which archive
// rule finished the plan (E1). A reopen comment ends the record of the archive before it.
export const parentRecord = (children: ReadonlyArray<{ readonly number: number }>): string =>
  `Archived as parent: children ${children.map((child) => `#${child.number}`).join(", ")}`;
export const landingRecord = (pr: number): string => `Archived with landing pull request #${pr}`;
// A reopen comment of `reopen` or `archive` ends the archive cycle before it.
const isReopenComment = (comment: IssueComment): boolean =>
  comment.body.trim().startsWith("Reopened: ");

/** The archive record that a line, trimmed, holds: a parent record, a landing record, or none. */
export function isArchiveRecordLine(line: string): "parent" | "landing" | undefined {
  const text = line.trim();
  if (/^Archived as parent: children #\d+(?:, #\d+)*$/.test(text)) return "parent";
  return /^Archived with landing pull request #\d+$/.test(text) ? "landing" : undefined;
}

/**
 * The 1-based number of the first line of `text`, at CRLF, LF, or a bare CR and fenced lines included, that the
 * filing check or the archive rule reads: a pending line, an archive record, or a `Follow-up issue:` field line.
 */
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

// The trusted comments of the current archive cycle: the ones after the latest trusted reopen comment.
export function cycleComments(issue: CommentSource): Array<IssueComment> {
  const trusted = trustedComments(issue);
  let reopened = -1;
  trusted.forEach((comment, index) => {
    if (isReopenComment(comment)) reopened = index;
  });
  return trusted.slice(reopened + 1);
}

// Whether the current archive cycle already holds a trusted comment with the line `record`, so that a rerun does not
// post the record again, while the archive after a reopen gets its own record.
export const recorded = (issue: CommentSource, record: string): boolean =>
  cycleComments(issue).some((comment) =>
    comment.body.split(/\r?\n/).some((line) => line.trim() === record),
  );

// Authority events (contract, Delegated decisions). The parsing is not symmetric because each misreading must fail
// closed: a wrong `in force` gives the agent authority that the user did not give, and a wrong end only sends the
// questions back to the user. So a grant's first line must be exact, and a quoted or decorated grant is no event;
// a revocation's first line is read through emphasis, code marks, and case, so a hand-typed revocation still ends
// the grant; and a parent that the helper cannot read or check gives no grant.
const GRANT_EVENT = /^Delegation grant: (?:(yolo): )?(.*\S)$/;
// An ultra-yolo grant holds the merge, so it has its own prefix: no record under the older prefix changes meaning.
const ULTRA_YOLO_GRANT_EVENT = /^Ultra-yolo grant: (.*\S)$/;
const PARENT_EVENT = /^Parent event:(.*)$/;
const ULTRA_YOLO_PARENT_EVENT = /^Parent event: (\d+)$/;
const PRIOR_EVENT = /^Prior event: (\d+|none)$/;
const RUN_START = /^Run start: (.*)$/;

type GrantEvent = {
  readonly id: string;
  readonly createdAt: string;
  /** The comment body, which `show` hashes when it prints the event on its `authority:` line. */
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
      /** The comment ID of the `Prior event:` line, `null` for `none`, `undefined` when the line is missing or malformed. */
      readonly priorEvent: string | null | undefined;
      /** The `Run start:` time in milliseconds, `undefined` when the line is missing or malformed. */
      readonly runStart: number | undefined;
      /** Whether the event has no line after `Run start:` other than one exact `Parent event: <digits>` line. */
      readonly exactForm: boolean;
    });

type UltraYoloEvent = Extract<AuthorityEvent, { readonly kind: "ultra-yolo" }>;

// A quote compares after trimming and without one pair of surrounding double quotes.
function delegationQuote(quote: string): string {
  const text = quote.trim();
  return /^".*"$/s.test(text) ? text.slice(1, -1) : text;
}

// The `Run start:` value is the `Date` header of a GitHub API response, an IMF-fixdate in whole seconds such as
// `Wed, 02 Dec 2026 10:00:00 GMT`. Only a value that `toUTCString` prints back unchanged counts.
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
  // An ultra-yolo event is exactly three lines, or four with an exact `Parent event:` line. Any other line refuses it,
  // so a displaced or malformed link never turns a linked event into a direct grant. Only one terminal line ending is
  // removed: padding or a blank line after the metadata is another line, and it refuses the event.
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
  // A malformed `Parent event:` value still counts as a link, and it never matches a parent event.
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

// Why an ultra-yolo grant fails its prior-event check, or undefined when it passes. The named prior event must be
// the latest trusted authority event before the grant, or `none` when no such event exists, and `Run start` must
// lie strictly between that event and the grant. GitHub times have whole seconds, so an equal second cannot prove
// the order and refuses the grant (fail closed).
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

/** The plan fields that the grant rule reads. */
export interface GrantSource extends CommentSource {
  readonly parent: ParentLink | null | undefined;
}

/** The read of the parent plan: its authority events and whether it has a parent, or a read that failed. */
export type ParentRead =
  | {
      readonly kind: "read";
      readonly events: ReadonlyArray<AuthorityEvent>;
      readonly hasParent: boolean;
    }
  | { readonly kind: "unreadable" };

/** A trusted authority event that grants: every kind but a revocation. */
export type GrantingEvent = Exclude<AuthorityEvent, { readonly kind: "revocation" }>;

/**
 * What the events of a plan, and of its parent when it has one, say about its grant, before the Goal is read:
 * no event, a revocation, an event that a rule refuses (with the reason), a parent event that ended the grant, a
 * parent that cannot be read, or the deciding grant event.
 */
export type Authority =
  | { readonly kind: "none" }
  | { readonly kind: "revoked"; readonly id: string }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "ended"; readonly parent: number; readonly id: string }
  | { readonly kind: "parentUnreadable"; readonly parent: number }
  | {
      readonly kind: "event";
      readonly event: GrantingEvent;
      /** The parent event that a linked child event names and that keeps the child grant in force. */
      readonly parent?: AuthorityEvent;
    };

const invalid = (reason: string): Authority => ({ kind: "invalid", reason });

// The rules of the `grant:` line that read only the plan's own `events`, the authority events of `issue` in order.
// The plan's latest trusted event decides; an ultra-yolo grant must also pass its prior-event check. For a child whose
// latest event is a grant, the result names the parent to read and carries that event; the caller reads the parent
// once and calls parentAuthority.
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

// The parent rules for the child grant `event` that resolveAuthority carried, with the read of parent #`parent`.
export function parentAuthority(
  event: GrantingEvent,
  parent: number,
  parentRead: ParentRead,
): Authority {
  if (parentRead.kind === "unreadable") return { kind: "parentUnreadable", parent };
  const parentLatest = parentRead.events.at(-1);
  // A linked grant holds only while the named event is the parent's latest, whatever the timestamps say; an
  // unlinked grant ends at any parent event that is not older than it. Equal timestamps cannot prove the order, so
  // a parent event with the same time ends the grant too (fail closed).
  const ended =
    event.parentEvent === undefined
      ? parentLatest !== undefined &&
        Date.parse(parentLatest.createdAt) >= Date.parse(event.createdAt)
      : parentLatest?.id !== event.parentEvent;
  if (ended)
    return parentLatest
      ? { kind: "ended", parent, id: parentLatest.id }
      : invalid(`parent #${parent} has no trusted authority event`);
  // An inherited ultra-yolo grant passes the merge one level down only: the parent event must be an ultra-yolo
  // grant with the same quote that passes its own check, on a parent plan without a parent.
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

// The `grant:` line of `show` and its advice, from `authority` and the live delegation lines of the Goal. The one live
// line must match the deciding event in kind and quote. The reason for a line without an event, and the removal
// advice of an ended grant, need a live line.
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
