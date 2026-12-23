import { fenceOpener, isBlank, scanFences } from "./markdown";
import type { IssueComment } from "./types";

const MANAGER_RESPONSE_HEADING = /^#### Manager response to round \d+[ \t]*$/;

export const isManagerResponseHeading = (line: string): boolean =>
  MANAGER_RESPONSE_HEADING.test(line);

const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;

export const textLines = (text: string): Array<string> => text.split(/\r\n|\r|\n/);

export const recordLines = (text: string): Array<string> =>
  textLines(text).filter((line) => !isBlank(line));

interface EvidenceLine {
  readonly index: number;
  readonly line: string;
}

export interface CommentDocument {
  readonly body: string;
  readonly lines: ReadonlyArray<string>;
  readonly fenced: ReadonlyArray<boolean>;
  readonly open: { readonly line: number } | undefined;
  readonly evidence: ReadonlyArray<EvidenceLine>;
}

const commentDocuments = new WeakMap<IssueComment, CommentDocument>();

export function commentDocument(body: string): CommentDocument {
  const lines = textLines(body);
  const { fenced, open } = scanFences(lines, "comment");
  const evidence: Array<EvidenceLine> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (fenced[index] || /^[ \t]/.test(line)) continue;
    const before = lines[index - 1];
    if (before === undefined || isBlank(before) || (!fenced[index - 1] && ATX_HEADING.test(before)))
      evidence.push({ index, line });
  }
  return { body, lines, fenced, open, evidence };
}

export function commentDoc(comment: IssueComment): CommentDocument {
  let doc = commentDocuments.get(comment);
  if (doc === undefined || doc.body !== comment.body) {
    doc = commentDocument(comment.body);
    commentDocuments.set(comment, doc);
  }
  return doc;
}

export const documentOf = (input: string | CommentDocument): CommentDocument =>
  typeof input === "string" ? commentDocument(input) : input;

export function isCommentDocument(value: unknown): value is CommentDocument {
  return (
    typeof value === "object" &&
    value !== null &&
    "body" in value &&
    "lines" in value &&
    "fenced" in value &&
    "evidence" in value
  );
}

export function evidenceLines(text: string | CommentDocument): ReadonlyArray<EvidenceLine> {
  return documentOf(text).evidence;
}

function markupLine(
  lines: ReadonlyArray<string>,
  fenced: ReadonlyArray<boolean>,
): number | undefined {
  const indentedFence = (line: string): boolean =>
    /^ {1,3}[`~]/.test(line) && fenceOpener(line.trimStart(), "strict") !== undefined;
  const index = lines.findIndex(
    (line, position) => !fenced[position] && (/^ {0,3}</.test(line) || indentedFence(line)),
  );
  return index < 0 ? undefined : index + 1;
}

export function unsafeMarkup(text: string | CommentDocument): number | undefined {
  const doc = documentOf(text);
  return markupLine(doc.lines, doc.fenced);
}

type HiddenExample =
  | { readonly kind: "markup"; readonly line: number }
  | { readonly kind: "open fence"; readonly line: number };

export function blockHiddenExample(text: string | CommentDocument): HiddenExample | undefined {
  const doc = documentOf(text);
  const markup = markupLine(doc.lines, doc.fenced);
  if (markup !== undefined) return { kind: "markup", line: markup };
  return doc.open === undefined ? undefined : { kind: "open fence", line: doc.open.line };
}

export function receiptIndex(text: string | CommentDocument, round: number): number | undefined {
  const doc = documentOf(text);
  const { lines, fenced, evidence } = doc;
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
  return evidence.some((entry) => entry.index === last) ? last : undefined;
}

export const responseBoundary = (
  lines: ReadonlyArray<string>,
  fenced: ReadonlyArray<boolean>,
): number =>
  lines.findIndex((line, index) => index > 0 && !fenced[index] && isManagerResponseHeading(line));

export function reviewPart(input: string | CommentDocument): string {
  const doc = documentOf(input);
  const boundary = responseBoundary(doc.lines, doc.fenced);
  if (boundary < 0) return doc.body;
  const breaks = /\r\n|\r|\n/g;
  let offset = 0;
  for (let line = 0; line < boundary; line += 1) {
    const found = breaks.exec(doc.body);
    if (found === null) return doc.body;
    offset = found.index + found[0].length;
  }
  return doc.body.slice(0, offset);
}

const LINE_BREAK_CHARACTER = /\r(?!\n)|[\u0085\u2028\u2029]/;

export function lineBreakCharacter(text: string): number | undefined {
  const index = text.search(LINE_BREAK_CHARACTER);
  return index < 0 ? undefined : text.slice(0, index).split("\n").length;
}
