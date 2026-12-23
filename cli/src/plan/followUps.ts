import { Effect } from "effect";

import { parseOptions } from "./args";
import { commentDoc, type CommentDocument } from "./commentDoc";
import { chunksOf, REPOSITORY_NAME } from "./core";
import { ghResultAsync, parseJson } from "./ghClient";
import { classifyGraphqlBatch, graphqlErrorMessage } from "./graphqlBatch";
import { blankFencedRegions, closingReferences } from "./markdown";
import { printLine } from "./output";
import { listedPlans, PLAN_LIST_LIMIT } from "./planListing";
import type { ReviewKind } from "./reviewVerdict";
import {
  decisionLines,
  followUpUrl,
  inlineFollowUps,
  parseReceipt,
  pendingResponseMismatch,
  PLAN_PASS_FIELD,
  receiptCandidate,
  responseRound,
} from "./reviews";
import { ReadConcurrency } from "./services";
import { readTimelineTrustBatch, type TimelineTrust } from "./timelineTrust";
import { at, attempt, field, type IssueComment, sameName, text } from "./types";

interface Location {
  readonly host: string;
  readonly nameWithOwner: string;
}

interface Source {
  readonly plan: number;
  readonly phase: ReviewKind;
  readonly round: number;
}

interface Filing extends Source {
  readonly url: string;
}

type Link = "names" | "closes";

type StateRead =
  | { readonly kind: "read"; readonly state: string }
  | { readonly kind: "unread"; readonly reason: string };

const PHASE_ORDER: Readonly<Record<ReviewKind, number>> = { plan: 0, code: 1 };
const ISSUE_REFERENCE = new RegExp(
  String.raw`(?<![\w./-])(?:(${REPOSITORY_NAME}))?#(\d+)(?!\w)`,
  "g",
);
const ISSUE_LINK = new RegExp(
  String.raw`https://([^/\s]+)/(${REPOSITORY_NAME})/issues/(\d+)(?!\w)`,
  "g",
);

const identity = (nameWithOwner: string, number: string | number): string =>
  `${nameWithOwner.toLowerCase()}#${Number(number)}`;

const sourceCell = (source: Source): string =>
  `from #${source.plan} ${source.phase} round ${source.round}`;

export const followUpStatesQuery = (numbers: ReadonlyArray<number>): string =>
  `query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){${numbers.map((number) => `i${number}:issue(number:${number}){state}`).join(" ")}}}`;

function passPhase(doc: CommentDocument): ReviewKind | undefined {
  const [decision] = decisionLines(doc);
  if (decision === undefined) return undefined;
  return PLAN_PASS_FIELD.test(decision) ? "plan" : "code";
}

function planFilings(plan: number, comments: ReadonlyArray<IssueComment>): Array<Filing> {
  const pending = new Map<string, Source>();
  const filings: Array<Filing> = [];
  for (const comment of comments) {
    const round = responseRound(comment.body);
    const phase = round === undefined ? undefined : passPhase(commentDoc(comment));
    if (round !== undefined && phase !== undefined) {
      const source: Source = { plan, phase, round: Number(round) };
      if (pendingResponseMismatch(comment.body, phase, round) === undefined)
        pending.set(comment.fullDatabaseId, source);
      for (const line of inlineFollowUps(comment)) {
        const url = followUpUrl(line);
        if (url !== undefined) filings.push({ ...source, url });
      }
      continue;
    }
    const receipt = receiptCandidate(comment);
    if (receipt === undefined) continue;
    const parsed = parseReceipt(receipt);
    if (parsed.kind !== "valid") continue;
    const bound = pending.get(parsed.pendingId);
    if (bound !== undefined) filings.push({ ...bound, url: parsed.url });
  }
  return filings;
}

function localNumber(location: Location, url: string): number | undefined {
  const { host, pathname } = new URL(url);
  const [, owner, name, , number] = pathname.split("/");
  return sameName(host, location.host) && sameName(`${owner}/${name}`, location.nameWithOwner)
    ? Number(number)
    : undefined;
}

function planLinks(body: string, location: Location): Map<string, Link> {
  const visible = blankFencedRegions(body, true);
  const links = new Map<string, Link>();
  for (const [, host, nameWithOwner, number] of visible.matchAll(ISSUE_LINK))
    if (sameName(host, location.host)) links.set(identity(nameWithOwner, number), "names");
  for (const [, nameWithOwner, number] of visible.matchAll(ISSUE_REFERENCE))
    links.set(identity(nameWithOwner ?? location.nameWithOwner, number), "names");
  for (const key of closingReferences(visible, location.nameWithOwner)) links.set(key, "closes");
  return links;
}

const STATE_BATCH_SIZE = 20;

const readStates = Effect.fn("plan.followUps.readStates")(function* (
  repository: { readonly host: string; readonly owner: string; readonly name: string },
  numbers: ReadonlyArray<number>,
) {
  const states = new Map<number, StateRead>();
  if (numbers.length === 0) return states;
  const chunks = chunksOf(numbers, STATE_BATCH_SIZE);
  const concurrency = yield* ReadConcurrency;
  const replies = yield* Effect.forEach(
    chunks,
    (chunk) =>
      ghResultAsync([
        "api",
        "graphql",
        "--hostname",
        repository.host,
        "-f",
        `owner=${repository.owner}`,
        "-f",
        `repo=${repository.name}`,
        "-f",
        `query=${followUpStatesQuery(chunk)}`,
      ]).pipe(Effect.map((result) => ({ chunk, result }))),
    { concurrency },
  );
  for (const { chunk, result } of replies) {
    const response = yield* parseJson(result.stdout, "gh api graphql").pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const classified =
      response === undefined
        ? undefined
        : classifyGraphqlBatch(response, {
            aliases: new Set(chunk.map((number) => `i${number}`)),
          });
    const clean = (value: string | undefined): string | undefined => {
      const normalized = value?.replace(/\s+/g, " ").trim();
      return normalized === undefined || normalized === "" ? undefined : normalized;
    };
    const globalFailure =
      classified?.malformedErrors === true
        ? "malformed errors"
        : classified !== undefined && classified.globalErrors.length > 0
          ? clean(graphqlErrorMessage(classified.globalErrors[0]))
          : undefined;
    const failure =
      globalFailure ?? clean(result.stderr) ?? `the state read exited ${result.status}`;
    for (const number of chunk) {
      const alias = `i${number}`;
      const state = text(at(classified?.repo, alias, "state"));
      const error = classified?.aliasErrors.get(alias)?.[0];
      states.set(
        number,
        state === undefined
          ? {
              kind: "unread",
              reason: clean(text(field(error, "message"))) ?? failure,
            }
          : { kind: "read", state: state.toLowerCase() },
      );
    }
  }
  return states;
});

export const planFollowUps = Effect.fn("plan.followUps")(function* (
  args: ReadonlyArray<string>,
  limit = PLAN_LIST_LIMIT,
) {
  yield* attempt(() => parseOptions(args, {}));
  const selection = yield* listedPlans(limit);
  const { repository } = selection;
  const plans = [...selection.plans].sort((a, b) => a.number - b.number);
  const gaps: Array<string> = [];
  if (selection.limited) gaps.push(`the list stopped at ${limit} plans; more plans may exist`);
  const filings: Array<Filing> = [];
  const trusted = new Set<number>();
  const batch = yield* readTimelineTrustBatch(
    repository,
    plans.map((plan) => ({
      number: plan.number,
      read: `the timeline read of plan #${plan.number}`,
    })),
  );
  for (const plan of plans) {
    const trust: TimelineTrust = batch.get(plan.number)?.trust ?? {
      kind: "untrusted",
      failure: "read-failed",
      message: `cannot read the timeline read of plan #${plan.number}`,
    };
    if (trust.kind === "untrusted")
      gaps.push(`#${plan.number} untrusted: ${trust.failure}: ${trust.message}`);
    else {
      trusted.add(plan.number);
      filings.push(...planFilings(plan.number, trust.trusted));
    }
  }
  filings.sort(
    (a, b) =>
      a.plan - b.plan ||
      a.round - b.round ||
      PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase] ||
      a.url.localeCompare(b.url, "en"),
  );
  const seen = new Set<string>();
  const local: Array<{ readonly filing: Filing; readonly number: number }> = [];
  for (const filing of filings) {
    if (seen.has(filing.url)) continue;
    seen.add(filing.url);
    const number = localNumber(repository, filing.url);
    if (number === undefined)
      gaps.push(`${filing.url} ${sourceCell(filing)} is in another repository; not resolved`);
    else local.push({ filing, number });
  }
  const linking = plans
    .filter((plan) => trusted.has(plan.number) && plan.state.toUpperCase() === "OPEN")
    .map((plan) => ({ number: plan.number, links: planLinks(plan.body, repository) }));
  const states = yield* readStates(
    repository,
    [...new Set(local.map((entry) => entry.number))].sort((a, b) => a - b),
  );
  for (const { filing, number } of local) {
    const key = identity(repository.nameWithOwner, number);
    const linked = linking.flatMap((plan) => {
      const link = plan.links.get(key);
      return link === undefined ? [] : [`in #${plan.number} ${link}`];
    });
    const state = states.get(number) ?? { kind: "unread", reason: "not read" };
    if (state.kind === "unread") gaps.push(`${filing.url} state unknown: ${state.reason}`);
    yield* printLine(
      [
        filing.url,
        state.kind === "read" ? state.state : "unknown",
        sourceCell(filing),
        linked.length > 0 ? linked.join(", ") : "no link found in the scanned scope",
      ].join("\t"),
    );
  }
  for (const gap of gaps) yield* printLine(`gap: ${gap}`);
  if (gaps.length === 0) yield* printLine("gaps: none");
});
