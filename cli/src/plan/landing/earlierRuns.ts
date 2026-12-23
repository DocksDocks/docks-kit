import { Effect, Result } from "effect";

import { ReadConcurrency } from "../services";
import { at, type PlanFailure } from "../types";
import {
  completionFact,
  displayed,
  fromRequiredApp,
  idOf,
  keyedRead,
  keyedReadAsync,
  pullRequestMismatch,
  stop,
  timeOf,
  unwrapResult,
  type Action,
  type CheckEffect,
  type GateStop,
  type LandCheckArguments,
  type RequiredCheck,
  type Target,
} from "./shared";

export interface EarlierRunCheck {
  readonly checkRun: unknown;
  readonly id: number;
  readonly run: string;
  readonly job: string;
}

interface EarlierRunGateContext {
  readonly options: LandCheckArguments;
  readonly target: Target;
  readonly required: RequiredCheck;
  readonly workflowId: number;
  readonly repository: number;
  readonly readyTime: number;
}

interface EarlierRunReaders {
  readonly readRun: (runId: string) => CheckEffect<unknown>;
  readonly readAttempt: (runId: string, attempt: number) => CheckEffect<unknown>;
  readonly readJob: (index: number, checkId: string, id: number) => CheckEffect<unknown>;
}

const verifyEarlierRuns = Effect.fn("plan.landing.verifyEarlierRuns")(function* (
  checks: ReadonlyArray<EarlierRunCheck>,
  gate: EarlierRunGateContext,
  readers: EarlierRunReaders,
) {
  const { options, required, workflowId, repository, readyTime } = gate;
  const pr = Number(options.pr);
  const runs = new Map<string, { readonly suite: number; readonly latest: number }>();

  for (const [index, { checkRun, id, run: runId, job: jobId }] of checks.entries()) {
    const checkId = String(id);
    const notEarlier = (fact: string, action?: Action) =>
      stop(
        `check run ${checkId} is no ${required.context} job of an earlier run of pull request ${options.pr}: run ${runId} ${fact}`,
        action,
      );
    if (jobId !== checkId) return yield* notEarlier(`is linked with job ${jobId}`);

    let verified = runs.get(runId);
    if (verified === undefined) {
      const run = yield* readers.readRun(runId);
      if (at(run, "event") !== "pull_request")
        return yield* notEarlier(
          `has event ${displayed(at(run, "event"), "pull_request")}, not pull_request`,
        );
      if (at(run, "path") !== options.workflow)
        return yield* notEarlier(
          `has path ${displayed(at(run, "path"), options.workflow)}, not ${options.workflow}`,
        );
      if (idOf(at(run, "workflow_id")) === undefined)
        return yield* notEarlier("has no valid workflow_id");
      if (at(run, "workflow_id") !== workflowId)
        return yield* notEarlier(
          `has workflow_id ${displayed(at(run, "workflow_id"), workflowId)}, not ${workflowId}`,
        );
      if (idOf(at(run, "repository", "id")) !== repository)
        return yield* notEarlier(
          `has repository ${displayed(at(run, "repository", "id"), repository)}, not ${repository}`,
        );
      const origin = pullRequestMismatch(run, pr, options.head, repository);
      if (origin !== undefined) return yield* notEarlier(origin);
      if (at(run, "head_sha") !== options.head)
        return yield* notEarlier(
          `has head ${displayed(at(run, "head_sha"), options.head)}, not ${options.head}`,
        );
      const suite = idOf(at(run, "check_suite_id"));
      if (suite === undefined) return yield* notEarlier("has no valid check_suite_id");
      const created = timeOf(at(run, "created_at"));
      if (created === undefined || created >= readyTime)
        return yield* notEarlier("was not created before the latest ready event");
      const incomplete = completionFact(at(run, "status"));
      if (incomplete !== undefined) return yield* notEarlier(...incomplete);
      const latest = idOf(at(run, "run_attempt"));
      if (latest === undefined) return yield* notEarlier("has no valid run_attempt");
      const latestAttempt = yield* readers.readAttempt(runId, latest);
      const attemptCreated = timeOf(at(latestAttempt, "created_at"));
      const attemptStarted = timeOf(at(latestAttempt, "run_started_at"));
      if (attemptCreated === undefined || attemptStarted === undefined)
        return yield* notEarlier(`has no readable times for attempt ${latest}`);
      if (attemptCreated >= readyTime || attemptStarted >= readyTime)
        return yield* notEarlier(
          `did not create and start attempt ${latest} before the latest ready event`,
        );
      verified = { suite, latest };
      runs.set(runId, verified);
    }

    if (at(checkRun, "check_suite", "id") !== verified.suite)
      return yield* notEarlier(
        `has check suite ${verified.suite}, not ${displayed(at(checkRun, "check_suite", "id"), verified.suite)}`,
      );
    const job = yield* readers.readJob(index, checkId, id);
    const jobAttempt = idOf(at(job, "run_attempt"));
    if (
      idOf(at(job, "run_id")) !== Number(runId) ||
      jobAttempt === undefined ||
      jobAttempt > verified.latest ||
      at(job, "name") !== required.context ||
      at(job, "head_sha") !== options.head
    )
      return yield* notEarlier(`has no ${required.context} job ${checkId}`);
    if (!fromRequiredApp(checkRun, required))
      return yield* stop(`check run ${checkId} comes from another app than the required one`);
  }
  return undefined;
});

export const earlierRunsGate = Effect.fn("plan.landing.earlierRunsGate")(function* (
  checks: ReadonlyArray<EarlierRunCheck>,
  gate: EarlierRunGateContext,
) {
  const { target } = gate;
  const concurrency = yield* ReadConcurrency;
  if (concurrency > 1 && checks.length > 0) {
    const distinctRunIds = [...new Set(checks.map((entry) => entry.run))];
    const prefetchedRuns = new Map<string, Result.Result<unknown, GateStop | PlanFailure>>();
    const prefetchedJobs: Array<Result.Result<unknown, GateStop | PlanFailure> | undefined> =
      Array.from({ length: checks.length });
    yield* Effect.forEach(
      [
        ...distinctRunIds.map((runId) =>
          Effect.result(
            keyedReadAsync(target, `actions/runs/${runId}`, [["id", Number(runId)]]),
          ).pipe(
            Effect.tap((outcome) =>
              Effect.sync(() => {
                prefetchedRuns.set(runId, outcome);
              }),
            ),
          ),
        ),
        ...checks.map(({ id }, index) => {
          const checkId = String(id);
          return Effect.result(
            keyedReadAsync(target, `actions/jobs/${checkId}`, [["id", id]]),
          ).pipe(
            Effect.tap((outcome) =>
              Effect.sync(() => {
                prefetchedJobs[index] = outcome;
              }),
            ),
          );
        }),
      ],
      (task) => task,
      { concurrency, discard: true },
    );
    return yield* verifyEarlierRuns(checks, gate, {
      readRun: (runId) => {
        const hit = prefetchedRuns.get(runId);
        return hit === undefined
          ? keyedReadAsync(target, `actions/runs/${runId}`, [["id", Number(runId)]])
          : unwrapResult(hit);
      },
      readAttempt: (runId, latest) =>
        keyedReadAsync(target, `actions/runs/${runId}/attempts/${latest}`, [
          ["id", Number(runId)],
          ["run_attempt", latest],
        ]),
      readJob: (index, checkId, id) => {
        const hit = prefetchedJobs[index];
        return hit === undefined
          ? keyedReadAsync(target, `actions/jobs/${checkId}`, [["id", id]])
          : unwrapResult(hit);
      },
    });
  }
  return yield* verifyEarlierRuns(checks, gate, {
    readRun: (runId) => keyedRead(target, `actions/runs/${runId}`, [["id", Number(runId)]]),
    readAttempt: (runId, latest) =>
      keyedRead(target, `actions/runs/${runId}/attempts/${latest}`, [
        ["id", Number(runId)],
        ["run_attempt", latest],
      ]),
    readJob: (_index, checkId, id) => keyedRead(target, `actions/jobs/${checkId}`, [["id", id]]),
  });
});
