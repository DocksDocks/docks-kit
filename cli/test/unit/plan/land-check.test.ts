import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { StubState } from "../../fixtures/gh-stub/state.ts";
import { ULTRA_LINE, post, postUltra, withGoal } from "../../lib/plan/grantFixtures";
import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  planCliContext,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// `docks-kit plan land-check` (contract, Ultra-yolo runs, Merge without the question). Each case lands pull request 7
// of plan #1 from branch 369-land, with recorded GitHub responses in the shapes that GitHub returned for #349: one
// strict rule that requires the Full CI check of GitHub Actions, one Full CI check run, job 201 of run 101, and the
// `Record the candidate` step of job 200 that logs the head, the base, and the test merge commit.

const HOST = "github.com";
const OWNER = "DocksDocks";
const NAME = "fixture";
const NWO = `${OWNER}/${NAME}`;
const PLAN = 1;
const PR = 7;
const PR_URL = `https://${HOST}/${NWO}/pull/${PR}`;
const BRANCH = "369-land";
const DEFAULT = "main";
const HEAD = "a1".repeat(20);
const BASE = "b2".repeat(20);
const TEST_MERGE = "c3".repeat(20);
const OTHER = "e5".repeat(20);
const RUN = 101;
const REQUEST_JOB = 200;
const CHECK_JOB = 201;
const CHECK = "Full CI";
const APP = 15368;
const RULESET = 301;
const CHECK_SUITE = 9001;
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
const GATES = ["branch", "checks", "checklist", "rule", "ruleset", "target", "grant"] as const;

// The pinned GraphQL reads of gate 1 (the E4 fields of the plan issue) and gate 2 (the latest ready event).
const ISSUE_LINKS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){linkedBranches(first:100){totalCount nodes{ref{name repository{nameWithOwner}}}} closedByPullRequestsReferences(first:100,includeClosedPrs:true){totalCount nodes{number state repository{nameWithOwner}}}}}}";
const READY_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){timelineItems(itemTypes:[READY_FOR_REVIEW_EVENT],last:1){nodes{... on ReadyForReviewEvent{createdAt actor{login}}}}}}}";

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
const JOB_LOG = [
  "api",
  "--hostname",
  HOST,
  "--allow-escape-sequences",
  `repos/${NWO}/actions/jobs/${REQUEST_JOB}/logs`,
];

type Reply = { readonly stdout?: string; readonly stderr?: string; readonly status?: number };
const json = (value: unknown): Reply => ({ stdout: `${JSON.stringify(value)}\n` });

const CHECKLIST_ITEMS = [
  "- [x] Full CI passed on the reviewed head",
  "- [x] Tested locally: A1",
  "- [x] Code review passed",
] as const;

// A pull request body in the run-summary.md shape, with the Checklist `items`.
function summaryBody(items: ReadonlyArray<string> = CHECKLIST_ITEMS): string {
  return [
    `## Plan run: ${NWO}#${PLAN} Land the helpers`,
    "",
    `Pull request: ${PR_URL}. Checks: passed. Reviewed head: \`${HEAD}\`.`,
    "",
    "### What changed",
    "- The parser keeps mixed-case records (`src/parser.mjs`)",
    "- `land-check` checks the seven gates",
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
    `Closes #${PLAN}`,
    `Closes ${NWO}#2`,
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
}: { readonly base?: string; readonly body?: string } = {}): unknown {
  return {
    state: "OPEN",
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

function protection(
  required: unknown = { enforcement_level: "off", contexts: [], checks: [] },
): unknown {
  return {
    name: DEFAULT,
    protected: true,
    protection: { enabled: true, required_status_checks: required },
  };
}

function prChecks({ mergeStateStatus = "CLEAN" }: { readonly mergeStateStatus?: string } = {}) {
  return {
    headRefOid: HEAD,
    baseRefOid: BASE,
    isDraft: false,
    potentialMergeCommit: { oid: TEST_MERGE },
    mergeStateStatus,
  };
}

const suites = (total: number): unknown => ({ total_count: total, check_suites: [] });

function commitStatus(sha: string, statuses: ReadonlyArray<unknown> = []): unknown {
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
}: { readonly id?: number; readonly conclusion?: string } = {}): unknown {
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
    pull_requests: [
      {
        number: PR,
        head: { ref: BRANCH, sha: HEAD },
        base: { ref: DEFAULT, sha: BASE },
      },
    ],
    check_suite_id: CHECK_SUITE,
    path,
    workflow_id: workflowId,
    created_at: RUN_CREATED_AT,
    actor: { login: ACTOR },
    triggering_actor: { login: ACTOR },
  };
}

const step = (name: string, number: number): unknown => ({
  name,
  status: "completed",
  conclusion: "success",
  number,
});

function job(id: number, name: string, steps: ReadonlyArray<unknown>, conclusion = "success") {
  return { id, run_id: RUN, run_attempt: 1, name, status: "completed", conclusion, steps };
}

function jobs(...extra: ReadonlyArray<unknown>): unknown {
  const all = [
    job(REQUEST_JOB, "request", [
      step("Set up job", 1),
      step("Confirm maintainer access", 2),
      step("Record the candidate", 3),
      step("Complete job", 4),
    ]),
    job(CHECK_JOB, CHECK, [step("Set up job", 1), step("Complete job", 2)]),
    ...extra,
  ];
  return [{ total_count: all.length, jobs: all }];
}

const commit = (sha: string, parents: ReadonlyArray<string>): unknown => ({
  sha,
  parents: parents.map((parent) => ({ sha: parent })),
});

// A contents response: base64 in lines of 60 characters, as GitHub sends it.
function contents(file: string): unknown {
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
      pullRequest: { timelineItems: { nodes: [{ createdAt, actor: { login: ACTOR } }] } },
    },
  },
});

const permission = (push = true): unknown => ({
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
  prTarget: Reply;
  repoView: Reply;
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
    headStatus: json(commitStatus(HEAD)),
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
    prTarget: json({ headRefOid: HEAD, baseRefName: DEFAULT, baseRefOid: BASE }),
    repoView: json({ defaultBranchRef: { name: DEFAULT } }),
  };
}

function recordedReplies(evidence: Evidence): NonNullable<StubState["recorded"]> {
  const reads: ReadonlyArray<readonly [Array<string>, Reply]> = [
    [graphqlRead(ISSUE_LINKS_QUERY, PLAN), evidence.issueLinks],
    [
      prView(
        "state,headRepositoryOwner,headRepository,headRefName,headRefOid,baseRefName,baseRefOid,body",
      ),
      evidence.prBranch,
    ],
    [restList(`rules/branches/${DEFAULT}`), evidence.rules],
    [rest(`branches/${DEFAULT}`), evidence.protection],
    [
      prView("headRefOid,baseRefOid,isDraft,potentialMergeCommit,mergeStateStatus"),
      evidence.prChecks,
    ],
    [rest(`commits/${TEST_MERGE}/check-suites?per_page=1`), evidence.testMergeSuites],
    [rest(`commits/${TEST_MERGE}/status`), evidence.testMergeStatus],
    [rest(`commits/${HEAD}/check-suites?per_page=1`), evidence.headSuites],
    [rest(`commits/${HEAD}/status`), evidence.headStatus],
    [restList(`commits/${HEAD}/check-runs?check_name=Full%20CI&filter=all`), evidence.checkRuns],
    [rest(`actions/runs/${RUN}`), evidence.run],
    [rest("actions/workflows/parity.yml"), evidence.workflow],
    [restList(`actions/runs/${RUN}/attempts/1/jobs`), evidence.jobs],
    [JOB_LOG, evidence.log],
    [rest(`commits/${TEST_MERGE}`), evidence.testMerge],
    [rest(`contents/${WORKFLOW}?ref=${TEST_MERGE}`), evidence.workflowFile],
    [graphqlRead(READY_QUERY, PR), evidence.ready],
    [rest(`collaborators/${ACTOR}/permission`), evidence.permission],
    [prView("body"), evidence.prBody],
    [restList(`rules/branches/${DEFAULT}`), evidence.rulesAgain],
    [rest(`rulesets/${RULESET}`), evidence.ruleset],
    [prView("headRefOid,baseRefName,baseRefOid"), evidence.prTarget],
    [["repo", "view", `${HOST}/${NWO}`, "--json", "defaultBranchRef"], evidence.repoView],
  ];
  return reads.map(([args, reply]) => ({ args, ...reply }));
}

/** One case: the scratch repository, the grant comment, and the evidence and Checklist file that a case changes. */
type Landing = {
  readonly context: PlanCliContext;
  readonly grant: string;
  readonly record: string;
  readonly checklistFile: string;
  evidence: Evidence;
  checklist: string;
};

function git(context: PlanCliContext, ...args: ReadonlyArray<string>): void {
  const result = spawnSync("git", args, { cwd: context.scratch, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

// Plan #1 with the ultra-yolo line and a grant, on branch 369-land of a checkout whose origin is the fixture
// repository, without a review folder. The call log then holds only what the case runs.
function landing(): Landing {
  const context = planCliContext();
  git(context, "checkout", "--quiet", "-b", BRANCH);
  git(context, "remote", "add", "origin", `https://${HOST}/${NWO}.git`);
  const plan = context.createPlan("Land the helpers", withGoal(ULTRA_LINE));
  expect(plan).toBe(PLAN);
  const grant = postUltra(context, plan, "none");
  context.updateState((state) => {
    state.calls = [];
  });
  return {
    context,
    grant,
    record: join(context.scratch, ".git", "docks-review", `land-${PR}.record`),
    checklistFile: join(context.scratch, "checklist.md"),
    evidence: passingEvidence(),
    checklist: `${CHECKLIST_ITEMS.join("\n")}\n`,
  };
}

// The same pushed body for gate 1 and gate 3.
function setBody(land: Landing, body: string): void {
  land.evidence.prBranch = json(prBranch({ body }));
  land.evidence.prBody = json({ body });
}

function landCheck(land: Landing, flags: Readonly<Record<string, string>> = {}): PlanResult {
  writeFileSync(land.checklistFile, land.checklist);
  land.context.updateState((state) => {
    state.recorded = recordedReplies(land.evidence);
  });
  const values: Record<string, string> = {
    "--pr": String(PR),
    "--run": String(RUN),
    "--attempt": "1",
    "--head": HEAD,
    "--base": BASE,
    "--workflow": WORKFLOW,
    "--checklist": land.checklistFile,
    "--grant": land.grant,
    ...flags,
  };
  return land.context.run(
    "land-check",
    String(PLAN),
    ...Object.entries(values).flatMap(([flag, value]) => [flag, value]),
  );
}

function gateLines(land: Landing): Array<string> {
  return [
    `gate 1 branch: ok ${BRANCH} pull request ${PR} head ${HEAD} base ${BASE}`,
    `gate 2 checks: ok run ${RUN} attempt 1 ${CHECK} test merge ${TEST_MERGE} mergeStateStatus CLEAN`,
    `gate 3 checklist: ok ${CHECKLIST_ITEMS.length} items ticked`,
    `gate 4 rule: ok ${CHECK} strict in ruleset ${RULESET}`,
    `gate 5 ruleset: ok ${RULESET} active, bypass never`,
    `gate 6 target: ok head ${HEAD} base ${BASE} on ${DEFAULT}`,
    `gate 7 grant: ok in force (ultra-yolo) by comment ${land.grant}`,
  ];
}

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

// The gate lines before `gate`, the one failure line on stderr, and no record.
function expectStop(
  land: Landing,
  result: PlanResult,
  gate: number,
  reason: string,
  action: string,
): void {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe(
    gateLines(land)
      .slice(0, gate - 1)
      .map((line) => `${line}\n`)
      .join(""),
  );
  expect(result.stderr).toBe(
    `land-check: gate ${gate} ${GATES[gate - 1]} failed: ${reason}; ${action}\n`,
  );
  expect(existsSync(land.record), "no record").toBe(false);
  expectNoMerge(land.context);
}

const outsideGrammar = (body: string, line: string): string =>
  `body line ${lineOf(body, line)} is outside the grammar`;

// A case that changes the evidence with `arrange`, which returns the reason of the failure at `gate`.
function stopCase(
  title: string,
  gate: number,
  action: string,
  arrange: (land: Landing) => string,
  flags: Readonly<Record<string, string>> = {},
): void {
  it(
    title,
    () => {
      const land = landing();
      const reason = arrange(land);
      expectStop(land, landCheck(land, flags), gate, reason, action);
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
    "passes all seven gates and writes the record",
    () => {
      const land = landing();
      const result = landCheck(land);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [
          ...gateLines(land),
          `land-check: all 7 gates hold; send the REST merge with sha=${HEAD}, then run land-confirm --pr ${PR} --merge <merge-sha> --base ${BASE} --head ${HEAD}`,
          "",
        ].join("\n"),
      );
      expect(readFileSync(land.record, "utf8")).toBe(
        [
          `host ${HOST}`,
          `repository ${NWO}`,
          `default ${DEFAULT}`,
          `pull request ${PR}`,
          `head ${HEAD}`,
          `base ${BASE}`,
          "",
        ].join("\n"),
      );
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
        expect(pair("-f", `name=${NAME}`), call.join(" ")).toBe(true);
      }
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
        git(
          land.context,
          "remote",
          "set-url",
          "--add",
          "--push",
          "origin",
          `https://${HOST}/${NWO}.git`,
        );
        git(
          land.context,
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
      6,
      "a new default branch of the repository",
      BACK,
      (land) => {
        land.evidence.repoView = json({ defaultBranchRef: { name: "release" } });
        return `the repository default is release, not ${DEFAULT}`;
      },
    ],
    [
      7,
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
    (gate, _name, action, arrange) => {
      const land = landing();
      const reason = arrange(land);
      expectStop(land, landCheck(land), gate, reason, action);
    },
    SPAWN_TIMEOUT_MS,
  );

  stopCase("blocks the plan on a remote group named origin", 1, BLOCK, (land) => {
    git(land.context, "config", "remotes.origin", "origin");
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
    return `the head has 2 ${CHECK} check runs`;
  });

  stopCase("asks for 1000 check suites on the head", 2, ASK, (land) => {
    land.evidence.headSuites = json(suites(1000));
    return "the head has 1000 check suites";
  });

  stopCase("asks for a required commit status", 2, ASK, (land) => {
    land.evidence.headStatus = json(
      commitStatus(HEAD, [{ context: CHECK, state: "success", target_url: null }]),
    );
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
        "- `land-check` checks the seven gates",
        "- `land-check` checks the seven gates",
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
    () => {
      const land = landing();
      writeFileSync(join(land.context.scratch, ".git", "docks-review"), "not a folder\n");
      const result = landCheck(land);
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
    7,
    ENDED,
    (land) =>
      `the plan reads "grant: in force (ultra-yolo) by comment ${land.grant}", not "grant: in force (ultra-yolo) by comment 1"`,
    { "--grant": "1" },
  );

  it(
    "refuses a malformed --base before any read",
    () => {
      const land = landing();
      const result = landCheck(land, { "--base": BASE.toUpperCase() });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "land-check: refused: --base is malformed; ask the merge question\n",
      );
      expect(land.context.loadState().calls).toStrictEqual([]);
      expect(existsSync(land.record), "no record").toBe(false);
      expectNoMerge(land.context);
    },
    SPAWN_TIMEOUT_MS,
  );
});
