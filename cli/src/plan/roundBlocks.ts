/**
 * The text of a round comment (contract, Review loop item 2): the checks of each review block and of the manager
 * response, their join with the evidence line, and the checks that read the result as the disposition gate reads it.
 */
import { Effect } from "effect";

import { checkCodeRoundComment, planRoundReceipt } from "./dispositions";
import { refusal } from "./gateGit";
import {
  blockHiddenExample,
  isField,
  isManagerResponseHeading,
  filingOrArchiveLine,
  lineBreakCharacter,
  managerOwnedLine,
  parseReviewComment,
  receiptIndex,
  reviewedHead,
  reviewGrammarLine,
  reviewPart,
  reviewRound,
  unsafeMarkup,
  VERDICT_SEVERITY,
  type ReviewKind,
  type Verdict,
} from "./reviews";
import { pathText } from "./roundGit";
import { PlanFiles } from "./services";
import { attempt, fail, type PlanRefusal } from "./types";

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The text of a file given as bytes, or the refusal that `label` words. */
export const readText = Effect.fn("plan.roundBlocks.readText")(function* (
  prefix: string,
  file: string,
  label: string,
) {
  const bytes = yield* (yield* PlanFiles).readBytes(Buffer.from(file, "latin1"));
  if (bytes === undefined)
    return yield* refusal(`${label} ${pathText(file)} does not exist`, prefix);
  const text = yield* attempt(() => STRICT_UTF8.decode(bytes)).pipe(
    Effect.mapError(() => refusal(`${label} is not UTF-8`, prefix)),
  );
  return text;
});

/**
 * The checks of one block (T5.1), with its round suffix. A block leaves no fence open: the round comment joins it with
 * the next block or the evidence line, which an open fence would read as an example.
 */
export function checkBlock(text: string, index: number, kind: ReviewKind, round: number): string {
  const label = `block ${index}`;
  const breaks = lineBreakCharacter(text);
  if (breaks !== undefined)
    fail(`${label} holds a line break other than LF or CRLF: line ${breaks}`);
  const hidden = blockHiddenExample(text);
  switch (hidden?.kind) {
    case "markup":
      fail(`${label} holds markup that can hide an example: line ${hidden.line}`);
      break;
    case "open fence":
      fail(`${label} leaves the fence of line ${hidden.line} open`);
      break;
    case undefined:
      break;
  }
  if (parseReviewComment(text)?.kind !== kind) fail(`${label} is no ${kind} review block`);
  const named = reviewRound(text, kind);
  if (named?.round !== round) return fail(`${label} names no ${kind} review round ${round}`);
  const owned = managerOwnedLine(text);
  if (owned !== undefined)
    fail(`${label} holds a line that only the manager writes: line ${owned}`);
  const record = filingOrArchiveLine(text);
  if (record !== undefined) fail(`${label} holds a filing or archive record line: line ${record}`);
  return named.suffix.trimEnd();
}

/** The checks of the manager response to round `round - 1` (T5.3, D7). */
export function checkResponse(text: string, round: number): void {
  const breaks = lineBreakCharacter(text);
  if (breaks !== undefined)
    fail(`the response holds a line break other than LF or CRLF: line ${breaks}`);
  const markup = unsafeMarkup(text);
  if (markup !== undefined)
    fail(`the response holds markup that can hide an example: line ${markup}`);
  const lines = text.split(/\r?\n/);
  const heading = `#### Manager response to round ${round - 1}`;
  if (lines[0] !== heading) fail(`the response does not start with the line ${heading}`);
  lines.forEach((line, index) => {
    if (index === 0) return;
    if (isManagerResponseHeading(line))
      fail(`the response holds another manager response heading: line ${index + 1}`);
    if (isField(line)) fail(`the response holds a record field line: line ${index + 1}`);
    if (reviewGrammarLine(line))
      fail(`the response holds a line that the review grammar reads: line ${index + 1}`);
  });
  const record = filingOrArchiveLine(text);
  if (record !== undefined)
    fail(`the response holds a filing or archive record line: line ${record}`);
}

/**
 * What the evidence line of a round names: the export blob of a plan round; the head, the base tip, and the blob of the
 * plan copy of a code round.
 */
export type RoundEvidence =
  | { readonly kind: "plan"; readonly blob: string }
  | {
      readonly kind: "code";
      readonly head: string;
      readonly tip: string;
      readonly planCopy: string;
    };

/** The round comment of the blocks, the evidence line, and the response (T5.4), with the line of each part. */
function assemble(
  blocks: ReadonlyArray<string>,
  evidence: string,
  response: string | undefined,
): { readonly body: string; readonly evidenceLine: number; readonly reviewLength: number } {
  // Each block keeps its bytes; a separator after it ends its last line and leaves one blank line.
  const blocksText = blocks
    .map((block) => `${block}${/\r?\n$/.test(block) ? "\n" : "\n\n"}`)
    .join("");
  const evidenceLine = blocksText.split(/\r\n|\r|\n/).length - 1;
  const review = `${blocksText}${evidence}\n`;
  return {
    body: response === undefined ? review : `${review}\n${response}`,
    evidenceLine,
    reviewLength: review.length + (response === undefined ? 0 : 1),
  };
}

/**
 * The round comment of round `round` (T5.4, D12): the checked blocks, the evidence line, and the checked response,
 * read as the disposition gate reads it. It must read as its kind with the most severe verdict of the blocks, end its
 * review part where the response starts, and hold the evidence line where it was inserted. Returns the body and its
 * verdict, or the refusal after `prefix`.
 */
export const roundCommentBody = Effect.fn("plan.roundBlocks.roundCommentBody")(function* (
  prefix: string,
  round: number,
  blocks: ReadonlyArray<string>,
  response: string | undefined,
  evidence: RoundEvidence,
) {
  const misread = (reason: string): PlanRefusal =>
    refusal(`the round comment does not read as its blocks: ${reason}`, prefix);
  const { kind } = evidence;
  const { body, evidenceLine, reviewLength } = assemble(
    blocks,
    evidence.kind === "plan"
      ? `Reviewed export: plan-review round ${round} blob ${evidence.blob}`
      : `Reviewed head: ${evidence.head} base tip ${evidence.tip} plan copy ${evidence.planCopy}`,
    response,
  );
  const parsed = parseReviewComment(body);
  const verdict = blocks
    .map((block): Verdict => parseReviewComment(block)?.verdict ?? "blocked")
    .reduce((worst, next) => (VERDICT_SEVERITY[next] > VERDICT_SEVERITY[worst] ? next : worst));
  if (parsed?.kind !== kind || parsed.verdict !== verdict)
    return yield* misread(
      `it reads ${parsed === undefined ? "as no review" : `${parsed.kind} ${parsed.verdict}`}, not ${kind} ${verdict}`,
    );
  if (reviewPart(body).length !== reviewLength)
    return yield* misread("the response heading is not the inserted one");
  const asMisread = (error: PlanRefusal): PlanRefusal =>
    misread(error.message.replace(/^[a-z-]+: refused: /, ""));
  if (evidence.kind === "plan") {
    yield* attempt(() => planRoundReceipt(body, round, evidence.blob)).pipe(
      Effect.mapError(asMisread),
    );
    if (receiptIndex(body, round) !== evidenceLine)
      return yield* misread("the Reviewed export line is not the inserted one");
  } else {
    yield* attempt(() => checkCodeRoundComment(body, round, evidence.head)).pipe(
      Effect.mapError(asMisread),
    );
    const record = reviewedHead(body);
    if (
      record?.index !== evidenceLine ||
      record.baseTip !== evidence.tip ||
      record.planCopy !== evidence.planCopy
    )
      return yield* misread("the Reviewed head line is not the inserted one");
  }
  return { body, verdict };
});
