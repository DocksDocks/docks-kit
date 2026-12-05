/**
 * `docks-kit plan land-check` and `docks-kit plan land-confirm` (contract, Ultra-yolo runs, Merge without the question).
 * `land-check` checks the eight gates of the merge without the question in contract order, in one call, and prints the
 * action of Gates that differ for the first gate that fails; after the last gate it records the host, the repository,
 * the default branch, the pull request, the head, and the base. `land-confirm` checks a landing after a 200 merge
 * against that record. Neither command merges or writes to GitHub.
 */
import { createHash } from "node:crypto";
import path from "node:path";

import { Effect, Schema } from "effect";
import { parse as parseYaml } from "yaml";

import { argumentBytes } from "./bytes";
import {
  checkPlanReceipt,
  filingEvidence,
  goalClosures,
  isBoundReceipt,
  readBoundedFile,
  replayDispositions,
  reviewedExport,
  strictPlan,
  type GateArguments,
} from "./dispositions";
import { DISPOSITIONS_REFUSED, escapeControls } from "./gateGit";
import { currentRepository, ghResult, graphql, readSnapshot } from "./github";
import { changedWhileShown, readPlanGrant, SHOWN_READ, shownChangesOf } from "./grant";
import { printLine, refuse } from "./output";
import { contractVersion, parseIssueNumber } from "./records";
import { reviewDirectory } from "./repository";
import {
  decisionFields,
  exampleMarkup,
  holdsRoundHeading,
  parseReviewComment,
  ratedPlanFinding,
  receiptCandidates,
  responseSections,
  reviewRound,
  strayEvidenceWord,
  type ReviewKind,
} from "./reviews";
import { LANDING_READ_DEADLINE_MS, PlanFiles, PlanProcess, PlanRepository } from "./services";
import { attempt, field, type IssueComment, type PlanFailure } from "./types";

const BLOCK = "block the plan";
const BACK = "back to landing";
const ASK = "ask the merge question";
const ENDED = "stop: ended grant";
const NEITHER = "merge on neither path";
// The action of a history that the closed rule of the filing check cannot read.
const MANUAL = "merge on neither path; run the filing check of Follow-up issues by hand";
type Action =
  | typeof BLOCK
  | typeof BACK
  | typeof ASK
  | typeof ENDED
  | typeof NEITHER
  | typeof MANUAL;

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

// The argument forms of T2 and T3: a count, a grant binding, an object ID of a SHA-1 or a SHA-256 repository, and the
// path of a workflow file.
const COUNT = /^[1-9][0-9]{0,19}$/;
const BINDING = /^[1-9][0-9]{0,19}:[0-9a-f]{64}$/;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const LAND_CHECK_FLAGS: Readonly<Record<string, RegExp | undefined>> = {
  "--pr": COUNT,
  "--run": COUNT,
  "--attempt": COUNT,
  "--head": OID,
  "--base": OID,
  "--workflow": WORKFLOW_PATH,
  "--checklist": undefined,
  "--grant": BINDING,
  "--export": undefined,
  "--export-blob": OID,
  "--parent-grant": BINDING,
  "--round": COUNT,
  "--results": undefined,
};
const LAND_CHECK_OPTIONAL: ReadonlySet<string> = new Set([
  "--parent-grant",
  "--round",
  "--results",
]);
const LAND_CONFIRM_FLAGS: Readonly<Record<string, RegExp | undefined>> = {
  "--pr": COUNT,
  "--merge": OID,
  "--base": OID,
  "--head": OID,
};

// The default branch names that the record and the REST paths take.
const BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;
// The step of the full workflow that logs the candidate, and its `run` line in `parity.yml`.
const RECORD_STEP = "Record the candidate";
const RECORD_PRINTF = `printf 'Head %s\\nBase %s\\nTest merge %s\\n' "$HEAD_SHA" "$BASE_SHA" "$GITHUB_SHA"`;
const RECORD_ENV: Readonly<Record<string, string>> = {
  HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
  BASE_SHA: "${{ github.event.pull_request.base.sha }}",
};
// A job log line starts with an ISO time and a space.
const LOG_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

// The pinned GraphQL reads: the E4 fields of the plan issue, the latest ready event, and the linked-issue read of the
// Disposition gate.
const ISSUE_LINKS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){linkedBranches(first:100){totalCount nodes{ref{name repository{nameWithOwner}}}} closedByPullRequestsReferences(first:100,includeClosedPrs:true){totalCount nodes{number state repository{nameWithOwner}}}}}}";
const READY_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){timelineItems(itemTypes:[READY_FOR_REVIEW_EVENT],last:1){nodes{... on ReadyForReviewEvent{createdAt actor{login}}}}}}}";
const LINKED_ISSUES_QUERY =
  "query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){isMergeQueueEnabled closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}";
// The one paginated read of the filing check (contract, Follow-up issues).
const FILING_QUERY =
  "query($owner: String!, $repo: String!, $n: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { issue(number: $n) { url assignedActors(first: 100) { totalCount nodes { ... on Actor { login } } } timelineItems(itemTypes: [ISSUE_COMMENT, COMMENT_DELETED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT], first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { __typename ... on IssueComment { fullDatabaseId author { login } createdAt lastEditedAt body } ... on CommentDeletedEvent { createdAt } ... on AssignedEvent { createdAt } ... on UnassignedEvent { createdAt } } } } } }";
// The MergedEvent read of the landing checks.
const MERGED_EVENT_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { timelineItems(itemTypes: MERGED_EVENT, first: 1) { nodes { ... on MergedEvent { mergeRefName commit { oid } } } } } } }";

// A finding line of a review round: a rated line, after list or quote markers.
const FINDING_LINE = /^[ \t>]*(?:[-*+]\s+)?\[(?:critical|high|medium|low)\]/im;
const PENDING_LINE = "Follow-up issue: pending";
// The first line of a standalone manager response.
const RESPONSE_LINE = /^#### Manager response to round ([1-9][0-9]*)$/;
// The most bytes of the `--checklist` file that gate 3 reads.
const CHECKLIST_LIMIT = 65_536;

/** A gate check that failed: its reason and, when it differs from the gate's own, its action. */
class GateStop extends Schema.TaggedError<GateStop, { readonly brand: unique symbol }>()(
  "GateStop",
  {
    reason: Schema.String,
    action: Schema.optionalKey(Schema.String),
  },
) {}

const stop = (reason: string, action?: Action): GateStop =>
  action === undefined ? new GateStop({ reason }) : new GateStop({ reason, action });

/** The reason of a gate failure: a check's own reason, or the message of a failed read or refusal. */
const reasonOf = (error: GateStop | PlanFailure): string =>
  error._tag === "GateStop"
    ? error.reason
    : error.message.startsWith(DISPOSITIONS_REFUSED)
      ? error.message.slice(DISPOSITIONS_REFUSED.length)
      : error.message;

/**
 * Run gate `number`: on success print its ok line; on the first failure, refuse with the failure line, its reason, and
 * the check's action, or `fallback`, the gate's action for a failed read or check.
 */
const runGate = <A, R>(
  number: number,
  fallback: Action,
  body: Effect.Effect<A, GateStop | PlanFailure, R>,
  ok: (value: A) => string,
) =>
  body.pipe(
    Effect.mapError((error: GateStop | PlanFailure) =>
      refuse(
        `land-check: gate ${number} ${GATE_NAMES[number - 1]} failed: ${escapeControls(reasonOf(error))}; ${
          error._tag === "GateStop" && error.action !== undefined ? error.action : fallback
        }`,
      ),
    ),
    Effect.tap((value) => printLine(`gate ${number} ${GATE_NAMES[number - 1]}: ok ${ok(value)}`)),
  );

/** The flag values of `args` after the operand, each flag of `known` once, or the reason of a refusal. */
function readFlags(
  args: ReadonlyArray<string>,
  known: Readonly<Record<string, RegExp | undefined>>,
): Map<string, string> | string {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!Object.hasOwn(known, flag)) return `${flag} is no flag of this command`;
    if (values.has(flag)) return `${flag} is given twice`;
    if (value === undefined) return `${flag} has no value`;
    values.set(flag, value);
  }
  const missing = Object.keys(known).filter(
    (flag) => !values.has(flag) && !LAND_CHECK_OPTIONAL.has(flag),
  );
  if (missing.length) return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing`;
  for (const [flag, value] of values) {
    const format = known[flag];
    if (format !== undefined && !format.test(value)) return `${flag} is malformed`;
  }
  return values;
}

/** The arguments of `land-check`. */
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

function landCheckArguments(args: ReadonlyArray<string>): LandCheckArguments | string {
  const [operand, ...rest] = args;
  if (operand === undefined || operand.startsWith("--")) return "the plan issue is missing";
  let number: number;
  try {
    number = parseIssueNumber(operand);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const flags = readFlags(rest, LAND_CHECK_FLAGS);
  if (typeof flags === "string") return flags;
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

// Reads of JSON fields, with the field path for a reason.
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce((current, key) => field(current, key), value);
const sameName = (left: unknown, right: string): boolean =>
  typeof left === "string" && left.toLowerCase() === right.toLowerCase();

/** A gh read that stops its gate with `cannot read <what>: <detail>` when gh exits with a failure. */
const ghRead = Effect.fn("plan.landing.ghRead")(function* (
  argv: ReadonlyArray<string>,
  what: string,
) {
  const result = yield* ghResult(argv);
  if (result.status !== 0)
    return yield* stop(`cannot read ${what}: ${result.stderr.trim() || `exit ${result.status}`}`);
  return result.stdout;
});

const jsonRead = Effect.fn("plan.landing.jsonRead")(function* (
  argv: ReadonlyArray<string>,
  what: string,
) {
  const output = yield* ghRead(argv, what);
  return yield* Effect.try({
    try: (): unknown => JSON.parse(output),
    catch: () => stop(`cannot read ${what}: gh returned invalid JSON`),
  });
});

/** The repository that origin's push URLs name, and the paths of its reads. */
interface Target {
  readonly host: string;
  readonly nameWithOwner: string;
  readonly owner: string;
  readonly name: string;
}

const restRead = (target: Target, route: string) =>
  jsonRead(["api", "--hostname", target.host, `repos/${target.nameWithOwner}/${route}`], route);
// A list read of every page, `--paginate --slurp`: an array of the pages.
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

/** A git call of gate 1 with `env` as its environment; a failure stops the gate. */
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

/** The one host and repository of origin's push URLs. */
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

/** Gate 1, `branch`: origin, the plan, the linked branch, and the pull request. */
const branchGate = Effect.fn("plan.landing.branchGate")(function* (options: LandCheckArguments) {
  const target = yield* pushTarget();
  // `remotes.origin` names a remote group; without `GIT_CONFIG`, git reads the configuration of the repository.
  const { GIT_CONFIG: _ignored, ...env } = process.env;
  const group = yield* gitCall(["config", "--get-all", "remotes.origin"], env);
  if (group.status === 0) return yield* stop("origin is also a remote group");
  if (group.status !== 1 || group.stdout !== "")
    return yield* stop(`git config --get-all remotes.origin exits ${group.status}`);
  const repository = yield* PlanRepository;
  repository.target = { host: target.host, nameWithOwner: target.nameWithOwner };
  const { plan, repository: read } = yield* readPlanGrant(String(options.number), {
    defaultBranch: true,
  });
  const issueUrl = `https://${target.host}/${target.nameWithOwner}/issues/${options.number}`;
  if (!sameName(plan.issue.url, issueUrl))
    return yield* stop(`plan #${options.number} reads as ${plan.issue.url}, not ${issueUrl}`);
  const defaultBranch = read.defaultBranch ?? "";
  if (!BRANCH_NAME.test(defaultBranch))
    return yield* stop(`the default branch ${defaultBranch} is outside [A-Za-z0-9._/-]`, ASK);
  // The full symbolic ref: `--short` can print `heads/<b>` when a tag has the branch's name.
  const head = yield* gitCall(["symbolic-ref", "--quiet", "HEAD"]);
  const ref = head.stdout.replace(/\n$/, "");
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
  if (head.status !== 0 || branch === "") return yield* stop("the checkout is on no branch");
  if (branch === defaultBranch)
    return yield* stop(`the checkout is on the default branch ${defaultBranch}`);
  const links = at(
    yield* graphql(ISSUE_LINKS_QUERY, { number: options.number }),
    "repository",
    "issue",
  );
  const connection = (name: string, kind: string) => {
    const nodes = list(at(links, name, "nodes"));
    const total = at(links, name, "totalCount");
    return total === nodes.length
      ? Effect.succeed(nodes)
      : Effect.fail(
          stop(`#${options.number} reads totalCount ${String(total)} for ${nodes.length} ${kind}`),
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
    .map((node) => String(at(node, "number")));
  if (closers.length !== 1 || closers[0] !== options.pr)
    return yield* stop(
      `#${options.number} has open closing pull requests ${closers.join(", ") || "none"}, not ${options.pr}`,
    );
  if (branches.length > 1)
    return yield* stop(`#${options.number} links ${branches.length} branches`, ASK);
  if (branches.length === 1 && branches[0] !== branch)
    return yield* stop(`#${options.number} links branch ${branches[0]}, not ${branch}`);
  const url = `https://${target.host}/${target.nameWithOwner}/pull/${options.pr}`;
  const pull = yield* jsonRead(
    [
      "pr",
      "view",
      url,
      "--json",
      "state,headRepositoryOwner,headRepository,headRefName,headRefOid,baseRefName,baseRefOid,body",
    ],
    `pull request ${options.pr}`,
  );
  const state = text(at(pull, "state"));
  if (state !== "OPEN") return yield* stop(`pull request ${options.pr} is ${state}, not OPEN`);
  const from = `${String(at(pull, "headRepositoryOwner", "login"))}/${String(at(pull, "headRepository", "name"))}`;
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

/** The required status check of the rules of the default branch (gate 2 a, gate 4). */
interface RequiredCheck {
  readonly context: string;
  readonly app: unknown;
  readonly ruleset: unknown;
  readonly strict: unknown;
}

const requiredCheck = Effect.fn("plan.landing.requiredCheck")(function* (
  target: Target,
  defaultBranch: string,
) {
  const rules = list(yield* restPages(target, `rules/branches/${defaultBranch}`)).flatMap(list);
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

/** The one line of a job log that starts with `prefix`, with its SHA. */
function logLine(lines: ReadonlyArray<string>, prefix: string, job: string): string | GateStop {
  const found = lines.filter((line) => line.startsWith(`${prefix} `));
  const sha = found.length === 1 ? found[0].slice(prefix.length + 1) : "";
  return OID.test(sha) ? sha : stop(`job ${job} logs no single ${prefix} line with a SHA`);
}

/** The steps named `Record the candidate` of a parsed workflow, with the name of each job that holds one. */
function recordSteps(workflow: unknown): Array<{ readonly job: string; readonly step: unknown }> {
  const jobs = field(workflow, "jobs");
  if (typeof jobs !== "object" || jobs === null) return [];
  return Object.entries(jobs).flatMap(([key, job]) =>
    list(field(job, "steps"))
      .filter((step) => field(step, "name") === RECORD_STEP)
      .map((step) => ({ job: text(field(job, "name")) ?? key, step })),
  );
}

/** Whether the YAML mapping `value` has exactly the keys of `expected`, each with its value, in any order. */
const sameMapping = (value: unknown, expected: Readonly<Record<string, string>>): boolean =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === Object.keys(expected).length &&
  Object.entries(expected).every(([key, entry]) => field(value, key) === entry);

const sameJson = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

// A job link of a check run: host, owner, repository, run, and job.
const JOB_URL = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/actions\/runs\/([0-9]+)\/job\/([0-9]+)$/;

/** Whether `value` links job `job` of run `run` of `target`; the host and repository compare without case. */
function linksJob(value: unknown, target: Target, run: string, job: string): boolean {
  const match = typeof value === "string" ? JOB_URL.exec(value) : null;
  return (
    match !== null &&
    sameName(`${match[1]}/${match[2]}/${match[3]}`, `${target.host}/${target.nameWithOwner}`) &&
    match[4] === run &&
    match[5] === job
  );
}

/** The time of a GitHub date field, or `undefined` when it does not parse. */
function timeOf(value: unknown): number | undefined {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : undefined;
}

/** Gate 2, `checks`: the one approved shape of check evidence (gate 2 a to j). */
const checksGate = Effect.fn("plan.landing.checksGate")(function* (
  options: LandCheckArguments,
  target: Target,
  defaultBranch: string,
  url: string,
) {
  // a. The shape of the rules.
  const required = yield* requiredCheck(target, defaultBranch);
  const classic = at(
    yield* restRead(target, `branches/${defaultBranch}`),
    "protection",
    "required_status_checks",
  );
  if (
    classic !== undefined &&
    at(classic, "enforcement_level") !== "off" &&
    (list(at(classic, "contexts")).length > 0 || list(at(classic, "checks")).length > 0)
  )
    return yield* stop(`classic protection of ${defaultBranch} requires checks`);
  // b. The pull request and its test merge commit.
  const pull = yield* jsonRead(
    [
      "pr",
      "view",
      url,
      "--json",
      "headRefOid,baseRefOid,isDraft,potentialMergeCommit,mergeStateStatus",
    ],
    `pull request ${options.pr}`,
  );
  if (at(pull, "headRefOid") !== options.head)
    return yield* stop(
      `pull request ${options.pr} has head ${String(at(pull, "headRefOid"))}, not ${options.head}`,
      BACK,
    );
  if (at(pull, "baseRefOid") !== options.base)
    return yield* stop(
      `pull request ${options.pr} has base ${String(at(pull, "baseRefOid"))}, not ${options.base}`,
      BACK,
    );
  if (at(pull, "isDraft") !== false)
    return yield* stop(`pull request ${options.pr} is a draft`, BACK);
  const merge = text(at(pull, "potentialMergeCommit", "oid"));
  if (merge === undefined) {
    // GitHub keeps no test merge commit for a branch that conflicts or is behind: that state names the action.
    const state = String(at(pull, "mergeStateStatus"));
    return yield* state === "BEHIND" || state === "DIRTY"
      ? stop(`mergeStateStatus is ${state}`, BACK)
      : stop(`pull request ${options.pr} has no test merge commit`);
  }
  const mergeSuites = at(
    yield* restRead(target, `commits/${merge}/check-suites?per_page=1`),
    "total_count",
  );
  const mergeStatuses = at(yield* restRead(target, `commits/${merge}/status`), "total_count");
  if (mergeSuites !== 0 || mergeStatuses !== 0)
    return yield* stop(`test merge ${merge} has its own check suites or statuses`);
  // c. The head: a complete check-run list and no commit status of the check.
  const headSuites = at(
    yield* restRead(target, `commits/${options.head}/check-suites?per_page=1`),
    "total_count",
  );
  if (typeof headSuites !== "number" || headSuites >= 1000)
    return yield* stop(`the head has ${String(headSuites)} check suites`);
  // Every page of the combined status: its `total_count` counts the statuses of all pages.
  const statusPages = list(yield* restPages(target, `commits/${options.head}/status?per_page=100`));
  const statuses = statusPages.flatMap((page) => list(at(page, "statuses")));
  if (statusPages.length === 0 || at(statusPages[0], "total_count") !== statuses.length)
    return yield* stop("the commit statuses of the head are incomplete");
  // GitHub compares the contexts of commit statuses without case.
  const status = statuses.find((entry) => sameName(at(entry, "context"), required.context));
  if (status !== undefined)
    return yield* stop(`the head has a commit status ${String(at(status, "context"))}`);
  // d. The one check run of the check on the head.
  const pages = list(
    yield* restPages(
      target,
      `commits/${options.head}/check-runs?check_name=${encodeURIComponent(required.context)}&filter=all`,
    ),
  );
  const runs = pages.flatMap((page) => list(at(page, "check_runs")));
  if (at(pages[0], "total_count") !== runs.length)
    return yield* stop(`the ${required.context} check runs of the head are incomplete`);
  if (runs.length === 0) return yield* stop(`the head has no ${required.context} check run`, BACK);
  if (runs.length > 1)
    return yield* stop(`the head has ${runs.length} ${required.context} check runs`);
  const [checkRun] = runs;
  const checkId = String(at(checkRun, "id"));
  const outcome = `${String(at(checkRun, "status"))} ${String(at(checkRun, "conclusion"))}`;
  if (outcome !== "completed success")
    return yield* stop(`check run ${checkId} reads ${outcome}, not completed success`, BACK);
  if (
    at(checkRun, "app", "id") !== required.app ||
    at(checkRun, "app", "slug") !== "github-actions"
  )
    return yield* stop(`check run ${checkId} comes from another app than the required one`);
  if (!linksJob(at(checkRun, "details_url"), target, options.run, checkId))
    return yield* stop(
      `check run ${checkId} links another job than https://${target.host}/${target.nameWithOwner}/actions/runs/${options.run}/job/${checkId}`,
    );
  // e. The run and its workflow.
  const run = yield* restRead(target, `actions/runs/${options.run}`);
  if (at(run, "head_sha") !== options.head)
    return yield* stop(
      `run ${options.run} has head ${String(at(run, "head_sha"))}, not ${options.head}`,
      BACK,
    );
  if (at(run, "run_attempt") !== 1)
    return yield* stop(`run ${options.run} has attempt ${String(at(run, "run_attempt"))}, not 1`);
  if (options.attempt !== "1") return yield* stop(`--attempt is ${options.attempt}, not 1`);
  if (at(run, "status") !== "completed")
    return yield* stop(`run ${options.run} reads ${String(at(run, "status"))}, not completed`);
  if (at(run, "event") !== "pull_request")
    return yield* stop(
      `run ${options.run} has event ${String(at(run, "event"))}, not pull_request`,
    );
  if (!list(at(run, "pull_requests")).some((entry) => String(at(entry, "number")) === options.pr))
    return yield* stop(`run ${options.run} does not list pull request ${options.pr}`);
  if (at(run, "check_suite_id") !== at(checkRun, "check_suite", "id"))
    return yield* stop(`run ${options.run} is not the check suite of check run ${checkId}`);
  if (at(run, "path") !== options.workflow)
    return yield* stop(
      `run ${options.run} has path ${String(at(run, "path"))}, not ${options.workflow}`,
    );
  const workflow = yield* restRead(
    target,
    `actions/workflows/${path.posix.basename(options.workflow)}`,
  );
  if (at(workflow, "path") !== options.workflow)
    return yield* stop(`workflow ${path.posix.basename(options.workflow)} has another path`);
  if (at(run, "workflow_id") !== at(workflow, "id"))
    return yield* stop(
      `run ${options.run} has workflow_id ${String(at(run, "workflow_id"))}, not ${String(at(workflow, "id"))}`,
    );
  // f. The jobs of attempt 1.
  const jobPages = list(yield* restPages(target, `actions/runs/${options.run}/attempts/1/jobs`));
  const jobs = jobPages.flatMap((page) => list(at(page, "jobs")));
  if (at(jobPages[0], "total_count") !== jobs.length)
    return yield* stop(`the jobs of run ${options.run} are incomplete`);
  if (
    !jobs.some((job) => String(at(job, "id")) === checkId && at(job, "name") === required.context)
  )
    return yield* stop(`check run ${checkId} is no job ${required.context} of run ${options.run}`);
  const failedJob = jobs.find((job) => at(job, "conclusion") !== "success");
  if (failedJob !== undefined)
    return yield* stop(
      `job ${String(at(failedJob, "id"))} ${String(at(failedJob, "name"))} reads ${String(at(failedJob, "conclusion"))}, not success`,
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
      `the ${RECORD_STEP} step reads ${String(at(recordStepsOf[0], "conclusion"))}`,
    );
  // g. The log of that job and the test merge commit.
  const recordJobId = String(at(recordJob, "id"));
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
  const parents = list(at(yield* restRead(target, `commits/${testMerge}`), "parents")).map(
    (parent) => String(at(parent, "sha")),
  );
  if (parents.join(" ") !== `${options.base} ${options.head}`)
    return yield* stop(
      `test merge ${testMerge} has parents ${parents.join(" ")}, not ${options.base} ${options.head}`,
      BACK,
    );
  // h. The workflow file at the test merge commit.
  const file = yield* restRead(target, `contents/${options.workflow}?ref=${testMerge}`);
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
  // i. The latest ready event, by an actor with push access, before the run.
  const ready = list(
    at(
      yield* graphql(READY_QUERY, { number: Number(options.pr) }),
      "repository",
      "pullRequest",
      "timelineItems",
      "nodes",
    ),
  ).at(-1);
  if (ready === undefined) return yield* stop(`pull request ${options.pr} has no ready event`);
  const readyTime = timeOf(at(ready, "createdAt"));
  const runTime = timeOf(at(run, "created_at"));
  if (readyTime === undefined || runTime === undefined)
    return yield* stop(`the time of the ready event or of run ${options.run} does not parse`);
  if (readyTime > runTime)
    return yield* stop(`run ${options.run} was created before the latest ready event`);
  const actor = String(at(ready, "actor", "login"));
  if (at(run, "actor", "login") !== actor || at(run, "triggering_actor", "login") !== actor)
    return yield* stop(`the ready actor ${actor} did not start run ${options.run}`);
  const access = yield* restRead(target, `collaborators/${actor}/permission`);
  if (at(access, "user", "permissions", "push") !== true)
    return yield* stop(`the ready actor ${actor} has no push access`);
  // j. The merge state of b.
  const mergeState = String(at(pull, "mergeStateStatus"));
  if (mergeState === "BEHIND" || mergeState === "DIRTY")
    return yield* stop(`mergeStateStatus is ${mergeState}`, BACK);
  if (mergeState !== "CLEAN") return yield* stop(`mergeStateStatus is ${mergeState}`);
  return { required, testMerge };
});

// The line forms of the pushed body (gate 3).
const TASK_ITEM = /^- \[[x ]\] \S/;
const HEADING = /^(?:##|###) (.*)$/;
const BULLET = /^- (?:[\p{L}\p{N}]|`[^`])/u;
const CLOSING_LINE = /^Closes (?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)?#[0-9]+$/;
const TEXT_LINE = /^[\p{L}\p{N}]/u;
const LIST_NUMBER = /^[0-9]+[.)]/;
const HEADING_MARKUP = /[*_`[\]<>\\&!~]/;

/** Whether `line` is a heading of the grammar: `## ` or `### `, a title that starts with a letter or digit. */
function headingTitle(line: string): string | undefined {
  const title = HEADING.exec(line)?.[1];
  return title !== undefined &&
    TEXT_LINE.test(title) &&
    !HEADING_MARKUP.test(title) &&
    !title.trimEnd().endsWith("#")
    ? title
    : undefined;
}

/** Gate 3, `checklist`: the `--checklist` file and the Checklist of the pushed body. */
const checklistGate = Effect.fn("plan.landing.checklistGate")(function* (
  options: LandCheckArguments,
  checklistBytes: string,
  url: string,
  gateOneBody: string,
) {
  // A bounded read of a regular file: a named pipe or a larger file refuses and does not wait.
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
  // The line grammar, with the footer of closing lines.
  let footer: number | undefined;
  for (const [index, line] of lines.entries()) {
    const closing = CLOSING_LINE.test(line);
    if (closing) footer ??= index;
    const allowed =
      line === "" ||
      closing ||
      (footer === undefined &&
        (headingTitle(line) !== undefined ||
          TASK_ITEM.test(line) ||
          BULLET.test(line) ||
          (TEXT_LINE.test(line) && !LIST_NUMBER.test(line))));
    if (!allowed) return yield* stop(`body line ${index + 1} is outside the grammar`);
  }
  // The one Checklist heading, the last heading of the body.
  let checklist: number | undefined;
  for (const [index, line] of lines.entries()) {
    const title = headingTitle(line);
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

/**
 * The JSON documents of a `--paginate` output, one per page: gh prints each page as one JSON value, one after another.
 */
function jsonDocuments(output: string): Array<unknown> | undefined {
  const documents: Array<unknown> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < output.length; index += 1) {
    const char = output[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth < 0) return undefined;
      if (depth === 0) {
        try {
          documents.push(JSON.parse(output.slice(start, index + 1)));
        } catch {
          return undefined;
        }
      }
    } else if (depth === 0 && !/\s/.test(char)) return undefined;
  }
  return depth === 0 && documents.length > 0 ? documents : undefined;
}

/** A comment record of the filing read. */
interface FilingComment extends IssueComment {
  readonly lastEditedAt: unknown;
}

/** The lines of `body` at LF or CRLF. */
const bodyLines = (body: string): Array<string> => body.split(/\r?\n/);

/** Whether `node` is a timeline entry: an object with a `__typename`. */
const isTimelineNode = (node: unknown): boolean =>
  typeof node === "object" && node !== null && typeof field(node, "__typename") === "string";

/**
 * The filing check of Follow-up issues on its one paginated read: the stops of the contract, in its words, from the
 * plan URL, the assigned actors, and the timeline. Trusted comments are those of the sole assigned actor.
 */
const filingCheck = Effect.fn("plan.landing.filingCheck")(function* (
  target: Target,
  number: number,
) {
  const output = yield* ghRead(
    [
      "api",
      "graphql",
      "--paginate",
      "--hostname",
      target.host,
      "-f",
      `owner=${target.owner}`,
      "-f",
      `repo=${target.name}`,
      "-F",
      `n=${number}`,
      "-f",
      `query=${FILING_QUERY}`,
    ],
    "the filing read",
  );
  const pages = jsonDocuments(output);
  if (pages === undefined) return yield* stop("the filing read returned invalid JSON");
  const expectedUrl = `https://${target.host}/${target.nameWithOwner}/issues/${number}`;
  let owner: string | undefined;
  const nodes: Array<unknown> = [];
  for (const page of pages) {
    if (list(field(page, "errors")).length > 0)
      return yield* stop("the filing read returned errors");
    const issue = at(page, "data", "repository", "issue");
    if (!sameName(at(issue, "url"), expectedUrl))
      return yield* stop(
        `plan #${number} reads as ${String(at(issue, "url"))}, not ${expectedUrl}`,
      );
    const actors = list(at(issue, "assignedActors", "nodes"));
    const login = text(at(actors[0], "login"));
    if (at(issue, "assignedActors", "totalCount") !== 1 || actors.length !== 1 || !login)
      return yield* stop(`plan #${number} has no single assigned actor`);
    if (owner !== undefined && owner !== login)
      return yield* stop("the pages of the filing read name different assigned actors");
    owner = login;
    const timeline = at(issue, "timelineItems", "nodes");
    // A null list or entry is history that the read cannot see, not an empty one.
    if (!Array.isArray(timeline) || !timeline.every(isTimelineNode))
      return yield* stop("the filing read holds a missing or null timeline entry");
    nodes.push(...timeline);
  }
  if (
    at(pages.at(-1), "data", "repository", "issue", "timelineItems", "pageInfo", "hasNextPage") !==
    false
  )
    return yield* stop("the filing read did not reach its last page");
  if (nodes.some((node) => at(node, "__typename") === "CommentDeletedEvent"))
    return yield* stop("the timeline holds a deleted comment");
  const comments: Array<FilingComment> = nodes
    .filter((node) => at(node, "__typename") === "IssueComment")
    .map((node) => ({
      fullDatabaseId: String(at(node, "fullDatabaseId")),
      body: text(at(node, "body")) ?? "",
      createdAt: String(at(node, "createdAt")),
      author: { login: text(at(node, "author", "login")) ?? "" },
      lastEditedAt: at(node, "lastEditedAt"),
    }));
  const edited = comments.find((comment) => comment.lastEditedAt !== null);
  if (edited !== undefined)
    return yield* stop(
      `comment ${edited.fullDatabaseId} was edited (its lastEditedAt is not null)`,
    );
  // An owner change at or after the first review round comment, of any author, can hide an earlier owner's filing.
  // A review round heading on any line, in the grammar of `parseReviewComment` and with or without a verdict, marks
  // that comment.
  const firstRound = comments.find((comment) => holdsRoundHeading(comment.body));
  if (firstRound !== undefined) {
    const changed = nodes.find(
      (node) =>
        (at(node, "__typename") === "AssignedEvent" ||
          at(node, "__typename") === "UnassignedEvent") &&
        Date.parse(String(at(node, "createdAt"))) >= Date.parse(firstRound.createdAt),
    );
    if (changed !== undefined)
      return yield* stop(
        `the owner changed at ${String(at(changed, "createdAt"))}, not before the first review round comment`,
      );
  }
  const trusted = comments.filter((comment) => comment.author?.login === owner);
  const reviews = trusted.map((comment) => parseReviewComment(comment.body));
  const lines = (body: string): Array<string> => body.split(/\r\n|\r|\n/);
  // The evidence text of a trusted comment, with the 0-based line where it starts: all of a standalone response (its
  // first line, at any line break, is the response heading) or of a receipt or record (its body starts with
  // `Follow-up issue:` or a decision field), and, for a review comment, its attached response sections to its end.
  // Review block text before the response heading is no evidence.
  const evidenceText = (
    index: number,
  ): { readonly text: string; readonly start: number } | undefined => {
    const { body } = trusted[index];
    if (
      RESPONSE_LINE.test(lines(body)[0] ?? "") ||
      /^(?:plan pass|landing|follow-up issue):/i.test(body)
    )
      return { text: body, start: 0 };
    const [first] = reviews[index] === undefined ? [] : responseSections(body);
    return first === undefined
      ? undefined
      : { text: lines(body).slice(first.start).join("\n"), start: first.start };
  };
  // In evidence text, the words of decision and filing fields start canonical fields only; each review comment has a
  // round that the heading grammar of `parseReviewComment` reads.
  const reviewRounds: Array<string | undefined> = [];
  const roundsOf: Record<ReviewKind, Set<string>> = { plan: new Set(), code: new Set() };
  for (const [index, comment] of trusted.entries()) {
    const evidence = evidenceText(index);
    const stray = evidence === undefined ? undefined : strayEvidenceWord(evidence.text);
    if (evidence !== undefined && stray !== undefined)
      return yield* stop(
        `comment ${comment.fullDatabaseId} holds a decision or filing word outside a canonical field: line ${stray + evidence.start}`,
        MANUAL,
      );
    const review = reviews[index];
    if (review === undefined) continue;
    const round = reviewRound(comment.body);
    if (round === undefined)
      return yield* stop(
        `review comment ${comment.fullDatabaseId} names no round that the check can read`,
        MANUAL,
      );
    reviewRounds[index] = round;
    roundsOf[review.kind].add(round);
  }
  // One backward pass: the end of the window of each trusted comment (the next trusted review comment) and the next
  // review comment of each phase after it.
  const windowEnd: Array<number> = [];
  const nextOfKind: Array<Partial<Record<ReviewKind, number>>> = [];
  let end = trusted.length;
  let following: Partial<Record<ReviewKind, number>> = {};
  for (let index = trusted.length - 1; index >= 0; index -= 1) {
    windowEnd[index] = end;
    nextOfKind[index] = following;
    const review = reviews[index];
    if (review !== undefined) {
      end = index;
      following = { ...following, [review.kind]: index };
    }
  }
  const windowOf = (index: number): Array<FilingComment> =>
    trusted.slice(index + 1, windowEnd[index]);
  // The evidence text of a comment that the check uses holds no fence opener and no HTML line.
  const markup = (index: number): GateStop | undefined => {
    const evidence = evidenceText(index);
    const line = evidence === undefined ? undefined : exampleMarkup(evidence.text);
    return evidence === undefined || line === undefined
      ? undefined
      : stop(
          `comment ${trusted[index].fullDatabaseId} holds markup that can hide an example: line ${line + evidence.start}`,
          MANUAL,
        );
  };
  // Every response, indexed before any counts: a standalone response (its first line, at any line break, is the
  // response heading) and each attached section of a review comment. One parse of its decision fields gives its phase
  // and its filing; fields of both phases, another round in a `Plan pass:` field, an attached field of another phase
  // than its review, or a standalone response without a field to a round that both phases have stops the check.
  interface Indexed {
    readonly round: string;
    readonly response: FilingComment;
    readonly phase: ReviewKind | undefined;
    readonly filing: ReviewKind | undefined;
    /** Whether a decision field makes it a pass response. */
    readonly decided: boolean;
  }
  const indexed: Array<ReadonlyArray<Indexed>> = [];
  for (const [index, comment] of trusted.entries()) {
    const review = reviews[index];
    const standalone = RESPONSE_LINE.exec(lines(comment.body)[0] ?? "")?.[1];
    const found =
      standalone !== undefined
        ? [{ round: standalone, response: comment }]
        : review === undefined
          ? []
          : responseSections(comment.body).map((section) => ({
              round: section.round,
              response: { ...comment, body: section.text },
            }));
    const entries: Array<Indexed> = [];
    for (const { round, response } of found) {
      const id = comment.fullDatabaseId;
      const fields = decisionFields(response.body);
      if (fields.plan.length > 0 && fields.code.length > 0)
        return yield* stop(
          `the response in comment ${id} holds decision fields of both phases`,
          MANUAL,
        );
      if (fields.plan.some((pass) => pass.round !== round))
        return yield* stop(
          `the decision field of the response in comment ${id} names another round than ${round}`,
          MANUAL,
        );
      const named: ReviewKind | undefined =
        fields.plan.length > 0 ? "plan" : fields.code.length > 0 ? "code" : undefined;
      if (review !== undefined && named !== undefined && named !== review.kind)
        return yield* stop(
          `the response attached to ${review.kind} review comment ${id} names the other phase`,
          MANUAL,
        );
      if (
        review === undefined &&
        named === undefined &&
        roundsOf.plan.has(round) &&
        roundsOf.code.has(round)
      )
        return yield* stop(
          `the response ${id} to round ${round} names no phase, and both phases have a round ${round}`,
          MANUAL,
        );
      const phase =
        named ??
        review?.kind ??
        (roundsOf.plan.has(round) ? "plan" : roundsOf.code.has(round) ? "code" : undefined);
      const filing = fields.plan.some((pass) => pass.item === "3")
        ? "plan"
        : fields.code.includes("4")
          ? "code"
          : undefined;
      entries.push({ round, response, phase, filing, decided: named !== undefined });
    }
    indexed[index] = entries;
  }
  // The receipt candidates of the response at `index`: those after it and before its record (a comment that starts
  // with a decision field) or the next review.
  const candidatesOf = (index: number) => {
    const window = windowOf(index);
    const record = window.findIndex((entry) => /^(?:Plan pass|Landing):/.test(entry.body));
    return receiptCandidates(record < 0 ? window : window.slice(0, record));
  };
  for (const [index, comment] of trusted.entries()) {
    const review = reviews[index];
    const id = comment.fullDatabaseId;
    // A pending marker anywhere in a comment needs its strict receipt, whatever inline URL the comment holds.
    if (
      lines(comment.body).some((line) => line.trim() === PENDING_LINE) &&
      !candidatesOf(index).some((receipt) => isBoundReceipt(receipt.comment, id))
    )
      return yield* stop(`the pending response ${id} has no receipt`);
    for (const { round, response, filing, decided } of indexed[index]) {
      const candidates = candidatesOf(index);
      // After a pass response that files nothing, no receipt candidate comes before its record.
      if (filing === undefined) {
        if (decided && candidates.length > 0)
          return yield* stop(
            `the receipt ${candidates[0].comment.fullDatabaseId} follows the nonfiling pass response ${id}`,
          );
        continue;
      }
      const found = markup(index);
      if (found !== undefined) return yield* found;
      const url = yield* attempt(() =>
        filingEvidence(response, candidates, filing, round, `the filing response ${id}`),
      );
      if (url === undefined)
        return yield* stop(`the filing response ${id} has no receipt and no Follow-up issue line`);
    }
    const reviewed = reviewRounds[index];
    if (review?.verdict !== "pass" || reviewed === undefined || Number(reviewed) < 3) continue;
    const findings =
      FINDING_LINE.test(comment.body) ||
      bodyLines(comment.body).some((line) => ratedPlanFinding(line) !== undefined);
    if (!findings) continue;
    // Its response: a standalone one of this round and phase before the next review of the same phase, else an
    // attached section of this round in that next review.
    const next = nextOfKind[index][review.kind];
    const answers = (entry: Indexed): boolean =>
      entry.round === reviewed && entry.phase === review.kind;
    let evidence: number | undefined;
    for (
      let entry = index + 1;
      entry < (next ?? trusted.length) && evidence === undefined;
      entry += 1
    )
      if (reviews[entry] === undefined && indexed[entry].some(answers)) evidence = entry;
    if (evidence === undefined && next !== undefined && indexed[next].some(answers))
      evidence = next;
    if (evidence === undefined)
      return yield* stop(
        `${review.kind} review round ${reviewed} passes with findings and has no manager response`,
      );
    const found = markup(evidence);
    if (found !== undefined) return yield* found;
  }
});

/** The lowercase identity `owner/repo#n` of a linked issue. */
const identity = (node: unknown): string =>
  `${String(at(node, "repository", "nameWithOwner")).toLowerCase()}#${String(at(node, "number"))}`;

/**
 * Gate 6, `dispositions`: the reviewed export and its receipt decide gatedness; a gated plan runs the filing check and
 * the replay of its gate row; both shapes end with the linked-issue read.
 */
const dispositionsGate = Effect.fn("plan.landing.dispositionsGate")(function* (
  options: LandCheckArguments,
  bytes: { readonly exportFile: string; readonly results: string | undefined },
  target: Target,
) {
  const exported = yield* attempt(() =>
    reviewedExport(options.exportFile, bytes.exportFile, options.blob),
  );
  const { issue } = yield* readSnapshot(options.number, { comments: true, parent: true });
  if (!contractVersion(issue.body))
    return yield* stop(`unreadable plan contract: #${issue.number}`);
  yield* attempt(() => checkPlanReceipt(issue, options.blob));
  const { nameWithOwner } = yield* currentRepository();
  const closures = yield* attempt(() =>
    goalClosures(exported.sections.get("Goal") ?? "", options.number, nameWithOwner),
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
  const live = yield* attempt(() => {
    const plan = strictPlan(issue.body, `plan #${issue.number}`);
    return goalClosures(plan.sections.get("Goal") ?? "", options.number, nameWithOwner);
  });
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
  // The linked-issue read: a failure of an ungated plan asks; every failure of a gated plan merges on neither path.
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
      `pull request ${options.pr} reads totalCount ${String(total)} for ${nodes.length} linked issues`,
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

/** Gate 7, `target`: the pull request and the repository default branch, read again. */
const targetGate = Effect.fn("plan.landing.targetGate")(function* (
  options: LandCheckArguments,
  target: Target,
  url: string,
  defaultBranch: string,
) {
  const pull = yield* jsonRead(
    ["pr", "view", url, "--json", "headRefOid,baseRefName,baseRefOid"],
    `pull request ${options.pr}`,
  );
  const repository = yield* jsonRead(
    ["repo", "view", `${target.host}/${target.nameWithOwner}`, "--json", "defaultBranchRef"],
    `${target.host}/${target.nameWithOwner}`,
  );
  if (at(pull, "headRefOid") !== options.head)
    return yield* stop(
      `pull request ${options.pr} has head ${String(at(pull, "headRefOid"))}, not ${options.head}`,
      BACK,
    );
  if (at(pull, "baseRefOid") !== options.base)
    return yield* stop(
      `pull request ${options.pr} has base ${String(at(pull, "baseRefOid"))}, not ${options.base}`,
      BACK,
    );
  if (at(pull, "baseRefName") !== defaultBranch)
    return yield* stop(
      `pull request ${options.pr} has base branch ${String(at(pull, "baseRefName"))}, not ${defaultBranch}`,
      BACK,
    );
  const current = at(repository, "defaultBranchRef", "name");
  if (current !== defaultBranch)
    return yield* stop(`the repository default is ${String(current)}, not ${defaultBranch}`, BACK);
});

/** Gate 8, `grant`: the Verified-grant check by the reads and rechecks of `show <n> --body`. */
const grantGate = Effect.fn("plan.landing.grantGate")(function* (
  options: LandCheckArguments,
  digest: string,
) {
  // The raw body of the first read, before any parse or authority read: another body merges on neither path.
  const { issue } = yield* readSnapshot(options.number, SHOWN_READ);
  if (createHash("sha256").update(issue.body, "utf8").digest("hex") !== digest)
    return yield* stop("the plan body changed after gate 6", NEITHER);
  const shown = yield* shownChangesOf(issue);
  const { body, number } = issue;
  // A body change during the rechecks of `show` merges on neither path too; another change ends the grant.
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
  // Every child of the landing commands, git of the record folder and of the replay included, has a deadline.
  yield* (yield* PlanProcess).setDeadline(LANDING_READ_DEADLINE_MS);
  const options = landCheckArguments(args);
  if (typeof options === "string") return yield* refusedArguments(options);
  // The file options as bytes, so that a path that is not UTF-8 opens.
  const recovered = yield* argumentBytes(args);
  if (!recovered.ok) return yield* refusedArguments(recovered.cause);
  const byteOptions = landCheckArguments(recovered.value);
  if (typeof byteOptions === "string") return yield* refusedArguments(byteOptions);
  // As `export`: the review directory exists, and no record of an earlier call survives.
  const files = yield* PlanFiles;
  const record = yield* Effect.gen(function* () {
    const directory = yield* reviewDirectory();
    yield* files.ensurePrivateDirectory(Buffer.from(directory, "latin1"));
    const file = Buffer.from(path.join(directory, `land-${options.pr}.record`), "latin1");
    yield* files.remove(file);
    return file;
  }).pipe(Effect.mapError((error) => refusedArguments(error.message)));
  const branch = yield* runGate(
    1,
    BLOCK,
    branchGate(options),
    (value) =>
      `${value.branch} pull request ${options.pr} head ${options.head} base ${options.base}`,
  );
  const { target, defaultBranch, url } = branch;
  const checks = yield* runGate(
    2,
    ASK,
    checksGate(options, target, defaultBranch, url),
    (value) =>
      `run ${options.run} attempt 1 ${value.required.context} test merge ${value.testMerge} mergeStateStatus CLEAN`,
  );
  const { required } = checks;
  yield* runGate(
    3,
    ASK,
    checklistGate(options, byteOptions.checklist, url, branch.body),
    (count) => `${count} items ticked`,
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
    }),
    () => `${required.context} strict in ruleset ${String(required.ruleset)}`,
  );
  yield* runGate(
    5,
    ASK,
    Effect.gen(function* () {
      const ruleset = yield* restRead(target, `rulesets/${String(required.ruleset)}`);
      const enforcement = String(at(ruleset, "enforcement"));
      const bypass = String(at(ruleset, "current_user_can_bypass"));
      if (enforcement !== "active" || bypass !== "never")
        return yield* stop(
          `ruleset ${String(required.ruleset)} reads enforcement ${enforcement}, bypass ${bypass}`,
        );
    }),
    () => `${String(required.ruleset)} active, bypass never`,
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
  );
  yield* runGate(
    7,
    ASK,
    targetGate(options, target, url, defaultBranch),
    () => `head ${options.head} base ${options.base} on ${defaultBranch}`,
  );
  yield* runGate(8, ENDED, grantGate(options, dispositionsResult.digest), (line) => line);
  // The record of `land-confirm`, by byte path, readable by the owner only.
  const lines = [
    `host ${target.host}`,
    `repository ${target.nameWithOwner}`,
    `default ${defaultBranch}`,
    `pull request ${options.pr}`,
    `head ${options.head}`,
    `base ${options.base}`,
    "",
  ].join("\n");
  yield* Effect.gen(function* () {
    yield* files.writeFile(record, lines, 0o600);
    yield* files.chmod(record, 0o600);
  }).pipe(
    Effect.mapError((error) =>
      refuse(`land-check: cannot write the record: ${escapeControls(error.message)}; ${ASK}`),
    ),
  );
  yield* printLine(
    `land-check: all gates hold; send the REST merge with sha=${options.head}, then run land-confirm --pr ${options.pr} --merge <merge-sha> --base ${options.base} --head ${options.head}`,
  );
});

/** The record that `land-check` wrote: its host, repository, and default branch. */
const readRecord = Effect.fn("plan.landing.readRecord")(function* (
  pr: string,
  head: string,
  base: string,
) {
  const missing = refuse(
    `land-confirm: no land-check record for pull request #${pr} with head ${head} and base ${base}; ${DEVIATION}`,
  );
  const files = yield* PlanFiles;
  const directory = yield* reviewDirectory().pipe(Effect.mapError(() => missing));
  const bytes = yield* files
    .readBytes(Buffer.from(path.join(directory, `land-${pr}.record`), "latin1"))
    .pipe(Effect.mapError(() => missing));
  if (bytes === undefined) return yield* missing;
  const match =
    /^host ([^\s/]+)\nrepository ([^\s/]+\/[^\s/]+)\ndefault ([A-Za-z0-9._/-]+)\npull request ([0-9]+)\nhead ([0-9a-f]+)\nbase ([0-9a-f]+)\n$/.exec(
      bytes.toString("utf8"),
    );
  if (match === null || match[4] !== pr || match[5] !== head || match[6] !== base)
    return yield* missing;
  const [owner, name] = match[2].split("/");
  return { host: match[1], nameWithOwner: match[2], owner, name, defaultBranch: match[3] };
});

const CONFIRM_NAMES = ["merged", "merged-event", "on-default", "parents"] as const;

/** Run landing check `number`: print its ok line, or refuse with its failure line. */
const runCheck = <A, R>(number: number, body: Effect.Effect<A, GateStop | PlanFailure, R>) =>
  body.pipe(
    Effect.mapError((error: GateStop | PlanFailure) =>
      refuse(
        `land-confirm: check ${number} ${CONFIRM_NAMES[number - 1]} failed: ${escapeControls(reasonOf(error))}; ${DEVIATION}`,
      ),
    ),
    Effect.tap(() => printLine(`check ${number} ${CONFIRM_NAMES[number - 1]}: ok`)),
  );

export const landConfirm = Effect.fn("plan.landConfirm")(function* (args: ReadonlyArray<string>) {
  yield* (yield* PlanProcess).setDeadline(LANDING_READ_DEADLINE_MS);
  const flags = readFlags(args, LAND_CONFIRM_FLAGS);
  if (typeof flags === "string")
    return yield* refuse(`land-confirm: refused: ${escapeControls(flags)}; ${DEVIATION}`);
  const pr = flags.get("--pr") ?? "";
  const merge = flags.get("--merge") ?? "";
  const base = flags.get("--base") ?? "";
  const head = flags.get("--head") ?? "";
  const record = yield* readRecord(pr, head, base);
  const target: Target = record;
  yield* runCheck(
    1,
    Effect.gen(function* () {
      const pull = yield* jsonRead(
        [
          "pr",
          "view",
          `https://${record.host}/${record.nameWithOwner}/pull/${pr}`,
          "--json",
          "state,mergeCommit",
        ],
        `pull request ${pr}`,
      );
      const state = String(at(pull, "state"));
      if (state !== "MERGED") return yield* stop(`pull request ${pr} is ${state}, not MERGED`);
      const oid = String(at(pull, "mergeCommit", "oid"));
      if (oid !== merge)
        return yield* stop(`pull request ${pr} has merge commit ${oid}, not ${merge}`);
    }),
  );
  yield* runCheck(
    2,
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
        "the MergedEvent",
      );
      const event = list(
        at(data, "data", "repository", "pullRequest", "timelineItems", "nodes"),
      )[0];
      if (event === undefined) return yield* stop(`pull request ${pr} has no MergedEvent`);
      const ref = String(at(event, "mergeRefName"));
      if (ref !== record.defaultBranch)
        return yield* stop(`the MergedEvent names ${ref}, not ${record.defaultBranch}`);
      const oid = String(at(event, "commit", "oid"));
      if (oid !== merge) return yield* stop(`the MergedEvent names commit ${oid}, not ${merge}`);
    }),
  );
  yield* runCheck(
    3,
    Effect.gen(function* () {
      const comparison = `${merge}...${record.defaultBranch}`;
      const status = String(at(yield* restRead(target, `compare/${comparison}`), "status"));
      if (status !== "identical" && status !== "ahead")
        return yield* stop(`compare ${comparison} reads ${status}`);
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
    }),
  );
  yield* printLine("land-confirm: the landing holds");
});
