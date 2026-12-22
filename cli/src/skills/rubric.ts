import * as Iterable from "effect/Iterable";

import {
  type Extracted,
  extractFrontmatter,
  type FrontmatterMapping,
  mappingField,
  type Parsed,
  parseFrontmatter,
} from "./frontmatter";

const SECONDS_PER_DAY = 86_400;

export const FRESH_DAYS = 180;
export const LISTING_DESCRIPTION_LENGTH = 500;
const MAX_LONG_DESCRIPTION = 1000;
const MAX_CONSTRAINT_POINTS = 3;
const MAX_SLOP_POINTS = 2;
export const MIN_TARGET_BODY_LINES = 80;
export const MAX_TARGET_BODY_LINES = 310;

export function splitLines(content: string): Array<string> {
  return (content.endsWith("\n") ? content.slice(0, -1) : content).split("\n");
}

export const bodyLines = (body: string): Array<string> => (body === "" ? [] : splitLines(body));

export const countLines = (lines: ReadonlyArray<string>, pattern: RegExp): number =>
  lines.reduce((count, line) => (pattern.test(line) ? count + 1 : count), 0);

export const anyLine = (lines: ReadonlyArray<string>, pattern: RegExp): boolean =>
  lines.some((line) => pattern.test(line));

const SLOP_PATTERN = /\b(comprehensive|robust|elegant|seamless)\b/i;

export function slopCount(lines: ReadonlyArray<string>): number {
  let inFence = false;
  let count = 0;
  for (const line of lines) {
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && SLOP_PATTERN.test(line.includes("`") ? line.replace(/`[^`]*`/g, "") : line)) {
      count += 1;
    }
  }
  return count;
}

export function dateSeconds(date: string): number {
  const millis = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(millis) ? 0 : Math.floor(millis / 1000);
}

export const ageDays = (nowSeconds: number, dateSecondsValue: number): number =>
  Math.floor((nowSeconds - dateSecondsValue) / SECONDS_PER_DAY);

export function textField(value: FrontmatterMapping | undefined, key: string): string {
  const field = value?.[key];
  return typeof field === "string" ? field : "";
}

export const metadataUpdated = (front: FrontmatterMapping): string =>
  textField(mappingField(front, "metadata"), "updated");

export function metadataUpstream(front: FrontmatterMapping): FrontmatterMapping | undefined {
  const metadata = mappingField(front, "metadata");
  return metadata === undefined ? undefined : mappingField(metadata, "upstream");
}

export interface ParsedSkill {
  readonly lines: ReadonlyArray<string>;
  readonly extracted: Extracted;
  readonly parsed: Parsed | undefined;
  readonly bodyLineCount: number;
  readonly slop: number;
}

export function parseSkill(content: string): ParsedSkill {
  const lines = splitLines(content);
  const extracted = extractFrontmatter(content);
  const parsed = extracted.ok ? parseFrontmatter(extracted.text) : undefined;
  const bodyLineCount = extracted.ok ? bodyLines(extracted.body).length : 0;
  const slop = slopCount(lines);
  return { lines, extracted, parsed, bodyLineCount, slop };
}

export function scoreSkillOf(skill: ParsedSkill, nowMillis: number): number {
  const { lines, parsed, bodyLineCount, slop } = skill;
  const front = parsed?.ok === true ? parsed.value : {};
  const nowSeconds = Math.floor(nowMillis / 1000);
  let points = 0;
  const upstream = metadataUpstream(front);
  const description = textField(front, "description");
  const descriptionLength = Iterable.size(description);
  if (upstream !== undefined ? /use when/i.test(description) : /^use when/i.test(description)) {
    points += 2;
  }
  if (descriptionLength > 0 && descriptionLength <= LISTING_DESCRIPTION_LENGTH) points += 2;
  else if (descriptionLength > 0 && descriptionLength <= MAX_LONG_DESCRIPTION) points += 1;
  const updated = metadataUpdated(front) || textField(upstream, "vendored_at");
  if (updated !== "") {
    const seconds = dateSeconds(updated);
    if (seconds > 0 && ageDays(nowSeconds, seconds) <= FRESH_DAYS) points += 1;
  }
  points += Math.min(MAX_CONSTRAINT_POINTS, countLines(lines, /<constraint>/));
  const bad = anyLine(lines, /\bBAD\b|\/\/\s*BAD|#\s*BAD/);
  const good = anyLine(lines, /\bGOOD\b|\/\/\s*GOOD|#\s*GOOD/);
  if ((bad && good) || (anyLine(lines, /wrong fix/i) && anyLine(lines, /right fix/i))) points += 2;
  points += Math.max(0, MAX_SLOP_POINTS - slop);
  if (anyLine(lines, /^\|.*\|/)) points += 1;
  if (anyLine(lines, /^```[a-z]+/)) points += 1;
  if (bodyLineCount >= MIN_TARGET_BODY_LINES && bodyLineCount <= MAX_TARGET_BODY_LINES) points += 2;
  return points;
}

export function scoreSkill(content: string, nowMillis: number): number {
  return scoreSkillOf(parseSkill(content), nowMillis);
}
