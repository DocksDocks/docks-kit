import path from "node:path";

import { Effect } from "effect";
import { parse as parseYaml } from "yaml";

import { BRANCH_NAME, sha256Hex } from "../core";
import { checkPlanReceipt } from "../dispositionRecords";
import {
  readBoundedPlanFile,
  replayDispositions,
  reviewedExport,
  type GateArguments,
} from "../dispositions";
import {
  ghJsonRead,
  ghJsonReadAsync,
  ghRead,
  restPages,
  restPagesAsync,
  restRead,
  restReadAsync,
} from "../ghClient";
import { gitCommand } from "../git";
import { graphql, graphqlAsync } from "../github/pagination";
import { currentRepository, readSnapshot } from "../github/snapshots";
import { changedWhileShown } from "../grantEvent";
import { shownChangesOf } from "../grantRead";
import { OBJECT_ID } from "../objectId";
import { boundReceipt } from "../receipts";
import { contractVersion, parsePlan } from "../records";
import { isPendingFilingLine, receiptsByPending } from "../reviews";
import { PlanFiles, PlanRepository } from "../services";
import { bodyClosures } from "../strictPlan";
import { readTimelineTrust } from "../timelineTrust";
import { at, attempt, field, list, sameName, text } from "../types";
import { earlierRunsGate, type EarlierRunCheck } from "./earlierRuns";
import {
  ASK,
  BACK,
  completionFact,
  displayed,
  echoing,
  fromRequiredApp,
  idOf,
  keyedRead,
  keyedReadAsync,
  NEITHER,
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

export const BRANCH_GATE_QUERY =
  "query($owner:String!,$name:String!,$number:Int!,$pr:Int!){repository(owner:$owner,name:$name){nameWithOwner visibility defaultBranchRef{name} issue(number:$number){url body linkedBranches(first:100){totalCount nodes{ref{name repository{nameWithOwner}}}} closedByPullRequestsReferences(first:100,includeClosedPrs:true){totalCount nodes{number state repository{nameWithOwner}}}} pullRequest(number:$pr){state headRepositoryOwner{login} headRepository{name} headRefName headRefOid baseRefName baseRefOid body}}}";
const READY_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number timelineItems(itemTypes:[READY_FOR_REVIEW_EVENT],last:1){nodes{... on ReadyForReviewEvent{createdAt actor{login}}}}}}}";
const LINKED_ISSUES_QUERY =
  "query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){isMergeQueueEnabled closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}";
export const TARGET_GATE_QUERY =
  "query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequest(number:$pr){headRefOid baseRefName baseRefOid}}}";

const CHECKLIST_LIMIT = 65_536;

const gitCall = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env) =>
  gitCommand(args, args.join(" "), { env, allowNonZero: true, mapEnoent: false });

const PUSH_URL_FORMS = [
  /^https:\/\/([^/@:\s]+)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
  /^git@([^:\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
  /^ssh:\/\/git@([^/:\s]+)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
];

const pushTarget = Effect.fn("plan.landing.pushTarget")(function* () {
  const urls = yield* gitCall(["remote", "get-url", "--push", "--all", "origin"]);
  if (urls.status !== 0) return yield* stop("origin has no push URL");
  const named = urls.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      for (const form of PUSH_URL_FORMS) {
        const match = form.exec(line);
        if (match) return { host: match[1], owner: match[2], name: match[3] };
      }
      return undefined;
    });
  const [first] = named;
  const key = (entry: (typeof named)[number]): string =>
    entry === undefined ? "" : `${entry.host}/${entry.owner}/${entry.name}`.toLowerCase();
  if (
    first === undefined ||
    named.some((entry) => entry === undefined || key(entry) !== key(first))
  )
    return yield* stop("the push URLs of origin do not name one repository");
  const target: Target = {
    host: first.host,
    owner: first.owner,
    name: first.name,
    nameWithOwner: `${first.owner}/${first.name}`,
  };
  return target;
});

export const branchGate = Effect.fn("plan.landing.branchGate")(function* (
  options: LandCheckArguments,
  clear: Effect.Effect<void, GateStop, PlanFiles>,
) {
  const target = yield* pushTarget();

  const { GIT_CONFIG: _ignored, ...env } = process.env;
  const group = yield* gitCall(["config", "--get-all", "remotes.origin"], env);
  if (group.status === 0) return yield* stop("origin is also a remote group");
  if (group.status !== 1 || group.stdout !== "")
    return yield* stop(`git config --get-all remotes.origin exits ${group.status}`);
  const repository = yield* PlanRepository;
  repository.target = { host: target.host, nameWithOwner: target.nameWithOwner };
  const branchData = yield* graphql(BRANCH_GATE_QUERY, {
    number: options.number,
    pr: Number(options.pr),
  });
  const repoNode = field(branchData, "repository");
  const nameWithOwner = text(field(repoNode, "nameWithOwner")) ?? "";
  if (nameWithOwner.toLowerCase() !== target.nameWithOwner.toLowerCase())
    return yield* stop(
      `${target.host}/${target.nameWithOwner} resolves to ${nameWithOwner || String(field(repoNode, "nameWithOwner"))}`,
    );
  const defaultBranchRead = text(at(repoNode, "defaultBranchRef", "name"));
  repository.current = {
    nameWithOwner,
    visibility: text(field(repoNode, "visibility")) ?? "",
    defaultBranch: defaultBranchRead,
  };
  const issueNode = field(repoNode, "issue");
  const issueBody = text(field(issueNode, "body"));
  if (issueBody === undefined || !contractVersion(issueBody))
    return yield* stop(`unreadable plan contract: #${options.number}`);
  yield* attempt(() => parsePlan(issueBody));
  const issueUrlRead = text(field(issueNode, "url")) ?? String(field(issueNode, "url"));
  const issueUrl = `https://${target.host}/${target.nameWithOwner}/issues/${options.number}`;
  if (!sameName(issueUrlRead, issueUrl))
    return yield* stop(`plan #${options.number} reads as ${issueUrlRead}, not ${issueUrl}`);
  const defaultBranch = defaultBranchRead ?? "";
  if (!BRANCH_NAME.test(defaultBranch))
    return yield* stop(`the default branch ${defaultBranch} is outside [A-Za-z0-9._/-]`, ASK);

  const head = yield* gitCall(["symbolic-ref", "--quiet", "HEAD"]);
  const ref = head.stdout.replace(/\n$/, "");
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
  if (head.status !== 0 || branch === "") return yield* stop("the checkout is on no branch");
  if (branch === defaultBranch)
    return yield* stop(`the checkout is on the default branch ${defaultBranch}`);
  const connection = (name: string, kind: string) => {
    const nodes = list(at(issueNode, name, "nodes"));
    const total = at(issueNode, name, "totalCount");
    return total === nodes.length
      ? Effect.succeed(nodes)
      : Effect.fail(
          stop(
            `#${options.number} reads totalCount ${displayed(total, nodes.length)} for ${nodes.length} ${kind}`,
          ),
        );
  };
  const branches = (yield* connection("linkedBranches", "linked branches"))
    .filter((node) =>
      sameName(at(node, "ref", "repository", "nameWithOwner"), target.nameWithOwner),
    )
    .map((node) => text(at(node, "ref", "name")) ?? "");
  const closers = (yield* connection("closedByPullRequestsReferences", "closing pull requests"))
    .filter(
      (node) =>
        at(node, "state") === "OPEN" &&
        sameName(at(node, "repository", "nameWithOwner"), target.nameWithOwner),
    )
    .map((node) => displayed(at(node, "number"), Number(options.pr)));
  if (closers.length !== 1 || closers[0] !== options.pr)
    return yield* stop(
      `#${options.number} has open closing pull requests ${closers.join(", ") || "none"}, not ${options.pr}`,
    );
  if (branches.length > 1)
    return yield* stop(`#${options.number} links ${branches.length} branches`, ASK);
  if (branches.length === 1 && branches[0] !== branch)
    return yield* stop(`#${options.number} links branch ${branches[0]}, not ${branch}`);
  const url = `https://${target.host}/${target.nameWithOwner}/pull/${options.pr}`;
  const pull = field(repoNode, "pullRequest");
  const state = text(at(pull, "state"));
  if (state !== "OPEN") return yield* stop(`pull request ${options.pr} is ${state}, not OPEN`);
  yield* clear;
  const from = `${displayed(at(pull, "headRepositoryOwner", "login"), target.owner)}/${displayed(at(pull, "headRepository", "name"), target.name)}`;
  if (!sameName(from, target.nameWithOwner))
    return yield* stop(
      `pull request ${options.pr} comes from ${from}, not ${target.nameWithOwner}`,
    );
  const headRef = text(at(pull, "headRefName"));
  if (headRef !== branch)
    return yield* stop(`pull request ${options.pr} has head branch ${headRef}, not ${branch}`);
  const baseRef = text(at(pull, "baseRefName"));
  if (baseRef !== defaultBranch)
    return yield* stop(
      `pull request ${options.pr} has base branch ${baseRef}, not ${defaultBranch}`,
    );
  const headOid = text(at(pull, "headRefOid"));
  if (headOid !== options.head)
    return yield* stop(`pull request ${options.pr} has head ${headOid}, not ${options.head}`, BACK);
  const baseOid = text(at(pull, "baseRefOid"));
  if (baseOid !== options.base)
    return yield* stop(`pull request ${options.pr} has base ${baseOid}, not ${options.base}`, BACK);
  return { target, defaultBranch, branch, url, body: text(at(pull, "body")) ?? "" };
});

const requiredCheck = Effect.fn("plan.landing.requiredCheck")(function* (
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

const TASK_ITEM = /^- \[[x ]\] \S/;
const HEADING = /^(?:##|###) (.*)$/;
const BULLET = /^- (?:[\p{L}\p{N}]|`[^`])/u;
const CLOSING_LINE = /^Closes (?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)?#[0-9]+$/;
const TEXT_LINE = /^[\p{L}\p{N}]/u;
const LIST_NUMBER = /^[0-9]+[.)]/;
const HEADING_MARKUP = /[*_`[\]<>\\&!~]/;
const RUN_HEADING = /^## Plan run: [A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[0-9]+ (.*)$/;

function headingTitle(line: string, first: boolean): string | undefined {
  const title = HEADING.exec(line)?.[1];
  if (title === undefined || !TEXT_LINE.test(title)) return undefined;
  const checked = (first ? RUN_HEADING.exec(line)?.[1] : undefined) ?? title;
  return !HEADING_MARKUP.test(checked) && !checked.trimEnd().endsWith("#") ? title : undefined;
}

export const checklistGate = Effect.fn("plan.landing.checklistGate")(function* (
  options: LandCheckArguments,
  checklistBytes: string,
  url: string,
  gateOneBody: string,
) {
  const read = yield* readBoundedPlanFile("the --checklist file", checklistBytes, CHECKLIST_LIMIT);
  const expected = read
    .toString("utf8")
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  if (expected.length === 0) return yield* stop("the --checklist file holds no item");
  const malformed = expected.findIndex((line) => !TASK_ITEM.test(line));
  if (malformed >= 0)
    return yield* stop(`the --checklist file line ${malformed + 1} is not a task item`);
  const body = text(
    at(
      yield* ghJsonRead(["pr", "view", url, "--json", "body"], `pull request ${options.pr}`),
      "body",
    ),
  );
  if (body !== gateOneBody) return yield* stop("the body changed since gate 1");
  if (body.includes("\t")) return yield* stop("the body holds a tab");
  const unified = body.replaceAll("\r\n", "\n");
  if (unified.includes("\r")) return yield* stop("the body holds a bare CR");
  const lines = unified.split("\n");
  const firstHeading = lines.findIndex((line) => HEADING.test(line));

  let footer: number | undefined;
  for (const [index, line] of lines.entries()) {
    const closing = CLOSING_LINE.test(line);
    if (closing) footer ??= index;
    const allowed =
      line === "" ||
      closing ||
      (footer === undefined &&
        (headingTitle(line, index === firstHeading) !== undefined ||
          TASK_ITEM.test(line) ||
          BULLET.test(line) ||
          (TEXT_LINE.test(line) && !LIST_NUMBER.test(line))));
    if (!allowed) return yield* stop(`body line ${index + 1} is outside the grammar`);
  }

  let checklist: number | undefined;
  for (const [index, line] of lines.entries()) {
    const title = headingTitle(line, index === firstHeading);
    if (title === undefined) continue;
    if (checklist !== undefined)
      return yield* stop(`body line ${index + 1} is a heading after the Checklist heading`);
    if (title.trimEnd().toLowerCase() !== "checklist") continue;
    if (line !== "## Checklist")
      return yield* stop(`body line ${index + 1} is a second Checklist heading`);
    checklist = index;
  }
  if (checklist === undefined) return yield* stop("the body has no Checklist heading");
  const end = footer ?? lines.length;
  const items: Array<string> = [];
  for (let index = checklist + 1; index < end; index += 1) {
    const line = lines[index];
    if (line === "") continue;
    if (!TASK_ITEM.test(line)) return yield* stop(`Checklist line ${index + 1} is not a task item`);
    items.push(line.trimEnd());
  }
  if (items.join("\n") !== expected.join("\n"))
    return yield* stop("the Checklist items differ from the --checklist file");
  const unticked = items.findIndex((item) => !item.startsWith("- [x] "));
  if (unticked >= 0) return yield* stop(`Checklist item ${unticked + 1} is not ticked`);
  return items.length;
});

export const ruleGate = Effect.fn("plan.landing.ruleGate")(function* (
  target: Target,
  defaultBranch: string,
  required: RequiredCheck,
) {
  const again = yield* requiredCheck(target, defaultBranch);
  if (
    again.context !== required.context ||
    again.app !== required.app ||
    again.ruleset !== required.ruleset ||
    again.strict !== required.strict
  )
    return yield* stop(`the rules of ${defaultBranch} changed since gate 2`);
  if (again.strict !== true)
    return yield* stop(`the rule of ruleset ${String(again.ruleset)} is not strict`);
  return undefined;
});

export const rulesetGate = Effect.fn("plan.landing.rulesetGate")(function* (
  target: Target,
  rulesetId: unknown,
) {
  const ruleset = yield* restRead(target, `rulesets/${String(rulesetId)}`);
  const enforcement = displayed(at(ruleset, "enforcement"), "active");
  const bypass = displayed(at(ruleset, "current_user_can_bypass"), "never");
  if (enforcement !== "active" || bypass !== "never")
    return yield* stop(
      `ruleset ${String(rulesetId)} reads enforcement ${enforcement}, bypass ${bypass}`,
    );
  return undefined;
});

const bodyLines = (body: string): Array<string> => body.split(/\r?\n/);

const filingCheck = Effect.fn("plan.landing.filingCheck")(function* (
  target: Target,
  number: number,
) {
  const trust = yield* readTimelineTrust(target, number, "the filing read");
  if (trust.kind === "untrusted") return yield* stop(trust.message);
  const { trusted } = trust;

  const receipts = receiptsByPending(trusted);
  for (const comment of trusted) {
    const id = comment.fullDatabaseId;
    if (!comment.body.split(/\r\n|\r|\n/).some(isPendingFilingLine)) continue;
    const receipt = yield* attempt(() => boundReceipt(receipts(id), id));
    if (receipt === undefined) return yield* stop(`the pending response ${id} has no receipt`);
  }
  return undefined;
});

const identity = (node: unknown): string =>
  `${displayed(at(node, "repository", "nameWithOwner"), "").toLowerCase()}#${displayed(at(node, "number"), 0)}`;

export const dispositionsGate = Effect.fn("plan.landing.dispositionsGate")(function* (
  options: LandCheckArguments,
  bytes: { readonly exportFile: string; readonly results: string | undefined },
  target: Target,
) {
  const exported = yield* reviewedExport(options.exportFile, bytes.exportFile, options.blob);
  const exportLabel = "the reviewed export";
  const { issue } = yield* readSnapshot(options.number, { comments: true, parent: true });
  if (!contractVersion(issue.body))
    return yield* stop(`unreadable plan contract: #${issue.number}`);
  yield* attempt(() => checkPlanReceipt(issue, options.blob));
  const { nameWithOwner } = yield* currentRepository();
  const closures = yield* attempt(() =>
    bodyClosures(exported, exportLabel, options.number, nameWithOwner),
  );
  const gated = closures.length > 0;
  if (gated && (options.round === undefined || options.results === undefined))
    return yield* stop(
      `the reviewed export closes ${closures.join(", ")}, so the plan needs --round and --results`,
    );
  if (!gated && (options.round !== undefined || options.results !== undefined))
    return yield* stop(
      "the reviewed export closes no other issue, so the plan takes no --round or --results",
    );
  const live = yield* attempt(() =>
    bodyClosures(issue.body, `plan #${issue.number}`, options.number, nameWithOwner),
  );
  if ([...live].sort().join(" ") !== [...closures].sort().join(" "))
    return yield* stop(
      `the live Goal closes ${live.join(", ") || "no other issue"}, not ${closures.join(", ") || "no other issue"}`,
    );
  const digest = sha256Hex(issue.body);
  let counted = "";
  if (gated) {
    yield* filingCheck(target, options.number);
    const gate: GateArguments = {
      issue: String(options.number),
      exportFile: options.exportFile,
      head: options.head,
      blob: options.blob,
      round: Number(options.round),
      resultsFile: options.results,
    };
    const { results } = yield* replayDispositions(gate, {
      ...gate,
      exportFile: bytes.exportFile,
      resultsFile: bytes.results,
    });
    if (results === undefined) return yield* stop("the replay returned no results");
    const { outcomes } = results;
    const open = outcomes.filter((outcome) => outcome.kind === "open");
    if (open.length > 0)
      return yield* stop(
        `${open.length} of ${outcomes.length} IDs and parts open: ${open
          .map(
            (outcome) =>
              `${outcome.id} (${outcome.kind === "open" ? outcome.rows.join(", ") : ""})`,
          )
          .join(", ")}`,
      );
    counted = `${outcomes.length} of ${outcomes.length} IDs and parts fixed or rejected, `;
  }

  const linkAction = gated ? NEITHER : ASK;
  const read = yield* Effect.result(graphql(LINKED_ISSUES_QUERY, { pr: Number(options.pr) }));
  if (read._tag === "Failure") return yield* stop(read.failure.message, linkAction);
  const pull = at(read.success, "repository", "pullRequest");
  if (at(pull, "isMergeQueueEnabled") !== false)
    return yield* stop(`pull request ${options.pr} uses a merge queue`, linkAction);
  const nodes = list(at(pull, "closingIssuesReferences", "nodes"));
  const total = at(pull, "closingIssuesReferences", "totalCount");
  if (typeof total !== "number" || total >= 100 || total !== nodes.length)
    return yield* stop(
      `pull request ${options.pr} reads totalCount ${displayed(total, nodes.length)} for ${nodes.length} linked issues`,
      linkAction,
    );
  const expected = [`${target.nameWithOwner.toLowerCase()}#${options.number}`, ...closures];
  const linked = nodes.map(identity);
  if ([...linked].sort().join(" ") !== [...expected].sort().join(" "))
    return yield* stop(
      `pull request ${options.pr} links ${linked.join(", ")}, not ${expected.join(", ")}`,
      linkAction,
    );
  return {
    digest,
    line: gated
      ? `${counted}links ${expected.join(", ")}, no merge queue`
      : `ungated, links ${expected.join(", ")}, no merge queue`,
  };
});

export const targetGate = Effect.fn("plan.landing.targetGate")(function* (
  options: LandCheckArguments,
  defaultBranch: string,
) {
  const data = yield* graphql(TARGET_GATE_QUERY, { pr: Number(options.pr) });
  const repository = field(data, "repository");
  const pull = field(repository, "pullRequest");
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
  if (at(pull, "baseRefName") !== defaultBranch)
    return yield* stop(
      `pull request ${options.pr} has base branch ${displayed(at(pull, "baseRefName"), defaultBranch)}, not ${defaultBranch}`,
      BACK,
    );
  const current = at(repository, "defaultBranchRef", "name");
  if (current !== defaultBranch)
    return yield* stop(
      `the repository default is ${displayed(current, defaultBranch)}, not ${defaultBranch}`,
      BACK,
    );
  return undefined;
});

export const grantGate = Effect.fn("plan.landing.grantGate")(function* (
  options: LandCheckArguments,
  digest: string,
) {
  const { issue } = yield* readSnapshot(options.number, { comments: true, parent: true });
  if (sha256Hex(issue.body) !== digest)
    return yield* stop("the plan body changed after gate 6", NEITHER);
  const shown = yield* shownChangesOf(issue);
  const { body, number } = issue;

  if (shown.changes.includes("the body"))
    return yield* stop("the plan body changed after gate 6", NEITHER);
  if (shown.changes.length > 0) return yield* stop(changedWhileShown(number, shown.changes));
  const verified = bodyLines(body).filter((line) => line.startsWith("Verified grant:"));
  if (verified.length !== 1)
    return yield* stop(`the body holds ${verified.length} Verified grant lines`);
  const results = shown.plan.parsed.sections.get("Verification Results") ?? "";
  if (!bodyLines(results).includes(verified[0]))
    return yield* stop("the Verified grant line is outside Verification Results");
  const named = /^Verified grant: comment ([1-9][0-9]*), run start (.+)$/.exec(verified[0]);
  if (named === null) return yield* stop("the Verified grant line is malformed");
  if (named[1] !== options.grant.id)
    return yield* stop(
      `the Verified grant line names comment ${named[1]}, not ${options.grant.id}`,
    );
  const grantLine = `grant: in force (ultra-yolo) by comment ${options.grant.id}`;
  if (shown.grant.state.line !== grantLine)
    return yield* stop(`the plan reads "${shown.grant.state.line}", not "${grantLine}"`);
  const parent =
    options.parentGrant === undefined
      ? ""
      : ` parent comment ${options.parentGrant.id} sha256 ${options.parentGrant.hash}`;
  const authority = `authority: latest comment ${options.grant.id} sha256 ${options.grant.hash}${parent}`;
  if (shown.authority !== authority)
    return yield* stop(`the plan reads "${shown.authority}", not "${authority}"`);
  return grantLine.slice("grant: ".length);
});
