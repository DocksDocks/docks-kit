import { Clock, Effect } from "effect";

import { BLOCKED_GRAMMAR, readBlocked, type BlockedLine } from "./blockedLine";
import { DAY_MS, token } from "./core";
import { readLabelEventTimes, stalePlanFields } from "./github/pagination";
import { blankFencedRegions } from "./markdown";
import { printLine } from "./output";
import { contractVersion, parseRawPlan, statusFromIssue } from "./records";
import {
  readTimelineTrustBatch,
  type LabeledEventEntry,
  type TimelineTrust,
} from "./timelineTrust";
import { attempt, fail, type IssueSummary } from "./types";

const BLOCKED_LABEL = "plan:blocked";
const OWNER_LINE = /^Owner:[ \t]*(\S[^\n]*?)[ \t]*$/im;
const STALE_DAYS = /^\d{1,6}$/;
const PAUSE_REASON = BLOCKED_GRAMMAR.replace("<kind>", "paused");

type Activity =
  | { readonly kind: "commented"; readonly at: string }
  | { readonly kind: "no-comment" }
  | {
      readonly kind: "unknown";
      readonly failure: Extract<TimelineTrust, { kind: "untrusted" }>["failure"];
      readonly message: string;
    };

type BlockStart =
  | { readonly kind: "not-blocked" }
  | { readonly kind: "since"; readonly at: string }
  | { readonly kind: "unknown"; readonly reason: string };

type OpenQuestions =
  | { readonly kind: "read"; readonly blocked: BlockedLine; readonly owner: string | undefined }
  | { readonly kind: "unreadable" };

interface StaleRow {
  readonly number: number;
  readonly title: string;
  readonly status: string;
  readonly activity: Activity;
  readonly blockStart: BlockStart;
  readonly openQuestions: OpenQuestions;
  readonly assignees: ReadonlyArray<string>;
  readonly lastEditedAt: string | null;
}

export const daysSince = (at: string, now: number): number =>
  Math.max(0, Math.floor((now - Date.parse(at)) / DAY_MS));

export function staleDays(value: string): number {
  if (!STALE_DAYS.test(value)) fail(`--stale requires a whole number of days, not ${value}`);
  return Number(value);
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const newest = <T extends { readonly createdAt: string }>(
  entries: ReadonlyArray<T>,
): T | undefined =>
  entries.reduce<T | undefined>(
    (latest, entry) =>
      latest === undefined || Date.parse(entry.createdAt) >= Date.parse(latest.createdAt)
        ? entry
        : latest,
    undefined,
  );

function activityOf(trust: TimelineTrust, assignees: ReadonlyArray<string>): Activity {
  if (trust.kind === "untrusted")
    return { kind: "unknown", failure: trust.failure, message: trust.message };
  if (assignees.length !== 1 || assignees[0] !== trust.owner)
    return {
      kind: "unknown",
      failure: "actor-differs",
      message: "the listing and timeline report different assignees",
    };
  const comment = newest(trust.trusted);
  return comment === undefined
    ? { kind: "no-comment" }
    : { kind: "commented", at: comment.createdAt };
}

const openQuestionsOf = (body: string): Effect.Effect<OpenQuestions> =>
  attempt(() => parseRawPlan(body).sections.get("Open questions") ?? "").pipe(
    Effect.map((section): OpenQuestions => ({
      kind: "read",
      blocked: readBlocked(section),
      owner: OWNER_LINE.exec(blankFencedRegions(section, true))?.[1],
    })),
    Effect.orElseSucceed((): OpenQuestions => ({ kind: "unreadable" })),
  );

const blockStartFromEvents = (events: ReadonlyArray<LabeledEventEntry>): BlockStart => {
  const event = newest(
    events.filter((entry) => entry.name !== undefined && token(entry.name) === BLOCKED_LABEL),
  );
  return event === undefined
    ? { kind: "unknown", reason: `no ${BLOCKED_LABEL} label event` }
    : { kind: "since", at: event.createdAt };
};

const blockStartOf = Effect.fn("plan.staleBlockStart")(function* (number: number) {
  const read = yield* Effect.result(readLabelEventTimes(number));
  if (read._tag === "Failure") {
    const unread: BlockStart = { kind: "unknown", reason: oneLine(read.failure.message) };
    return unread;
  }
  return blockStartFromEvents(read.success);
});

function activityCell(activity: Activity, now: number): string {
  let cell: string;
  switch (activity.kind) {
    case "commented":
      cell = `idle ${daysSince(activity.at, now)}d`;
      break;
    case "no-comment":
      cell = "idle none (no trusted comment)";
      break;
    case "unknown":
      cell = `idle unknown (${activity.failure})`;
      break;
  }
  return cell;
}

function blockCell(start: BlockStart, now: number): string {
  let cell: string;
  switch (start.kind) {
    case "not-blocked":
      cell = "not blocked";
      break;
    case "since":
      cell = `blocked ${daysSince(start.at, now)}d`;
      break;
    case "unknown":
      cell = `blocked unknown (${start.reason})`;
      break;
  }
  return cell;
}

function reasonCell(blocked: BlockedLine): string {
  let cell: string;
  switch (blocked.kind) {
    case "absent":
      cell = "reason absent";
      break;
    case "structured":
      cell = `reason ${blocked.block}: ${blocked.what}; waits on ${blocked.waitsOn}`;
      break;
    case "legacy":
      cell = `reason legacy: ${blocked.text}${blocked.note === undefined ? "" : ` (${blocked.note})`}`;
      break;
  }
  return cell;
}

function openQuestionCells(questions: OpenQuestions): ReadonlyArray<string> {
  if (questions.kind === "unreadable")
    return ["reason unreadable", "review unreadable", "owner unreadable"];
  const { blocked, owner } = questions;
  return [
    reasonCell(blocked),
    blocked.kind === "structured" ? `review ${blocked.review}` : "review none",
    `owner ${owner ?? "none"}`,
  ];
}

function rowLine(row: StaleRow, now: number): string {
  const [reason, review, owner] = openQuestionCells(row.openQuestions);
  return [
    row.status,
    `#${row.number}`,
    row.title,
    activityCell(row.activity, now),
    blockCell(row.blockStart, now),
    reason,
    review,
    `assignee ${row.assignees.length > 0 ? row.assignees.join(",") : "none"}`,
    owner,
    row.lastEditedAt === null
      ? "body edit none"
      : `body edit ${row.lastEditedAt.slice(0, 10)} not counted`,
  ].join("\t");
}

function activityAdvice(activity: Activity, now: number): string {
  let advice: string;
  switch (activity.kind) {
    case "commented":
      advice = `idle ${daysSince(activity.at, now)}d`;
      break;
    case "no-comment":
      advice = "no trusted comment of the assignee";
      break;
    case "unknown":
      advice = `activity unknown: ${oneLine(activity.message)}`;
      break;
  }
  return advice;
}

function reviewAdvice(questions: OpenQuestions, now: number): string {
  if (questions.kind === "unreadable" || questions.blocked.kind !== "structured") return "";
  const { review } = questions.blocked;
  return review < new Date(now).toISOString().slice(0, 10) ? `; review date ${review} passed` : "";
}

export const staleReport = Effect.fn("plan.staleReport")(function* (
  repository: unknown,
  nodes: ReadonlyArray<object>,
  summaries: ReadonlyArray<IssueSummary>,
  days: number,
  selected: string | undefined,
) {
  const { location, plans } = yield* stalePlanFields(repository, nodes);
  const now = yield* Clock.currentTimeMillis;
  const entries = plans
    .map((plan, index) => ({ plan, summary: summaries[index] }))
    .sort((a, b) => a.plan.number - b.plan.number);
  const visible = entries
    .map(({ plan, summary }) => ({
      plan,
      summary,
      status: contractVersion(plan.body) ? statusFromIssue(summary) : "unreadable",
    }))
    .filter(({ status }) => selected === undefined || status === token(selected));
  const batch = yield* readTimelineTrustBatch(
    location,
    visible.map(({ plan, status }) => ({
      number: plan.number,
      read: `the activity read of plan #${plan.number}`,
      labeledEvents: status === "blocked",
    })),
  );
  const rows: Array<StaleRow> = [];
  for (const { plan, summary, status } of visible) {
    const entry = batch.get(plan.number);
    const trust: TimelineTrust = entry?.trust ?? {
      kind: "untrusted",
      failure: "read-failed",
      message: `cannot read the activity read of plan #${plan.number}`,
    };
    const activity = activityOf(trust, plan.assignees);
    const stale = activity.kind !== "commented" || daysSince(activity.at, now) >= days;
    if (!stale) continue;
    const blockStart: BlockStart =
      status !== "blocked"
        ? { kind: "not-blocked" }
        : entry?.labeledEvents?.complete === true
          ? blockStartFromEvents(entry.labeledEvents.events)
          : yield* blockStartOf(plan.number);
    rows.push({
      number: plan.number,
      title: summary.title,
      status,
      activity,
      blockStart,
      openQuestions: yield* openQuestionsOf(plan.body),
      assignees: plan.assignees,
      lastEditedAt: plan.lastEditedAt,
    });
  }
  for (const row of rows) yield* printLine(rowLine(row, now));
  for (const row of rows)
    yield* printLine(
      `advice: #${row.number} ${activityAdvice(row.activity, now)}${reviewAdvice(row.openQuestions, now)}; resume it, pause it with status ${row.number} blocked --reason "${PAUSE_REASON}", or retire it with retire ${row.number} --reason <text>`,
    );
});
