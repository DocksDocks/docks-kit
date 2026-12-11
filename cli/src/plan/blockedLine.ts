const BLOCKED_LINE = /^(Blocked:[^\n]*)\n?\s*/i;
const BLOCKED_PREFIX = "Blocked:";
const BLOCKED_KINDS = ["waiting", "stall", "paused"] as const;
const KIND_PREFIX = /^([a-z]+):(.*)$/i;
const WAITS_ON = /^waits on\s+(\S.*)$/i;
const REVIEW = /^review\s+(\d{4}-\d{2}-\d{2})$/i;

export const BLOCKED_GRAMMAR = "<kind>: <what>; waits on <who>; review <YYYY-MM-DD>";

type BlockedKind = (typeof BLOCKED_KINDS)[number];

export type BlockedLine =
  | { readonly kind: "absent" }
  | {
      readonly kind: "structured";
      readonly block: BlockedKind;
      readonly what: string;
      readonly waitsOn: string;
      readonly review: string;
    }
  | { readonly kind: "legacy"; readonly text: string; readonly note?: string };

export function splitBlocked(openQuestions: string): {
  readonly line: string | undefined;
  readonly rest: string;
} {
  const match = BLOCKED_LINE.exec(openQuestions);
  return match === null
    ? { line: undefined, rest: openQuestions }
    : { line: match[1], rest: openQuestions.slice(match[0].length) };
}

export const formatBlocked = (rest: string, reason: string | undefined): string =>
  `${reason === undefined ? "" : `${BLOCKED_PREFIX} ${reason}\n\n`}${rest}`.trim();

const isCalendarDate = (date: string): boolean => {
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
};

export function readBlocked(openQuestions: string): BlockedLine {
  const { line } = splitBlocked(openQuestions);
  if (line === undefined) return { kind: "absent" };
  const text = line.slice(BLOCKED_PREFIX.length).trim();
  const prefix = KIND_PREFIX.exec(text);
  const block = BLOCKED_KINDS.find((kind) => kind === prefix?.[1].toLowerCase());
  if (prefix === null || block === undefined) return { kind: "legacy", text };
  const malformed = (problem: string): BlockedLine => ({
    kind: "legacy",
    text,
    note: `not ${BLOCKED_GRAMMAR}: ${problem}`,
  });
  const [what = "", waits = "", review = "", ...extra] = prefix[2]
    .split(";")
    .map((part) => part.trim());
  if (!what) return malformed("no <what>");
  const waitsOn = WAITS_ON.exec(waits)?.[1];
  if (waitsOn === undefined) return malformed("no waits on <who>");
  const date = REVIEW.exec(review)?.[1];
  if (date === undefined) return malformed("no review <YYYY-MM-DD>");
  if (!isCalendarDate(date)) return malformed(`review ${date} is no calendar date`);
  if (extra.length > 0) return malformed("a part after the review date");
  return { kind: "structured", block, what, waitsOn, review: date };
}
