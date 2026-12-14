const SECONDS_PER_DAY = 86_400;

export const FRESH_DAYS = 180;
const MAX_SHORT_DESCRIPTION = 500;
const MAX_LONG_DESCRIPTION = 1000;
const MAX_CONSTRAINT_POINTS = 3;
const MAX_SLOP_POINTS = 2;
const MIN_TARGET_BODY_LINES = 80;
const MAX_TARGET_BODY_LINES = 310;

export function splitLines(content: string): Array<string> {
  return (content.endsWith("\n") ? content.slice(0, -1) : content).split("\n");
}

export const countLines = (lines: ReadonlyArray<string>, pattern: RegExp): number =>
  lines.reduce((count, line) => (pattern.test(line) ? count + 1 : count), 0);

export const anyLine = (lines: ReadonlyArray<string>, pattern: RegExp): boolean =>
  lines.some((line) => pattern.test(line));

export function bodyAfterFrontmatter(lines: ReadonlyArray<string>): Array<string> {
  let fences = 0;
  const out: Array<string> = [];
  for (const line of lines) {
    if (line === "---" && fences < 2) {
      fences += 1;
      continue;
    }
    if (fences === 2) out.push(line);
  }
  return out;
}

const SLOP_PATTERN = /\b(comprehensive|robust|elegant|seamless)\b/i;

export function slopCount(lines: ReadonlyArray<string>): number {
  let inFence = false;
  const prose: Array<string> = [];
  for (const line of lines) {
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) prose.push(line.replace(/`[^`]*`/g, ""));
  }
  return countLines(prose, SLOP_PATTERN);
}

export function dateSeconds(date: string): number {
  const millis = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(millis) ? 0 : Math.floor(millis / 1000);
}

export const ageDays = (nowSeconds: number, dateSecondsValue: number): number =>
  Math.floor((nowSeconds - dateSecondsValue) / SECONDS_PER_DAY);

function blockDate(lines: ReadonlyArray<string>, block: RegExp, key: string): string {
  const keyPattern = new RegExp(`${key}:`);
  const valuePattern = new RegExp(`${key}:\\s*"?([0-9-]*)"?`);
  let inBlock = false;
  for (const line of lines) {
    if (block.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock && /^[a-z]/.test(line)) inBlock = false;
    if (inBlock && keyPattern.test(line)) return valuePattern.exec(line)?.[1] ?? "";
  }
  return "";
}

export const metadataUpdated = (lines: ReadonlyArray<string>): string =>
  blockDate(lines, /^metadata:/, "updated");

const upstreamVendored = (lines: ReadonlyArray<string>): string =>
  blockDate(lines, /^metadata:/, "vendored_at");

export function hasMetadataUpstream(lines: ReadonlyArray<string>): boolean {
  const fence = /^---\r?$/;
  if (!fence.test(lines[0] ?? "")) return false;
  let inMetadata = false;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (fence.test(line)) return false;
    if (line.startsWith("metadata:")) inMetadata = true;
    else if (/^\S/.test(line)) inMetadata = false;
    else if (inMetadata && /^[ \t]+upstream:/.test(line)) return true;
  }
  return false;
}

function rawDescription(lines: ReadonlyArray<string>): string {
  const line = lines.find((entry) => entry.startsWith("description:")) ?? "";
  return line
    .replace(/^description:\s*/, "")
    .replace(/^"/, "")
    .replace(/"$/, "")
    .replace(/^'/, "")
    .replace(/'$/, "");
}

export function scoreSkill(content: string, nowMillis: number): number {
  const lines = splitLines(content);
  const nowSeconds = Math.floor(nowMillis / 1000);
  let points = 0;
  const vendored = hasMetadataUpstream(lines);
  const description = rawDescription(lines);
  const descriptionLength = [...description].length;
  if (vendored ? /use when/i.test(description) : /^use when/i.test(description)) points += 2;
  if (descriptionLength > 0 && descriptionLength <= MAX_SHORT_DESCRIPTION) points += 2;
  else if (descriptionLength > 0 && descriptionLength <= MAX_LONG_DESCRIPTION) points += 1;
  const updated = metadataUpdated(lines) || (vendored ? upstreamVendored(lines) : "");
  if (updated !== "") {
    const seconds = dateSeconds(updated);
    if (seconds > 0 && ageDays(nowSeconds, seconds) <= FRESH_DAYS) points += 1;
  }
  points += Math.min(MAX_CONSTRAINT_POINTS, countLines(lines, /<constraint>/));
  const bad = anyLine(lines, /\bBAD\b|\/\/\s*BAD|#\s*BAD/);
  const good = anyLine(lines, /\bGOOD\b|\/\/\s*GOOD|#\s*GOOD/);
  if ((bad && good) || (anyLine(lines, /wrong fix/i) && anyLine(lines, /right fix/i))) points += 2;
  points += Math.max(0, MAX_SLOP_POINTS - slopCount(lines));
  if (anyLine(lines, /^\|.*\|/)) points += 1;
  if (anyLine(lines, /^```[a-z]+/)) points += 1;
  const bodyLines = bodyAfterFrontmatter(lines).length;
  if (bodyLines >= MIN_TARGET_BODY_LINES && bodyLines <= MAX_TARGET_BODY_LINES) points += 2;
  return points;
}
