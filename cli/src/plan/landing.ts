import { createHash } from "node:crypto";
import path from "node:path";

import { Effect, Result, Schema } from "effect";
import { parse as parseYaml } from "yaml";

import {
  isFlagProblem,
  NO_VALUE,
  parseIssueNumber,
  readFlags,
  valuesAt,
  type FlagProblem,
  type FlagRules,
  type Flags,
} from "./args";
import { argumentBytes } from "./bytes";
import {
  bodyClosures,
  checkPlanReceipt,
  readBoundedFile,
  replayDispositions,
  reviewedExport,
  verifiedReceipts,
  type GateArguments,
} from "./dispositions";
import { escapeControls, gateReason, requireGit } from "./gateGit";
import {
  currentRepository,
  ghResult,
  ghResultAsync,
  graphql,
  graphqlAsync,
  parseJson,
  readSnapshot,
} from "./github";
import { changedWhileShown, shownChangesOf } from "./grant";
import { printErrorLine, printLine, refuse } from "./output";
import { OBJECT_ID } from "./objectId";
import { contractVersion, parsePlan } from "./records";
import {
  type Landing,
  landingLines,
  type LandingPath,
  parseRecord,
  readLandingFile,
  recordLines,
  removeLandingFile,
  removeLandingFiles,
  writeLandingFile,
} from "./landingRecord";
import { landingDirectory } from "./repository";
import { isPendingFilingLine, receiptsByPending, type ReceiptCandidate } from "./reviews";
import {
  LANDING_READ_DEADLINE_MS,
  PlanFiles,
  PlanProcess,
  PlanRepository,
  ReadConcurrency,
} from "./services";
import { readTimelineTrust } from "./timelineTrust";
import { at, attempt, field, list, type PlanFailure, sameName, text } from "./types";

const BLOCK = "block the plan";
const BACK = "back to landing";
const ASK = "ask the merge question";
const ENDED = "stop: ended grant";
const NEITHER = "merge on neither path";
type Action = typeof BLOCK | typeof BACK | typeof ASK | typeof ENDED | typeof NEITHER;

const PENDING_RUN: ReadonlyArray<string> = [
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
];

const GATE_NAMES = [
  "branch",
  "checks",
  "checklist",
  "rule",
  "ruleset",
  "dispositions",
  "target",
  "grant",
] as const;

const DEVIATION = "report a landing deviation and run no later step";

const COUNT = /^[1-9][0-9]{0,19}$/;
const BINDING = /^[1-9][0-9]{0,19}:[0-9a-f]{64}$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
export const LAND_CHECK_FLAGS: FlagRules = {
  "--pr": { format: COUNT, required: true },
  "--run": { format: COUNT, required: true },
  "--attempt": { format: COUNT, required: true },
  "--head": { format: OBJECT_ID, required: true },
  "--base": { format: OBJECT_ID, required: true },
  "--workflow": { format: WORKFLOW_PATH, required: true },
  "--checklist": { required: true },
  "--grant": { format: BINDING, required: true },
  "--export": { required: true },
  "--export-blob": { format: OBJECT_ID, required: true },
  "--parent-grant": { format: BINDING },
  "--round": { format: COUNT },
  "--results": {},
};
export const LAND_CONFIRM_FLAGS: FlagRules = {
  "--pr": { format: COUNT, required: true },
  "--merge": { format: OBJECT_ID, required: true },
  "--base": { format: OBJECT_ID, required: true },
  "--head": { format: OBJECT_ID, required: true },
};
const LAND_CONFIRM_USAGE =
  "usage: docks-kit plan land-confirm --pr <pr> --merge <merge-commit> --base <reviewed-base> --head <reviewed-head>";

export const BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;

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

export const MERGED_EVENT_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { state mergeCommit { oid } timelineItems(itemTypes: MERGED_EVENT, first: 1) { nodes { ... on MergedEvent { mergeRefName commit { oid } } } } } } }";

const CHECKLIST_LIMIT = 65_536;

class GateStop extends Schema.TaggedError<GateStop, { readonly brand: unique symbol }>()(
  "GateStop",
  {
    reason: Schema.String,
    action: Schema.optionalKey(Schema.String),
  },
) {}

const stop = (reason: string, action?: Action): GateStop =>
  action === undefined ? new GateStop({ reason }) : new GateStop({ reason, action });

const reasonOf = (error: GateStop | PlanFailure): string =>
  error._tag === "GateStop" ? error.reason : gateReason(error.message);

const runGate = <A, R, R2>(
  number: number,
  fallback: Action,
  body: Effect.Effect<A, GateStop | PlanFailure, R>,
  ok: (value: A) => string,
  discard: Effect.Effect<void, never, R2>,
) =>
  body.pipe(
    Effect.catch((error: GateStop | PlanFailure) => {
      const action =
        error._tag === "GateStop" && error.action !== undefined ? error.action : fallback;
      const refusal = refuse(
        `land-check: gate ${number} ${GATE_NAMES[number - 1]} failed: ${escapeControls(reasonOf(error))}; ${action}`,
      );
      return action === ASK ? Effect.fail(refusal) : Effect.andThen(discard, Effect.fail(refusal));
    }),
    Effect.tap((value) => printLine(`gate ${number} ${GATE_NAMES[number - 1]}: ok ${ok(value)}`)),
  );

const PROBLEM_TEXT: Readonly<Record<FlagProblem["kind"], string>> = {
  unknown: "is no flag of this command",
  twice: "is given twice",
  "no value": NO_VALUE,
};

function landingFlags(args: ReadonlyArray<string>, rules: FlagRules): Flags | string {
  const read = readFlags(args, rules);
  if (isFlagProblem(read)) return `${read.flag} ${PROBLEM_TEXT[read.kind]}`;
  const { missing } = read;
  if (missing.length) return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing`;
  if (read.firstMalformed !== undefined) return `${read.firstMalformed} is malformed`;
  return read;
}

interface LandCheckArguments {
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

const binding = (value: string): { readonly id: string; readonly hash: string } => {
  const [id, hash] = value.split(":");
  return { id, hash };
};

function landCheckFlags(
  args: ReadonlyArray<string>,
): { readonly number: number; readonly flags: Flags } | string {
  const [operand, ...rest] = args;
  if (operand === undefined || operand.startsWith("--")) return "the plan issue is missing";
  let number: number;
  try {
    number = parseIssueNumber(operand);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const flags = landingFlags(rest, LAND_CHECK_FLAGS);
  return typeof flags === "string" ? flags : { number, flags };
}

function landCheckArguments(
  number: number,
  flags: ReadonlyMap<string, string>,
): LandCheckArguments {
  const value = (flag: string): string => flags.get(flag) ?? "";
  const parent = flags.get("--parent-grant");
  return {
    number,
    pr: value("--pr"),
    run: value("--run"),
    attempt: value("--attempt"),
    head: value("--head"),
    base: value("--base"),
    workflow: value("--workflow"),
    checklist: value("--checklist"),
    grant: binding(value("--grant")),
    parentGrant: parent === undefined ? undefined : binding(parent),
    exportFile: value("--export"),
    blob: value("--export-blob"),
    round: flags.get("--round"),
    results: flags.get("--results"),
  };
}

const ghRead = Effect.fn("plan.landing.ghRead")(function* (
  argv: ReadonlyArray<string>,
  what: string,
) {
  const result = yield* ghResult(argv);
  if (result.status !== 0)
    return yield* stop(`cannot read ${what}: ${result.stderr.trim() || `exit ${result.status}`}`);
  return result.stdout;
});

const ghReadAsync = Effect.fn("plan.landing.ghReadAsync")(function* (
  argv: ReadonlyArray<string>,
  what: string,
) {
  const result = yield* ghResultAsync(argv);
  if (result.status !== 0)
    return yield* stop(`cannot read ${what}: ${result.stderr.trim() || `exit ${result.status}`}`);
  return result.stdout;
});

const jsonRead = Effect.fn("plan.landing.jsonRead")(function* (
  argv: ReadonlyArray<string>,
  what: string,
) {
  return yield* parseJson(yield* ghRead(argv, what), "gh").pipe(
    Effect.mapError(() => stop(`cannot read ${what}: gh returned invalid JSON`)),
  );
});

const jsonReadAsync = Effect.fn("plan.landing.jsonReadAsync")(function* (
  argv: ReadonlyArray<string>,
  what: string,
) {
  return yield* parseJson(yield* ghReadAsync(argv, what), "gh").pipe(
    Effect.mapError(() => stop(`cannot read ${what}: gh returned invalid JSON`)),
  );
});

interface Target {
  readonly host: string;
  readonly nameWithOwner: string;
  readonly owner: string;
  readonly name: string;
}

const restRead = (target: Target, route: string) =>
  jsonRead(["api", "--hostname", target.host, `repos/${target.nameWithOwner}/${route}`], route);

const restReadAsync = (target: Target, route: string) =>
  jsonReadAsync(
    ["api", "--hostname", target.host, `repos/${target.nameWithOwner}/${route}`],
    route,
  );

const restPages = (target: Target, route: string) =>
  jsonRead(
    [
      "api",
      "--hostname",
      target.host,
      `repos/${target.nameWithOwner}/${route}`,
      "--paginate",
      "--slurp",
    ],
    route,
  );

const restPagesAsync = (target: Target, route: string) =>
  jsonReadAsync(
    [
      "api",
      "--hostname",
      target.host,
      `repos/${target.nameWithOwner}/${route}`,
      "--paginate",
      "--slurp",
    ],
    route,
  );

type CheckEffect<A> = Effect.Effect<A, GateStop | PlanFailure, PlanProcess | PlanRepository>;

const unwrapResult = <A>(outcome: Result.Result<A, GateStop | PlanFailure>): CheckEffect<A> =>
  outcome._tag === "Success" ? Effect.succeed(outcome.success) : Effect.fail(outcome.failure);

const prefetch3 = <A, B, C>(
  a: CheckEffect<A>,
  b: CheckEffect<B>,
  c: CheckEffect<C>,
): CheckEffect<readonly [() => CheckEffect<A>, () => CheckEffect<B>, () => CheckEffect<C>]> =>
  Effect.gen(function* () {
    const concurrency = yield* ReadConcurrency;
    if (concurrency <= 1) return [() => a, () => b, () => c] as const;
    const [ra, rb, rc] = yield* Effect.all([Effect.result(a), Effect.result(b), Effect.result(c)], {
      concurrency,
    });
    return [() => unwrapResult(ra), () => unwrapResult(rb), () => unwrapResult(rc)] as const;
  });

const prefetch4 = <A, B, C, D>(
  a: CheckEffect<A>,
  b: CheckEffect<B>,
  c: CheckEffect<C>,
  d: CheckEffect<D>,
): CheckEffect<
  readonly [() => CheckEffect<A>, () => CheckEffect<B>, () => CheckEffect<C>, () => CheckEffect<D>]
> =>
  Effect.gen(function* () {
    const concurrency = yield* ReadConcurrency;
    if (concurrency <= 1) return [() => a, () => b, () => c, () => d] as const;
    const [ra, rb, rc, rd] = yield* Effect.all(
      [Effect.result(a), Effect.result(b), Effect.result(c), Effect.result(d)],
      { concurrency },
    );
    return [
      () => unwrapResult(ra),
      () => unwrapResult(rb),
      () => unwrapResult(rc),
      () => unwrapResult(rd),
    ] as const;
  });

const gitCall = Effect.fn("plan.landing.gitCall")(function* (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", args, { env });
  if (result.error !== undefined)
    return yield* stop(`git ${args.join(" ")} failed: ${result.error.message}`);
  return result;
});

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

const branchGate = Effect.fn("plan.landing.branchGate")(function* (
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

interface RequiredCheck {
  readonly context: string;
  readonly app: unknown;
  readonly ruleset: unknown;
  readonly strict: unknown;
}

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

function timeOf(value: unknown): number | undefined {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : undefined;
}

const idOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

const displayed = (value: unknown, expected: unknown): string =>
  typeof value === typeof expected && (typeof value === "string" || typeof value === "number")
    ? String(value)
    : (JSON.stringify(value) ?? String(value));

type Echo = readonly [path: string, expected: string | number];

function echoing<A>(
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

const echoingEach = (entries: ReadonlyArray<unknown>, label: string, echoes: ReadonlyArray<Echo>) =>
  Effect.forEach(entries, (entry) => echoing(entry, label, echoes), { discard: true });

const keyedRead = (target: Target, route: string, echoes: ReadonlyArray<Echo>) =>
  Effect.flatMap(restRead(target, route), (response) => echoing(response, route, echoes));

const keyedReadAsync = (target: Target, route: string, echoes: ReadonlyArray<Echo>) =>
  Effect.flatMap(restReadAsync(target, route), (response) => echoing(response, route, echoes));

function pullRequestMismatch(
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

const fromRequiredApp = (entry: unknown, required: RequiredCheck): boolean =>
  idOf(at(entry, "app", "id")) !== undefined &&
  at(entry, "app", "id") === required.app &&
  at(entry, "app", "slug") === "github-actions";

function completionFact(
  status: unknown,
): readonly [fact: string, action: Action | undefined] | undefined {
  if (status === "completed") return undefined;
  return [
    `reads ${displayed(status, "completed")}, not completed`,
    typeof status === "string" && PENDING_RUN.includes(status) ? BACK : undefined,
  ];
}

interface EarlierRunCheck {
  readonly checkRun: unknown;
  readonly id: number;
  readonly run: string;
  readonly job: string;
}

const earlierRunsGate = Effect.fn("plan.landing.earlierRunsGate")(function* (
  checks: ReadonlyArray<EarlierRunCheck>,
  gate: {
    readonly options: LandCheckArguments;
    readonly target: Target;
    readonly required: RequiredCheck;
    readonly workflowId: number;
    readonly repository: number;
    readonly readyTime: number;
  },
) {
  const { options, target, required, workflowId, repository, readyTime } = gate;
  const pr = Number(options.pr);
  const runs = new Map<string, { readonly suite: number; readonly latest: number }>();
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
    const runReads = (runId: string) => {
      const hit = prefetchedRuns.get(runId);
      return hit === undefined
        ? keyedReadAsync(target, `actions/runs/${runId}`, [["id", Number(runId)]])
        : unwrapResult(hit);
    };
    const jobReads = (index: number, checkId: string, id: number) => {
      const hit = prefetchedJobs[index];
      return hit === undefined
        ? keyedReadAsync(target, `actions/jobs/${checkId}`, [["id", id]])
        : unwrapResult(hit);
    };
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
        const run = yield* runReads(runId);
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
        const latestAttempt = yield* keyedReadAsync(
          target,
          `actions/runs/${runId}/attempts/${latest}`,
          [
            ["id", Number(runId)],
            ["run_attempt", latest],
          ],
        );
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
      const job = yield* jobReads(index, checkId, id);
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
  }
  for (const { checkRun, id, run: runId, job: jobId } of checks) {
    const checkId = String(id);
    const notEarlier = (fact: string, action?: Action) =>
      stop(
        `check run ${checkId} is no ${required.context} job of an earlier run of pull request ${options.pr}: run ${runId} ${fact}`,
        action,
      );
    if (jobId !== checkId) return yield* notEarlier(`is linked with job ${jobId}`);

    let verified = runs.get(runId);
    if (verified === undefined) {
      const run = yield* keyedRead(target, `actions/runs/${runId}`, [["id", Number(runId)]]);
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
      const latestAttempt = yield* keyedRead(target, `actions/runs/${runId}/attempts/${latest}`, [
        ["id", Number(runId)],
        ["run_attempt", latest],
      ]);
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
    const job = yield* keyedRead(target, `actions/jobs/${checkId}`, [["id", id]]);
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

const checksGate = Effect.fn("plan.landing.checksGate")(function* (
  options: LandCheckArguments,
  target: Target,
  defaultBranch: string,
  url: string,
) {
  const pr = Number(options.pr);
  const pullLabel = `pull request ${options.pr}`;
  const [readRequired, readBranchInfo, readPull] = yield* prefetch3(
    requiredCheck(target, defaultBranch, true),
    keyedReadAsync(target, `branches/${defaultBranch}`, [["name", defaultBranch]]),
    Effect.flatMap(
      jsonReadAsync(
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
  const [readMergeSuites, readMergeStatus, readHeadSuites, readStatusPages] = yield* prefetch4(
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
  const [readCheckRuns, readRun, readWorkflow, readJobs] = yield* prefetch4(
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
  const [readTestMergeCommit, readWorkflowFile, readReady] = yield* prefetch3(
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

const checklistGate = Effect.fn("plan.landing.checklistGate")(function* (
  options: LandCheckArguments,
  checklistBytes: string,
  url: string,
  gateOneBody: string,
) {
  const read = yield* attempt(() =>
    readBoundedFile("the --checklist file", checklistBytes, CHECKLIST_LIMIT),
  );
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
      yield* jsonRead(["pr", "view", url, "--json", "body"], `pull request ${options.pr}`),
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

const bodyLines = (body: string): Array<string> => body.split(/\r?\n/);

export function boundReceipt(
  receipts: ReadonlyArray<ReceiptCandidate>,
  id: string,
): ReceiptCandidate | undefined {
  return verifiedReceipts(
    receipts,
    id,
    (receipt) => `the receipt ${receipt.comment.fullDatabaseId} of the pending response ${id}`,
    (count) => `the pending response ${id} has receipts for ${count} follow-up issues`,
  ).first;
}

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

const dispositionsGate = Effect.fn("plan.landing.dispositionsGate")(function* (
  options: LandCheckArguments,
  bytes: { readonly exportFile: string; readonly results: string | undefined },
  target: Target,
) {
  const exported = yield* attempt(() =>
    reviewedExport(options.exportFile, bytes.exportFile, options.blob),
  );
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
  const digest = createHash("sha256").update(issue.body, "utf8").digest("hex");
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

const targetGate = Effect.fn("plan.landing.targetGate")(function* (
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

const grantGate = Effect.fn("plan.landing.grantGate")(function* (
  options: LandCheckArguments,
  digest: string,
) {
  const { issue } = yield* readSnapshot(options.number, { comments: true, parent: true });
  if (createHash("sha256").update(issue.body, "utf8").digest("hex") !== digest)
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

const refusedArguments = (reason: string) =>
  refuse(`land-check: refused: ${escapeControls(reason)}; ${ASK}`);

export const landCheck = Effect.fn("plan.landCheck")(function* (args: ReadonlyArray<string>) {
  yield* (yield* PlanProcess).setDeadline(LANDING_READ_DEADLINE_MS);
  const read = landCheckFlags(args);
  if (typeof read === "string") return yield* refusedArguments(read);
  const options = landCheckArguments(read.number, read.flags.values);

  const recovered = yield* argumentBytes(args);
  if (!recovered.ok) return yield* refusedArguments(recovered.cause);
  const byteOptions = landCheckArguments(
    read.number,
    valuesAt(read.flags, recovered.value.slice(1)).values,
  );

  const files = yield* PlanFiles;
  const directory = yield* Effect.gen(function* () {
    const folder = yield* landingDirectory();
    yield* files.ensurePrivateDirectory(Buffer.from(folder, "latin1"));
    return folder;
  }).pipe(Effect.mapError((error) => refusedArguments(error.message)));

  const writeRecord = (target: Target, defaultBranch: string, landingPath: LandingPath) =>
    writeLandingFile(
      directory,
      options.pr,
      "record",
      recordLines({
        ...target,
        defaultBranch,
        pr: options.pr,
        head: options.head,
        base: options.base,
        path: landingPath,
      }),
    );
  const discard = removeLandingFiles(directory, options.pr).pipe(
    Effect.catch((error) =>
      printErrorLine(`land-check: cannot remove the record: ${escapeControls(error.message)}`),
    ),
  );
  const clear = removeLandingFiles(directory, options.pr).pipe(
    Effect.mapError((error) => stop(`cannot remove the landing files: ${error.message}`, ASK)),
  );
  const branch = yield* runGate(
    1,
    BLOCK,

    branchGate(options, clear).pipe(
      Effect.tap((value) =>
        writeRecord(value.target, value.defaultBranch, "question").pipe(
          Effect.mapError((error) => stop(`cannot write the record: ${error.message}`, ASK)),
        ),
      ),
    ),
    (value) =>
      `${value.branch} pull request ${options.pr} head ${options.head} base ${options.base}`,

    Effect.void,
  );
  const { target, defaultBranch, url } = branch;
  const checks = yield* runGate(
    2,
    ASK,
    checksGate(options, target, defaultBranch, url),
    (value) =>
      `run ${options.run} attempt ${options.attempt} ${value.required.context} test merge ${value.testMerge} mergeStateStatus CLEAN`,
    discard,
  );
  const { required } = checks;
  yield* runGate(
    3,
    ASK,
    checklistGate(options, byteOptions.checklist, url, branch.body),
    (count) => `${count} items ticked`,
    discard,
  );
  yield* runGate(
    4,
    ASK,
    Effect.gen(function* () {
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
    }),
    () => `${required.context} strict in ruleset ${String(required.ruleset)}`,
    discard,
  );
  yield* runGate(
    5,
    ASK,
    Effect.gen(function* () {
      const ruleset = yield* restRead(target, `rulesets/${String(required.ruleset)}`);
      const enforcement = displayed(at(ruleset, "enforcement"), "active");
      const bypass = displayed(at(ruleset, "current_user_can_bypass"), "never");
      if (enforcement !== "active" || bypass !== "never")
        return yield* stop(
          `ruleset ${String(required.ruleset)} reads enforcement ${enforcement}, bypass ${bypass}`,
        );
      return undefined;
    }),
    () => `${String(required.ruleset)} active, bypass never`,
    discard,
  );
  const dispositionsResult = yield* runGate(
    6,
    NEITHER,
    dispositionsGate(
      options,
      { exportFile: byteOptions.exportFile, results: byteOptions.results },
      target,
    ),
    (value) => value.line,
    discard,
  );
  yield* runGate(
    7,
    ASK,
    targetGate(options, defaultBranch),
    () => `head ${options.head} base ${options.base} on ${defaultBranch}`,
    discard,
  );
  yield* runGate(8, ENDED, grantGate(options, dispositionsResult.digest), (line) => line, discard);

  yield* writeRecord(target, defaultBranch, "unattended").pipe(
    Effect.mapError((error) =>
      refuse(`land-check: cannot write the record: ${escapeControls(error.message)}; ${ASK}`),
    ),
  );
  yield* printLine(
    `land-check: all gates hold; send the REST merge with sha=${options.head}, then run land-confirm --pr ${options.pr} --merge <merge-sha> --base ${options.base} --head ${options.head}`,
  );
  return undefined;
});

const missingRecord = (landing: Landing) =>
  refuse(
    `land-confirm: no land-check record for pull request #${landing.pr} with head ${landing.head} and base ${landing.base}; ${DEVIATION}`,
  );

const readRecord = Effect.fn("plan.landing.readRecord")(function* (
  directory: string,
  landing: Landing,
) {
  const content = yield* readLandingFile(directory, landing.pr, "record").pipe(
    Effect.mapError(() => missingRecord(landing)),
  );
  const record = content === undefined ? undefined : parseRecord(content);
  if (
    record === undefined ||
    record.pr !== landing.pr ||
    record.head !== landing.head ||
    record.base !== landing.base
  )
    return yield* missingRecord(landing);
  return record;
});

const CONFIRM_NAMES = ["merged", "merged-event", "on-default", "parents"] as const;

const runCheck = <A, R>(number: number, body: Effect.Effect<A, GateStop | PlanFailure, R>) =>
  body.pipe(
    Effect.mapError((error: GateStop | PlanFailure) =>
      refuse(
        `land-confirm: check ${number} ${CONFIRM_NAMES[number - 1]} failed: ${escapeControls(reasonOf(error))}; ${DEVIATION}`,
      ),
    ),
    Effect.tap(() => printLine(`check ${number} ${CONFIRM_NAMES[number - 1]}: ok`)),
  );

const markDeviation = (directory: string, landing: Landing, refusal: string) =>
  Effect.gen(function* () {
    yield* (yield* PlanFiles).ensurePrivateDirectory(Buffer.from(directory, "latin1"));
    yield* writeLandingFile(directory, landing.pr, "deviation", [
      ...landingLines(landing),
      refusal,
    ]);
  }).pipe(
    Effect.catch((error) =>
      printErrorLine(
        `land-confirm: cannot write the deviation mark: ${escapeControls(error.message)}`,
      ),
    ),
  );

export const landConfirm = Effect.fn("plan.landConfirm")(function* (args: ReadonlyArray<string>) {
  yield* (yield* PlanProcess).setDeadline(LANDING_READ_DEADLINE_MS);
  const flags = landingFlags(args, LAND_CONFIRM_FLAGS);
  if (typeof flags === "string")
    return yield* refuse(`land-confirm: refused: ${escapeControls(flags)}; ${LAND_CONFIRM_USAGE}`);
  const { values } = flags;
  const landing: Landing = {
    pr: values.get("--pr") ?? "",
    merge: values.get("--merge") ?? "",
    base: values.get("--base") ?? "",
    head: values.get("--head") ?? "",
  };

  yield* requireGit(31, "land-confirm", "land-confirm: refused: ").pipe(
    Effect.mapError((error) => refuse(`${error.message}; ${DEVIATION}`)),
  );

  const directory = yield* landingDirectory().pipe(
    Effect.mapError((error) =>
      refuse(
        `land-confirm: refused: cannot find the landing folder: ${escapeControls(error.message)}; ${DEVIATION}`,
      ),
    ),
  );

  const record = yield* confirmLanding(directory, landing).pipe(
    Effect.tapError((refusal) => markDeviation(directory, landing, refusal.message)),
  );

  yield* Effect.gen(function* () {
    yield* removeLandingFile(directory, landing.pr, "deviation");
    yield* writeLandingFile(directory, landing.pr, "confirmed", landingLines(landing));
  }).pipe(
    Effect.mapError((error) =>
      refuse(
        `land-confirm: the landing holds, but the confirmation cannot be written: ${escapeControls(error.message)}; run land-confirm again before archive`,
      ),
    ),
  );
  yield* printLine(`land-confirm: the landing holds (${record.path} path)`);
  return undefined;
});

const confirmLanding = Effect.fn("plan.landing.confirmLanding")(function* (
  directory: string,
  landing: Landing,
) {
  const { pr, merge, base, head } = landing;
  const record = yield* readRecord(directory, landing);
  const target: Target = record;
  const pull = yield* runCheck(
    1,
    Effect.gen(function* () {
      const data = yield* jsonRead(
        [
          "api",
          "graphql",
          "--hostname",
          record.host,
          "-f",
          `owner=${record.owner}`,
          "-f",
          `repo=${record.name}`,
          "-F",
          `number=${pr}`,
          "-f",
          `query=${MERGED_EVENT_QUERY}`,
        ],
        `pull request ${pr}`,
      );
      const prNode = at(data, "data", "repository", "pullRequest");
      const state = String(at(prNode, "state"));
      if (state !== "MERGED") return yield* stop(`pull request ${pr} is ${state}, not MERGED`);
      const oid = String(at(prNode, "mergeCommit", "oid"));
      if (oid !== merge)
        return yield* stop(`pull request ${pr} has merge commit ${oid}, not ${merge}`);
      return prNode;
    }),
  );
  yield* runCheck(
    2,
    Effect.gen(function* () {
      const event = list(at(pull, "timelineItems", "nodes"))[0];
      if (event === undefined) return yield* stop(`pull request ${pr} has no MergedEvent`);
      const ref = String(at(event, "mergeRefName"));
      if (ref !== record.defaultBranch)
        return yield* stop(`the MergedEvent names ${ref}, not ${record.defaultBranch}`);
      const oid = String(at(event, "commit", "oid"));
      if (oid !== merge) return yield* stop(`the MergedEvent names commit ${oid}, not ${merge}`);
      return undefined;
    }),
  );
  yield* runCheck(
    3,
    Effect.gen(function* () {
      const comparison = `${merge}...${record.defaultBranch}`;
      const status = String(at(yield* restRead(target, `compare/${comparison}`), "status"));
      if (status !== "identical" && status !== "ahead")
        return yield* stop(`compare ${comparison} reads ${status}`);
      return undefined;
    }),
  );
  yield* runCheck(
    4,
    Effect.gen(function* () {
      const parents = list(at(yield* restRead(target, `commits/${merge}`), "parents")).map(
        (parent) => String(at(parent, "sha")),
      );
      if (parents.join(" ") !== `${base} ${head}`)
        return yield* stop(`${merge} has parents ${parents.join(" ")}, not ${base} ${head}`);
      return undefined;
    }),
  );
  return record;
});
