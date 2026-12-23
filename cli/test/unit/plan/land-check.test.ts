import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";

import { BRANCH_GATE_QUERY, TARGET_GATE_QUERY } from "../../../src/plan/landing";
import type { StubState } from "../../fixtures/gh-stub/state.ts";
import { ULTRA_LINE, post, postUltra } from "../../lib/plan/grantFixtures";
import {
  GH_STUB,
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  type PlanResultLike,
  planCliContext,
  shellQuote,
} from "../../lib/plan/harness";
import { runPlanInProcess } from "../../lib/plan/inProcess";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// `docks-kit plan land-check` (ultra-yolo runs.md, Merge without the question). Each case lands pull request 7
// of the gated plan #1 from branch 369-land, with recorded GitHub responses in the shapes that GitHub returned for
// #349: one strict rule that requires the Full CI check of GitHub Actions, one Full CI check run, job 201 of run 101,
// and the `Record the candidate` step of job 200 that logs the head, the base, and the test merge commit. Gate 6 runs
// the filing check and the disposition replay of the plan, which closes #2, against the reviewed export of the
// review folder and the comments of the fake gh.

const HOST = "github.com";
const OWNER = "DocksDocks";
const NAME = "fixture";
const NWO = `${OWNER}/${NAME}`;
const PLAN = 1;
const PR = 7;
const PR_URL = `https://${HOST}/${NWO}/pull/${PR}`;
const BRANCH = "369-land";
const DEFAULT = "main";
// The reviewed head is the checkout's own commit, which the disposition replay checks: a root commit with the empty
// tree, the fixture identity, and a fixed time, so that its ID is the same in every case.
const COMMIT_IDENTITY = "Plan CLI test <plan-cli@example.invalid>";
const COMMIT_TIME = "1764800000 +0000";
const COMMIT_TEXT = `tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor ${COMMIT_IDENTITY} ${COMMIT_TIME}\ncommitter ${COMMIT_IDENTITY} ${COMMIT_TIME}\n\nland\n`;
const HEAD = createHash("sha1")
  .update(`commit ${Buffer.byteLength(COMMIT_TEXT)}\0${COMMIT_TEXT}`)
  .digest("hex");
const BASE = "b2".repeat(20);
const TEST_MERGE = "c3".repeat(20);
const OTHER = "e5".repeat(20);
// A SHA-256 that is not the hash of the grant comment.
const OTHER_HASH = "f6".repeat(32);
// A blob ID of the SHA-1 object format that names no export.
const OTHER_BLOB = "0".repeat(40);
const RUN = 101;
const REQUEST_JOB = 200;
const CHECK_JOB = 201;
const CHECK = "Full CI";
const APP = 15368;
const RULESET = 301;
const CHECK_SUITE = 9001;
const REPOSITORY_ID = 1_000_001;
const WORKFLOW = ".github/workflows/parity.yml";
const WORKFLOW_ID = 425440566;
const ACTOR = "plan-agent";
const READY_AT = "2026-12-03T15:32:20Z";
const RUN_CREATED_AT = "2026-12-03T15:32:27Z";
// The `run` line of the `Record the candidate` step of parity.yml.
const RECORD_PRINTF = `printf 'Head %s\\nBase %s\\nTest merge %s\\n' "$HEAD_SHA" "$BASE_SHA" "$GITHUB_SHA"`;

const BLOCK = "block the plan";
const BACK = "back to landing";
const ASK = "ask the merge question";
const ENDED = "stop: ended grant";
const NEITHER = "merge on neither path";
// The gates of land-check by their numbers in Merge without the question of ultra-yolo runs.md.
const GATES: Readonly<Record<number, string>> = {
  1: "branch",
  2: "checks",
  3: "checklist",
  4: "rule",
  5: "ruleset",
  6: "dispositions",
  7: "target",
  8: "grant",
};
// The identity that the plan closes besides itself, as the `closes:` line of the disposition replay prints it.
const CLOSES = `${NWO.toLowerCase()}#2`;
// The one paginated read of the filing check (contract, Follow-up issues), as the contract writes it.
const FILING_QUERY =
  "query($owner: String!, $repo: String!, $n: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { issue(number: $n) { url assignedActors(first: 100) { totalCount nodes { ... on Actor { login } } } timelineItems(itemTypes: [ISSUE_COMMENT, COMMENT_DELETED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT], first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { __typename ... on IssueComment { fullDatabaseId author { login } createdAt lastEditedAt body } ... on CommentDeletedEvent { createdAt } ... on AssignedEvent { createdAt } ... on UnassignedEvent { createdAt } } } } } }";
const FILING_READ = [
  "api",
  "graphql",
  "--paginate",
  "--hostname",
  HOST,
  "-f",
  `owner=${OWNER}`,
  "-f",
  `repo=${NAME}`,
  "-F",
  `n=${PLAN}`,
  "-f",
  `query=${FILING_QUERY}`,
];

// The pinned GraphQL reads of gate 1 (the E4 fields of the plan issue) and gate 2 (the latest ready event).
const READY_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number timelineItems(itemTypes:[READY_FOR_REVIEW_EVENT],last:1){nodes{... on ReadyForReviewEvent{createdAt actor{login}}}}}}}";
// The linked-issue read of the Disposition gate, as the contract writes it.
const LINKED_ISSUES_QUERY =
  "query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){isMergeQueueEnabled closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}";

// The argv of each read: REST reads pin the host and the repository of origin's push URLs, and lists read every page.
const rest = (path: string): Array<string> => ["api", "--hostname", HOST, `repos/${NWO}/${path}`];
const restList = (path: string): Array<string> => [...rest(path), "--paginate", "--slurp"];
const graphqlRead = (query: string, number: number): Array<string> => [
  "api",
  "graphql",
  "--hostname",
  HOST,
  "-f",
  `query=${query}`,
  "-f",
  `owner=${OWNER}`,
  "-f",
  `name=${NAME}`,
  "-F",
  `number=${number}`,
];
const prView = (fields: string): Array<string> => ["pr", "view", PR_URL, "--json", fields];
const LINKED_ISSUES_READ = [
  "api",
  "graphql",
  "--hostname",
  HOST,
  "-f",
  `query=${LINKED_ISSUES_QUERY}`,
  "-f",
  `owner=${OWNER}`,
  "-f",
  `name=${NAME}`,
  "-F",
  `pr=${PR}`,
];
// The log read of job `id`, the job with the `Record the candidate` step.
const jobLogRead = (id: number): Array<string> => [
  "api",
  "--hostname",
  HOST,
  "--allow-escape-sequences",
  `repos/${NWO}/actions/jobs/${id}/logs`,
];

type Reply = { readonly stdout?: string; readonly stderr?: string; readonly status?: number };
const json = (value: unknown): Reply => ({ stdout: `${JSON.stringify(value)}\n` });

const CHECKLIST_ITEMS = [
  "- [x] Full CI passed on the reviewed head",
  "- [x] Tested locally: A1",
  "- [x] Code review passed",
] as const;

const RUN_HEADING_LINE = `## Plan run: ${NWO}#${PLAN} Land the helpers`;
const UNDERSCORE_HEADING_LINE = `## Plan run: ${OWNER}/fix_ture#${PLAN} Land the helpers`;

// A pull request body in the run-summary.md shape, with the Checklist `items` and the closing `footer`.
function summaryBody(
  items: ReadonlyArray<string> = CHECKLIST_ITEMS,
  footer: ReadonlyArray<string> = [`Closes #${PLAN}`, `Closes ${NWO}#2`],
): string {
  return [
    RUN_HEADING_LINE,
    "",
    `Pull request: ${PR_URL}. Checks: passed. Reviewed head: \`${HEAD}\`.`,
    "",
    "### What changed",
    "- The parser keeps mixed-case records (`src/parser.mjs`)",
    "- `land-check` checks the gates",
    "",
    "### Reviews",
    "Plan review passed in round 1. Code review passed in round 2.",
    "Open findings: none.",
    "",
    "### Limits and failures",
    "- none",
    "",
    "## Checklist",
    ...items,
    "",
    ...footer,
    "",
  ].join("\n");
}

// The 1-based number of the body line that equals `line`.
function lineOf(body: string, line: string): number {
  const index = body.split("\n").indexOf(line);
  if (index < 0) throw new Error(`the body has no line ${JSON.stringify(line)}`);
  return index + 1;
}

// Replace the one line `line` of the body with `lines`.
function replaceLine(body: string, line: string, ...lines: ReadonlyArray<string>): string {
  const all = body.split("\n");
  all.splice(lineOf(body, line) - 1, 1, ...lines);
  return all.join("\n");
}

// The workflow file at the test merge commit.
function workflowFile({
  types = "[ready_for_review]",
  run = RECORD_PRINTF,
}: { readonly types?: string; readonly run?: string } = {}): string {
  return [
    "name: CI",
    "",
    "on:",
    "  pull_request:",
    `    types: ${types}`,
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  request:",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - name: Record the candidate",
    "        env:",
    "          HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
    "          BASE_SHA: ${{ github.event.pull_request.base.sha }}",
    `        run: ${run}`,
    "  full:",
    `    name: ${CHECK}`,
    "    needs: request",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - run: echo done",
    "",
  ].join("\n");
}

// The log of job 200: each line starts with an ISO time and a space.
function jobLog({ base = BASE }: { readonly base?: string } = {}): string {
  return [
    `##[group]Run ${RECORD_PRINTF}`,
    `  HEAD_SHA: ${HEAD}`,
    `  BASE_SHA: ${BASE}`,
    "##[endgroup]",
    `Head ${HEAD}`,
    `Base ${base}`,
    `Test merge ${TEST_MERGE}`,
    "Cleaning up orphan processes",
  ]
    .map((line) => `2026-12-03T15:32:40.1234567Z ${line}\n`)
    .join("");
}

function issueLinks({
  branches = [BRANCH],
  closers = [PR],
}: {
  readonly branches?: ReadonlyArray<string>;
  readonly closers?: ReadonlyArray<number>;
} = {}): unknown {
  return {
    data: {
      repository: {
        issue: {
          linkedBranches: {
            totalCount: branches.length,
            nodes: branches.map((name) => ({ ref: { name, repository: { nameWithOwner: NWO } } })),
          },
          closedByPullRequestsReferences: {
            totalCount: closers.length,
            nodes: closers.map((number) => ({
              number,
              state: "OPEN",
              repository: { nameWithOwner: NWO },
            })),
          },
        },
      },
    },
  };
}

function prBranch({
  base = BASE,
  body = summaryBody(),
  state = "OPEN",
}: { readonly base?: string; readonly body?: string; readonly state?: string } = {}): unknown {
  return {
    state,
    headRepositoryOwner: { id: "MDQ6VXNlcjE=", login: OWNER },
    headRepository: { id: "R_kgDOfixture", name: NAME },
    headRefName: BRANCH,
    headRefOid: HEAD,
    baseRefName: DEFAULT,
    baseRefOid: base,
    body,
  };
}

const statusCheck = (context: string, integration = APP): unknown => ({
  context,
  integration_id: integration,
});

// The rules of the default branch, as `--paginate --slurp` returns the one page.
function rules({
  ruleset = RULESET,
  strict = true,
  checks = [statusCheck(CHECK)],
  extra = [],
}: {
  readonly ruleset?: number;
  readonly strict?: boolean;
  readonly checks?: ReadonlyArray<unknown>;
  readonly extra?: ReadonlyArray<unknown>;
} = {}): unknown {
  const source = { ruleset_source_type: "Repository", ruleset_source: NWO, ruleset_id: ruleset };
  return [
    [
      { type: "pull_request", ...source, parameters: { required_approving_review_count: 0 } },
      {
        type: "required_status_checks",
        ...source,
        parameters: {
          strict_required_status_checks_policy: strict,
          do_not_enforce_on_create: false,
          required_status_checks: checks,
        },
      },
      ...extra,
    ],
  ];
}

function protection(required: unknown = { enforcement_level: "off", contexts: [], checks: [] }) {
  return {
    name: DEFAULT,
    protected: true,
    protection: { enabled: true, required_status_checks: required },
  };
}

function prChecks({ mergeStateStatus = "CLEAN" }: { readonly mergeStateStatus?: string } = {}) {
  return {
    number: PR,
    headRefOid: HEAD,
    baseRefOid: BASE,
    isDraft: false,
    potentialMergeCommit: { oid: TEST_MERGE },
    mergeStateStatus,
  };
}

const suites = (total: number): unknown => ({ total_count: total, check_suites: [] });

function commitStatus(sha: string, statuses: ReadonlyArray<unknown> = []) {
  return {
    state: statuses.length ? "success" : "pending",
    sha,
    total_count: statuses.length,
    statuses,
  };
}

function checkRun({
  id = CHECK_JOB,
  conclusion = "success",
}: { readonly id?: number; readonly conclusion?: string } = {}) {
  return {
    id,
    name: CHECK,
    head_sha: HEAD,
    status: "completed",
    conclusion,
    app: { id: APP, slug: "github-actions" },
    check_suite: { id: CHECK_SUITE },
    details_url: `https://${HOST}/${NWO}/actions/runs/${RUN}/job/${id}`,
  };
}

const checkRuns = (...runs: ReadonlyArray<unknown>): unknown => [
  { total_count: runs.length, check_runs: runs },
];

function workflowRun({
  attempt = 1,
  path = WORKFLOW,
  workflowId = WORKFLOW_ID,
}: { readonly attempt?: number; readonly path?: string; readonly workflowId?: number } = {}) {
  return {
    id: RUN,
    name: "CI",
    head_sha: HEAD,
    run_attempt: attempt,
    status: "completed",
    conclusion: "success",
    event: "pull_request",
    repository: { id: REPOSITORY_ID },
    pull_requests: [pullRequestEntry()],
    check_suite_id: CHECK_SUITE,
    path,
    workflow_id: workflowId,
    created_at: RUN_CREATED_AT,
    actor: { login: ACTOR },
    triggering_actor: { login: ACTOR },
  };
}

function pullRequestEntry(): Record<string, unknown> {
  const repo = { id: REPOSITORY_ID, url: `https://api.${HOST}/repos/${NWO}`, name: NAME };
  return {
    number: PR,
    head: { ref: BRANCH, sha: HEAD, repo },
    base: { ref: DEFAULT, sha: BASE, repo },
  };
}

const step = (name: string, number: number): unknown => ({
  name,
  status: "completed",
  conclusion: "success",
  number,
});

// The runner fields of a job that a runner ran, and those of a job that got no runner: the `no-runner` record of the
// ci-speed reference, as GitHub wrote it for `portable (macos-26)` in attempt 1 of run 47919335347.
const RAN = {
  runner_id: 1_000_007_002,
  runner_name: "GitHub Actions 1000007002",
  runner_group_id: 2,
  runner_group_name: "GitHub Actions",
};
const NO_RUNNER = { runner_id: 0, runner_name: "", runner_group_id: 0, runner_group_name: "" };

// A job of the run; a case can change any of its fields.
function job(
  id: number,
  name: string,
  steps: ReadonlyArray<unknown>,
  conclusion = "success",
  attempt = 1,
  runner: Readonly<Record<string, unknown>> = RAN,
): Record<string, unknown> {
  return {
    id,
    run_id: RUN,
    run_attempt: attempt,
    head_sha: HEAD,
    name,
    status: "completed",
    conclusion,
    steps,
    ...runner,
  };
}

const REQUEST_STEPS = [
  step("Set up job", 1),
  step("Confirm maintainer access", 2),
  step("Record the candidate", 3),
  step("Complete job", 4),
];
const CHECK_STEPS = [step("Set up job", 1), step("Complete job", 2)];

// One page of the job list `all`, which counts `total` jobs.
const jobPage = (all: ReadonlyArray<unknown>, total = all.length): unknown => [
  { total_count: total, jobs: all },
];

function jobs(...extra: ReadonlyArray<unknown>): unknown {
  return jobPage([
    job(REQUEST_JOB, "request", REQUEST_STEPS),
    job(CHECK_JOB, CHECK, CHECK_STEPS),
    ...extra,
  ]);
}

// The jobs of attempt 2 of the re-run, each with a new ID, and its `Full CI` job, whose check run is the required one.
const RERUN_REQUEST_JOB = 210;
const RERUN_CHECK_JOB = 211;
const PORTABLE_JOB = 202;
const PORTABLE = "portable (macos-26)";

// Attempt 1 of the re-run, as T2 of plan #456 read it on run 47919335347: `request` passed, `portable (macos-26)` got
// no runner and was cancelled, and the `Full CI` aggregate failed on its runner from that result. A case changes it.
interface FirstAttempt {
  run: Record<string, unknown>;
  jobs: Array<Record<string, unknown>>;
  total?: number;
}

const RERUN_FLAGS: Readonly<Record<string, string>> = { "--attempt": "2" };

// Make the evidence of `land` an infrastructure re-run whose attempt 2 passed every job, after `change` of attempt 1.
function reRun(land: Landing, change: (first: FirstAttempt) => void = () => undefined): void {
  const first: FirstAttempt = {
    run: workflowRun(),
    jobs: [
      job(REQUEST_JOB, "request", REQUEST_STEPS),
      job(PORTABLE_JOB, PORTABLE, [], "cancelled", 1, NO_RUNNER),
      job(CHECK_JOB, CHECK, CHECK_STEPS.concat(step("Check the results", 3)), "failure"),
    ],
  };
  change(first);
  land.evidence.run = json(workflowRun({ attempt: 2 }));
  land.evidence.attempt = 2;
  land.evidence.jobs = json(
    jobPage([
      job(RERUN_REQUEST_JOB, "request", REQUEST_STEPS, "success", 2),
      job(212, PORTABLE, CHECK_STEPS, "success", 2),
      job(RERUN_CHECK_JOB, CHECK, CHECK_STEPS, "success", 2),
    ]),
  );
  land.evidence.logJob = RERUN_REQUEST_JOB;
  land.evidence.checkRuns = json(
    checkRuns(checkRun({ id: RERUN_CHECK_JOB }), checkRun({ conclusion: "failure" })),
  );
  land.evidence.earlier = [{ run: json(first.run), jobs: json(jobPage(first.jobs, first.total)) }];
}

// Attempts 1 and 2 both failed without a runner, and each left a failed Full CI check run on the head.
const THIRD_CHECK_JOB = 221;
function reRunThree(land: Landing, secondCheckJob = RERUN_CHECK_JOB): void {
  reRun(land);
  land.evidence.earlier.push({
    run: json(workflowRun({ attempt: 2 })),
    jobs: json(
      jobPage([
        job(RERUN_REQUEST_JOB, "request", REQUEST_STEPS, "success", 2),
        job(212, PORTABLE, [], "cancelled", 2, NO_RUNNER),
        job(secondCheckJob, CHECK, CHECK_STEPS, "failure", 2),
      ]),
    ),
  });
  land.evidence.run = json(workflowRun({ attempt: 3 }));
  land.evidence.attempt = 3;
  land.evidence.jobs = json(
    jobPage([
      job(220, "request", REQUEST_STEPS, "success", 3),
      job(222, PORTABLE, CHECK_STEPS, "success", 3),
      job(THIRD_CHECK_JOB, CHECK, CHECK_STEPS, "success", 3),
    ]),
  );
  land.evidence.logJob = 220;
  const earlierChecks = [...new Set([secondCheckJob, CHECK_JOB])].filter(
    (id) => id !== THIRD_CHECK_JOB,
  );
  land.evidence.checkRuns = json(
    checkRuns(
      checkRun({ id: THIRD_CHECK_JOB }),
      ...earlierChecks.map((id) => checkRun({ id, conclusion: "failure" })),
    ),
  );
}

const EARLIER_RUN = 99;
const EARLIER_JOB = 191;
const EARLIER_SUITE = 8999;
const EARLIER_AT = "2026-12-03T15:10:00Z";
const LATE_AT = "2026-12-03T15:32:25Z";
const EARLIER_REFUSAL = `check run ${EARLIER_JOB} is no ${CHECK} job of an earlier run of pull request ${PR}: run ${EARLIER_RUN}`;

const jobUrl = (run: number, id: number): string =>
  `https://${HOST}/${NWO}/actions/runs/${run}/job/${id}`;

interface EarlierRun {
  run: Record<string, unknown>;
  attempt: Record<string, unknown>;
  checks: Array<{ checkRun: Record<string, unknown>; job: Record<string, unknown> }>;
}

function earlierRun(
  land: Landing,
  change: (earlier: EarlierRun) => void = () => undefined,
  attempts = 1,
): void {
  const run = {
    ...workflowRun({ attempt: attempts }),
    id: EARLIER_RUN,
    conclusion: "failure",
    check_suite_id: EARLIER_SUITE,
    created_at: EARLIER_AT,
    run_started_at: EARLIER_AT,
  };
  const checks = Array.from({ length: attempts }, (_, index) => {
    const id = EARLIER_JOB + index;
    return {
      checkRun: {
        ...checkRun({ id, conclusion: "failure" }),
        check_suite: { id: EARLIER_SUITE },
        details_url: jobUrl(EARLIER_RUN, id),
      },
      job: { ...job(id, CHECK, CHECK_STEPS, "failure", index + 1), run_id: EARLIER_RUN },
    };
  });
  const earlier: EarlierRun = { run, attempt: { ...run }, checks };
  change(earlier);
  land.evidence.checkRuns = json(
    checkRuns(checkRun(), ...earlier.checks.map((check) => check.checkRun)),
  );
  land.evidence.reads.push(
    [`actions/runs/${EARLIER_RUN}`, json(earlier.run)],
    [`actions/runs/${EARLIER_RUN}/attempts/${attempts}`, json(earlier.attempt)],
    ...earlier.checks.map(({ checkRun: entry, job: read }): readonly [string, Reply] => [
      `actions/jobs/${String(entry.id)}`,
      json(read),
    ]),
  );
}

const commit = (sha: string, parents: ReadonlyArray<string>): unknown => ({
  sha,
  parents: parents.map((parent) => ({ sha: parent })),
});

// A contents response: base64 in lines of 60 characters, as GitHub sends it.
function contents(file: string) {
  const encoded = Buffer.from(file).toString("base64");
  return {
    type: "file",
    encoding: "base64",
    path: WORKFLOW,
    content: `${encoded.match(/.{1,60}/g)?.join("\n") ?? ""}\n`,
  };
}

const ready = (createdAt = READY_AT): unknown => ({
  data: {
    repository: {
      pullRequest: {
        number: PR,
        timelineItems: { nodes: [{ createdAt, actor: { login: ACTOR } }] },
      },
    },
  },
});

const permission = (push = true) => ({
  permission: push ? "write" : "read",
  role_name: push ? "write" : "read",
  user: {
    login: ACTOR,
    permissions: { admin: false, maintain: false, push, triage: push, pull: true },
  },
});

const ruleset = (bypass = "never"): unknown => ({
  id: RULESET,
  name: DEFAULT,
  target: "branch",
  enforcement: "active",
  current_user_can_bypass: bypass,
});

// The closing references of pull request 7: issues of the fixture repository, with `totalCount` and the merge queue.
function linkedIssues({
  numbers = [PLAN, 2],
  total = numbers.length,
  queue = false,
}: {
  readonly numbers?: ReadonlyArray<number>;
  readonly total?: number;
  readonly queue?: boolean;
} = {}): unknown {
  return {
    data: {
      repository: {
        pullRequest: {
          isMergeQueueEnabled: queue,
          closingIssuesReferences: {
            totalCount: total,
            nodes: numbers.map((number) => ({ number, repository: { nameWithOwner: NWO } })),
          },
        },
      },
    },
  };
}

// The recorded response of each read, named for what it reads, in call order.
type Evidence = {
  issueLinks: Reply;
  prBranch: Reply;
  rules: Reply;
  protection: Reply;
  prChecks: Reply;
  testMergeSuites: Reply;
  testMergeStatus: Reply;
  headSuites: Reply;
  headStatus: Reply;
  checkRuns: Reply;
  run: Reply;
  workflow: Reply;
  jobs: Reply;
  log: Reply;
  testMerge: Reply;
  workflowFile: Reply;
  ready: Reply;
  permission: Reply;
  prBody: Reply;
  rulesAgain: Reply;
  ruleset: Reply;
  links: Reply;
  prTarget: Reply;
  repoView: Reply;
  // The attempt of the run, the job whose log the case reads, and the run and jobs of each earlier attempt, in order.
  attempt: number;
  logJob: number;
  earlier: Array<{ readonly run: Reply; readonly jobs: Reply }>;
  reads: Array<readonly [string, Reply]>;
};

function passingEvidence(): Evidence {
  return {
    issueLinks: json(issueLinks()),
    prBranch: json(prBranch()),
    rules: json(rules()),
    protection: json(protection()),
    prChecks: json(prChecks()),
    testMergeSuites: json(suites(0)),
    testMergeStatus: json(commitStatus(TEST_MERGE)),
    headSuites: json(suites(7)),
    headStatus: json([commitStatus(HEAD)]),
    checkRuns: json(checkRuns(checkRun())),
    run: json(workflowRun()),
    workflow: json({ id: WORKFLOW_ID, name: "CI", path: WORKFLOW, state: "active" }),
    jobs: json(jobs()),
    log: { stdout: jobLog() },
    testMerge: json(commit(TEST_MERGE, [BASE, HEAD])),
    workflowFile: json(contents(workflowFile())),
    ready: json(ready()),
    permission: json(permission()),
    prBody: json({ body: summaryBody() }),
    rulesAgain: json(rules()),
    ruleset: json(ruleset()),
    links: json(linkedIssues()),
    prTarget: json({ headRefOid: HEAD, baseRefName: DEFAULT, baseRefOid: BASE }),
    repoView: json({ defaultBranchRef: { name: DEFAULT } }),
    attempt: 1,
    logJob: REQUEST_JOB,
    earlier: [],
    reads: [],
  };
}

// The recorded reads in call order. The plan reads of gates 1, 6, and 8 and the reads of the disposition replay come
// from the fake gh's own state; the filing read of gate 6 answers with `filing`.
function toJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(new Map<string, unknown>(Object.entries(value)));
}

function parseJsonRecord(raw: string | undefined): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw ?? "{}");
  return toJsonRecord(parsed);
}

function combinedBranchReply(land: Landing): Reply {
  const { issueLinks: linksReply, prBranch: prReply } = land.evidence;
  if ((linksReply.status ?? 0) !== 0) return linksReply;
  if ((prReply.status ?? 0) !== 0) return prReply;
  const parsedLinks = parseJsonRecord(linksReply.stdout);
  if (parsedLinks["errors"] !== undefined) return linksReply;
  const parsedPr = parseJsonRecord(prReply.stdout);
  const linksIssue = toJsonRecord(
    toJsonRecord(toJsonRecord(parsedLinks["data"])["repository"])["issue"],
  );
  const state = land.context.loadState();
  const issue = land.context.issue(PLAN);
  const defaultBranch =
    state.repositoryDefaults?.[state.repo.nameWithOwner] ?? state.repo.defaultBranchRef?.name;
  return json({
    data: {
      repository: {
        nameWithOwner: state.repo.nameWithOwner,
        visibility: state.repo.visibility,
        defaultBranchRef: defaultBranch ? { name: defaultBranch } : null,
        issue: {
          url: issue.url,
          body: issue.body,
          ...linksIssue,
        },
        pullRequest: parsedPr,
      },
    },
  });
}

function combinedTargetReply(evidence: Evidence): Reply {
  if ((evidence.prTarget.status ?? 0) !== 0) return evidence.prTarget;
  if ((evidence.repoView.status ?? 0) !== 0) return evidence.repoView;
  const pullRequest = parseJsonRecord(evidence.prTarget.stdout);
  const repo = parseJsonRecord(evidence.repoView.stdout);
  return json({
    data: {
      repository: {
        defaultBranchRef: repo["defaultBranchRef"] ?? null,
        pullRequest,
      },
    },
  });
}

const BRANCH_GATE_READ = [
  "api",
  "graphql",
  "--hostname",
  HOST,
  "-f",
  `query=${BRANCH_GATE_QUERY}`,
  "-f",
  `owner=${OWNER}`,
  "-f",
  `name=${NAME}`,
  "-F",
  `number=${PLAN}`,
  "-F",
  `pr=${PR}`,
];

function recordedReplies(land: Landing, filing: Reply): NonNullable<StubState["recorded"]> {
  const { evidence } = land;
  const reads: ReadonlyArray<readonly [Array<string>, Reply]> = [
    [BRANCH_GATE_READ, combinedBranchReply(land)],
    [restList(`rules/branches/${DEFAULT}`), evidence.rules],
    [rest(`branches/${DEFAULT}`), evidence.protection],
    [
      prView("number,headRefOid,baseRefOid,isDraft,potentialMergeCommit,mergeStateStatus"),
      evidence.prChecks,
    ],
    [rest(`commits/${TEST_MERGE}/check-suites?per_page=1`), evidence.testMergeSuites],
    [rest(`commits/${TEST_MERGE}/status`), evidence.testMergeStatus],
    [rest(`commits/${HEAD}/check-suites?per_page=1`), evidence.headSuites],
    [restList(`commits/${HEAD}/status?per_page=100`), evidence.headStatus],
    [restList(`commits/${HEAD}/check-runs?check_name=Full%20CI&filter=all`), evidence.checkRuns],
    [rest(`actions/runs/${RUN}`), evidence.run],
    [rest("actions/workflows/parity.yml"), evidence.workflow],
    [restList(`actions/runs/${RUN}/attempts/${evidence.attempt}/jobs`), evidence.jobs],
    ...evidence.earlier.flatMap(
      ({ run, jobs: list }, index): ReadonlyArray<readonly [Array<string>, Reply]> => [
        [rest(`actions/runs/${RUN}/attempts/${index + 1}`), run],
        [restList(`actions/runs/${RUN}/attempts/${index + 1}/jobs`), list],
      ],
    ),
    ...evidence.reads.map(([route, reply]): readonly [Array<string>, Reply] => [
      rest(route),
      reply,
    ]),
    [jobLogRead(evidence.logJob), evidence.log],
    [rest(`commits/${TEST_MERGE}`), evidence.testMerge],
    [rest(`contents/${WORKFLOW}?ref=${TEST_MERGE}`), evidence.workflowFile],
    [graphqlRead(READY_QUERY, PR), evidence.ready],
    [rest(`collaborators/${ACTOR}/permission`), evidence.permission],
    [prView("body"), evidence.prBody],
    [restList(`rules/branches/${DEFAULT}`), evidence.rulesAgain],
    [RULESET_READ, evidence.ruleset],
    [FILING_READ, filing],
    [LINKED_ISSUES_READ, evidence.links],
    [TARGET_READ, combinedTargetReply(evidence)],
  ];
  return reads.map(([args, reply]) => ({ args, ...reply }));
}

const RULESET_READ = rest(`rulesets/${RULESET}`);
const TARGET_READ = [
  "api",
  "graphql",
  "--hostname",
  HOST,
  "-f",
  `query=${TARGET_GATE_QUERY}`,
  "-f",
  `owner=${OWNER}`,
  "-f",
  `name=${NAME}`,
  "-F",
  `pr=${PR}`,
];
const GOAL = "Fix the parser, and close #2.";
const UNGATED_GOAL = "Fix the parser.";
const EDITED_AT = "2026-08-21T00:00:00Z";

// The gate row of the contract's Disposition gate for plan #1, with the installed `docks-kit`.
const GATE_COMMAND = `(: "\${R:?reviewed head}" "\${S:?export blob}" "\${K:?code round}"; D=$(git rev-parse --git-path docks-review) && docks-kit plan dispositions ${PLAN} --export "$D/plan-${PLAN}-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-${PLAN}-results.txt")`;

interface PlanCells {
  readonly doneWhen?: string;
  readonly expected?: string;
  readonly edit?: (body: string) => string;
}

// Plan #1 as a raw issue body, with the ultra-yolo line, one step, the Acceptance row `pass_a`, and `verification` as its
// Verification Results. With the gated Goal, it also has the finding inventory and the Dispositions list of #2 and the
// gate row; an ungated plan has neither.
function planBody(
  goal: string,
  verification: string,
  { doneWhen = "`pass_a` passes", expected = "Exit 0", edit = (body) => body }: PlanCells = {},
): string {
  const gated = goal === GOAL;
  return edit(
    [
      "<!-- plan-contract: v5 -->",
      "",
      "## Goal",
      "",
      goal,
      "",
      ULTRA_LINE,
      "",
      "Mode: plan-and-implement",
      "",
      "## Research",
      "",
      "The parser loses mixed-case records.",
      "",
      ...(gated
        ? [
            "### Finding inventory",
            "",
            "- `#2-1` The parser keeps the case of a record.",
            "",
            "### Dispositions",
            "",
            "- `#2-1` fixed: pass_a",
            "",
          ]
        : []),
      "## Steps",
      "",
      "| # | Id | Task | Files | Depends | Effect | Status | Done when |",
      "|---:|---|---|---|---|---|---|---|",
      `| 1 | fix_parser | Fix the parser | src/parser.mjs | - | local | done | ${doneWhen} |`,
      "",
      "## Acceptance",
      "",
      "| ID | Command | Expected |",
      "|---|---|---|",
      `| pass_a | \`true\` | ${expected} |`,
      ...(gated ? [`| gate | \`${GATE_COMMAND}\` | Exit 0 |`] : []),
      "",
      "## Do not touch",
      "",
      "Release tooling.",
      "",
      "## Open questions",
      "",
      "None.",
      "",
      "## Verification Results",
      "",
      verification,
      "",
    ].join("\n"),
  );
}

// The Git blob ID of `text`, as `git hash-object --no-filters` gives it in a SHA-1 repository.
function blobOf(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * One case: the scratch repository, the grant comment, its binding (`<id>:<sha256 of the posted body>`), and its
 * verified record line; the reviewed export, its blob, and the results file of the disposition replay; the comment
 * that the filing read shows as edited, if any, and the older timeline nodes that only the filing read shows; and the
 * evidence and Checklist file that a case changes.
 */
type Landing = {
  readonly context: PlanCliContext;
  readonly grant: string;
  readonly hash: string;
  readonly verified: string;
  readonly exportFile: string;
  readonly blob: string;
  readonly resultsFile: string;
  readonly thread: ReadonlyArray<string>;
  readonly record: string;
  readonly checklistFile: string;
  edited: string | undefined;
  history: Array<unknown>;
  assignees: Array<unknown>;
  evidence: Evidence;
  checklist: string;
};

// A trusted comment of the plan's history before the fixture's thread, which only the filing read shows.
const historyComment = (id: number, body: string): unknown => ({
  __typename: "IssueComment",
  fullDatabaseId: String(id),
  author: { login: ACTOR },
  createdAt: "2026-01-01T00:00:00Z",
  lastEditedAt: null,
  body,
});

// Its finding quotes a decision field: review block text is no evidence, so the cases that answer it still pass.
const PLAN_ROUND_3 =
  "### Plan review round 3\n\nPlan-review: pass\n\n- [LOW] goal_fit - The response quotes `Plan pass: item 3, round 3`.";
const FILING_RESPONSE = "#### Manager response to round 3\n\nPlan pass: item 3, round 3";

// Plan #1 whose Goal is `goal`, gated by default, with a grant and the verified record of that grant in Verification
// Results, on branch 369-land at the root commit HEAD of a checkout whose origin is the fixture repository. The passing
// plan review of round 1 names the reviewed export, which equals the live body, in a receipt after `before`, the text
// between the review's last block and that line. A gated plan also has its plan pass and code pass of round 1 with
// their responses and records, and the review folder holds the results file with the status of `pass_a`. An ungated
// plan has no gated-only record and no results file, and its pull request closes and links only #1. The call log then
// holds only what the case runs.
function landing(goal: string = GOAL, before = "\n\n", cells: PlanCells = {}): Landing {
  const gated = goal === GOAL;
  const context = planCliContext();
  context.git("checkout", "--quiet", "--orphan", BRANCH);
  context.gitAt(`@${COMMIT_TIME}`, "commit", "--quiet", "--allow-empty", "-m", "land");
  expect(context.git("rev-parse", "HEAD"), "the fixed root commit").toBe(HEAD);
  context.git("remote", "add", "origin", `https://${HOST}/${NWO}.git`);
  const plan = context.stubPlan(planBody(goal, "Not run.", cells), "Land the helpers", {
    labels: ["plan", "plan:drafting"],
  });
  expect(plan).toBe(PLAN);
  const grant = postUltra(context, plan, "none");
  const event = context.issue(plan).comments?.find((comment) => String(comment.id) === grant);
  if (event === undefined) throw new Error(`plan #${plan} has no comment ${grant}`);
  const start = /^Run start: (.+)$/m.exec(event.body)?.[1];
  const verified = `Verified grant: comment ${grant}, run start ${start}`;
  const text = planBody(goal, verified, cells);
  context.updateIssue(plan, (entry) => {
    entry.body = text;
  });
  const folder = join(context.scratch, ".git", "docks-review");
  mkdirSync(folder, { recursive: true });
  const exportFile = join(folder, `plan-${PLAN}-reviewed.md`);
  writeFileSync(exportFile, text);
  const blob = blobOf(text);
  const review = `### Plan review round 1\n\nPlan-review: pass\n\nNone.${before}Reviewed export: plan-review round 1 blob ${blob}`;
  const gatedRecords = [
    "#### Manager response to round 1\n\nPlan pass: item 1, round 1",
    "Plan pass: item 1, round 1",
    `### Code review round 1\n\nCode-review: pass\n\nNone.\n\nReviewed head: ${HEAD} base tip ${HEAD}`,
    `#### Manager response to round 1\n\nLanding: Code pass item 1, reviewed head ${HEAD}`,
    `Landing: Code pass item 1, reviewed head ${HEAD}\nReviewed plan: blob ${blob}`,
  ];
  const thread = [review, ...(gated ? gatedRecords : [])].map((comment) =>
    post(context, plan, comment),
  );
  const resultsFile = join(folder, `dispositions-${PLAN}-results.txt`);
  if (gated)
    writeFileSync(
      resultsFile,
      `results for plan #${PLAN} head ${HEAD} export ${blob} code round 1\npass_a 0\n`,
    );
  const evidence = passingEvidence();
  if (!gated) {
    const body = summaryBody(CHECKLIST_ITEMS, [`Closes #${PLAN}`]);
    evidence.prBranch = json(prBranch({ body }));
    evidence.prBody = json({ body });
    evidence.links = json(linkedIssues({ numbers: [PLAN] }));
  }
  context.updateState((state) => {
    state.calls = [];
  });
  return {
    context,
    grant,
    hash: createHash("sha256").update(event.body).digest("hex"),
    verified,
    exportFile,
    blob,
    resultsFile,
    thread,
    record: join(folder, `land-${PR}.record`),
    // Inside `.git`, so the checkout stays clean for the disposition replay.
    checklistFile: join(context.scratch, ".git", "checklist.md"),
    edited: undefined,
    history: [],
    assignees: [{ login: ACTOR }],
    evidence,
    checklist: `${CHECKLIST_ITEMS.join("\n")}\n`,
  };
}

// The filing read of gate 6 as GitHub answers it now: the plan URL, its one assigned actor, and every comment, the
// comment `land.edited` with an edit time.
function filingReply(land: Landing): Reply {
  const nodes = (land.context.issue(PLAN).comments ?? []).map((comment) => ({
    __typename: "IssueComment",
    fullDatabaseId: String(comment.id),
    author: { login: typeof comment.author === "string" ? comment.author : ACTOR },
    createdAt: comment.createdAt,
    lastEditedAt: String(comment.id) === land.edited ? EDITED_AT : null,
    body: comment.body,
  }));
  return json({
    data: {
      repository: {
        issue: {
          url: `https://${HOST}/${NWO}/issues/${PLAN}`,
          assignedActors: { totalCount: land.assignees.length, nodes: land.assignees },
          timelineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [...land.history, ...nodes],
          },
        },
      },
    },
  });
}

// The same pushed body for gate 1 and gate 3.
function setBody(land: Landing, body: string): void {
  land.evidence.prBranch = json(prBranch({ body }));
  land.evidence.prBody = json({ body });
}

// Run land-check with git isolated from the host configuration, as the disposition replay needs, in the working folder
// `cwd`, the scratch checkout by default; a flag set to null is left out.
function landCheckArgs(
  land: Landing,
  flags: Readonly<Record<string, string | null>> = {},
): Array<string> {
  writeFileSync(land.checklistFile, land.checklist);
  const filing = filingReply(land);
  land.context.updateState((state) => {
    state.recorded = recordedReplies(land, filing);
  });
  const values: Record<string, string | null> = {
    "--pr": String(PR),
    "--run": String(RUN),
    "--attempt": "1",
    "--head": HEAD,
    "--base": BASE,
    "--workflow": WORKFLOW,
    "--checklist": land.checklistFile,
    "--grant": `${land.grant}:${land.hash}`,
    "--export": land.exportFile,
    "--export-blob": land.blob,
    "--round": "1",
    "--results": land.resultsFile,
    ...flags,
  };
  return [
    "land-check",
    String(PLAN),
    ...Object.entries(values).flatMap(([flag, value]) => (value === null ? [] : [flag, value])),
  ];
}

function landCheckCli(
  land: Landing,
  flags: Readonly<Record<string, string | null>> = {},
  cwd?: string,
): PlanResult {
  const args = landCheckArgs(land, flags);
  const lockBin = join(land.context.scratch, ".git", "gh-lock-bin");
  mkdirSync(lockBin, { recursive: true });
  const lockedGh = join(lockBin, "gh");
  const lockFile = join(lockBin, "gh.flock");
  const lockDir = join(lockBin, "gh.lock");
  writeFileSync(
    lockedGh,
    [
      "#!/bin/sh",
      `if command -v flock >/dev/null 2>&1; then exec flock ${shellQuote(lockFile)} ${shellQuote(GH_STUB)} "$@"; fi`,
      `lock=${shellQuote(lockDir)}`,
      'while ! mkdir "$lock" 2>/dev/null; do sleep 0.005; done',
      "trap 'rmdir \"$lock\" 2>/dev/null' EXIT INT TERM",
      "status=0",
      `${shellQuote(GH_STUB)} "$@" || status=$?`,
      'rmdir "$lock" 2>/dev/null',
      "trap - EXIT INT TERM",
      'exit "$status"',
      "",
    ].join("\n"),
  );
  chmodSync(lockedGh, 0o755);
  return land.context.runWithEnv(
    {
      cwd,
      expectedGh: lockedGh,
      env: { PATH: `${lockBin}${delimiter}${land.context.env["PATH"] ?? ""}` },
    },
    ...args,
  );
}

function landCheck(
  land: Landing,
  flags: Readonly<Record<string, string | null>> = {},
  cwd?: string,
): Promise<PlanResultLike> {
  return runPlanInProcess(land.context, landCheckArgs(land, flags), { cwd });
}

// The ok line of each gate, with its number, for a run whose required check ran in `attempt`.
function gateLines(land: Landing, attempt = 1): ReadonlyArray<readonly [number, string]> {
  return [
    [1, `gate 1 branch: ok ${BRANCH} pull request ${PR} head ${HEAD} base ${BASE}`],
    [
      2,
      `gate 2 checks: ok run ${RUN} attempt ${attempt} ${CHECK} test merge ${TEST_MERGE} mergeStateStatus CLEAN`,
    ],
    [3, `gate 3 checklist: ok ${CHECKLIST_ITEMS.length} items ticked`],
    [4, `gate 4 rule: ok ${CHECK} strict in ruleset ${RULESET}`],
    [5, `gate 5 ruleset: ok ${RULESET} active, bypass never`],
    [
      6,
      `gate 6 dispositions: ok 1 of 1 IDs and parts fixed or rejected, links ${NWO.toLowerCase()}#${PLAN}, ${CLOSES}, no merge queue`,
    ],
    [7, `gate 7 target: ok head ${HEAD} base ${BASE} on ${DEFAULT}`],
    [8, `gate 8 grant: ok in force (ultra-yolo) by comment ${land.grant}`],
  ];
}

// The ok lines of the gates before `gate`.
function linesBefore(land: Landing, gate: number): Array<string> {
  return gateLines(land)
    .filter(([number]) => number < gate)
    .map(([, line]) => line);
}

const ALL_GATES_HOLD = `land-check: all gates hold; send the REST merge with sha=${HEAD}, then run land-confirm --pr ${PR} --merge <merge-sha> --base ${BASE} --head ${HEAD}`;

// The record of pull request 7 that land-check writes for land-confirm: once gate 1 holds with the path `question`,
// and after gate 8 with `unattended`.
const recordText = (path: "question" | "unattended"): string =>
  [
    `host ${HOST}`,
    `repository ${NWO}`,
    `default ${DEFAULT}`,
    `pull request ${PR}`,
    `head ${HEAD}`,
    `base ${BASE}`,
    `path ${path}`,
    "",
  ].join("\n");

// land-check reads; it never merges.
function expectNoMerge(context: PlanCliContext): void {
  const merges = context
    .loadState()
    .calls.filter(
      (call) =>
        call.some((argument) => argument.includes(`pulls/${PR}/merge`)) ||
        (call[0] === "pr" && call[1] === "merge"),
    );
  expect(merges).toStrictEqual([]);
}

// The gate lines before `gate` and the one failure line on stderr. A stop that asks the merge question after gate 1
// keeps the record of the question path for land-confirm; every other stop leaves no record.
function expectStop(
  land: Landing,
  result: PlanResultLike,
  gate: number,
  reason: string,
  action: string,
): void {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe(
    linesBefore(land, gate)
      .map((line) => `${line}\n`)
      .join(""),
  );
  expect(result.stderr).toBe(
    `land-check: gate ${gate} ${GATES[gate]} failed: ${reason}; ${action}\n`,
  );
  if (action === ASK && gate > 1)
    expect(readFileSync(land.record, "utf8")).toBe(recordText("question"));
  else expect(existsSync(land.record), "no record").toBe(false);
  expectNoMerge(land.context);
}

// A land-check run that refuses its arguments before any read.
function expectRefusal(land: Landing, result: PlanResultLike, reason: string): void {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(`land-check: refused: ${reason}; ask the merge question\n`);
  expect(land.context.loadState().calls).toStrictEqual([]);
  expect(existsSync(land.record), "no record").toBe(false);
  expectNoMerge(land.context);
}

const outsideGrammar = (body: string, line: string): string =>
  `body line ${lineOf(body, line)} is outside the grammar`;

// A case that changes the evidence with `arrange`, which returns the reason of the failure at `gate`, and runs
// land-check with the flags that `flags` gives for the case.
function stopCase(
  title: string,
  gate: number,
  action: string,
  arrange: (land: Landing) => string,
  flags: (land: Landing) => Readonly<Record<string, string | null>> = () => ({}),
): void {
  it(
    title,
    async () => {
      const land = landing();
      const reason = arrange(land);
      expectStop(land, await landCheck(land, flags(land)), gate, reason, action);
    },
    SPAWN_TIMEOUT_MS,
  );
}

// A case whose pushed body is `change(summaryBody())`; `reason` gets that body.
function bodyCase(
  title: string,
  change: (body: string) => string,
  reason: (body: string) => string,
): void {
  stopCase(title, 3, ASK, (land) => {
    const body = change(summaryBody());
    setBody(land, body);
    return reason(body);
  });
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("land-check", () => {
  it(
    "passes gate 6 on a gated plan with a Files path added after the reviewed export",
    async () => {
      const land = landing();
      // An added Files path needs no plan-review round (contract, Phases and review comments), so the replay takes it.
      land.context.updateIssue(PLAN, (entry) => {
        entry.body = entry.body.replace("| src/parser.mjs |", "| src/parser.mjs, src/format.mjs |");
      });
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.split("\n")).toContain(gateLines(land)[5][1]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "passes a re-run attempt 2",
    async () => {
      const land = landing();
      reRun(land);
      const result = await landCheck(land, RERUN_FLAGS);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(
        [...gateLines(land, 2).map(([, line]) => line), ALL_GATES_HOLD, ""].join("\n"),
      );
      expect(land.context.loadState().recorded, "every recorded read ran once").toStrictEqual([]);
      expect(readFileSync(land.record, "utf8")).toBe(recordText("unattended"));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "passes all gates and writes the record",
    () => {
      const land = landing();
      const result = landCheckCli(land);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe([...linesBefore(land, 9), ALL_GATES_HOLD, ""].join("\n"));
      expect(readFileSync(land.record, "utf8")).toBe(recordText("unattended"));
      expect(statSync(land.record).mode & 0o777).toBe(0o600);
      const state = land.context.loadState();
      expect(state.recorded, "every recorded read ran once").toStrictEqual([]);
      const graphqlCalls = state.calls.filter(
        ([group, command]) => group === "api" && command === "graphql",
      );
      expect(graphqlCalls.length).toBeGreaterThan(2);
      for (const call of graphqlCalls) {
        const pair = (flag: string, value: string): boolean =>
          call.some((argument, index) => argument === flag && call[index + 1] === value);
        expect(pair("--hostname", HOST), call.join(" ")).toBe(true);
        expect(pair("-f", `owner=${OWNER}`), call.join(" ")).toBe(true);
        // The filing read of the contract names the repository as `repo`.
        expect(pair("-f", `name=${NAME}`) || pair("-f", `repo=${NAME}`), call.join(" ")).toBe(true);
      }
      // Gate 6 runs after the ruleset read of gate 5: the filing read, then the GraphQL reads of the disposition
      // replay, then the linked-issue read. The target read of gate 7 and the default branch read follow, and the
      // GraphQL reads of gate 8 come last.
      const index = (args: ReadonlyArray<string>): number =>
        state.calls.findIndex((call) => JSON.stringify(call) === JSON.stringify(args));
      const graphqlBetween = (from: number, to: number): boolean =>
        state.calls
          .slice(from + 1, to)
          .some(([group, command]) => group === "api" && command === "graphql");
      const filing = index(FILING_READ);
      const links = index(LINKED_ISSUES_READ);
      expect(index(RULESET_READ)).toBeGreaterThanOrEqual(0);
      expect(index(RULESET_READ)).toBeLessThan(filing);
      expect(graphqlBetween(index(RULESET_READ), filing), "the gate 6 snapshot").toBe(true);
      expect(graphqlBetween(filing, links), "the replay reads").toBe(true);
      expect(links).toBeLessThan(index(TARGET_READ));
      expect(
        graphqlBetween(index(TARGET_READ), state.calls.length),
        "the gate 8 reads follow the target read",
      ).toBe(true);
      expectNoMerge(land.context);
    },
    SPAWN_TIMEOUT_MS,
  );

  const gateCases: ReadonlyArray<readonly [number, string, string, (land: Landing) => string]> = [
    [
      1,
      "a push URL of another repository",
      BLOCK,
      (land) => {
        land.context.git(
          "remote",
          "set-url",
          "--add",
          "--push",
          "origin",
          `https://${HOST}/${NWO}.git`,
        );
        land.context.git(
          "remote",
          "set-url",
          "--add",
          "--push",
          "origin",
          `https://${HOST}/${OWNER}/other.git`,
        );
        return "the push URLs of origin do not name one repository";
      },
    ],
    [
      2,
      "a failed Full CI check run",
      BACK,
      (land) => {
        // An earlier record goes away before the first gate.
        mkdirSync(join(land.context.scratch, ".git", "docks-review"), {
          recursive: true,
          mode: 0o700,
        });
        writeFileSync(land.record, "host github.com\n", { mode: 0o600 });
        land.evidence.checkRuns = json(checkRuns(checkRun({ conclusion: "failure" })));
        return `check run ${CHECK_JOB} reads completed failure, not completed success`;
      },
    ],
    [
      3,
      "an unticked item",
      ASK,
      (land) => {
        const items = CHECKLIST_ITEMS.map((item, index) =>
          index === 1 ? item.replace("- [x] ", "- [ ] ") : item,
        );
        setBody(land, summaryBody(items));
        land.checklist = `${items.join("\n")}\n`;
        return "Checklist item 2 is not ticked";
      },
    ],
    [
      4,
      "a rule without the strict policy",
      ASK,
      (land) => {
        land.evidence.rules = json(rules({ strict: false }));
        land.evidence.rulesAgain = json(rules({ strict: false }));
        return `the rule of ruleset ${RULESET} is not strict`;
      },
    ],
    [
      5,
      "a ruleset that the user can bypass",
      ASK,
      (land) => {
        land.evidence.ruleset = json(ruleset("always"));
        return `ruleset ${RULESET} reads enforcement active, bypass always`;
      },
    ],
    [
      7,
      "a new default branch of the repository",
      BACK,
      (land) => {
        land.evidence.repoView = json({ defaultBranchRef: { name: "release" } });
        return `the repository default is release, not ${DEFAULT}`;
      },
    ],
    [
      7,
      "a base branch list",
      BACK,
      (land) => {
        land.evidence.prTarget = json({
          headRefOid: HEAD,
          baseRefName: [DEFAULT],
          baseRefOid: BASE,
        });
        return `pull request ${PR} has base branch ["${DEFAULT}"], not ${DEFAULT}`;
      },
    ],
    [
      8,
      "a revocation after the grant",
      ENDED,
      (land) => {
        const revoked = post(land.context, PLAN, "Delegation revoked");
        land.context.updateState((state) => {
          state.calls = [];
        });
        return `the plan reads "grant: ended by revocation comment ${revoked}", not "grant: in force (ultra-yolo) by comment ${land.grant}"`;
      },
    ],
  ];
  it.each(gateCases)(
    "stops at gate %i: %s",
    async (gate, _name, action, arrange) => {
      const land = landing();
      const reason = arrange(land);
      expectStop(land, await landCheck(land), gate, reason, action);
    },
    SPAWN_TIMEOUT_MS,
  );

  stopCase("blocks the plan on a remote group named origin", 1, BLOCK, (land) => {
    land.context.git("config", "remotes.origin", "origin");
    return "origin is also a remote group";
  });

  stopCase("blocks the plan when another open pull request closes the plan", 1, BLOCK, (land) => {
    land.evidence.issueLinks = json(issueLinks({ closers: [PR, 8] }));
    return `#${PLAN} has open closing pull requests ${PR}, 8, not ${PR}`;
  });

  stopCase("blocks the plan when the issue links another branch", 1, BLOCK, (land) => {
    land.evidence.issueLinks = json(issueLinks({ branches: ["other-branch"] }));
    return `#${PLAN} links branch other-branch, not ${BRANCH}`;
  });

  stopCase("asks for two linked branches", 1, ASK, (land) => {
    land.evidence.issueLinks = json(issueLinks({ branches: [BRANCH, "other-branch"] }));
    return `#${PLAN} links 2 branches`;
  });

  stopCase("goes back to landing when the pull request base is not --base", 1, BACK, (land) => {
    land.evidence.prBranch = json(prBranch({ base: OTHER }));
    return `pull request ${PR} has base ${OTHER}, not ${BASE}`;
  });

  stopCase("goes back to landing when the log names another base", 2, BACK, (land) => {
    land.evidence.log = { stdout: jobLog({ base: OTHER }) };
    return `job ${REQUEST_JOB} logs base ${OTHER}, not ${BASE}`;
  });

  stopCase("goes back to landing when the test merge commit has other parents", 2, BACK, (land) => {
    land.evidence.testMerge = json(commit(TEST_MERGE, [BASE, OTHER]));
    return `test merge ${TEST_MERGE} has parents ${BASE} ${OTHER}, not ${BASE} ${HEAD}`;
  });

  stopCase("goes back to landing when GitHub reports BEHIND", 2, BACK, (land) => {
    land.evidence.prChecks = json(prChecks({ mergeStateStatus: "BEHIND" }));
    return "mergeStateStatus is BEHIND";
  });

  stopCase("asks for a run with a second attempt", 2, ASK, (land) => {
    land.evidence.run = json(workflowRun({ attempt: 2 }));
    return `run ${RUN} has attempt 2, not 1`;
  });

  stopCase("asks for a skipped job", 2, ASK, (land) => {
    land.evidence.jobs = json(jobs(job(202, "lint", [], "skipped")));
    return "job 202 lint reads skipped, not success";
  });

  stopCase("asks for two Full CI check runs on the head", 2, ASK, (land) => {
    land.evidence.checkRuns = json(checkRuns(checkRun(), checkRun({ id: 202 })));
    return `check run 202 is no ${CHECK} job of an earlier attempt of run ${RUN}`;
  });

  stopCase(
    "goes back to landing when no Full CI check run is a job of the attempt",
    2,
    BACK,
    (land) => {
      land.evidence.checkRuns = json(checkRuns(checkRun({ id: 999 })));
      return `no ${CHECK} check run of the head is a job of attempt 1 of run ${RUN}`;
    },
  );

  // A run that has not finished holds a pending check: the branch goes back to landing.
  it.each(["queued", "in_progress", "waiting", "pending", "requested"])(
    "goes back to landing on a %s run",
    async (status) => {
      const land = landing();
      land.evidence.run = json({ ...workflowRun(), status });
      expectStop(land, await landCheck(land), 2, `run ${RUN} reads ${status}, not completed`, BACK);
    },
    SPAWN_TIMEOUT_MS,
  );

  // Each field of the `no-runner` record of the ci-speed reference: a failed job of an earlier attempt that differs in
  // one of them, or lacks one, may have run a step of the candidate.
  it.each([
    { label: "with a runner", change: (failed: Record<string, unknown>) => (failed.runner_id = 7) },
    {
      label: "with a step",
      change: (failed: Record<string, unknown>) => (failed.steps = [step("Set up job", 1)]),
    },
    {
      label: "with a null runner_id",
      change: (failed: Record<string, unknown>) => (failed.runner_id = null),
    },
    {
      label: "without runner_id",
      change: (failed: Record<string, unknown>) => delete failed.runner_id,
    },
    {
      label: "with a runner name",
      change: (failed: Record<string, unknown>) => (failed.runner_name = "GitHub Actions 7"),
    },
    {
      label: "with a runner group",
      change: (failed: Record<string, unknown>) => (failed.runner_group_name = "GitHub Actions"),
    },
    {
      label: "with a runner group id",
      change: (failed: Record<string, unknown>) => (failed.runner_group_id = 3),
    },
    {
      label: "with null steps",
      change: (failed: Record<string, unknown>) => (failed.steps = null),
    },
    {
      label: "without steps",
      change: (failed: Record<string, unknown>) => delete failed.steps,
    },
  ])(
    "asks for an earlier failed job $label",
    async ({ change }) => {
      const land = landing();
      reRun(land, (first) => {
        change(first.jobs[1]);
      });
      expectStop(
        land,
        await landCheck(land, RERUN_FLAGS),
        2,
        `job ${PORTABLE_JOB} ${PORTABLE} of attempt 1 reads cancelled without the no-runner record`,
        ASK,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // The aggregate is excused only beside a producer that failed without a runner in the same attempt.
  stopCase(
    "asks for an earlier failed Full CI job alone",
    2,
    ASK,
    (land) => {
      reRun(land, (first) => {
        first.jobs[1] = job(PORTABLE_JOB, PORTABLE, CHECK_STEPS);
      });
      return `job ${CHECK_JOB} ${CHECK} of attempt 1 reads failure without the no-runner record`;
    },
    () => RERUN_FLAGS,
  );

  // The job that records the candidate never qualifies, also without a runner.
  stopCase(
    "asks for an earlier cancelled request job",
    2,
    ASK,
    (land) => {
      reRun(land, (first) => {
        first.jobs[0] = job(REQUEST_JOB, "request", [], "cancelled", 1, NO_RUNNER);
      });
      return `job ${REQUEST_JOB} request of attempt 1 records the candidate and reads cancelled`;
    },
    () => RERUN_FLAGS,
  );

  // Every attempt was started by the actor of the latest ready event, as its actor and as its triggering actor.
  it.each(["actor", "triggering_actor"])(
    "asks for an earlier attempt with another %s",
    async (field) => {
      const land = landing();
      reRun(land, (first) => {
        first.run = { ...first.run, [field]: { login: "someone-else" } };
      });
      expectStop(
        land,
        await landCheck(land, RERUN_FLAGS),
        2,
        `the ready actor ${ACTOR} did not start attempt 1 of run ${RUN}`,
        ASK,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  stopCase(
    "asks for an incomplete earlier job list",
    2,
    ASK,
    (land) => {
      reRun(land, (first) => {
        first.total = first.jobs.length + 1;
      });
      return `the jobs of attempt 1 of run ${RUN} are incomplete`;
    },
    () => RERUN_FLAGS,
  );

  // A check run of an earlier attempt is a job of this run, in its check suite.
  it.each([
    {
      label: "another link",
      change: (stray: Record<string, unknown>) =>
        (stray.details_url = `https://${HOST}/${OWNER}/other/actions/runs/${RUN}/job/${CHECK_JOB}`),
    },
    {
      label: "another check suite",
      change: (stray: Record<string, unknown>) => (stray.check_suite = { id: CHECK_SUITE + 1 }),
    },
  ])(
    "asks for an earlier Full CI check run with $label",
    async ({ change }) => {
      const land = landing();
      reRun(land);
      const stray = checkRun({ conclusion: "failure" });
      change(stray);
      land.evidence.checkRuns = json(checkRuns(checkRun({ id: RERUN_CHECK_JOB }), stray));
      expectStop(
        land,
        await landCheck(land, RERUN_FLAGS),
        2,
        `check run ${CHECK_JOB} is no ${CHECK} job of an earlier attempt of run ${RUN}`,
        ASK,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "passes a re-run attempt 3",
    async () => {
      const land = landing();
      reRunThree(land);
      const result = await landCheck(land, { "--attempt": "3" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(
        [...gateLines(land, 3).map(([, line]) => line), ALL_GATES_HOLD, ""].join("\n"),
      );
      expect(land.context.loadState().recorded, "every recorded read ran once").toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    { label: "attempt 1", repeated: CHECK_JOB, attempt: 1 },
    { label: "the verified attempt", repeated: THIRD_CHECK_JOB, attempt: 3 },
  ])(
    "asks for an attempt 2 that repeats the Full CI job ID of $label",
    async ({ repeated, attempt }) => {
      const land = landing();
      reRunThree(land, repeated);
      expectStop(
        land,
        await landCheck(land, { "--attempt": "3" }),
        2,
        `attempt 2 of run ${RUN} repeats ${CHECK} job ${repeated} of attempt ${attempt}`,
        ASK,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a failed earlier run",
      attempts: 1,
      change: (earlier: EarlierRun) => {
        earlier.run.actor = { login: "someone-else" };
        earlier.run.triggering_actor = { login: "another-one" };
      },
    },
    { label: "two failed attempts of an earlier run", attempts: 2, change: () => undefined },
  ])(
    "passes a run of the latest ready event beside $label",
    async ({ attempts, change }) => {
      const land = landing();
      earlierRun(land, change, attempts);
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(
        [...gateLines(land).map(([, line]) => line), ALL_GATES_HOLD, ""].join("\n"),
      );
      expect(land.context.loadState().recorded, "every recorded read ran once").toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  for (const { label, change, fact } of [
    {
      label: "was created after the latest ready event",
      change: (earlier: EarlierRun) => (earlier.run.created_at = LATE_AT),
      fact: "was not created before the latest ready event",
    },
    {
      label: "started its latest attempt after the latest ready event",
      change: (earlier: EarlierRun) => (earlier.attempt.run_started_at = LATE_AT),
      fact: "did not create and start attempt 1 before the latest ready event",
    },
    {
      label: "has no readable latest attempt",
      change: (earlier: EarlierRun) => delete earlier.attempt.run_started_at,
      fact: "has no readable times for attempt 1",
    },
    {
      label: "has another workflow path",
      change: (earlier: EarlierRun) => (earlier.run.path = ".github/workflows/other.yml"),
      fact: `has path .github/workflows/other.yml, not ${WORKFLOW}`,
    },
    {
      label: "has another workflow id",
      change: (earlier: EarlierRun) => (earlier.run.workflow_id = 1),
      fact: `has workflow_id 1, not ${WORKFLOW_ID}`,
    },
    {
      label: "lists another pull request",
      change: (earlier: EarlierRun) =>
        (earlier.run.pull_requests = [{ ...pullRequestEntry(), number: 8 }]),
      fact: `lists pull request 8, not ${PR}`,
    },
    {
      label: "lists a second pull request",
      change: (earlier: EarlierRun) =>
        (earlier.run.pull_requests = [pullRequestEntry(), { ...pullRequestEntry(), number: 8 }]),
      fact: `lists 2 pull requests, not only pull request ${PR}`,
    },
    {
      label: "lists the pull request of another base repository",
      change: (earlier: EarlierRun) =>
        (earlier.run.pull_requests = [
          { ...pullRequestEntry(), base: { ref: DEFAULT, sha: BASE, repo: { id: 5 } } },
        ]),
      fact: `lists pull request ${PR} of base repository 5, not ${REPOSITORY_ID}`,
    },
    {
      label: "lists the pull request at another head",
      change: (earlier: EarlierRun) =>
        (earlier.run.pull_requests = [
          { ...pullRequestEntry(), head: { ref: BRANCH, sha: OTHER, repo: { id: REPOSITORY_ID } } },
        ]),
      fact: `lists pull request ${PR} at head ${OTHER}, not ${HEAD}`,
    },
    {
      label: "has another head",
      change: (earlier: EarlierRun) => (earlier.run.head_sha = OTHER),
      fact: `has head ${OTHER}, not ${HEAD}`,
    },
    {
      label: "has a push event",
      change: (earlier: EarlierRun) => (earlier.run.event = "push"),
      fact: "has event push, not pull_request",
    },
    {
      label: "holds the check run in another check suite",
      change: (earlier: EarlierRun) =>
        (earlier.checks[0].checkRun.check_suite = { id: EARLIER_SUITE - 1 }),
      fact: `has check suite ${EARLIER_SUITE}, not ${EARLIER_SUITE - 1}`,
    },
    {
      label: "lacks a check suite id",
      change: (earlier: EarlierRun) => {
        delete earlier.run.check_suite_id;
        delete earlier.checks[0].checkRun.check_suite;
      },
      fact: "has no valid check_suite_id",
    },
    {
      label: "links a job with another id than the check run",
      change: (earlier: EarlierRun) =>
        (earlier.checks[0].checkRun.details_url = jobUrl(EARLIER_RUN, EARLIER_JOB + 1)),
      fact: `is linked with job ${EARLIER_JOB + 1}`,
    },
    {
      label: "returns a job of another run",
      change: (earlier: EarlierRun) => (earlier.checks[0].job.run_id = 98),
      fact: `has no ${CHECK} job ${EARLIER_JOB}`,
    },
    {
      label: "created its latest attempt after the latest ready event",
      change: (earlier: EarlierRun) => (earlier.attempt.created_at = LATE_AT),
      fact: "did not create and start attempt 1 before the latest ready event",
    },
    {
      label: "has no readable creation time of its latest attempt",
      change: (earlier: EarlierRun) => delete earlier.attempt.created_at,
      fact: "has no readable times for attempt 1",
    },
    {
      label: "was created at the latest ready event",
      change: (earlier: EarlierRun) => (earlier.run.created_at = READY_AT),
      fact: "was not created before the latest ready event",
    },
    {
      label: "started its latest attempt at the latest ready event",
      change: (earlier: EarlierRun) => (earlier.attempt.run_started_at = READY_AT),
      fact: "did not create and start attempt 1 before the latest ready event",
    },
    {
      label: "returns a job with another name",
      change: (earlier: EarlierRun) => (earlier.checks[0].job.name = "lint"),
      fact: `has no ${CHECK} job ${EARLIER_JOB}`,
    },
    {
      label: "returns a job at another head",
      change: (earlier: EarlierRun) => (earlier.checks[0].job.head_sha = OTHER),
      fact: `has no ${CHECK} job ${EARLIER_JOB}`,
    },
    {
      label: "returns a job of a later attempt",
      change: (earlier: EarlierRun) => (earlier.checks[0].job.run_attempt = 2),
      fact: `has no ${CHECK} job ${EARLIER_JOB}`,
    },
    {
      label: "returns a job without an attempt",
      change: (earlier: EarlierRun) => delete earlier.checks[0].job.run_attempt,
      fact: `has no ${CHECK} job ${EARLIER_JOB}`,
    },
    {
      label: "has another repository",
      change: (earlier: EarlierRun) => {
        earlier.run.repository = { id: 5 };
        earlier.run.pull_requests = [
          { ...pullRequestEntry(), base: { ref: DEFAULT, sha: BASE, repo: { id: 5 } } },
        ];
      },
      fact: `has repository 5, not ${REPOSITORY_ID}`,
    },
    {
      label: "reads a status in a list",
      change: (earlier: EarlierRun) => (earlier.run.status = ["completed"]),
      fact: 'reads ["completed"], not completed',
    },
    {
      label: "has its workflow id in a string",
      change: (earlier: EarlierRun) => (earlier.run.workflow_id = String(WORKFLOW_ID)),
      fact: "has no valid workflow_id",
    },
    {
      label: "has no valid attempt number",
      change: (earlier: EarlierRun) => (earlier.run.run_attempt = 0),
      fact: "has no valid run_attempt",
    },
  ])
    it(
      `asks for an earlier run that ${label}`,
      async () => {
        const land = landing();
        earlierRun(land, change);
        expectStop(land, await landCheck(land), 2, `${EARLIER_REFUSAL} ${fact}`, ASK);
      },
      SPAWN_TIMEOUT_MS,
    );

  for (const { label, change, attempts, reason } of [
    {
      label: "check run comes from another app",
      change: (earlier: EarlierRun) =>
        (earlier.checks[0].checkRun.app = { id: 1, slug: "github-actions" }),
      attempts: 1,
      reason: `check run ${EARLIER_JOB} comes from another app than the required one`,
    },
    {
      label: "check run comes from another app slug",
      change: (earlier: EarlierRun) =>
        (earlier.checks[0].checkRun.app = { id: APP, slug: "other-app" }),
      attempts: 1,
      reason: `check run ${EARLIER_JOB} comes from another app than the required one`,
    },
    {
      label: "second check run returns a job of another run",
      change: (earlier: EarlierRun) => (earlier.checks[1].job.run_id = 98),
      attempts: 2,
      reason: `check run ${EARLIER_JOB + 1} is no ${CHECK} job of an earlier run of pull request ${PR}: run ${EARLIER_RUN} has no ${CHECK} job ${EARLIER_JOB + 1}`,
    },
    {
      label: "check run has its id in a string",
      change: (earlier: EarlierRun) => (earlier.checks[0].checkRun.id = String(EARLIER_JOB)),
      attempts: 1,
      reason: `check run "${EARLIER_JOB}" has no valid id`,
    },
    {
      label: "check run has its id in a list",
      change: (earlier: EarlierRun) => (earlier.checks[0].checkRun.id = [EARLIER_JOB]),
      attempts: 1,
      reason: `check run [${EARLIER_JOB}] has no valid id`,
    },
  ])
    it(
      `asks for an earlier run whose ${label}`,
      async () => {
        const land = landing();
        earlierRun(land, change, attempts);
        expectStop(land, await landCheck(land), 2, reason, ASK);
      },
      SPAWN_TIMEOUT_MS,
    );

  for (const { label, id, shown } of [
    { label: "in a string", id: String(CHECK_JOB), shown: `"${CHECK_JOB}"` },
    { label: "in a list", id: [CHECK_JOB], shown: `[${CHECK_JOB}]` },
  ])
    it(
      `asks for an earlier-attempt check run with its id ${label}`,
      async () => {
        const land = landing();
        reRun(land);
        land.evidence.checkRuns = json(
          checkRuns(checkRun({ id: RERUN_CHECK_JOB }), {
            ...checkRun({ conclusion: "failure" }),
            id,
          }),
        );
        expectStop(
          land,
          await landCheck(land, RERUN_FLAGS),
          2,
          `check run ${shown} has no valid id`,
          ASK,
        );
      },
      SPAWN_TIMEOUT_MS,
    );

  stopCase("asks for an earlier run that returns a job with another id", 2, ASK, (land) => {
    earlierRun(land, (earlier) => (earlier.checks[0].job.id = EARLIER_JOB + 1));
    return `the response of actions/jobs/${EARLIER_JOB} names id ${EARLIER_JOB + 1}, not ${EARLIER_JOB}`;
  });

  it.each(["queued", "in_progress"])(
    "goes back to landing on an earlier run that reads %s",
    async (status) => {
      const land = landing();
      earlierRun(land, (earlier) => (earlier.run.status = status));
      expectStop(
        land,
        await landCheck(land),
        2,
        `${EARLIER_REFUSAL} reads ${status}, not completed`,
        BACK,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  for (const { label, change, fact } of [
    {
      label: "lists two pull requests",
      change: (run: Record<string, unknown>) =>
        (run.pull_requests = [pullRequestEntry(), { ...pullRequestEntry(), number: 8 }]),
      fact: `lists 2 pull requests, not only pull request ${PR}`,
    },
    {
      label: "lists the pull request of another base repository",
      change: (run: Record<string, unknown>) =>
        (run.pull_requests = [
          { ...pullRequestEntry(), base: { ref: DEFAULT, sha: BASE, repo: { id: 5 } } },
        ]),
      fact: `lists pull request ${PR} of base repository 5, not ${REPOSITORY_ID}`,
    },
    {
      label: "lists the pull request at another head",
      change: (run: Record<string, unknown>) =>
        (run.pull_requests = [
          { ...pullRequestEntry(), head: { ref: BRANCH, sha: OTHER, repo: { id: REPOSITORY_ID } } },
        ]),
      fact: `lists pull request ${PR} at head ${OTHER}, not ${HEAD}`,
    },
    {
      label: "lacks a check suite id",
      change: (run: Record<string, unknown>, land: Landing) => {
        delete run.check_suite_id;
        const stray: Record<string, unknown> = checkRun();
        delete stray.check_suite;
        land.evidence.checkRuns = json(checkRuns(stray));
      },
      fact: "has no valid check_suite_id",
    },
    {
      label: "lacks a workflow id",
      change: (run: Record<string, unknown>, land: Landing) => {
        delete run.workflow_id;
        land.evidence.workflow = json({ name: "CI", path: WORKFLOW, state: "active" });
      },
      fact: "has no valid workflow_id",
    },
    {
      label: "reads a status in a list",
      change: (run: Record<string, unknown>) => (run.status = ["completed"]),
      fact: 'reads ["completed"], not completed',
    },
    {
      label: "lacks a repository id",
      change: (run: Record<string, unknown>) => delete run.repository,
      fact: "has no valid repository.id",
    },
  ])
    it(
      `asks for a verified run that ${label}`,
      async () => {
        const land = landing();
        const run: Record<string, unknown> = workflowRun();
        change(run, land);
        land.evidence.run = json(run);
        expectStop(land, await landCheck(land), 2, `run ${RUN} ${fact}`, ASK);
      },
      SPAWN_TIMEOUT_MS,
    );

  for (const { label, arrange, flags } of [
    {
      label: "a run response with another id",
      arrange: (land: Landing) => {
        land.evidence.run = json({ ...workflowRun(), id: 103 });
        return `the response of actions/runs/${RUN} names id 103, not ${RUN}`;
      },
    },
    {
      label: "an attempt response with another run_attempt",
      arrange: (land: Landing) => {
        reRun(land, (first) => (first.run = { ...first.run, run_attempt: 2 }));
        return `the response of actions/runs/${RUN}/attempts/1 names run_attempt 2, not 1`;
      },
      flags: RERUN_FLAGS,
    },
    {
      label: "a job list entry of another run",
      arrange: (land: Landing) => {
        land.evidence.jobs = json(
          jobPage([
            { ...job(REQUEST_JOB, "request", REQUEST_STEPS), run_id: 102 },
            job(CHECK_JOB, CHECK, CHECK_STEPS),
          ]),
        );
        return `the response of actions/runs/${RUN}/attempts/1/jobs names run_id 102, not ${RUN}`;
      },
    },
    {
      label: "an earlier run response with another id",
      arrange: (land: Landing) => {
        earlierRun(land, (earlier) => (earlier.run.id = 98));
        return `the response of actions/runs/${EARLIER_RUN} names id 98, not ${EARLIER_RUN}`;
      },
    },
    {
      label: "a branch response with another name",
      arrange: (land: Landing) => {
        land.evidence.protection = json({ ...protection(), name: "other" });
        return `the response of branches/${DEFAULT} names name other, not ${DEFAULT}`;
      },
    },
    {
      label: "a check suite of another head",
      arrange: (land: Landing) => {
        land.evidence.headSuites = json({
          total_count: 7,
          check_suites: [{ id: 1, head_sha: OTHER }],
        });
        return `the response of commits/${HEAD}/check-suites?per_page=1 names head_sha ${OTHER}, not ${HEAD}`;
      },
    },
    {
      label: "a pull request view of another number",
      arrange: (land: Landing) => {
        land.evidence.prChecks = json({ ...prChecks(), number: 8 });
        return `the response of pull request ${PR} names number 8, not ${PR}`;
      },
    },
    {
      label: "a ready-event read of another pull request",
      arrange: (land: Landing) => {
        land.evidence.ready = json({
          data: {
            repository: {
              pullRequest: {
                number: 8,
                timelineItems: { nodes: [{ createdAt: READY_AT, actor: { login: ACTOR } }] },
              },
            },
          },
        });
        return `the response of the ready-event read names repository.pullRequest.number 8, not ${PR}`;
      },
    },
    {
      label: "a run response with a string id",
      arrange: (land: Landing) => {
        land.evidence.run = json({ ...workflowRun(), id: String(RUN) });
        return `the response of actions/runs/${RUN} names id "${RUN}", not ${RUN}`;
      },
    },
    {
      label: "a run response with an id object without toString",
      arrange: (land: Landing) => {
        land.evidence.run = json({ ...workflowRun(), id: { toString: null } });
        return `the response of actions/runs/${RUN} names id {"toString":null}, not ${RUN}`;
      },
    },
    {
      label: "an attempt response with another id",
      arrange: (land: Landing) => {
        reRun(land, (first) => (first.run = { ...first.run, id: 103 }));
        return `the response of actions/runs/${RUN}/attempts/1 names id 103, not ${RUN}`;
      },
      flags: RERUN_FLAGS,
    },
    {
      label: "an earlier attempt response with another run_attempt",
      arrange: (land: Landing) => {
        earlierRun(land, (earlier) => (earlier.attempt.run_attempt = 2));
        return `the response of actions/runs/${EARLIER_RUN}/attempts/1 names run_attempt 2, not 1`;
      },
    },
    {
      label: "a second Full CI job of one earlier attempt",
      arrange: (land: Landing) => {
        reRun(land, (first) => first.jobs.push(job(203, CHECK, CHECK_STEPS, "failure")));
        land.evidence.checkRuns = json(
          checkRuns(
            checkRun({ id: RERUN_CHECK_JOB }),
            checkRun({ conclusion: "failure" }),
            checkRun({ id: 203, conclusion: "failure" }),
          ),
        );
        return `check run 203 is a second ${CHECK} job of attempt 1 of run ${RUN}`;
      },
      flags: RERUN_FLAGS,
    },
    {
      label: "a second Full CI job of the verified attempt",
      arrange: (land: Landing) => {
        land.evidence.jobs = json(jobs(job(203, CHECK, CHECK_STEPS)));
        land.evidence.checkRuns = json(checkRuns(checkRun(), checkRun({ id: 203 })));
        return `check run 203 is a second ${CHECK} job of attempt 1 of run ${RUN}`;
      },
    },
    {
      label: "a job with a list conclusion",
      arrange: (land: Landing) => {
        land.evidence.jobs = json(
          jobPage([
            job(REQUEST_JOB, "request", REQUEST_STEPS),
            { ...job(CHECK_JOB, CHECK, CHECK_STEPS), conclusion: ["success"] },
          ]),
        );
        return `job ${CHECK_JOB} ${CHECK} reads ["success"], not success`;
      },
    },
    {
      label: "a workflow response without a valid id",
      arrange: (land: Landing) => {
        land.evidence.workflow = json({ name: "CI", path: WORKFLOW, state: "active" });
        return "workflow parity.yml has no valid id";
      },
    },
    {
      label: "a check run of another name",
      arrange: (land: Landing) => {
        land.evidence.checkRuns = json(checkRuns({ ...checkRun(), name: "full ci" }));
        return `the response of commits/${HEAD}/check-runs?check_name=Full%20CI&filter=all names name full ci, not ${CHECK}`;
      },
    },
    {
      label: "a check run at another head",
      arrange: (land: Landing) => {
        land.evidence.checkRuns = json(checkRuns({ ...checkRun(), head_sha: OTHER }));
        return `the response of commits/${HEAD}/check-runs?check_name=Full%20CI&filter=all names head_sha ${OTHER}, not ${HEAD}`;
      },
    },
    {
      label: "a job list entry of another attempt",
      arrange: (land: Landing) => {
        land.evidence.jobs = json(
          jobPage([
            job(REQUEST_JOB, "request", REQUEST_STEPS, "success", 2),
            job(CHECK_JOB, CHECK, CHECK_STEPS),
          ]),
        );
        return `the response of actions/runs/${RUN}/attempts/1/jobs names run_attempt 2, not 1`;
      },
    },
    {
      label: "a permission response of another login",
      arrange: (land: Landing) => {
        land.evidence.permission = json({
          ...permission(),
          user: { login: "someone-else", permissions: { push: true } },
        });
        return `the response of collaborators/${ACTOR}/permission names user.login someone-else, not ${ACTOR}`;
      },
    },
    {
      label: "an earlier attempt response with another id",
      arrange: (land: Landing) => {
        earlierRun(land, (earlier) => (earlier.attempt.id = 98));
        return `the response of actions/runs/${EARLIER_RUN}/attempts/1 names id 98, not ${EARLIER_RUN}`;
      },
    },
    {
      label: "a workflow response with another path",
      arrange: (land: Landing) => {
        land.evidence.workflow = json({
          id: WORKFLOW_ID,
          name: "CI",
          path: ".github/workflows/other.yml",
          state: "active",
        });
        return `the response of actions/workflows/parity.yml names path .github/workflows/other.yml, not ${WORKFLOW}`;
      },
    },
    {
      label: "a contents response with another path",
      arrange: (land: Landing) => {
        land.evidence.workflowFile = json({
          ...contents(workflowFile()),
          path: ".github/workflows/other.yml",
        });
        return `the response of contents/${WORKFLOW}?ref=${TEST_MERGE} names path .github/workflows/other.yml, not ${WORKFLOW}`;
      },
    },
    {
      label: "a test merge commit of another sha",
      arrange: (land: Landing) => {
        land.evidence.testMerge = json(commit(OTHER, [BASE, HEAD]));
        return `the response of commits/${TEST_MERGE} names sha ${OTHER}, not ${TEST_MERGE}`;
      },
    },
    {
      label: "a test merge status of another commit",
      arrange: (land: Landing) => {
        land.evidence.testMergeStatus = json(commitStatus(OTHER));
        return `the response of commits/${TEST_MERGE}/status names sha ${OTHER}, not ${TEST_MERGE}`;
      },
    },
    {
      label: "a head status page of another commit",
      arrange: (land: Landing) => {
        land.evidence.headStatus = json([commitStatus(OTHER)]);
        return `the response of commits/${HEAD}/status?per_page=100 names sha ${OTHER}, not ${HEAD}`;
      },
    },
    {
      label: "a test merge suite of another head",
      arrange: (land: Landing) => {
        land.evidence.testMergeSuites = json({
          total_count: 0,
          check_suites: [{ id: 1, head_sha: OTHER }],
        });
        return `the response of commits/${TEST_MERGE}/check-suites?per_page=1 names head_sha ${OTHER}, not ${TEST_MERGE}`;
      },
    },
  ])
    it(
      `asks for ${label}`,
      async () => {
        const land = landing();
        const reason = arrange(land);
        expectStop(land, await landCheck(land, flags), 2, reason, ASK);
      },
      SPAWN_TIMEOUT_MS,
    );

  // The landing files of a merged pull request stay for archive: land-check removes them only once the pull request
  // reads open.
  it(
    "keeps the landing files of a merged pull request",
    async () => {
      const land = landing();
      const folder = join(land.context.scratch, ".git", "docks-review");
      writeFileSync(land.record, recordText("unattended"), { mode: 0o600 });
      writeFileSync(join(folder, `land-${PR}.deviation`), "mark\n", { mode: 0o600 });
      land.evidence.prBranch = json(prBranch({ state: "MERGED" }));
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toBe(
        `land-check: gate 1 branch failed: pull request ${PR} is MERGED, not OPEN; ${BLOCK}\n`,
      );
      expect(readFileSync(land.record, "utf8")).toBe(recordText("unattended"));
      expect(readFileSync(join(folder, `land-${PR}.deviation`), "utf8")).toBe("mark\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "removes the confirmation and the deviation mark of an earlier landing",
    async () => {
      const land = landing();
      const folder = join(land.context.scratch, ".git", "docks-review");
      for (const kind of ["confirmed", "deviation"])
        writeFileSync(join(folder, `land-${PR}.${kind}`), `${kind}\n`, { mode: 0o600 });
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(folder, `land-${PR}.confirmed`)), "no confirmation").toBe(false);
      expect(existsSync(join(folder, `land-${PR}.deviation`)), "no deviation mark").toBe(false);
      expect(readFileSync(land.record, "utf8")).toBe(recordText("unattended"));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "asks the merge question when a landing file cannot be removed",
    async () => {
      const land = landing();
      mkdirSync(join(land.context.scratch, ".git", "docks-review", `land-${PR}.confirmed`, "x"), {
        recursive: true,
      });
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(
        /^land-check: gate 1 branch failed: cannot remove the landing files: .+; ask the merge question\n$/,
      );
      expectNoMerge(land.context);
    },
    SPAWN_TIMEOUT_MS,
  );

  // Every worktree of the repository shares the landing folder of the common git folder, so a record written in a
  // linked worktree is the one that land-confirm and archive read from any checkout.
  it(
    "writes the record from a linked worktree into the common git folder",
    async () => {
      const land = landing(UNGATED_GOAL);
      land.context.git("checkout", "--quiet", "--detach");
      const linked = join(land.context.scratch, "linked");
      land.context.git("worktree", "add", "--quiet", linked, BRANCH);
      const result = await landCheck(land, { "--round": null, "--results": null }, linked);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(land.record, "utf8")).toBe(recordText("unattended"));
      const own = join(land.context.git("rev-parse", "--git-dir"), "worktrees", "linked");
      expect(existsSync(join(land.context.scratch, own, "docks-review", `land-${PR}.record`))).toBe(
        false,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  stopCase("asks for 1000 check suites on the head", 2, ASK, (land) => {
    land.evidence.headSuites = json(suites(1000));
    return "the head has 1000 check suites";
  });

  stopCase("asks for a required commit status", 2, ASK, (land) => {
    land.evidence.headStatus = json([
      commitStatus(HEAD, [{ context: CHECK, state: "success", target_url: null }]),
    ]);
    return `the head has a commit status ${CHECK}`;
  });

  stopCase("asks for results on the test merge commit", 2, ASK, (land) => {
    land.evidence.testMergeSuites = json(suites(1));
    return `test merge ${TEST_MERGE} has its own check suites or statuses`;
  });

  stopCase("asks for a required-workflow rule", 2, ASK, (land) => {
    const workflows = {
      type: "workflows",
      ruleset_source_type: "Repository",
      ruleset_source: NWO,
      ruleset_id: RULESET,
      parameters: { workflows: [{ path: WORKFLOW, repository_id: 1, ref: "refs/heads/main" }] },
    };
    land.evidence.rules = json(rules({ extra: [workflows] }));
    return `the rules of ${DEFAULT} hold a workflows rule`;
  });

  stopCase("asks for two required checks", 2, ASK, (land) => {
    land.evidence.rules = json(rules({ checks: [statusCheck(CHECK), statusCheck("Lint")] }));
    return `the rules of ${DEFAULT} require 2 checks`;
  });

  stopCase("asks for a check that only classic protection requires", 2, ASK, (land) => {
    land.evidence.protection = json(
      protection({
        enforcement_level: "non_admins",
        contexts: ["Lint"],
        checks: [{ context: "Lint", app_id: APP }],
      }),
    );
    return `classic protection of ${DEFAULT} requires checks`;
  });

  stopCase("asks for a run of another workflow path", 2, ASK, (land) => {
    land.evidence.run = json(workflowRun({ path: ".github/workflows/other.yml" }));
    return `run ${RUN} has path .github/workflows/other.yml, not ${WORKFLOW}`;
  });

  stopCase("asks for a workflow id other than the full workflow", 2, ASK, (land) => {
    land.evidence.run = json(workflowRun({ workflowId: 1 }));
    return `run ${RUN} has workflow_id 1, not ${WORKFLOW_ID}`;
  });

  stopCase("asks for a workflow that also runs on synchronize", 2, ASK, (land) => {
    land.evidence.workflowFile = json(
      contents(workflowFile({ types: "[ready_for_review, synchronize]" })),
    );
    return `${WORKFLOW} at ${TEST_MERGE} does not run only on pull_request ready_for_review`;
  });

  stopCase("asks for a changed Record the candidate step", 2, ASK, (land) => {
    const run = RECORD_PRINTF.replace('"$BASE_SHA"', '"$HEAD_SHA"');
    land.evidence.workflowFile = json(contents(workflowFile({ run })));
    return `${WORKFLOW} at ${TEST_MERGE} has another Record the candidate step`;
  });

  stopCase("asks for a masked Base line", 2, ASK, (land) => {
    land.evidence.log = { stdout: jobLog({ base: "***" }) };
    return `job ${REQUEST_JOB} logs no single Base line with a SHA`;
  });

  stopCase("asks for a run created before the ready event", 2, ASK, (land) => {
    land.evidence.ready = json(ready("2026-12-03T15:32:30Z"));
    return `run ${RUN} was created before the latest ready event`;
  });

  stopCase("asks for a ready actor without push access", 2, ASK, (land) => {
    land.evidence.permission = json(permission(false));
    return `the ready actor ${ACTOR} has no push access`;
  });

  stopCase("asks when the rules read fails", 2, ASK, (land) => {
    land.evidence.rules = { stderr: "gh: Bad Gateway (HTTP 502)\n", status: 1 };
    return `cannot read rules/branches/${DEFAULT}: gh: Bad Gateway (HTTP 502)`;
  });

  stopCase("asks for a rule that changed before gate 4", 4, ASK, (land) => {
    land.evidence.rulesAgain = json(rules({ ruleset: 302 }));
    return `the rules of ${DEFAULT} changed since gate 2`;
  });

  stopCase("asks for a default branch name with a number sign", 1, ASK, (land) => {
    land.context.updateState((state) => {
      state.repo.defaultBranchRef = { name: "main#1" };
      state.repositoryDefaults = { [NWO]: "main#1" };
    });
    return "the default branch main#1 is outside [A-Za-z0-9._/-]";
  });

  bodyCase(
    "asks for a fence line in the body",
    (body) =>
      replaceLine(
        body,
        "- `land-check` checks the gates",
        "- `land-check` checks the gates",
        "```text",
        "land-check 1",
        "```",
      ),
    (body) => outsideGrammar(body, "```text"),
  );

  bodyCase(
    "asks for a raw HTML line in the body",
    (body) => replaceLine(body, "Open findings: none.", "Open findings: none.", "<details>"),
    (body) => outsideGrammar(body, "<details>"),
  );

  bodyCase(
    "asks for a bare carriage return in the body",
    (body) =>
      replaceLine(body, "Open findings: none.", "Open findings: none.\r- [x] A hidden item"),
    () => "the body holds a bare CR",
  );

  bodyCase(
    "asks for a tab between ## and Checklist",
    (body) => replaceLine(body, "## Checklist", "##\tChecklist"),
    () => "the body holds a tab",
  );

  bodyCase(
    "asks for a second Checklist heading with extra spaces",
    (body) =>
      replaceLine(body, "### Limits and failures", "## Checklist  ", "", "### Limits and failures"),
    (body) => `body line ${lineOf(body, "## Checklist  ")} is a second Checklist heading`,
  );

  bodyCase(
    "asks for a setext Checklist heading",
    (body) => replaceLine(body, "## Checklist", "Checklist", "========="),
    (body) => outsideGrammar(body, "========="),
  );

  bodyCase(
    "asks for a Checklist heading with inline markup",
    (body) => replaceLine(body, "## Checklist", "## *Checklist*"),
    (body) => outsideGrammar(body, "## *Checklist*"),
  );

  it(
    "passes gate 3 on a first heading with a repository name with an underscore",
    async () => {
      const land = landing();
      setBody(land, replaceLine(summaryBody(), RUN_HEADING_LINE, UNDERSCORE_HEADING_LINE));
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.split("\n")).toContain(gateLines(land)[2][1]);
    },
    SPAWN_TIMEOUT_MS,
  );

  bodyCase(
    "asks for a title that ends with # after a repository name with an underscore",
    (body) => replaceLine(body, RUN_HEADING_LINE, `${UNDERSCORE_HEADING_LINE} #`),
    (body) => outsideGrammar(body, `${UNDERSCORE_HEADING_LINE} #`),
  );

  bodyCase(
    "asks for a Checklist line over a padded --- underline",
    (body) => replaceLine(body, "- none", "- none", "", "Checklist", "--- "),
    (body) => outsideGrammar(body, "--- "),
  );

  bodyCase(
    "asks for Closes #later inside the Checklist",
    (body) => replaceLine(body, CHECKLIST_ITEMS[2], CHECKLIST_ITEMS[2], "Closes #later"),
    (body) => `Checklist line ${lineOf(body, "Closes #later")} is not a task item`,
  );

  stopCase("asks for an unticked item after a Closes line", 3, ASK, (land) => {
    const body = summaryBody(["- [x] a", `Closes #${PLAN}`, "- [ ] b"]);
    setBody(land, body);
    land.checklist = "- [x] a\n- [ ] b\n";
    return outsideGrammar(body, "- [ ] b");
  });

  bodyCase(
    "asks for a heading after the Checklist heading",
    (body) =>
      replaceLine(body, CHECKLIST_ITEMS[2], CHECKLIST_ITEMS[2], "### Remaining checks", "- [ ] b"),
    (body) =>
      `body line ${lineOf(body, "### Remaining checks")} is a heading after the Checklist heading`,
  );

  stopCase("asks for a body that changed before gate 3", 3, ASK, (land) => {
    const changed = replaceLine(summaryBody(), "- none", "- none", "- A late change");
    land.evidence.prBody = json({ body: changed });
    return "the body changed since gate 1";
  });

  bodyCase(
    "asks for a nested item after the expected items",
    (body) => replaceLine(body, CHECKLIST_ITEMS[2], CHECKLIST_ITEMS[2], "  - [x] A nested item"),
    (body) => outsideGrammar(body, "  - [x] A nested item"),
  );

  stopCase("asks for an empty checklist file", 3, ASK, (land) => {
    land.checklist = "";
    return "the --checklist file holds no item";
  });

  it(
    "asks when the review folder cannot be made",
    async () => {
      const land = landing();
      const folder = join(land.context.scratch, ".git", "docks-review");
      rmSync(folder, { recursive: true });
      writeFileSync(folder, "not a folder\n");
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      // The reason names the error of the file system.
      expect(result.stderr).toMatch(/^land-check: refused: [^\n]+; ask the merge question\n$/);
      expect(land.context.loadState().calls).toStrictEqual([]);
      expectNoMerge(land.context);
    },
    SPAWN_TIMEOUT_MS,
  );

  stopCase(
    "stops when the grant line names another comment",
    8,
    ENDED,
    (land) => `the Verified grant line names comment ${land.grant}, not 1`,
    (land) => ({ "--grant": `1:${land.hash}` }),
  );

  stopCase(
    "stops on a binding with another hash",
    8,
    ENDED,
    (land) =>
      `the plan reads "authority: latest comment ${land.grant} sha256 ${land.hash}", not "authority: latest comment ${land.grant} sha256 ${OTHER_HASH}"`,
    (land) => ({ "--grant": `${land.grant}:${OTHER_HASH}` }),
  );

  // The plan, then the identities that its reviewed Goal closes, as gate 6 names the linked issues.
  const linked = (...numbers: ReadonlyArray<number>): string =>
    numbers.map((number) => `${NWO.toLowerCase()}#${number}`).join(", ");

  stopCase("stops at gate 6 on an added closing link", 6, NEITHER, (land) => {
    land.evidence.links = json(linkedIssues({ numbers: [PLAN, 2, 3] }));
    return `pull request ${PR} links ${linked(PLAN, 2, 3)}, not ${linked(PLAN, 2)}`;
  });

  stopCase("stops at gate 6 on a missing closing link", 6, NEITHER, (land) => {
    land.evidence.links = json(linkedIssues({ numbers: [PLAN] }));
    return `pull request ${PR} links ${linked(PLAN)}, not ${linked(PLAN, 2)}`;
  });

  stopCase("stops at gate 6 on a link count that differs from its nodes", 6, NEITHER, (land) => {
    land.evidence.links = json(linkedIssues({ total: 3 }));
    return `pull request ${PR} reads totalCount 3 for 2 linked issues`;
  });

  stopCase("stops at gate 6 on a merge queue", 6, NEITHER, (land) => {
    land.evidence.links = json(linkedIssues({ queue: true }));
    return `pull request ${PR} uses a merge queue`;
  });

  // Open questions is no reviewed work, so the disposition replay still holds.
  stopCase("stops on a Verified grant line outside Verification Results", 8, ENDED, (land) => {
    land.context.updateIssue(PLAN, (entry) => {
      entry.body = entry.body
        .replace(`\n${land.verified}\n`, "\nNot run.\n")
        .replace("## Open questions\n\nNone.\n", `## Open questions\n\n${land.verified}\n`);
    });
    return "the Verified grant line is outside Verification Results";
  });

  stopCase("stops at gate 6 on an edited comment", 6, NEITHER, (land) => {
    const [review] = land.thread;
    land.edited = review;
    return `comment ${review} was edited (its lastEditedAt is not null)`;
  });

  // A results file bound to this plan, head, export, and round, whose row of #2-1 failed.
  stopCase("stops at gate 6 when the replay finds an open ID", 6, NEITHER, (land) => {
    writeFileSync(
      land.resultsFile,
      `results for plan #${PLAN} head ${HEAD} export ${land.blob} code round 1\npass_a 1\n`,
    );
    return "1 of 1 IDs and parts open: #2-1 (pass_a)";
  });

  stopCase(
    "stops at gate 6 on a wrong --export-blob",
    6,
    NEITHER,
    (land) => `${land.exportFile} has blob ${land.blob}, not ${OTHER_BLOB}`,
    () => ({ "--export-blob": OTHER_BLOB }),
  );

  // A self-consistent export that closes no other issue: its file and blob match, but no plan review names it.
  const UNGATED_TEXT = (land: Landing): string => planBody(UNGATED_GOAL, land.verified);
  const ungatedExport = (land: Landing): Readonly<Record<string, string>> => {
    const file = join(land.context.scratch, ".git", "docks-review", "ungated.md");
    writeFileSync(file, UNGATED_TEXT(land));
    return { "--export": file, "--export-blob": blobOf(UNGATED_TEXT(land)) };
  };

  stopCase(
    "stops at gate 6 on an unreviewed export",
    6,
    NEITHER,
    (land) =>
      `plan review round 1 reviewed round 1 blob ${land.blob}, not round 1 blob ${blobOf(UNGATED_TEXT(land))}`,
    ungatedExport,
  );

  stopCase("stops at gate 6 when the live Goal drops a closure", 6, NEITHER, (land) => {
    land.context.updateIssue(PLAN, (entry) => {
      entry.body = entry.body.replace(GOAL, UNGATED_GOAL);
    });
    return `the live Goal closes no other issue, not ${CLOSES}`;
  });

  it(
    "stops at gate 6 on --results for an ungated plan",
    async () => {
      const land = landing(UNGATED_GOAL);
      expectStop(
        land,
        await landCheck(land),
        6,
        "the reviewed export closes no other issue, so the plan takes no --round or --results",
        NEITHER,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // Missing gated evidence is no argument refusal: it merges on neither path.
  stopCase(
    "stops at gate 6 on a gated export without --results",
    6,
    NEITHER,
    () => `the reviewed export closes ${CLOSES}, so the plan needs --round and --results`,
    () => ({ "--results": null }),
  );

  // The read of gate 7's default branch gives the plan a new body that keeps the grant, so every read of gate 8
  // agrees with the others but not with the body that gate 6 checked.
  stopCase("stops at gate 8 on a body that changed after gate 6", 8, NEITHER, (land) => {
    const body = land.context.issue(PLAN).body;
    land.context.updateState((state) => {
      state.bodyAfterCall = {
        args: [...TARGET_READ],
        issue: PLAN,
        body: body.replace("## Open questions\n\nNone.\n", "## Open questions\n\nOne more.\n"),
      };
    });
    return "the plan body changed after gate 6";
  });

  it(
    "passes an ungated plan",
    async () => {
      const land = landing(UNGATED_GOAL);
      const result = await landCheck(land, { "--round": null, "--results": null });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const lines = gateLines(land).map(([gate, line]) =>
        gate === 6
          ? `gate 6 dispositions: ok ungated, links ${NWO.toLowerCase()}#${PLAN}, no merge queue`
          : line,
      );
      expect(result.stdout).toBe(
        [
          ...lines,
          `land-check: all gates hold; send the REST merge with sha=${HEAD}, then run land-confirm --pr ${PR} --merge <merge-sha> --base ${BASE} --head ${HEAD}`,
          "",
        ].join("\n"),
      );
      expect(existsSync(land.record), "the record").toBe(true);
      // Gate 6 of an ungated plan makes the linked-issue read only: no filing read and no replay.
      const calls = land.context.loadState().calls.map((call) => JSON.stringify(call));
      expect(calls).toContain(JSON.stringify(LINKED_ISSUES_READ));
      expect(calls).not.toContain(JSON.stringify(FILING_READ));
      expectNoMerge(land.context);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "passes an ungated plan whose tables hold a command code span and an escaped pipe",
    async () => {
      const land = landing(UNGATED_GOAL, "\n\n", {
        doneWhen: "`bun run lint` exits 0",
        expected: "1 failed \\| 20 passed",
      });
      const result = await landCheck(land, { "--round": null, "--results": null });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.split("\n")).toContain(
        `gate 6 dispositions: ok ungated, links ${NWO.toLowerCase()}#${PLAN}, no merge queue`,
      );
      expect(result.stdout).toContain(ALL_GATES_HOLD);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "blocks the plan at gate 1 on a Goal section that appears twice",
    () => {
      const land = landing(UNGATED_GOAL, "\n\n", {
        edit: (body) => body.replace("\n## Research\n", "\n## Goal\n\nCloses #2\n\n## Research\n"),
      });
      expectStop(
        land,
        landCheckCli(land, { "--round": null, "--results": null }),
        1,
        "duplicate section heading: Goal",
        BLOCK,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stops at gate 6 on a wrong --export-blob of an ungated plan",
    async () => {
      const land = landing(UNGATED_GOAL);
      expectStop(
        land,
        await landCheck(land, { "--export-blob": OTHER_BLOB, "--round": null, "--results": null }),
        6,
        `${land.exportFile} has blob ${land.blob}, not ${OTHER_BLOB}`,
        NEITHER,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  for (const { label, edit, reason } of [
    {
      label: "Goal heading has a leading space",
      edit: (body: string) => body.replace("\n## Goal\n", "\n ## Goal\n"),
      reason: "the reviewed export holds no Goal section at column 0",
    },
    {
      label: "Goal holds an unsupported fence",
      edit: (body: string) =>
        body.replace(`${UNGATED_GOAL}\n`, `${UNGATED_GOAL} Use \`\`\` here.\n`),
      reason: "the reviewed export holds an unsupported fence in Goal: line 1",
    },
  ])
    it(
      `stops at gate 6 on an ungated-looking plan whose ${label}`,
      async () => {
        const land = landing(UNGATED_GOAL, "\n\n", { edit });
        expectStop(
          land,
          await landCheck(land, { "--round": null, "--results": null }),
          6,
          reason,
          NEITHER,
        );
      },
      SPAWN_TIMEOUT_MS,
    );

  it.each([
    {
      label: "Done when holds a command code span",
      cells: { doneWhen: "`bun run lint` exits 0" },
      live: (body: string) => body,
      reason:
        "the reviewed export holds Steps row 1, whose Done when holds a code span that is no row ID: `bun run lint`",
    },
    {
      label: "Acceptance row holds an escaped pipe",
      cells: { expected: "1 failed \\| 20 passed" },
      live: (body: string) => body,
      reason: "the reviewed export holds an escaped pipe in Acceptance row 1",
    },
    {
      label: "live body alone holds an escaped pipe",
      cells: {},
      live: (body: string) =>
        body.replace(
          "| pass_a | `true` | Exit 0 |",
          "| pass_a | `true` | 1 failed \\| 20 passed |",
        ),
      reason: `plan #${PLAN} holds an escaped pipe in Acceptance row 1`,
    },
    {
      label: "live Goal alone holds an unsupported fence",
      cells: {},
      live: (body: string) => body.replace(`${GOAL}\n`, `${GOAL} Use \`\`\` here.\n`),
      reason: `plan #${PLAN} holds an unsupported fence in Goal: line 1`,
    },
  ])(
    "stops at gate 6 on a gated plan whose $label",
    async ({ cells, live, reason }) => {
      const land = landing(GOAL, "\n\n", cells);
      land.context.updateIssue(PLAN, (entry) => {
        entry.body = live(entry.body);
      });
      expectStop(land, await landCheck(land), 6, reason, NEITHER);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stops at gate 6 when the live Goal adds a closure on its Mode line",
    async () => {
      const land = landing(UNGATED_GOAL);
      land.context.updateIssue(PLAN, (entry) => {
        entry.body = entry.body.replace(
          `${UNGATED_GOAL}\n`,
          `${UNGATED_GOAL}\n\nMode: this plan also closes #2\n`,
        );
      });
      expectStop(
        land,
        await landCheck(land, { "--round": null, "--results": null }),
        6,
        `the live Goal closes ${CLOSES}, not no other issue`,
        NEITHER,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // An older ungated round wrote its receipt right after the last block, so no line of the review is a receipt.
  it(
    "stops at gate 6 on a receipt without a blank line",
    async () => {
      const land = landing(UNGATED_GOAL, "\n");
      expectStop(
        land,
        await landCheck(land, { "--round": null, "--results": null }),
        6,
        "plan review round 1 holds 0 Reviewed export lines",
        NEITHER,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a malformed --base before any read",
    () => {
      const land = landing();
      expectRefusal(
        land,
        landCheckCli(land, { "--base": BASE.toUpperCase() }),
        "--base is malformed",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // GitHub pages the combined status at most 100 statuses at a time; `total_count` counts them all.
  stopCase("asks for a Full CI status on page 2", 2, ASK, (land) => {
    const others = Array.from({ length: 100 }, (_, index) => ({
      context: `lint ${index}`,
      state: "success",
    }));
    const mine = { context: CHECK, state: "success", target_url: null };
    land.evidence.headStatus = json([
      { ...commitStatus(HEAD, others), total_count: 101 },
      { ...commitStatus(HEAD, [mine]), total_count: 101 },
    ]);
    return `the head has a commit status ${CHECK}`;
  });

  // GitHub compares the contexts of commit statuses without case.
  stopCase("asks for a full ci status", 2, ASK, (land) => {
    land.evidence.headStatus = json([
      commitStatus(HEAD, [{ context: CHECK.toLowerCase(), state: "success", target_url: null }]),
    ]);
    return `the head has a commit status ${CHECK.toLowerCase()}`;
  });

  // GitHub's canonical casing in the job link, and the two bindings of `env` in the other order.
  it(
    "passes a lowercase job link and reordered env",
    async () => {
      const land = landing();
      land.evidence.checkRuns = json(
        checkRuns({
          ...checkRun(),
          details_url: `https://${HOST}/${NWO.toLowerCase()}/actions/runs/${RUN}/job/${CHECK_JOB}`,
        }),
      );
      const head = "          HEAD_SHA: ${{ github.event.pull_request.head.sha }}\n";
      const base = "          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n";
      land.evidence.workflowFile = json(contents(workflowFile().replace(head + base, base + head)));
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(gateLines(land)[1][1]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // `plan follow-up` accepts a pending header whose lines end at a bare CR.
  stopCase("stops at gate 6 on a bare-CR pending response", 6, NEITHER, (land) => {
    land.history = [
      historyComment(9101, `${FILING_RESPONSE}\n\nFollow-up issue: pending`.replaceAll("\n", "\r")),
    ];
    return "the pending response 9101 has no receipt";
  });

  stopCase("stops at gate 6 on a null node", 6, NEITHER, (land) => {
    land.history = [null];
    return "the filing read holds a missing or null timeline entry";
  });

  // The first read of gate 8 sees the body that gate 6 checked; its next read, a recheck of `show`, sees a new body
  // that keeps the grant.
  stopCase("stops at gate 8 on a body change in rechecks", 8, NEITHER, (land) => {
    const body = land.context.issue(PLAN).body;
    land.context.updateState((state) => {
      state.bodyAfterCall = {
        contains: "pageInfo{hasNextPage endCursor}}     parent{number",
        issue: PLAN,
        body: body.replace("## Open questions\n\nNone.\n", "## Open questions\n\nOne more.\n"),
      };
    });
    return "the plan body changed after gate 6";
  });

  // Gate 8's first read gets a body without the contract marker, which no plan parse reads.
  stopCase("stops at gate 8 on a removed contract marker", 8, NEITHER, (land) => {
    const body = land.context.issue(PLAN).body;
    land.context.updateState((state) => {
      state.bodyAfterCall = {
        args: [...TARGET_READ],
        issue: PLAN,
        body: body.replace("<!-- plan-contract: v5 -->\n", ""),
      };
    });
    return "the plan body changed after gate 6";
  });

  stopCase("goes back to landing on DIRTY without a test merge", 2, BACK, (land) => {
    land.evidence.prChecks = json({
      ...prChecks({ mergeStateStatus: "DIRTY" }),
      potentialMergeCommit: null,
    });
    return "mergeStateStatus is DIRTY";
  });

  stopCase("asks for a strict-only rule change", 4, ASK, (land) => {
    land.evidence.rulesAgain = json(rules({ strict: false }));
    return `the rules of ${DEFAULT} changed since gate 2`;
  });

  // The receipt directly follows a heading line, so it is an evidence line without the blank line before it.
  it(
    "stops at gate 6 on a receipt after a heading",
    async () => {
      const land = landing(GOAL, "\n\n### Notes\n");
      const reason =
        "plan review round 1 holds its Reviewed export line without a blank line before it";
      expectStop(land, await landCheck(land), 6, reason, NEITHER);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A review round heading without a verdict sets the ownership cutoff.
  stopCase("stops at gate 6 on a bare-heading cutoff", 6, NEITHER, (land) => {
    land.history = [
      historyComment(9101, "### **Plan review round 3**"),
      { __typename: "AssignedEvent", createdAt: "2026-01-02T00:00:00Z" },
    ];
    return "the owner changed at 2026-01-02T00:00:00Z, not before the first review round comment";
  });

  // A pending marker in the review part needs its receipt, although the attached section holds an inline URL.
  stopCase("stops at gate 6 on a pending review", 6, NEITHER, (land) => {
    land.history = [
      historyComment(9101, PLAN_ROUND_3),
      historyComment(
        9102,
        `### Plan review round 4\n\nPlan-review: pass\n\nNone.\n\nFollow-up issue: pending\n\n#### Manager response to round 3\n\nPlan pass: item 3, round 3\n\nFollow-up issue: https://${HOST}/${NWO}/issues/9`,
      ),
    ];
    return "the pending response 9102 has no receipt";
  });

  // A filing in the record format of the replay: the pending response, its receipt, then the record, whose
  // `Follow-up issue:` line directly follows its decision field.
  it(
    "passes a filing record",
    async () => {
      const land = landing();
      const url = `https://${HOST}/${NWO}/issues/9`;
      land.history = [
        historyComment(
          9101,
          `${FILING_RESPONSE}\n\nFollow-up issue: pending\n\nThe open finding stays LOW.`,
        ),
        historyComment(9102, `Follow-up issue: ${url}\nFor: 9101`),
        historyComment(9103, `Plan pass: item 3, round 3\nFollow-up issue: ${url}`),
      ];
      const result = await landCheck(land);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(gateLines(land)[5][1]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The receipt of a pending response passes the receipt check of the replay.
  stopCase("stops at gate 6 on a malformed receipt", 6, NEITHER, (land) => {
    land.history = [
      historyComment(9101, `${FILING_RESPONSE}\n\nFollow-up issue: pending`),
      historyComment(9102, `Follow-up issue: https://${HOST}/${NWO}/issues/9\nFor: 9101\nThanks.`),
    ];
    return "the receipt 9102 of the pending response 9101 is not exactly its Follow-up issue line and the line For: 9101";
  });

  stopCase("stops at gate 6 on a deleted comment", 6, NEITHER, (land) => {
    land.history = [{ __typename: "CommentDeletedEvent", createdAt: "2026-01-01T00:00:00Z" }];
    return "the timeline holds a deleted comment";
  });

  stopCase("stops at gate 6 on two assignees", 6, NEITHER, (land) => {
    land.assignees = [{ login: ACTOR }, { login: "other-agent" }];
    return `plan #${PLAN} has no single assigned actor`;
  });

  // Two well-formed receipts bound to one pending marker name different issues.
  stopCase("stops at gate 6 on two receipts", 6, NEITHER, (land) => {
    land.history = [
      historyComment(9101, `${FILING_RESPONSE}\n\nFollow-up issue: pending`),
      historyComment(9102, `Follow-up issue: https://${HOST}/${NWO}/issues/9\nFor: 9101`),
      historyComment(9103, `Follow-up issue: https://${HOST}/${NWO}/issues/10\nFor: 9101`),
    ];
    return "the pending response 9101 has receipts for 2 follow-up issues";
  });

  // The only receipt bound to the pending response comes before it.
  stopCase("stops at gate 6 on an earlier receipt", 6, NEITHER, (land) => {
    land.history = [
      historyComment(9101, `Follow-up issue: https://${HOST}/${NWO}/issues/9\nFor: 9102`),
      historyComment(9102, `${FILING_RESPONSE}\n\nFollow-up issue: pending`),
    ];
    return "the pending response 9102 has no receipt";
  });

  stopCase(
    "stops at gate 6 when a newer blocked code review lands after the initial gate 6 snapshot",
    6,
    NEITHER,
    (land) => {
      const existing = land.context.issue(PLAN).comments ?? [];
      land.context.schedule(PLAN, {
        afterReads: 1,
        comments: [
          ...existing,
          {
            id: 9999,
            author: ACTOR,
            createdAt: "2026-12-03T16:00:00Z",
            lastEditedAt: null,
            body: "### Code review round 2\n\nCode-review: blocked\n\nNone.",
          },
        ],
      });
      return "code review reads blocked, not pass";
    },
  );

  it(
    "preserves gate 2 first-failure order when workflow, attempt, or check runs fail ahead of later 404 reads",
    async () => {
      const typoLand = landing();
      typoLand.evidence.reads.push([
        "actions/workflows/typo.yml",
        { status: 1, stderr: "gh: Not Found (HTTP 404)" },
      ]);
      expectStop(
        typoLand,
        await landCheck(typoLand, { "--workflow": ".github/workflows/typo.yml" }),
        2,
        `run ${RUN} has path ${WORKFLOW}, not .github/workflows/typo.yml`,
        ASK,
      );

      const attemptLand = landing();
      attemptLand.evidence.reads.push([
        `actions/runs/${RUN}/attempts/3/jobs?per_page=100`,
        { status: 1, stderr: "gh: Not Found (HTTP 404)" },
      ]);
      expectStop(
        attemptLand,
        await landCheck(attemptLand, { "--attempt": "3" }),
        2,
        `run ${RUN} has attempt 1, not 3`,
        ASK,
      );

      const emptyChecksLand = landing();
      emptyChecksLand.evidence.checkRuns = json([{ total_count: 0, check_runs: [] }]);
      emptyChecksLand.evidence.run = { status: 1, stderr: "gh: Not Found (HTTP 404)" };
      emptyChecksLand.evidence.workflow = { status: 1, stderr: "gh: Not Found (HTTP 404)" };
      emptyChecksLand.evidence.jobs = { status: 1, stderr: "gh: Not Found (HTTP 404)" };
      expectStop(
        emptyChecksLand,
        await landCheck(emptyChecksLand),
        2,
        `the head has no ${CHECK} check run`,
        BACK,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "preserves an earlier-job read failure when two earlier check runs share the same job id",
    async () => {
      for (const failFirst of [true, false]) {
        const land = landing();
        const dupId = 299;
        const dupRun = 100;
        const dupSuite = 8999;
        const dupCheck = {
          ...checkRun({ id: dupId, conclusion: "failure" }),
          details_url: jobUrl(dupRun, dupId),
          check_suite: { id: dupSuite },
        };
        land.evidence.checkRuns = json(checkRuns(checkRun(), dupCheck, dupCheck));
        const okJob = {
          id: dupId,
          run_id: dupRun,
          run_attempt: 1,
          name: CHECK,
          head_sha: HEAD,
        };
        const failedJob: Reply = { status: 1, stderr: "job read failed" };
        land.evidence.reads.push(
          [
            `actions/runs/${dupRun}`,
            json({
              ...workflowRun(),
              id: dupRun,
              conclusion: "failure",
              check_suite_id: dupSuite,
              created_at: EARLIER_AT,
            }),
          ],
          [
            `actions/runs/${dupRun}/attempts/1`,
            json({
              id: dupRun,
              run_attempt: 1,
              created_at: EARLIER_AT,
              run_started_at: EARLIER_AT,
            }),
          ],
          [`actions/jobs/${dupId}`, failFirst ? failedJob : json(okJob)],
          [`actions/jobs/${dupId}`, failFirst ? json(okJob) : failedJob],
        );
        expectStop(
          land,
          await landCheck(land),
          2,
          `cannot read actions/jobs/${dupId}: job read failed`,
          ASK,
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
