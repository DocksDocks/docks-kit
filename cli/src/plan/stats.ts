import { Clock, Effect, Schema } from "effect";

import {
  connectionNodes,
  graphql,
  ISSUE_SUMMARY_FIELDS,
  issueConnectionSelection,
  issueSummaries,
  malformed,
  ParsableTime,
} from "./github";
import { printLine, refuse } from "./output";
import { contractVersion, parseIssueNumber, parseOptions, statusFromIssue } from "./records";
import {
  decisionLines,
  isManagerResponseHeading,
  LANDING_FIELD,
  parseReviewComment,
  PLAN_PASS_FIELD,
  responseRound,
  reviewedHead,
  reviewPart,
  reviewRound,
  type ReviewedHead,
  type ReviewKind,
} from "./reviews";
import { readTimelineTrust, type TimelineTrust } from "./timelineTrust";
import { attempt, fail, field, type IssueComment, type IssueSummary } from "./types";

export interface PlanListing {
  readonly args: string;
  readonly limit: number;
}

type RoundMode = "full" | "delta" | "panel";
type CohortMode = RoundMode | "no-round-1";
type Outcome = "passed" | "landing recorded" | "open" | "blocked" | "retired" | "incomplete";
type Undecided = Exclude<Outcome, "passed" | "landing recorded">;
type Signal =
  | "base-tip-changed"
  | "base-tip-unknown"
  | "same-head"
  | "plan-pass-newer"
  | "repaired-previous"
  | "re-entry";
type Models =
  | { readonly kind: "recorded"; readonly lines: ReadonlyArray<string> }
  | { readonly kind: "missing" };

interface Repository {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly nameWithOwner: string;
}

interface StatsWindow {
  readonly since: string | undefined;
  readonly until: string | undefined;
  readonly start: number;
  readonly end: number;
}

interface StatsOptions {
  readonly window: StatsWindow;
  readonly issues: ReadonlyArray<number>;
}

interface PlanSource extends IssueSummary {
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface Round {
  readonly kind: ReviewKind;
  readonly number: number;
  readonly mode: RoundMode;
  readonly position: number;
  readonly createdAt: string;
  readonly head: ReviewedHead | undefined;
}

interface Response {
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

interface RoundDetail {
  readonly round: Round;
  readonly segment: number;
  readonly signals: ReadonlyArray<Signal>;
  readonly models: Models;
}

interface Segment {
  readonly rounds: number;
  readonly decided: boolean;
}

interface Loop {
  readonly issue: number;
  readonly kind: ReviewKind;
  readonly version: number;
  readonly mode: CohortMode;
  readonly repository: string;
  readonly outcome: Outcome;
  readonly segments: ReadonlyArray<Segment>;
  readonly firstAt: number;
  readonly rounds: ReadonlyArray<RoundDetail>;
}

type PlanResult =
  | { readonly kind: "untrusted"; readonly issue: number; readonly trust: Untrusted }
  | { readonly kind: "trusted"; readonly issue: number; readonly loops: ReadonlyArray<Loop> };

type Untrusted = Extract<TimelineTrust, { readonly kind: "untrusted" }>;

interface Selection {
  readonly repository: Repository;
  readonly plans: ReadonlyArray<PlanSource>;
  readonly source: "listed" | "named";
  readonly limited: boolean;
}

const SIGNALS: Readonly<Record<ReviewKind, ReadonlyArray<Signal>>> = {
  plan: ["repaired-previous", "re-entry"],
  code: [
    "base-tip-changed",
    "base-tip-unknown",
    "same-head",
    "plan-pass-newer",
    "repaired-previous",
    "re-entry",
  ],
};
const DAY_MS = 86_400_000;
const KINDS: ReadonlyArray<ReviewKind> = ["plan", "code"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SECTION_LINE = /^[A-Z][A-Za-z ]*:$/;
const LIST_ITEM = /^\s*[-*+]\s+/;

const PLAN_FIELDS = `${ISSUE_SUMMARY_FIELDS} body createdAt updatedAt`;
const repositoryQuery = (variables: string, selection: string): string =>
  `query($owner:String!,$name:String!${variables}){repository(owner:$owner,name:$name){url nameWithOwner hasIssuesEnabled ${selection}}}`;

const decodeRepository = malformed(
  Schema.Struct({
    url: Schema.String.check(Schema.isPattern(/^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+$/)),
    nameWithOwner: Schema.String,
    hasIssuesEnabled: Schema.Boolean,
  }),
  "repository",
);
const decodePlanFields = malformed(
  Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      body: Schema.String,
      createdAt: ParsableTime,
      updatedAt: ParsableTime,
    }),
  ),
  "plan issues",
);

function dayStart(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const start = Date.parse(`${value}T00:00:00Z`);
  if (
    !DATE.test(value) ||
    !Number.isFinite(start) ||
    !new Date(start).toISOString().startsWith(value)
  )
    fail(`invalid ${flag}: ${value} (use YYYY-MM-DD)`);
  return start;
}

function statsOptions(args: ReadonlyArray<string>): StatsOptions {
  const { values, lists } = parseOptions(
    args,
    new Set(["--since", "--until", "--issue"]),
    new Set(["--issue"]),
  );
  const since = values.get("--since");
  const until = values.get("--until");
  const start = dayStart("--since", since) ?? Number.NEGATIVE_INFINITY;
  const untilStart = dayStart("--until", until);
  const end = untilStart === undefined ? Number.POSITIVE_INFINITY : untilStart + DAY_MS;
  if (start >= end) fail(`--since ${since} is after --until ${until}`);
  const issues = [
    ...new Set((lists.get("--issue") ?? []).map((value) => parseIssueNumber(value))),
  ].sort((a, b) => a - b);
  return { window: { since, until, start, end }, issues };
}

const repositoryOf = Effect.fn("plan.stats.repository")(function* (data: unknown) {
  const read = yield* decodeRepository(field(data, "repository"));
  if (!read.hasIssuesEnabled) return yield* refuse(`issues are disabled in ${read.nameWithOwner}`);
  const url = new URL(read.url);
  const [owner, name] = url.pathname.slice(1).split("/");
  const repository: Repository = { host: url.host, owner, name, nameWithOwner: read.nameWithOwner };
  return repository;
});

const planSources = Effect.fn("plan.stats.planSources")(function* (nodes: ReadonlyArray<object>) {
  const summaries = yield* issueSummaries(nodes, "plan issues");
  const fields = yield* decodePlanFields(nodes);
  return summaries.map((summary, index): PlanSource => ({ ...summary, ...fields[index] }));
});

export const listedPlans = Effect.fn("plan.listedPlans")(function* (listing: PlanListing) {
  const query = repositoryQuery(
    ",$after:String",
    issueConnectionSelection("issues", PLAN_FIELDS, listing.args, true),
  );
  const first = yield* graphql(query);
  const repository = yield* repositoryOf(first);
  const nodes = yield* connectionNodes(
    field(field(first, "repository"), "issues"),
    "plan issues",
    (after) =>
      graphql(query, { after }).pipe(
        Effect.map((data) => field(field(data, "repository"), "issues")),
      ),
    listing.limit,
  );
  const plans = yield* planSources(nodes.slice(0, listing.limit));
  const selection: Selection = {
    repository,
    plans,
    source: "listed",
    limited: plans.length >= listing.limit,
  };
  return selection;
});

const namedPlans = Effect.fn("plan.stats.namedPlans")(function* (numbers: ReadonlyArray<number>) {
  const query = repositoryQuery(",$number:Int!", `issue(number:$number){${PLAN_FIELDS}}`);
  const reads = yield* Effect.forEach(numbers, (number) => graphql(query, { number }));
  const nodes: Array<object> = [];
  for (const [index, data] of reads.entries()) {
    const node = field(field(data, "repository"), "issue");
    if (typeof node !== "object" || node === null)
      return yield* refuse(`issue #${numbers[index]} was not found`);
    nodes.push(node);
  }
  const selection: Selection = {
    repository: yield* repositoryOf(reads[0]),
    plans: yield* planSources(nodes),
    source: "named",
    limited: false,
  };
  return selection;
});

function roundMode(suffix: string): RoundMode {
  if (/^,\s*lens\b/i.test(suffix)) return "panel";
  if (/^,\s*delta\b/i.test(suffix)) return "delta";
  return "full";
}

function responseText(body: string, review: boolean): string | undefined {
  if (responseRound(body) !== undefined) return body;
  if (!review) return undefined;
  const rest = body.slice(reviewPart(body).length);
  return responseRound(rest) === undefined ? undefined : rest;
}

function sectionItems(
  lines: ReadonlyArray<string>,
  name: string,
): ReadonlyArray<string> | undefined {
  const start = lines.findIndex((line) => line.trim() === `${name}:`);
  if (start < 0) return undefined;
  const items: Array<string> = [];
  for (const line of lines.slice(start + 1)) {
    if (SECTION_LINE.test(line.trim()) || isManagerResponseHeading(line) || line.startsWith("#"))
      break;
    if (LIST_ITEM.test(line)) items.push(line.replace(LIST_ITEM, "").trim());
  }
  return items;
}

interface Records {
  readonly rounds: ReadonlyArray<Round>;
  readonly responses: ReadonlyArray<Response>;
  readonly decisions: ReadonlyArray<Decision>;
}

function planRecords(comments: ReadonlyArray<IssueComment>): Records {
  const rounds: Array<Round> = [];
  const responses: Array<Response> = [];
  const decisions: Array<Decision> = [];
  const latestByNumber = new Map<number, Round>();
  const latestOfKind = new Map<string, Round>();
  let latestCode: Round | undefined;
  comments.forEach((comment, position) => {
    const review = parseReviewComment(comment.body);
    const numbered = review === undefined ? undefined : reviewRound(comment.body, review.kind);
    if (review !== undefined && numbered !== undefined) {
      const round: Round = {
        kind: review.kind,
        number: numbered.round,
        mode: roundMode(numbered.suffix),
        position,
        createdAt: comment.createdAt,
        head: reviewedHead(comment.body),
      };
      rounds.push(round);
      latestByNumber.set(round.number, round);
      latestOfKind.set(`${round.kind} ${round.number}`, round);
      if (round.kind === "code") latestCode = round;
    }
    const text = responseText(comment.body, review !== undefined);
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
    const decisionText = text ?? (review === undefined ? comment.body : "");
    for (const line of decisionLines(decisionText)) {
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

function segmentsOf(
  rounds: ReadonlyArray<Round>,
  boundaries: ReadonlyArray<number>,
): { readonly segments: ReadonlyArray<Segment>; readonly index: ReadonlyArray<number> } {
  const raw = rounds.map((round) => boundaries.filter((bound) => bound < round.number).length);
  const order = [...new Set(raw)];
  const segments = order.map((id) => ({
    rounds: raw.filter((entry) => entry === id).length,
    decided: id < boundaries.length,
  }));
  return { segments, index: raw.map((id) => order.indexOf(id)) };
}

function signalsOf(
  round: Round,
  previous: Round | undefined,
  segment: number,
  records: Records,
): Array<Signal> {
  const signals: Array<Signal> = [];
  if (previous !== undefined) {
    if (round.kind === "code") {
      if (round.head === undefined || previous.head === undefined) signals.push("base-tip-unknown");
      else {
        if (round.head.baseTip !== previous.head.baseTip) signals.push("base-tip-changed");
        if (round.head.head === previous.head.head) signals.push("same-head");
      }
    }
    if (
      round.kind === "code" &&
      records.decisions.some(
        (decision) =>
          decision.kind === "plan" &&
          decision.position > previous.position &&
          decision.position < round.position,
      )
    )
      signals.push("plan-pass-newer");
    const response = responseTo(records, round.kind, previous.number);
    if ((sectionItems(response?.lines ?? [], "Repaired") ?? []).length > 0)
      signals.push("repaired-previous");
  }
  if (segment > 0) signals.push("re-entry");
  return signals;
}

const responseTo = (records: Records, kind: ReviewKind, round: number): Response | undefined =>
  records.responses.find((response) => response.kind === kind && response.round === round);

function modelsOf(records: Records, round: Round): Models {
  const lines = sectionItems(responseTo(records, round.kind, round.number)?.lines ?? [], "Models");
  return lines === undefined || lines.length === 0
    ? { kind: "missing" }
    : { kind: "recorded", lines };
}

function undecidedOutcome(plan: PlanSource): Undecided {
  const status = statusFromIssue(plan);
  if (status === "retired" || status === "duplicate") return "retired";
  if (plan.state.toUpperCase() === "CLOSED") return "incomplete";
  return status === "blocked" ? "blocked" : "open";
}

function planLoops(
  plan: PlanSource,
  comments: ReadonlyArray<IssueComment>,
  repository: string,
): Array<Loop> {
  const records = planRecords(comments);
  return KINDS.flatMap((kind): Array<Loop> => {
    const rounds = distinctRounds(records.rounds, kind);
    if (rounds.length === 0) return [];
    const boundaries = [
      ...new Set(
        records.decisions
          .filter((decision) => decision.kind === kind)
          .map((decision) => decision.round),
      ),
    ].sort((a, b) => a - b);
    const { segments, index } = segmentsOf(rounds, boundaries);
    const details = rounds.map((round, position) => ({
      round,
      segment: index[position],
      signals: signalsOf(round, rounds[position - 1], index[position], records),
      models: modelsOf(records, round),
    }));
    const first = rounds.find((round) => round.number === 1);
    return [
      {
        issue: plan.number,
        kind,
        version: contractVersion(plan.body),
        mode: first?.mode ?? "no-round-1",
        repository,
        outcome: segments[0].decided
          ? kind === "plan"
            ? "passed"
            : "landing recorded"
          : undecidedOutcome(plan),
        segments,
        firstAt: Date.parse(rounds[0].createdAt),
        rounds: details,
      },
    ];
  });
}

const nearestRank = (sorted: ReadonlyArray<number>, rank: number): number =>
  sorted[Math.ceil(rank * sorted.length) - 1];

const median = (sorted: ReadonlyArray<number>): number =>
  (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

const versionText = (version: number): string => (version > 0 ? `v${version}` : "unmarked");

const cohortName = (loop: Loop): string =>
  `${loop.kind} ${versionText(loop.version)} ${loop.mode} ${loop.repository}`;

function distribution(label: string, counts: Array<number>): string {
  if (counts.length === 0) return `${label} missing`;
  counts.sort((a, b) => a - b);
  return `${label} median ${median(counts)}, p90 ${nearestRank(counts, 0.9)}, max ${counts.at(-1)}`;
}

function cohortLine(name: string, loops: ReadonlyArray<Loop>): string {
  const completed = loops.filter((loop) => loop.segments[0].decided);
  const completeHistories = completed.filter((loop) => loop.segments.at(-1)?.decided === true);
  const unfinishedReentries = completed.filter((loop) => loop.segments.at(-1)?.decided === false);
  const rounds = [
    distribution(
      "rounds to the first decision",
      completed.map((loop) => loop.segments[0].rounds),
    ),
    distribution(
      "all rounds including re-entries",
      completeHistories.map((loop) => loop.rounds.length),
    ),
  ].join("; ");
  const undecided = (["open", "blocked", "retired", "incomplete"] as const).map((outcome) => {
    const matched = loops.filter((loop) => loop.outcome === outcome);
    const list = matched.map((loop) => `#${loop.issue} >=${loop.segments[0].rounds}`).join(", ");
    return `${outcome} ${matched.length}${list ? ` [${list}]` : ""}`;
  });
  const reentries = loops.flatMap((loop) => loop.segments.slice(1));
  const reentryRounds = reentries.reduce((sum, segment) => sum + segment.rounds, 0);
  const total = loops.reduce((sum, loop) => sum + loop.rounds.length, 0);
  const signals = SIGNALS[loops[0].kind].map(
    (signal) =>
      `${signal} ${loops.flatMap((loop) => loop.rounds).filter((detail) => detail.signals.includes(signal)).length}`,
  );
  return [
    `cohort ${name}: loops ${loops.length}`,
    `completed ${completed.length}`,
    `${rounds} (completed loops only; excludes ${plural(loops.length - completed.length, "undecided loop")}: ${undecided.join(", ")})`,
    ...(unfinishedReentries.length === 0
      ? []
      : [
          `unfinished re-entry histories ${unfinishedReentries.length} [${unfinishedReentries.map((loop) => `#${loop.issue} >=${loop.rounds.length}`).join(", ")}]; all-rounds sample ${completeHistories.length}`,
        ]),
    `re-entries ${plural(reentries.length, "segment")}, ${plural(reentryRounds, "round")}`,
    `rounds with signal: ${signals.join(", ")}`,
    `tokens missing, duration missing (coverage 0 of ${plural(total, "round")})`,
  ].join("; ");
}

function loopLine(loop: Loop): string {
  const counts = loop.segments.map((segment) => segment.rounds).join(" + ");
  const note = !loop.segments[0].decided
    ? " (lower bound)"
    : loop.segments.at(-1)?.decided === false
      ? " (last open)"
      : "";
  return `loop #${loop.issue} ${loop.kind}: ${loop.outcome}; cohort ${versionText(loop.version)} ${loop.mode}; segments ${counts}${note}`;
}

function roundLine(loop: Loop, detail: RoundDetail): string {
  const models = detail.models.kind === "missing" ? "missing" : detail.models.lines.join(" | ");
  return [
    `round #${loop.issue} ${loop.kind} ${detail.round.number} ${detail.round.mode}: segment ${detail.segment + 1}`,
    `signals ${detail.signals.length === 0 ? "none" : detail.signals.join(", ")}`,
    "reason unknown",
    `models ${models}`,
    "tokens missing",
    "duration missing",
  ].join("; ");
}

function windowLine(window: StatsWindow, now: number): string {
  const partial = window.end > now ? "; partial: --until is after now" : "";
  if (window.since !== undefined && window.until !== undefined)
    return `window: first round from ${window.since} to ${window.until} (${plural(Math.round((window.end - window.start) / DAY_MS), "day")})${partial}`;
  if (window.since !== undefined) return `window: first round on or after ${window.since}`;
  if (window.until !== undefined)
    return `window: first round on or before ${window.until}${partial}`;
  return "window: all rounds";
}

const KIND_ORDER: Readonly<Record<ReviewKind, number>> = { plan: 0, code: 1 };

function report(
  selection: Selection,
  options: StatsOptions,
  results: ReadonlyArray<PlanResult>,
  skipped: number,
  now: number,
): Array<string> {
  const { window } = options;
  const untrusted = results.flatMap((result) => (result.kind === "untrusted" ? [result] : []));
  const loops = results
    .flatMap((result) => (result.kind === "trusted" ? result.loops : []))
    .filter((loop) => loop.firstAt >= window.start && loop.firstAt < window.end)
    .sort((a, b) => a.issue - b.issue || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const cohorts = new Map<string, Array<Loop>>();
  for (const loop of [...loops].sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      cohortName(a).localeCompare(cohortName(b), "en") ||
      a.issue - b.issue,
  )) {
    const name = cohortName(loop);
    cohorts.set(name, [...(cohorts.get(name) ?? []), loop]);
  }
  const total = loops.reduce((sum, loop) => sum + loop.rounds.length, 0);
  const lines = [
    `plan stats: ${selection.repository.nameWithOwner}`,
    windowLine(window, now),
    `coverage: ${plural(selection.plans.length, `plan`)} ${selection.source}, ${skipped} outside the window by issue dates, ${results.length} read, ${untrusted.length} untrusted and left out of every metric`,
  ];
  if (selection.limited)
    lines.push(
      `coverage: the list stopped at ${selection.plans.length} plans; more plans may exist`,
    );
  for (const result of untrusted)
    lines.push(`untrusted #${result.issue}: ${result.trust.failure}: ${result.trust.message}`);
  for (const [name, members] of cohorts) lines.push(cohortLine(name, members));
  lines.push(
    `telemetry: tokens missing, duration missing; coverage 0 of ${plural(total, "round")}`,
  );
  for (const loop of loops) lines.push(loopLine(loop));
  if (options.issues.length > 0)
    for (const loop of loops) for (const detail of loop.rounds) lines.push(roundLine(loop, detail));
  return lines;
}

export const planStats = Effect.fn("plan.stats")(function* (
  args: ReadonlyArray<string>,
  listing: PlanListing,
) {
  const options = yield* attempt(() => statsOptions(args));
  const now = yield* Clock.currentTimeMillis;
  const selection =
    options.issues.length === 0 ? yield* listedPlans(listing) : yield* namedPlans(options.issues);
  const { window } = options;
  const candidates = selection.plans
    .filter(
      (plan) =>
        Date.parse(plan.createdAt) < window.end && Date.parse(plan.updatedAt) >= window.start,
    )
    .sort((a, b) => a.number - b.number);
  const results: Array<PlanResult> = [];
  for (const plan of candidates) {
    const trust = yield* readTimelineTrust(
      selection.repository,
      plan.number,
      `the timeline read of plan #${plan.number}`,
    );
    results.push(
      trust.kind === "untrusted"
        ? { kind: "untrusted", issue: plan.number, trust }
        : {
            kind: "trusted",
            issue: plan.number,
            loops: planLoops(plan, trust.trusted, selection.repository.nameWithOwner),
          },
    );
  }
  for (const line of report(
    selection,
    options,
    results,
    selection.plans.length - candidates.length,
    now,
  ))
    yield* printLine(line);
});
