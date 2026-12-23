import { commentDoc, evidenceLines, reviewPart, type CommentDocument } from "./commentDoc";
import { parseReviewComment, type ReviewKind } from "./reviewVerdict";
import {
  decisionLines,
  LANDING_FIELD,
  PLAN_PASS_FIELD,
  responseRound,
  reviewedHead,
  reviewRound,
  type ReviewedHead,
} from "./reviews";
import type { IssueComment } from "./types";

export type RoundMode = "full" | "delta" | "panel";

export interface Round {
  readonly kind: ReviewKind;
  readonly number: number;
  readonly mode: RoundMode;
  readonly position: number;
  readonly createdAt: string;
  readonly head: ReviewedHead | undefined;
}

export interface Response {
  readonly kind: ReviewKind;
  readonly round: number;
  readonly position: number;
  readonly lines: ReadonlyArray<string>;
}

interface Decision {
  readonly kind: ReviewKind;
  readonly round: number;
  readonly position: number;
}

export interface Records {
  readonly rounds: ReadonlyArray<Round>;
  readonly responses: ReadonlyArray<Response>;
  readonly decisions: ReadonlyArray<Decision>;
}

export interface Segment {
  readonly rounds: number;
  readonly decided: boolean;
}

interface KindLoops {
  readonly rounds: ReadonlyArray<Round>;
  readonly segments: ReadonlyArray<Segment>;
  readonly index: ReadonlyArray<number>;
}

export const REVIEW_KINDS: ReadonlyArray<ReviewKind> = ["plan", "code"];
const CEILING: Readonly<Record<ReviewKind, number>> = { plan: 8, code: 6 };
const EXTENSION = 4;
const EXTENSION_LINE = `Ceiling: extended by ${EXTENSION}`;

function roundMode(suffix: string): RoundMode {
  if (/^,\s*lens\b/i.test(suffix)) return "panel";
  if (/^,\s*delta\b/i.test(suffix)) return "delta";
  return "full";
}

function responseText(doc: CommentDocument, review: boolean): string | undefined {
  if (responseRound(doc.body) !== undefined) return doc.body;
  if (!review) return undefined;
  const rest = doc.body.slice(reviewPart(doc).length);
  return responseRound(rest) === undefined ? undefined : rest;
}

export function planRecords(comments: ReadonlyArray<IssueComment>): Records {
  const rounds: Array<Round> = [];
  const responses: Array<Response> = [];
  const decisions: Array<Decision> = [];
  const latestByNumber = new Map<number, Round>();
  const latestOfKind = new Map<string, Round>();
  let latestCode: Round | undefined;
  comments.forEach((comment, position) => {
    const doc = commentDoc(comment);
    const review = parseReviewComment(doc);
    const numbered = review === undefined ? undefined : reviewRound(comment.body, review.kind);
    if (review !== undefined && numbered !== undefined) {
      const round: Round = {
        kind: review.kind,
        number: numbered.round,
        mode: roundMode(numbered.suffix),
        position,
        createdAt: comment.createdAt,
        head: reviewedHead(doc),
      };
      rounds.push(round);
      latestByNumber.set(round.number, round);
      latestOfKind.set(`${round.kind} ${round.number}`, round);
      if (round.kind === "code") latestCode = round;
    }
    const text = responseText(doc, review !== undefined);
    const heading = text === undefined ? undefined : responseRound(text);
    const owner =
      heading === undefined
        ? undefined
        : review === undefined
          ? latestByNumber.get(Number(heading))
          : latestOfKind.get(`${review.kind} ${heading}`);
    let response: Response | undefined;
    if (text !== undefined && owner !== undefined) {
      response = { kind: owner.kind, round: owner.number, position, lines: text.split(/\r?\n/) };
      responses.push(response);
    }
    const decisionSource: string | CommentDocument =
      text === undefined ? (review === undefined ? doc : "") : text === doc.body ? doc : text;
    for (const line of decisionLines(decisionSource)) {
      const pass = PLAN_PASS_FIELD.exec(line);
      if (pass !== null) decisions.push({ kind: "plan", round: Number(pass[2]), position });
      else if (LANDING_FIELD.test(line)) {
        const round = response?.round ?? latestCode?.number;
        if (round !== undefined) decisions.push({ kind: "code", round, position });
      }
    }
  });
  return { rounds, responses, decisions };
}

function distinctRounds(rounds: ReadonlyArray<Round>, kind: ReviewKind): Array<Round> {
  const seen = new Set<number>();
  return rounds.filter((round) => {
    if (round.kind !== kind || seen.has(round.number)) return false;
    seen.add(round.number);
    return true;
  });
}

export function kindLoops(records: Records, kind: ReviewKind): KindLoops {
  const rounds = distinctRounds(records.rounds, kind);
  const boundaries = [
    ...new Set(
      records.decisions
        .filter((decision) => decision.kind === kind)
        .map((decision) => decision.round),
    ),
  ].sort((a, b) => a - b);
  const raw = rounds.map((round) => boundaries.filter((bound) => bound < round.number).length);
  const order = [...new Set(raw)];
  const segments = order.map((id) => ({
    rounds: raw.filter((entry) => entry === id).length,
    decided: id < boundaries.length,
  }));
  return { rounds, segments, index: raw.map((id) => order.indexOf(id)) };
}

function loopState(records: Records, kind: ReviewKind): string {
  const { rounds, segments, index } = kindLoops(records, kind);
  const current = segments.at(-1);
  if (current === undefined) return `${kind} none`;
  const numbers = new Set(
    rounds.filter((_, at) => index[at] === segments.length - 1).map((round) => round.number),
  );
  const extended = records.responses.some(
    (response) =>
      response.kind === kind &&
      numbers.has(response.round) &&
      evidenceLines(response.lines.join("\n")).some((entry) => entry.line === EXTENSION_LINE),
  );
  const ceiling = CEILING[kind] + (extended ? EXTENSION : 0);
  const place = `round ${current.rounds} of ${ceiling} in loop ${segments.length}`;
  if (current.decided) return `${kind} complete, ${place}`;
  if (current.rounds > ceiling) return `${kind} ${place}, past the ceiling`;
  return current.rounds === ceiling ? `${kind} ${place}, at the ceiling` : `${kind} ${place}`;
}

export const loopsLine = (comments: ReadonlyArray<IssueComment>): string => {
  const records = planRecords(comments);
  return `loops: ${REVIEW_KINDS.map((kind) => loopState(records, kind)).join("; ")}`;
};
