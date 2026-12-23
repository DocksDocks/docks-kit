import { createHash } from "node:crypto";

import { PlanRefusal } from "./types";

export const BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;

export const DAY_MS = 86_400_000;

export const PLAN_STATUSES: ReadonlySet<string> = new Set([
  "drafting",
  "planned",
  "ongoing",
  "blocked",
]);

export const PLAN_LABELS: ReadonlyArray<string> = [
  "plan",
  ...[...PLAN_STATUSES].map((status) => `plan:${status}`),
];

export const REPOSITORY_NAME = String.raw`[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+`;

export const DISPOSITIONS_REFUSED = "dispositions: refused: ";

export const gateReason = (message: string): string =>
  message.startsWith(DISPOSITIONS_REFUSED) ? message.slice(DISPOSITIONS_REFUSED.length) : message;

export function escapeControls(text: string): string {
  let escaped = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    escaped +=
      code < 0x20 || (code >= 0x7f && code <= 0x9f)
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : char;
  }
  return escaped;
}

export const refusal = (reason: string, prefix: string): PlanRefusal =>
  new PlanRefusal({ message: `${prefix}${escapeControls(reason)}` });

export const dispositionsRefusal = (reason: string): PlanRefusal =>
  refusal(reason, DISPOSITIONS_REFUSED);

export const refused = (reason: string): never => {
  throw dispositionsRefusal(reason);
};

export const spanContent = (content: string): string =>
  content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content)
    ? content.slice(1, -1)
    : content;

export function unquoteCode(value: string): string {
  return /^`[^`]+`$/.test(value) ? spanContent(value.slice(1, -1)) : value;
}

export const token = (value: string): string => unquoteCode(value.trim()).trim().toLowerCase();

export const stepId = (value: string): string => token(value).replaceAll("-", "_");

export const isPhaseLabel = (name: string): boolean =>
  token(name).startsWith("plan:") && PLAN_STATUSES.has(token(name).slice(5));

export type GitObjectFormat = "sha1" | "sha256";

export function sha256Hex(data: string | Uint8Array): string {
  const hash = createHash("sha256");
  return (typeof data === "string" ? hash.update(data, "utf8") : hash.update(data)).digest("hex");
}

export function gitBlobId(bytes: Uint8Array, format: GitObjectFormat): string {
  return createHash(format).update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function parseCalendarDate(value: string): number | undefined {
  if (!CALENDAR_DATE.test(value)) return undefined;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
    ? time
    : undefined;
}

export const isCalendarDate = (value: string): boolean => parseCalendarDate(value) !== undefined;

const CALENDAR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export const isCalendarTime = (text: string): boolean => {
  const time = Date.parse(text);
  return (
    CALENDAR_TIME.test(text) &&
    Number.isFinite(time) &&
    new Date(time).toISOString() === text.replace(/:(\d{2})Z$/, ":$1.000Z")
  );
};

export function chunksOf<T>(items: ReadonlyArray<T>, size: number): Array<ReadonlyArray<T>> {
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new RangeError(`chunk size must be a positive integer, got ${size}`);
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let index = 0; index < items.length; index += size)
    chunks.push(items.slice(index, index + size));
  return chunks;
}
