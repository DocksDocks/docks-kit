import path from "node:path";

import { Effect } from "effect";
import { parse as parseYaml } from "yaml";

import { ghJsonReadAsync, ghRead, restPages, restPagesAsync, restReadAsync } from "../ghClient";
import { graphqlAsync } from "../github/pagination";
import { OBJECT_ID } from "../objectId";
import { at, field, list, sameName, text } from "../types";
import { earlierRunsGate, type EarlierRunCheck } from "./earlierRuns";
import {
  BACK,
  completionFact,
  displayed,
  echoing,
  fromRequiredApp,
  idOf,
  keyedRead,
  keyedReadAsync,
  prefetch,
  pullRequestMismatch,
  stop,
  timeOf,
  type Echo,
  type GateStop,
  type LandCheckArguments,
  type RequiredCheck,
  type Target,
} from "./shared";

const RECORD_STEP = "Record the candidate";
const RECORD_PRINTF = `printf 'Head %s\\nBase %s\\nTest merge %s\\n' "$HEAD_SHA" "$BASE_SHA" "$GITHUB_SHA"`;
const RECORD_ENV: Readonly<Record<string, string>> = {
  HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
  BASE_SHA: "${{ github.event.pull_request.base.sha }}",
};

const LOG_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

const READY_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number timelineItems(itemTypes:[READY_FOR_REVIEW_EVENT],last:1){nodes{... on ReadyForReviewEvent{createdAt actor{login}}}}}}}";

export const requiredCheck = Effect.fn("plan.landing.requiredCheck")(function* (
  target: Target,
  defaultBranch: string,
  asyncRead = false,
) {
  const rules = list(
    yield* (asyncRead ? restPagesAsync : restPages)(target, `rules/branches/${defaultBranch}`),
  ).flatMap(list);
  if (rules.some((rule) => at(rule, "type") === "workflows"))
    return yield* stop(`the rules of ${defaultBranch} hold a workflows rule`);
  const required = rules.filter((rule) => at(rule, "type") === "required_status_checks");
  if (required.length !== 1)
    return yield* stop(
      `the rules of ${defaultBranch} hold ${required.length} required_status_checks rules`,
    );
  const checks = list(at(required[0], "parameters", "required_status_checks"));
  if (checks.length !== 1)
    return yield* stop(`the rules of ${defaultBranch} require ${checks.length} checks`);
  const context = text(at(checks[0], "context"));
  if (context === undefined)
    return yield* stop(`the rules of ${defaultBranch} require a check without a name`);
  const check: RequiredCheck = {
    context,
    app: at(checks[0], "integration_id"),
    ruleset: at(required[0], "ruleset_id"),
    strict: at(required[0], "parameters", "strict_required_status_checks_policy"),
  };
  return check;
});

function logLine(lines: ReadonlyArray<string>, prefix: string, job: string): string | GateStop {
  const found = lines.filter((line) => line.startsWith(`${prefix} `));
  const sha = found.length === 1 ? found[0].slice(prefix.length + 1) : "";
  return OBJECT_ID.test(sha) ? sha : stop(`job ${job} logs no single ${prefix} line with a SHA`);
}

function recordSteps(workflow: unknown): Array<{ readonly job: string; readonly step: unknown }> {
  const jobs = field(workflow, "jobs");
  if (typeof jobs !== "object" || jobs === null) return [];
  return Object.entries(jobs).flatMap(([key, job]) =>
    list(field(job, "steps"))
      .filter((step) => field(step, "name") === RECORD_STEP)
      .map((step) => ({ job: text(field(job, "name")) ?? key, step })),
  );
}

const sameMapping = (value: unknown, expected: Readonly<Record<string, string>>): boolean =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === Object.keys(expected).length &&
  Object.entries(expected).every(([key, entry]) => field(value, key) === entry);

const sameJson = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const JOB_URL = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/actions\/runs\/([0-9]+)\/job\/([0-9]+)$/;

function linkedJob(
  value: unknown,
  target: Target,
): { readonly run: string; readonly job: string } | undefined {
  const match = typeof value === "string" ? JOB_URL.exec(value) : null;
  return match !== null &&
    sameName(`${match[1]}/${match[2]}/${match[3]}`, `${target.host}/${target.nameWithOwner}`)
    ? { run: match[4], job: match[5] }
    : undefined;
}

const echoingEach = (entries: ReadonlyArray<unknown>, label: string, echoes: ReadonlyArray<Echo>) =>
  Effect.forEach(entries, (entry) => echoing(entry, label, echoes), { discard: true });

const gotNoRunner = (job: unknown): boolean =>
  at(job, "runner_id") === 0 &&
  at(job, "runner_name") === "" &&
  at(job, "runner_group_id") === 0 &&
  at(job, "runner_group_name") === "" &&
  Array.isArray(at(job, "steps")) &&
  list(at(job, "steps")).length === 0;

const attemptJobs = Effect.fn("plan.landing.attemptJobs")(function* (
  target: Target,
  run: string,
  attemptNumber: number,
  asyncRead = false,
) {
  const route = `actions/runs/${run}/attempts/${attemptNumber}/jobs`;
  const pages = list(yield* (asyncRead ? restPagesAsync : restPages)(target, route));
  const jobs = pages.flatMap((page) => list(at(page, "jobs")));
  yield* echoingEach(jobs, route, [
    ["run_id", Number(run)],
    ["run_attempt", attemptNumber],
  ]);
  if (at(pages[0], "total_count") !== jobs.length)
    return yield* stop(`the jobs of attempt ${attemptNumber} of run ${run} are incomplete`);
  return jobs;
});

export const checksGate = Effect.fn("plan.landing.checksGate")(function* (
  options: LandCheckArguments,
  target: Target,
  defaultBranch: string,
  url: string,
) {
  const pr = Number(options.pr);
  const pullLabel = `pull request ${options.pr}`;
  const [readRequired, readBranchInfo, readPull] = yield* prefetch(
    requiredCheck(target, defaultBranch, true),
    keyedReadAsync(target, `branches/${defaultBranch}`, [["name", defaultBranch]]),
    Effect.flatMap(
      ghJsonReadAsync(
        [
          "pr",
          "view",
          url,
          "--json",
          "number,headRefOid,baseRefOid,isDraft,potentialMergeCommit,mergeStateStatus",
        ],
        pullLabel,
      ),
      (value) => echoing(value, pullLabel, [["number", pr]]),
    ),
  );
  const required = yield* readRequired();
  const branchInfo = yield* readBranchInfo();
  const classic = at(branchInfo, "protection", "required_status_checks");
  if (
    classic !== undefined &&
    at(classic, "enforcement_level") !== "off" &&
    (list(at(classic, "contexts")).length > 0 || list(at(classic, "checks")).length > 0)
  )
    return yield* stop(`classic protection of ${defaultBranch} requires checks`);

  const pull = yield* readPull();
  if (at(pull, "headRefOid") !== options.head)
    return yield* stop(
      `pull request ${options.pr} has head ${displayed(at(pull, "headRefOid"), options.head)}, not ${options.head}`,
      BACK,
    );
  if (at(pull, "baseRefOid") !== options.base)
    return yield* stop(
      `pull request ${options.pr} has base ${displayed(at(pull, "baseRefOid"), options.base)}, not ${options.base}`,
      BACK,
    );
  if (at(pull, "isDraft") !== false)
    return yield* stop(`pull request ${options.pr} is a draft`, BACK);
  const merge = text(at(pull, "potentialMergeCommit", "oid"));
  if (merge === undefined) {
    const state = displayed(at(pull, "mergeStateStatus"), "CLEAN");
    return yield* state === "BEHIND" || state === "DIRTY"
      ? stop(`mergeStateStatus is ${state}`, BACK)
      : stop(`pull request ${options.pr} has no test merge commit`);
  }
  const suiteCount = Effect.fn("plan.landing.suiteCount")(function* (sha: string) {
    const route = `commits/${sha}/check-suites?per_page=1`;
    const suites = yield* restReadAsync(target, route);
    yield* echoingEach(list(at(suites, "check_suites")), route, [["head_sha", sha]]);
    return at(suites, "total_count");
  });
  const [readMergeSuites, readMergeStatus, readHeadSuites, readStatusPages] = yield* prefetch(
    suiteCount(merge),
    keyedReadAsync(target, `commits/${merge}/status`, [["sha", merge]]),
    suiteCount(options.head),
    restPagesAsync(target, `commits/${options.head}/status?per_page=100`),
  );
  const mergeSuites = yield* readMergeSuites();
  const mergeStatuses = at(yield* readMergeStatus(), "total_count");
  if (mergeSuites !== 0 || mergeStatuses !== 0)
    return yield* stop(`test merge ${merge} has its own check suites or statuses`);

  const headSuites = yield* readHeadSuites();
  if (typeof headSuites !== "number" || headSuites >= 1000)
    return yield* stop(`the head has ${displayed(headSuites, 0)} check suites`);

  const statusRoute = `commits/${options.head}/status?per_page=100`;
  const statusPages = list(yield* readStatusPages());
  yield* echoingEach(statusPages, statusRoute, [["sha", options.head]]);
  const statuses = statusPages.flatMap((page) => list(at(page, "statuses")));
  if (statusPages.length === 0 || at(statusPages[0], "total_count") !== statuses.length)
    return yield* stop("the commit statuses of the head are incomplete");

  const status = statuses.find((entry) => sameName(at(entry, "context"), required.context));
  if (status !== undefined)
    return yield* stop(
      `the head has a commit status ${displayed(at(status, "context"), required.context)}`,
    );

  const checkRunsRoute = `commits/${options.head}/check-runs?check_name=${encodeURIComponent(required.context)}&filter=all`;
  const verifiedAttempt = Number(options.attempt);
  const workflowFile = path.posix.basename(options.workflow);
  const [readCheckRuns, readRun, readWorkflow, readJobs] = yield* prefetch(
    restPagesAsync(target, checkRunsRoute),
    keyedReadAsync(target, `actions/runs/${options.run}`, [["id", Number(options.run)]]),
    keyedReadAsync(target, `actions/workflows/${workflowFile}`, [["path", options.workflow]]),
    attemptJobs(target, options.run, verifiedAttempt, true),
  );
  const pages = list(yield* readCheckRuns());
  const runs = pages.flatMap((page) => list(at(page, "check_runs")));
  yield* echoingEach(runs, checkRunsRoute, [
    ["head_sha", options.head],
    ["name", required.context],
  ]);
  if (at(pages[0], "total_count") !== runs.length)
    return yield* stop(`the ${required.context} check runs of the head are incomplete`);
  if (runs.length === 0) return yield* stop(`the head has no ${required.context} check run`, BACK);
  const run = yield* readRun();
  if (at(run, "head_sha") !== options.head)
    return yield* stop(
      `run ${options.run} has head ${displayed(at(run, "head_sha"), options.head)}, not ${options.head}`,
      BACK,
    );
  if (at(run, "run_attempt") !== verifiedAttempt)
    return yield* stop(
      `run ${options.run} has attempt ${displayed(at(run, "run_attempt"), verifiedAttempt)}, not ${options.attempt}`,
    );
  const incomplete = completionFact(at(run, "status"));
  if (incomplete !== undefined) {
    const [fact, action] = incomplete;
    return yield* stop(`run ${options.run} ${fact}`, action);
  }
  if (at(run, "event") !== "pull_request")
    return yield* stop(
      `run ${options.run} has event ${displayed(at(run, "event"), "pull_request")}, not pull_request`,
    );
  const repository = idOf(at(run, "repository", "id"));
  if (repository === undefined) return yield* stop(`run ${options.run} has no valid repository.id`);
  const origin = pullRequestMismatch(run, pr, options.head, repository);
  if (origin !== undefined) return yield* stop(`run ${options.run} ${origin}`);
  if (at(run, "path") !== options.workflow)
    return yield* stop(
      `run ${options.run} has path ${displayed(at(run, "path"), options.workflow)}, not ${options.workflow}`,
    );
  const workflow = yield* readWorkflow();
  if (idOf(at(run, "workflow_id")) === undefined)
    return yield* stop(`run ${options.run} has no valid workflow_id`);
  const workflowId = idOf(at(workflow, "id"));
  if (workflowId === undefined) return yield* stop(`workflow ${workflowFile} has no valid id`);
  if (at(run, "workflow_id") !== workflowId)
    return yield* stop(
      `run ${options.run} has workflow_id ${displayed(at(run, "workflow_id"), workflowId)}, not ${workflowId}`,
    );

  const jobs = yield* readJobs();

  const isCheckJob = (checkRun: unknown) => (job: unknown) =>
    idOf(at(job, "id")) !== undefined &&
    at(job, "id") === at(checkRun, "id") &&
    at(job, "name") === required.context;
  const checkRun = runs.find((entry) => jobs.some(isCheckJob(entry)));
  if (checkRun === undefined)
    return yield* stop(
      `no ${required.context} check run of the head is a job of attempt ${options.attempt} of run ${options.run}`,
      BACK,
    );
  const checkId = String(at(checkRun, "id"));
  const outcome = `${displayed(at(checkRun, "status"), "completed")} ${displayed(at(checkRun, "conclusion"), "success")}`;
  if (outcome !== "completed success")
    return yield* stop(`check run ${checkId} reads ${outcome}, not completed success`, BACK);
  if (!fromRequiredApp(checkRun, required))
    return yield* stop(`check run ${checkId} comes from another app than the required one`);
  const checkLink = linkedJob(at(checkRun, "details_url"), target);
  if (checkLink?.run !== options.run || checkLink.job !== checkId)
    return yield* stop(
      `check run ${checkId} links another job than https://${target.host}/${target.nameWithOwner}/actions/runs/${options.run}/job/${checkId}`,
    );
  const suite = idOf(at(run, "check_suite_id"));
  if (suite === undefined) return yield* stop(`run ${options.run} has no valid check_suite_id`);
  if (at(checkRun, "check_suite", "id") !== suite)
    return yield* stop(`run ${options.run} is not the check suite of check run ${checkId}`);
  const failedJob = jobs.find((job) => at(job, "conclusion") !== "success");
  if (failedJob !== undefined)
    return yield* stop(
      `job ${displayed(at(failedJob, "id"), 0)} ${displayed(at(failedJob, "name"), "")} reads ${displayed(at(failedJob, "conclusion"), "success")}, not success`,
    );
  const recording = jobs.filter((job) =>
    list(at(job, "steps")).some((entry) => at(entry, "name") === RECORD_STEP),
  );
  const recordJob = recording[0];
  const recordStepsOf = list(at(recordJob, "steps")).filter(
    (entry) => at(entry, "name") === RECORD_STEP,
  );
  if (recording.length !== 1 || recordStepsOf.length !== 1)
    return yield* stop(`run ${options.run} has no single ${RECORD_STEP} step`);
  if (at(recordStepsOf[0], "conclusion") !== "success")
    return yield* stop(
      `the ${RECORD_STEP} step reads ${displayed(at(recordStepsOf[0], "conclusion"), "success")}`,
    );

  const earlierRuns: Array<{ readonly attempt: number; readonly run: unknown }> = [];
  const checkJobIds = (attemptList: ReadonlyArray<unknown>): Array<string> =>
    attemptList.flatMap((job) =>
      at(job, "name") === required.context && idOf(at(job, "id")) !== undefined
        ? [String(at(job, "id"))]
        : [],
    );
  const checkJobAttempts = new Map(checkJobIds(jobs).map((id) => [id, verifiedAttempt] as const));
  for (let earlier = 1; earlier < verifiedAttempt; earlier += 1) {
    earlierRuns.push({
      attempt: earlier,
      run: yield* keyedRead(target, `actions/runs/${options.run}/attempts/${earlier}`, [
        ["id", Number(options.run)],
        ["run_attempt", earlier],
      ]),
    });
    const earlierJobs = yield* attemptJobs(target, options.run, earlier);
    const failed = earlierJobs.filter((job) => at(job, "conclusion") !== "success");
    const producerWithoutRunner = failed.some(
      (job) => at(job, "name") !== required.context && gotNoRunner(job),
    );
    for (const job of failed) {
      const named = `job ${displayed(at(job, "id"), 0)} ${displayed(at(job, "name"), "")} of attempt ${earlier}`;
      const conclusion = displayed(at(job, "conclusion"), "success");
      if (at(job, "name") === at(recordJob, "name"))
        return yield* stop(`${named} records the candidate and reads ${conclusion}`);
      if (!gotNoRunner(job) && !(at(job, "name") === required.context && producerWithoutRunner))
        return yield* stop(`${named} reads ${conclusion} without the no-runner record`);
    }
    for (const id of checkJobIds(earlierJobs)) {
      const repeated = checkJobAttempts.get(id);
      if (repeated !== undefined)
        return yield* stop(
          `attempt ${earlier} of run ${options.run} repeats ${required.context} job ${id} of attempt ${repeated}`,
        );
      checkJobAttempts.set(id, earlier);
    }
  }

  const earlierRunChecks: Array<EarlierRunCheck> = [];
  const checkedAttempts = new Set([verifiedAttempt]);
  for (const other of runs) {
    if (other === checkRun) continue;
    const id = idOf(at(other, "id"));
    if (id === undefined)
      return yield* stop(`check run ${JSON.stringify(at(other, "id"))} has no valid id`);
    const otherId = String(id);
    const link = linkedJob(at(other, "details_url"), target);
    if (link !== undefined && link.run !== options.run) {
      earlierRunChecks.push({ checkRun: other, id, ...link });
      continue;
    }
    const jobAttempt = checkJobAttempts.get(otherId);
    if (
      jobAttempt === undefined ||
      link?.job !== otherId ||
      at(other, "check_suite", "id") !== suite
    )
      return yield* stop(
        `check run ${otherId} is no ${required.context} job of an earlier attempt of run ${options.run}`,
      );
    if (checkedAttempts.has(jobAttempt))
      return yield* stop(
        `check run ${otherId} is a second ${required.context} job of attempt ${jobAttempt} of run ${options.run}`,
      );
    checkedAttempts.add(jobAttempt);
  }

  const recordJobId = displayed(at(recordJob, "id"), 0);
  const log = yield* ghRead(
    [
      "api",
      "--hostname",
      target.host,
      "--allow-escape-sequences",
      `repos/${target.nameWithOwner}/actions/jobs/${recordJobId}/logs`,
    ],
    `the log of job ${recordJobId}`,
  );
  const lines = log
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.replace(LOG_TIME, ""));
  const logged: Array<string> = [];
  for (const prefix of ["Head", "Base", "Test merge"]) {
    const sha = logLine(lines, prefix, recordJobId);
    if (typeof sha !== "string") return yield* sha;
    logged.push(sha);
  }
  const [loggedHead, loggedBase, testMerge] = logged;
  if (loggedHead !== options.head)
    return yield* stop(`job ${recordJobId} logs head ${loggedHead}, not ${options.head}`, BACK);
  if (loggedBase !== options.base)
    return yield* stop(`job ${recordJobId} logs base ${loggedBase}, not ${options.base}`, BACK);
  const [readTestMergeCommit, readWorkflowFile, readReady] = yield* prefetch(
    keyedReadAsync(target, `commits/${testMerge}`, [["sha", testMerge]]),
    keyedReadAsync(target, `contents/${options.workflow}?ref=${testMerge}`, [
      ["path", options.workflow],
    ]),
    Effect.flatMap(graphqlAsync(READY_QUERY, { number: pr }), (value) =>
      echoing(value, "the ready-event read", [["repository.pullRequest.number", pr]]),
    ),
  );
  const testMergeCommit = yield* readTestMergeCommit();
  const parents = list(at(testMergeCommit, "parents")).map((parent) =>
    displayed(at(parent, "sha"), testMerge),
  );
  if (parents.join(" ") !== `${options.base} ${options.head}`)
    return yield* stop(
      `test merge ${testMerge} has parents ${parents.join(" ")}, not ${options.base} ${options.head}`,
      BACK,
    );

  const file = yield* readWorkflowFile();
  const where = `${options.workflow} at ${testMerge}`;
  const content = text(at(file, "content"));
  if (at(file, "type") !== "file" || at(file, "encoding") !== "base64" || content === undefined)
    return yield* stop(`${where} is no file`);
  const parsed: unknown = yield* Effect.try({
    try: () => parseYaml(Buffer.from(content, "base64").toString("utf8")),
    catch: () => stop(`${where} cannot be parsed`),
  });
  if (!sameJson(field(parsed, "on"), { pull_request: { types: ["ready_for_review"] } }))
    return yield* stop(`${where} does not run only on pull_request ready_for_review`);
  const steps = recordSteps(parsed);
  if (
    steps.length !== 1 ||
    steps[0].job !== at(recordJob, "name") ||
    field(steps[0].step, "run") !== RECORD_PRINTF ||
    !sameMapping(field(steps[0].step, "env"), RECORD_ENV)
  )
    return yield* stop(`${where} has another ${RECORD_STEP} step`);

  const readyRead = yield* readReady();

  const ready = list(at(readyRead, "repository", "pullRequest", "timelineItems", "nodes")).at(-1);
  if (ready === undefined) return yield* stop(`pull request ${options.pr} has no ready event`);
  const readyTime = timeOf(at(ready, "createdAt"));
  const runTime = timeOf(at(run, "created_at"));
  if (readyTime === undefined || runTime === undefined)
    return yield* stop(`the time of the ready event or of run ${options.run} does not parse`);
  if (readyTime > runTime)
    return yield* stop(`run ${options.run} was created before the latest ready event`);
  yield* earlierRunsGate(earlierRunChecks, {
    options,
    target,
    required,
    workflowId,
    repository,
    readyTime,
  });
  const actor = displayed(at(ready, "actor", "login"), "");
  if (at(run, "actor", "login") !== actor || at(run, "triggering_actor", "login") !== actor)
    return yield* stop(`the ready actor ${actor} did not start run ${options.run}`);
  for (const earlier of earlierRuns)
    if (
      at(earlier.run, "actor", "login") !== actor ||
      at(earlier.run, "triggering_actor", "login") !== actor
    )
      return yield* stop(
        `the ready actor ${actor} did not start attempt ${earlier.attempt} of run ${options.run}`,
      );
  const access = yield* keyedRead(target, `collaborators/${actor}/permission`, [
    ["user.login", actor],
  ]);
  if (at(access, "user", "permissions", "push") !== true)
    return yield* stop(`the ready actor ${actor} has no push access`);

  const mergeState = displayed(at(pull, "mergeStateStatus"), "CLEAN");
  if (mergeState === "BEHIND" || mergeState === "DIRTY")
    return yield* stop(`mergeStateStatus is ${mergeState}`, BACK);
  if (mergeState !== "CLEAN") return yield* stop(`mergeStateStatus is ${mergeState}`);
  return { required, testMerge };
});
