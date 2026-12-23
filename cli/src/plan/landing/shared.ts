import { Effect, Result, Schema } from "effect";

import {
  isFlagProblem,
  NO_VALUE,
  readFlags,
  type FlagProblem,
  type FlagRules,
  type Flags,
} from "../args";
import { gateReason } from "../core";
import { restRead, restReadAsync } from "../ghClient";
import { PlanProcess, PlanRepository, ReadConcurrency } from "../services";
import { at, list, type PlanFailure } from "../types";

export const BLOCK = "block the plan";
export const BACK = "back to landing";
export const ASK = "ask the merge question";
export const ENDED = "stop: ended grant";
export const NEITHER = "merge on neither path";
export type Action = typeof BLOCK | typeof BACK | typeof ASK | typeof ENDED | typeof NEITHER;

const PENDING_RUN: ReadonlyArray<string> = [
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
];

export const COUNT = /^[1-9][0-9]{0,19}$/;

export class GateStop extends Schema.TaggedError<GateStop, { readonly brand: unique symbol }>()(
  "GateStop",
  {
    reason: Schema.String,
    action: Schema.optionalKey(Schema.String),
  },
) {}

export const stop = (reason: string, action?: Action): GateStop =>
  action === undefined ? new GateStop({ reason }) : new GateStop({ reason, action });

export const reasonOf = (error: GateStop | PlanFailure): string =>
  error._tag === "GateStop" ? error.reason : gateReason(error.message);

const PROBLEM_TEXT: Readonly<Record<FlagProblem["kind"], string>> = {
  unknown: "is no flag of this command",
  twice: "is given twice",
  "no value": NO_VALUE,
};

export function landingFlags(args: ReadonlyArray<string>, rules: FlagRules): Flags | string {
  const read = readFlags(args, rules);
  if (isFlagProblem(read)) return `${read.flag} ${PROBLEM_TEXT[read.kind]}`;
  const { missing } = read;
  if (missing.length) return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing`;
  if (read.firstMalformed !== undefined) return `${read.firstMalformed} is malformed`;
  return read;
}

export interface LandCheckArguments {
  readonly number: number;
  readonly pr: string;
  readonly run: string;
  readonly attempt: string;
  readonly head: string;
  readonly base: string;
  readonly workflow: string;
  readonly checklist: string;
  readonly grant: { readonly id: string; readonly hash: string };
  readonly parentGrant: { readonly id: string; readonly hash: string } | undefined;
  readonly exportFile: string;
  readonly blob: string;
  readonly round: string | undefined;
  readonly results: string | undefined;
}

export interface Target {
  readonly host: string;
  readonly nameWithOwner: string;
  readonly owner: string;
  readonly name: string;
}

export interface RequiredCheck {
  readonly context: string;
  readonly app: unknown;
  readonly ruleset: unknown;
  readonly strict: unknown;
}

export type CheckEffect<A> = Effect.Effect<A, GateStop | PlanFailure, PlanProcess | PlanRepository>;

export const unwrapResult = <A>(
  outcome: Result.Result<A, GateStop | PlanFailure>,
): CheckEffect<A> =>
  outcome._tag === "Success" ? Effect.succeed(outcome.success) : Effect.fail(outcome.failure);

const prepareRead = <A>(
  effect: CheckEffect<A>,
  concurrency: number,
): Effect.Effect<() => CheckEffect<A>, never, PlanProcess | PlanRepository> =>
  concurrency <= 1
    ? Effect.succeed(() => effect)
    : Effect.map(Effect.result(effect), (outcome) => () => unwrapResult(outcome));

export function prefetch<A, B, C>(
  a: CheckEffect<A>,
  b: CheckEffect<B>,
  c: CheckEffect<C>,
): CheckEffect<readonly [() => CheckEffect<A>, () => CheckEffect<B>, () => CheckEffect<C>]>;
export function prefetch<A, B, C, D>(
  a: CheckEffect<A>,
  b: CheckEffect<B>,
  c: CheckEffect<C>,
  d: CheckEffect<D>,
): CheckEffect<
  readonly [() => CheckEffect<A>, () => CheckEffect<B>, () => CheckEffect<C>, () => CheckEffect<D>]
>;
export function prefetch<A, B, C, D = undefined>(
  a: CheckEffect<A>,
  b: CheckEffect<B>,
  c: CheckEffect<C>,
  d?: CheckEffect<D>,
): CheckEffect<
  | readonly [() => CheckEffect<A>, () => CheckEffect<B>, () => CheckEffect<C>]
  | readonly [
      () => CheckEffect<A>,
      () => CheckEffect<B>,
      () => CheckEffect<C>,
      () => CheckEffect<D>,
    ]
> {
  return Effect.gen(function* () {
    const concurrency = yield* ReadConcurrency;
    if (d === undefined)
      return yield* Effect.all(
        [prepareRead(a, concurrency), prepareRead(b, concurrency), prepareRead(c, concurrency)],
        { concurrency },
      );
    return yield* Effect.all(
      [
        prepareRead(a, concurrency),
        prepareRead(b, concurrency),
        prepareRead(c, concurrency),
        prepareRead(d, concurrency),
      ],
      { concurrency },
    );
  });
}

export function timeOf(value: unknown): number | undefined {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : undefined;
}

export const idOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export const displayed = (value: unknown, expected: unknown): string =>
  typeof value === typeof expected && (typeof value === "string" || typeof value === "number")
    ? String(value)
    : (JSON.stringify(value) ?? String(value));

export type Echo = readonly [path: string, expected: string | number];

export function echoing<A>(
  response: A,
  label: string,
  echoes: ReadonlyArray<Echo>,
): Effect.Effect<A, GateStop> {
  for (const [fieldPath, expected] of echoes) {
    const value = at(response, ...fieldPath.split("."));
    if (typeof expected === "number" ? idOf(value) !== expected : value !== expected)
      return Effect.fail(
        stop(
          `the response of ${label} names ${fieldPath} ${displayed(value, expected)}, not ${expected}`,
        ),
      );
  }
  return Effect.succeed(response);
}

export const keyedRead = (target: Target, route: string, echoes: ReadonlyArray<Echo>) =>
  Effect.flatMap(restRead(target, route), (response) => echoing(response, route, echoes));

export const keyedReadAsync = (target: Target, route: string, echoes: ReadonlyArray<Echo>) =>
  Effect.flatMap(restReadAsync(target, route), (response) => echoing(response, route, echoes));

export function pullRequestMismatch(
  run: unknown,
  pr: number,
  head: string,
  repository: number,
): string | undefined {
  const entries = list(at(run, "pull_requests"));
  if (entries.length !== 1)
    return `lists ${entries.length} pull requests, not only pull request ${pr}`;
  const [entry] = entries;
  const number = at(entry, "number");
  if (idOf(number) !== pr) return `lists pull request ${displayed(number, pr)}, not ${pr}`;
  const sha = at(entry, "head", "sha");
  if (sha !== head) return `lists pull request ${pr} at head ${displayed(sha, head)}, not ${head}`;
  const base = at(entry, "base", "repo", "id");
  return idOf(base) === repository
    ? undefined
    : `lists pull request ${pr} of base repository ${displayed(base, repository)}, not ${repository}`;
}

export const fromRequiredApp = (entry: unknown, required: RequiredCheck): boolean =>
  idOf(at(entry, "app", "id")) !== undefined &&
  at(entry, "app", "id") === required.app &&
  at(entry, "app", "slug") === "github-actions";

export function completionFact(
  status: unknown,
): readonly [fact: string, action: Action | undefined] | undefined {
  if (status === "completed") return undefined;
  return [
    `reads ${displayed(status, "completed")}, not completed`,
    typeof status === "string" && PENDING_RUN.includes(status) ? BACK : undefined,
  ];
}
