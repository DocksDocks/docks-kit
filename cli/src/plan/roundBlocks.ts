import { Effect } from "effect";

import {
  blockHiddenExample,
  commentDocument,
  isManagerResponseHeading,
  lineBreakCharacter,
  receiptIndex,
  reviewPart,
  unsafeMarkup,
} from "./commentDoc";
import { refusal } from "./core";
import { checkCodeRoundComment, planRoundReceipt } from "./dispositionRecords";
import {
  parseReviewComment,
  reviewGrammarLine,
  VERDICT_SEVERITY,
  type ReviewKind,
  type Verdict,
} from "./reviewVerdict";
import {
  filingOrArchiveLine,
  isField,
  managerOwnedLine,
  reviewedHead,
  reviewRound,
} from "./reviews";
import { pathText } from "./roundGit";
import { PlanFiles } from "./services";
import { attempt, fail, type PlanRefusal } from "./types";

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

export function checkBlock(text: string, index: number, kind: ReviewKind, round: number): string {
  const label = `block ${index}`;
  const breaks = lineBreakCharacter(text);
  if (breaks !== undefined)
    fail(`${label} holds a line break other than LF or CRLF: line ${breaks}`);
  const doc = commentDocument(text);
  const hidden = blockHiddenExample(doc);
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
  if (parseReviewComment(doc)?.kind !== kind) fail(`${label} is no ${kind} review block`);
  const named = reviewRound(text, kind);
  if (named?.round !== round) return fail(`${label} names no ${kind} review round ${round}`);
  const owned = managerOwnedLine(doc);
  if (owned !== undefined)
    fail(`${label} holds a line that only the manager writes: line ${owned}`);
  const record = filingOrArchiveLine(text);
  if (record !== undefined) fail(`${label} holds a filing or archive record line: line ${record}`);
  return named.suffix.trimEnd();
}

export function checkResponse(text: string, round: number): void {
  const breaks = lineBreakCharacter(text);
  if (breaks !== undefined)
    fail(`the response holds a line break other than LF or CRLF: line ${breaks}`);
  const doc = commentDocument(text);
  const markup = unsafeMarkup(doc);
  if (markup !== undefined)
    fail(`the response holds markup that can hide an example: line ${markup}`);
  const lines = doc.lines;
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

export type RoundEvidence =
  | { readonly kind: "plan"; readonly blob: string }
  | {
      readonly kind: "code";
      readonly head: string;
      readonly tip: string;
      readonly planCopy: string;
    };

function assemble(
  blocks: ReadonlyArray<string>,
  evidence: string,
  response: string | undefined,
): { readonly body: string; readonly evidenceLine: number; readonly reviewLength: number } {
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
  const doc = commentDocument(body);
  const parsed = parseReviewComment(doc);
  const verdict = blocks
    .map((block): Verdict => parseReviewComment(block)?.verdict ?? "blocked")
    .reduce((worst, next) => (VERDICT_SEVERITY[next] > VERDICT_SEVERITY[worst] ? next : worst));
  if (parsed?.kind !== kind || parsed.verdict !== verdict)
    return yield* misread(
      `it reads ${parsed === undefined ? "as no review" : `${parsed.kind} ${parsed.verdict}`}, not ${kind} ${verdict}`,
    );
  if (reviewPart(doc).length !== reviewLength)
    return yield* misread("the response heading is not the inserted one");
  const asMisread = (error: PlanRefusal): PlanRefusal =>
    misread(error.message.replace(/^[a-z-]+: refused: /, ""));
  if (evidence.kind === "plan") {
    yield* attempt(() => planRoundReceipt(doc, round, evidence.blob)).pipe(
      Effect.mapError(asMisread),
    );
    if (receiptIndex(doc, round) !== evidenceLine)
      return yield* misread("the Reviewed export line is not the inserted one");
  } else {
    yield* attempt(() => checkCodeRoundComment(doc, round, evidence.head)).pipe(
      Effect.mapError(asMisread),
    );
    const record = reviewedHead(doc);
    if (
      record?.index !== evidenceLine ||
      record.baseTip !== evidence.tip ||
      record.planCopy !== evidence.planCopy
    )
      return yield* misread("the Reviewed head line is not the inserted one");
  }
  return { body, verdict };
});
