import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ISSUE_SUMMARY_FIELDS, issueConnectionSelection } from "../../../src/plan/github";
import { MERGED_EVENT_QUERY } from "../../../src/plan/landing";
import { PLAN_LABELS } from "../../../src/plan/records";
import type { StubChange } from "../../fixtures/gh-stub/state";
import {
  PLAN_CLI_HOST_SUPPORTED,
  type LandedPlan,
  type PlanCliContext,
  type PlanResult,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { landedReplies, olderGit, recordedReads } from "../../lib/plan/landConfirm";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const HEAD = "a1".repeat(20);
const BASE = "b2".repeat(20);
const MERGE = "d4".repeat(20);
const OTHER = "e5".repeat(20);

// The parents of the pull request's own merge commit `MERGE`: a merge commit of the reviewed base and head, a squash
// or rebase commit, and a commit of three parents, which no GitHub merge method makes.
const TWO = [BASE, HEAD];
const ONE = [BASE];
const THREE = [BASE, HEAD, OTHER];

// The landing files of pull request `pr` that a case writes into the landing folder, the `docks-review` folder of the
// common git folder: the land-check record of `path` (or the raw `record`), a land-confirm confirmation whose fields
// `confirmed` changes, and a deviation mark.
interface LandingFiles {
  readonly path?: "question" | "unattended";
  readonly record?: (pr: number) => string;
  readonly confirmed?: Partial<Readonly<Record<"pr" | "merge" | "head" | "base", string>>>;
  readonly deviation?: boolean;
}

const landingFolder = (context: PlanCliContext): string =>
  join(context.scratch, ".git", "docks-review");

const recordText = (pr: number, path: string): string =>
  [
    "host github.com",
    "repository DocksDocks/fixture",
    "default main",
    `pull request ${pr}`,
    `head ${HEAD}`,
    `base ${BASE}`,
    `path ${path}`,
    "",
  ].join("\n");

// The record of docks-kit 0.33.33, without the path line.
const sixLineRecord = (pr: number): string => recordText(pr, "").replace(/path \n$/, "");

function writeLanding(context: PlanCliContext, pr: number, files: LandingFiles): void {
  const folder = landingFolder(context);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const write = (suffix: string, text: string): void =>
    writeFileSync(join(folder, `land-${pr}.${suffix}`), text, { mode: 0o600 });
  if (files.path !== undefined) write("record", recordText(pr, files.path));
  if (files.record !== undefined) write("record", files.record(pr));
  const landing = { pr: String(pr), merge: MERGE, head: HEAD, base: BASE, ...files.confirmed };
  const lines = [
    `pull request ${landing.pr}`,
    `merge ${landing.merge}`,
    `head ${landing.head}`,
    `base ${landing.base}`,
  ];
  if (files.confirmed !== undefined) write("confirmed", `${lines.join("\n")}\n`);
  if (files.deviation === true)
    write(
      "deviation",
      `${[...lines, `land-confirm: check 1 merged failed: pull request ${pr} is OPEN, not MERGED; report a landing deviation and run no later step`].join("\n")}\n`,
    );
}

// The pull request of `plan` merged through its own merge commit `MERGE` with `parents`, and the landing files `files`.
function landWith(
  context: PlanCliContext,
  plan: LandedPlan,
  parents: ReadonlyArray<string>,
  files: LandingFiles,
): LandedPlan {
  context.updateState((state) => {
    const entry = state.prs.find((candidate) => candidate.number === plan.pr);
    if (entry)
      entry.mergeCommit = { oid: MERGE, associatedPullRequests: [plan.pr], parents: [...parents] };
  });
  writeLanding(context, plan.pr, files);
  return plan;
}

const landedWith = (
  context: PlanCliContext,
  parents: ReadonlyArray<string>,
  files: LandingFiles,
): LandedPlan => landWith(context, context.landedPlan("landing files"), parents, files);

const archive = (context: PlanCliContext, plan: LandedPlan): PlanResult =>
  context.runSkippingWaits("archive", String(plan.number), "--pr", String(plan.pr));

const rerun = (pr: number, base = BASE, head = HEAD): string =>
  `land-confirm --pr ${pr} --merge ${MERGE} --base ${base} --head ${head}`;
const UNCONFIRMED = (pr: number): string =>
  `archive refused: the land-check record of pull request #${pr} has no matching land-confirm confirmation; run ${rerun(pr)}, then run archive again`;
const deviation = (command: string, pr: number): string =>
  `archive refused: land-confirm reported a landing deviation for pull request #${pr}; when the landing holds, run ${command} again, whose pass clears the mark, then run archive again`;
const DEVIATION = (pr: number): string => deviation(rerun(pr), pr);
// Without a current record, the rerun names the reviewed base and head as placeholders.
const DEVIATION_WITHOUT_RECORD = (pr: number): string =>
  deviation(rerun(pr, "<reviewed-base>", "<reviewed-head>"), pr);
const UNREADABLE = (pr: number): string =>
  `archive refused: cannot read the landing record: land-${pr}.record is no land-check record of pull request #${pr}; repair the docks-review folder of the common git folder, then run archive again`;

// Run land-confirm on the landing of pull request `pr`, with the four reads of a landing whose pull request reads
// `state`.
function landConfirm(context: PlanCliContext, pr: number, state: "OPEN" | "MERGED"): PlanResult {
  const landing = {
    host: "github.com",
    owner: "DocksDocks",
    name: "fixture",
    defaultBranch: "main",
    pr,
    merge: MERGE,
    base: BASE,
    head: HEAD,
  };
  const replies = landedReplies(landing);
  if (state === "OPEN") replies.merged = { state, mergeCommit: null };
  const base = recordedReads(landing, replies);
  const toRecord = (value: unknown): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    return Object.fromEntries(new Map<string, unknown>(Object.entries(value)));
  };
  const mergedRaw: unknown = JSON.parse(base[0]?.stdout ?? "{}");
  const eventRaw: unknown = JSON.parse(base[1]?.stdout ?? "{}");
  const merged = toRecord(mergedRaw);
  const eventPr = toRecord(toRecord(toRecord(eventRaw)["data"])["repository"])["pullRequest"];
  context.updateState((stub) => {
    stub.recorded = [
      {
        args: [
          "api",
          "graphql",
          "--hostname",
          landing.host,
          "-f",
          `owner=${landing.owner}`,
          "-f",
          `repo=${landing.name}`,
          "-F",
          `number=${pr}`,
          "-f",
          `query=${MERGED_EVENT_QUERY}`,
        ],
        stdout: `${JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                ...merged,
                ...toRecord(eventPr),
              },
            },
          },
        })}\n`,
      },
      ...base.slice(2),
    ];
  });
  return context.runWithEnv(
    {},
    "land-confirm",
    "--pr",
    String(pr),
    "--merge",
    MERGE,
    "--base",
    BASE,
    "--head",
    HEAD,
  );
}

// GitHub marks a pull request merged when its head commit reaches the base branch another way (an indirect merge). The
// landing proof is a merge commit that the pull request's own merge made (#213, R1).
describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan archive landing proof", () => {
  it.each([
    [
      "its head commit pushed straight to main",
      (pr: number) => ({ oid: HEAD, associatedPullRequests: [pr] }),
    ],
    [
      "a merge commit of another pull request",
      () => ({ oid: OTHER, associatedPullRequests: [999] }),
    ],
    ["no merge commit", () => null],
  ])(
    "archive refuses a pull request merged indirectly through %s and writes nothing",
    (_label, mergeCommit) => {
      const { run, issue, updateState, landedPlan, writes } = planCliContext();
      const { number, pr } = landedPlan("indirect merge");
      updateState((state) => {
        const entry = state.prs.find((candidate) => candidate.number === pr);
        if (entry) {
          entry.headRefOid = HEAD;
          entry.mergeCommit = mergeCommit(pr);
        }
        // The pull request whose merge commit brought the head commit in.
        state.prs.push({
          number: 999,
          state: "MERGED",
          mergedAt: "2026-08-20T19:00:00Z",
          baseRefName: "main",
          repository: "DocksDocks/fixture",
        });
      });
      refuse(
        run("archive", String(number), "--pr", String(pr)),
        `pull request #${pr} did not land by its own merge: its merge commit is missing, is its head commit, or belongs to another pull request`,
      );
      expect(issue(number).state).toBe("OPEN");
      expect(issue(number).labels).toStrictEqual(["plan", "plan:ongoing"]);
      expect(writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A merge commit of other than one parent is a landing that land-confirm proves, so its current record needs the
  // confirmation of that record and that commit; a deviation mark of land-confirm stops the archive on any merge
  // commit; a landing file that is no record of the pull request stops it too.
  it.each([
    {
      label: "an unconfirmed unattended record",
      parents: TWO,
      files: { path: "unattended" },
      message: UNCONFIRMED,
    },
    {
      label: "a confirmation of another head",
      parents: TWO,
      files: { path: "unattended", confirmed: { head: OTHER } },
      message: UNCONFIRMED,
    },
    {
      label: "a confirmation of another merge commit",
      parents: TWO,
      files: { path: "unattended", confirmed: { merge: OTHER } },
      message: UNCONFIRMED,
    },
    {
      label: "a confirmation of another base",
      parents: TWO,
      files: { path: "unattended", confirmed: { base: OTHER } },
      message: UNCONFIRMED,
    },
    {
      label: "a confirmation of another pull request",
      parents: TWO,
      files: { path: "unattended", confirmed: { pr: "999" } },
      message: UNCONFIRMED,
    },
    {
      label: "a landing deviation",
      parents: ONE,
      files: { path: "question", confirmed: {}, deviation: true },
      message: DEVIATION,
    },
    {
      label: "a landing deviation without a record",
      parents: TWO,
      files: { deviation: true },
      message: DEVIATION_WITHOUT_RECORD,
    },
    {
      label: "an unconfirmed question record",
      parents: TWO,
      files: { path: "question" },
      message: UNCONFIRMED,
    },
    {
      label: "an unconfirmed three-parent merge",
      parents: THREE,
      files: { path: "unattended" },
      message: UNCONFIRMED,
    },
    {
      label: "a record of another form",
      parents: TWO,
      files: { record: () => "host github.com\n" },
      message: UNREADABLE,
    },
    {
      label: "a record of another pull request",
      parents: TWO,
      files: { record: () => recordText(999, "unattended") },
      message: UNREADABLE,
    },
    {
      label: "a record of another path",
      parents: ONE,
      files: { record: (pr: number) => recordText(pr, "manual") },
      message: UNREADABLE,
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly parents: ReadonlyArray<string>;
    readonly files: LandingFiles;
    readonly message: (pr: number) => string;
  }>)(
    "archive refuses $label",
    ({ parents, files, message }) => {
      const context = planCliContext();
      const plan = landedWith(context, parents, files);
      refuse(archive(context, plan), message(plan.pr));
      expect(context.issue(plan.number).state).toBe("OPEN");
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "archive refuses an unreadable landing record",
    () => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, {});
      mkdirSync(join(landingFolder(context), `land-${plan.pr}.record`));
      const result = archive(context, plan);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toMatch(
        /^archive refused: cannot read the landing record: .+; repair the docks-review folder of the common git folder, then run archive again\n$/,
      );
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // GitHub's merge commit and its parents are object IDs: a malformed read refuses as malformed, so no part of it
  // reaches the rerun command of a refusal.
  const FORGED = "d4d4; touch forged";
  it.each([
    { label: "merge commit", mergeCommit: { oid: FORGED, parents: TWO } },
    { label: "parent", mergeCommit: { oid: MERGE, parents: [BASE, FORGED] } },
  ])(
    "archive refuses a malformed $label without echoing it",
    ({ mergeCommit }) => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended", deviation: true });
      context.updateState((state) => {
        const entry = state.prs.find((candidate) => candidate.number === plan.pr);
        if (entry)
          entry.mergeCommit = {
            oid: mergeCommit.oid,
            associatedPullRequests: [plan.pr],
            parents: [...mergeCommit.parents],
          };
      });
      const result = archive(context, plan);
      refuse(result, "gh api graphql returned malformed pull request");
      expect(result.stderr).not.toContain("forged");
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "archive refuses Git older than 2.31",
    () => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended", confirmed: {} });
      refuse(
        context.runWithEnv(
          { env: olderGit(join(context.scratch, ".git", "old-git")) },
          "archive",
          String(plan.number),
          "--pr",
          String(plan.pr),
        ),
        "archive refused: archive --pr needs Git 2.31 or later, and git reports git version 2.30.0",
      );
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The proof comes before the first plan read, which can reopen a closed plan whose child shows open work.
  it(
    "archive refuses a landing deviation of a closed plan with an open child before any write",
    () => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended", deviation: true });
      context.createChild("open child", plan.number);
      // GitHub closed the plan for the merge while its child is still open.
      context.updateIssue(plan.number, (entry) => {
        entry.state = "CLOSED";
        entry.stateReason = "COMPLETED";
        entry.timelineItems = [{ __typename: "ClosedEvent", closer: plan.closer }];
      });
      context.updateState((state) => {
        state.calls = [];
      });
      refuse(archive(context, plan), DEVIATION(plan.pr));
      expect(context.issue(plan.number).state).toBe("CLOSED");
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // The landing folder is the common git folder's, so a mark that the main checkout holds stops an archive that runs in
  // another worktree.
  it(
    "archive refuses a landing deviation from a linked worktree",
    () => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended", deviation: true });
      const linked = join(context.scratch, "linked");
      context.git("worktree", "add", "--quiet", "--detach", linked);
      refuse(
        context.runWithEnv(
          { cwd: linked },
          "archive",
          String(plan.number),
          "--pr",
          String(plan.pr),
        ),
        DEVIATION(plan.pr),
      );
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A refused land-confirm, such as one that read the pull request before GitHub showed the merge, leaves a mark; a
  // rerun that holds removes it and writes the confirmation, so the archive goes on.
  it(
    "archive archives after a land-confirm rerun clears the mark",
    () => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended" });
      const mark = join(landingFolder(context), `land-${plan.pr}.deviation`);
      expect(landConfirm(context, plan.pr, "OPEN").status).toBe(1);
      expect(existsSync(mark), "the refused run leaves a mark").toBe(true);
      refuse(archive(context, plan), DEVIATION(plan.pr));
      const again = landConfirm(context, plan.pr, "MERGED");
      expectSuccess(again, "land-confirm");
      expect(again.stdout.endsWith("land-confirm: the landing holds (unattended path)\n")).toBe(
        true,
      );
      expect(existsSync(mark), "the run that holds removes the mark").toBe(false);
      const result = archive(context, plan);
      expectSuccess(result, "archive");
      expect(result.stdout).toBe(`plan #${plan.number} finished (closed by ${plan.closer.url})\n`);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A confirmed landing archives, and so does a landing that land-confirm cannot prove or that no current record binds:
  // a one-parent squash or rebase, a record of docks-kit 0.33.33, and a record of a head that did not land.
  it.each([
    { label: "a confirmed landing", parents: TWO, files: { path: "unattended", confirmed: {} } },
    { label: "a squash of an unattended record", parents: ONE, files: { path: "unattended" } },
    { label: "a six-line record", parents: TWO, files: { record: sixLineRecord } },
    {
      label: "a record of an earlier head",
      parents: [BASE, OTHER],
      files: { path: "question" },
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly parents: ReadonlyArray<string>;
    readonly files: LandingFiles;
  }>)(
    "archive archives $label",
    ({ parents, files }) => {
      const context = planCliContext();
      const plan = landedWith(context, parents, files);
      const result = archive(context, plan);
      expectSuccess(result, "archive");
      expect(result.stdout).toBe(`plan #${plan.number} finished (closed by ${plan.closer.url})\n`);
      expect(context.issue(plan.number).state).toBe("CLOSED");
    },
    SPAWN_TIMEOUT_MS,
  );

  const extraLabels = Array.from({ length: 99 }, (_, index) => `topic:${index}`);
  const extraBots = Array.from({ length: 100 }, (_, index) => `bot-${index}`);
  it.each([
    [
      "body edit",
      (body: string) => ({ body: `${body}\nMaintainer edit.\n` }),
      () => "plan issue changed remotely; re-read and retry",
      71,
    ],
    [
      "phase-label change",
      () => ({ labels: ["plan", "plan:blocked"] }),
      () => "plan issue changed remotely; re-read and retry",
      71,
    ],
    [
      "user-owner change",
      () => ({ assignees: ["other-agent"] }),
      (number: number) => `plan #${number} is owned by other-agent`,
      71,
    ],
    [
      "foreign bot-owner addition",
      () => ({ botAssignees: ["review-bot"] }),
      (number: number) => `plan #${number} is owned by review-bot`,
      71,
    ],
    [
      "labels growing past 100 with phase label #101 changing to plan:blocked",
      () => ({ labels: ["plan", ...extraLabels, "plan:blocked"] }),
      () => "plan issue changed remotely; re-read and retry",
      75,
    ],
    [
      "assignedActors growing past 100 on final parent read",
      () => ({ botAssignees: extraBots }),
      (number: number) =>
        `plan #${number} has more than 100 assignees and cannot be verified in a single GraphQL read before write; reduce them to 100 or fewer and retry`,
      71,
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, (body: string) => StubChange, (number: number) => string, number]
  >)(
    "archive catches %s before closing 101 finished children",
    (label, makeChange, expectedMessage, expectedReads) => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended", confirmed: {} });
      const childNumbers: Array<number> = [];
      context.updateState((state) => {
        for (let index = 0; index < 101; index += 1) {
          const childNumber = 500 + index;
          childNumbers.push(childNumber);
          state.issues.push({
            number: childNumber,
            title: `finished child ${index}`,
            body: "<!-- plan-contract: v5 -->\n",
            state: "CLOSED",
            stateReason: "COMPLETED",
            url: `https://github.com/DocksDocks/fixture/issues/${childNumber}`,
            createdAt: "2026-08-20T20:00:00Z",
            labels: ["plan"],
            assignees: ["plan-agent"],
            comments: [],
            updatedAt: "2026-08-20T20:00:00Z",
          });
        }
        const entry = state.issues.find((candidate) => candidate.number === plan.number);
        if (entry) {
          entry.assignees = ["plan-agent"];
          entry.subIssues = childNumbers;
        }
      });
      const baseReads = context.issue(plan.number).graphqlReads ?? 0;
      context.schedule(plan.number, {
        afterReads: baseReads + 70,
        ...makeChange(context.issue(plan.number).body),
      });
      refuse(archive(context, plan), expectedMessage(plan.number));
      expect(context.issue(plan.number).state, label).toBe("OPEN");
      expect(context.writes(), label).toStrictEqual([]);
      expect(context.issue(plan.number).graphqlReads, label).toBe(baseReads + expectedReads);
      expect(
        context
          .loadState()
          .calls.some((call) => call[0] === "issue" && (call[1] === "view" || call[1] === "close")),
        label,
      ).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    [
      "label #101 changing to plan:blocked before the last read",
      ["plan", ...extraLabels, "plan:ongoing"],
      72,
      { labels: ["plan", ...extraLabels, "plan:blocked"] },
      () => "plan issue changed remotely; re-read and retry",
      73,
    ],
    [
      "phase label #2 changing to plan:blocked immediately before the final page-2 read",
      ["plan", "plan:ongoing", ...extraLabels],
      72,
      { labels: ["plan", "plan:blocked", ...extraLabels] },
      () => "plan issue changed remotely; re-read and retry",
      73,
    ],
    [
      "label #101 changing to plan:blocked before the second-to-last read",
      ["plan", ...extraLabels, "plan:ongoing"],
      71,
      { labels: ["plan", ...extraLabels, "plan:blocked"] },
      () => "plan issue changed remotely; re-read and retry",
      73,
    ],
    [
      "foreign bot addition before pass 1 of 101-label pagination",
      ["plan", ...extraLabels, "plan:ongoing"],
      69,
      { botAssignees: ["review-bot"] },
      (number: number) => `plan #${number} is owned by review-bot`,
      73,
    ],
    [
      "foreign bot addition before the last read of 101-label pagination",
      ["plan", ...extraLabels, "plan:ongoing"],
      72,
      { botAssignees: ["review-bot"] },
      () => "plan issue changed remotely; re-read and retry",
      73,
    ],
    [
      "more than 100 assignedActors",
      ["plan", "plan:ongoing"],
      34,
      { botAssignees: extraBots },
      (number: number) =>
        `plan #${number} has more than 100 assignees and cannot be verified in a single GraphQL read before write; reduce them to 100 or fewer and retry`,
      35,
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, ReadonlyArray<string>, number, StubChange, (number: number) => string, number]
  >)(
    "archive refuses before closing on %s",
    (label, initialLabels, afterOffset, change, expectedMessage, expectedReads) => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended", confirmed: {} });
      context.updateIssue(plan.number, (entry) => {
        entry.labels = [...initialLabels];
        entry.assignees = ["plan-agent"];
      });
      const baseReads = context.issue(plan.number).graphqlReads ?? 0;
      context.schedule(plan.number, { afterReads: baseReads + afterOffset, ...change });
      refuse(archive(context, plan), expectedMessage(plan.number));
      expect(context.issue(plan.number).state, label).toBe("OPEN");
      expect(context.writes(), label).toStrictEqual([]);
      expect(context.issue(plan.number).pendingChanges ?? [], label).toStrictEqual([]);
      expect(context.issue(plan.number).graphqlReads, label).toBe(baseReads + expectedReads);
      expect(
        context
          .loadState()
          .calls.some((call) => call[0] === "issue" && (call[1] === "view" || call[1] === "close")),
        label,
      ).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "archive succeeds cleanly on an unchanged 101-label plan without gh issue view",
    () => {
      const context = planCliContext();
      const plan = landedWith(context, TWO, { path: "unattended", confirmed: {} });
      context.updateIssue(plan.number, (entry) => {
        entry.labels = ["plan", ...extraLabels, "plan:ongoing"];
        entry.assignees = ["plan-agent"];
      });
      const result = archive(context, plan);
      expectSuccess(result, "archive unchanged 101-label plan");
      expect(result.stdout).toBe(`plan #${plan.number} finished (closed by ${plan.closer.url})\n`);
      expect(context.issue(plan.number).state).toBe("CLOSED");
      expect(context.issue(plan.number).labels).toStrictEqual(["plan", ...extraLabels]);
      expect(
        context.loadState().calls.some((call) => call[0] === "issue" && call[1] === "view"),
      ).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "archive on a closed plan and compensating reopen with an open child skip nested associatedPullRequests reads when page 2 fails",
    () => {
      const closingOid = "c0ffee0000000000000000000000000000000201";
      const associatedPage2Query =
        "query($owner:String!,$name:String!,$oid:String!,$after:String!){repository(owner:$owner,name:$name){commit:object(expression:$oid){... on Commit{associatedPullRequests(first:100,after:$after){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}}";
      const page2Failure = {
        args: [
          "api",
          "graphql",
          "-f",
          `query=${associatedPage2Query}`,
          "-f",
          "owner=DocksDocks",
          "-f",
          "name=fixture",
          "-f",
          `oid=${closingOid}`,
          "-f",
          "after=associatedPullRequests:100",
        ],
        stderr: "gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)\n",
        status: 1,
      };
      const associatedPrs = Array.from({ length: 101 }, (_, index) => ({
        number: 6000 + index,
        baseRefName: "main",
      }));
      const closureAssociationCalls = (context: PlanCliContext) =>
        context
          .loadState()
          .calls.filter((call) =>
            call.some(
              (arg) =>
                arg.includes("commit:object(expression:$oid)") ||
                (arg.includes("latestClosure:timelineItems") &&
                  arg.includes("associatedPullRequests")),
            ),
          );

      const closedCtx = planCliContext();
      const closedPlan = landedWith(closedCtx, TWO, { path: "unattended", confirmed: {} });
      closedCtx.updateState((state) => {
        state.commits = [{ oid: closingOid, associatedPullRequests: associatedPrs }];
        state.recorded = [page2Failure];
      });
      closedCtx.updateIssue(closedPlan.number, (entry) => {
        entry.state = "CLOSED";
        entry.stateReason = "COMPLETED";
        entry.assignees = ["plan-agent"];
        entry.timelineItems = [
          {
            __typename: "ClosedEvent",
            closer: { __typename: "Commit", oid: closingOid },
            createdAt: "2026-08-21T00:00:02Z",
          },
        ];
      });
      const closedResult = archive(closedCtx, closedPlan);
      expectSuccess(closedResult, "archive closed plan with 101-PR commit closer");
      expect(closedResult.stdout).toBe(
        `plan #${closedPlan.number} finished (closed by ${closedPlan.closer.url})\n`,
      );
      expect(closedCtx.issue(closedPlan.number).labels).toStrictEqual(["plan"]);
      expect(closureAssociationCalls(closedCtx)).toStrictEqual([]);
      expect(closedCtx.loadState().recorded).toHaveLength(1);

      const openChildCtx = planCliContext();
      const openChildPlan = landedWith(openChildCtx, TWO, { path: "unattended", confirmed: {} });
      const openChildNumber = 701;
      openChildCtx.updateState((state) => {
        state.commits = [{ oid: closingOid, associatedPullRequests: associatedPrs }];
        state.recorded = [page2Failure];
        state.issues.push({
          number: openChildNumber,
          title: "still ongoing child",
          body: "<!-- plan-contract: v5 -->\n",
          state: "OPEN",
          stateReason: null,
          url: `https://github.com/DocksDocks/fixture/issues/${openChildNumber}`,
          createdAt: "2026-08-20T20:00:00Z",
          labels: ["plan", "plan:ongoing"],
          assignees: ["plan-agent"],
          comments: [],
          updatedAt: "2026-08-20T20:00:00Z",
        });
      });
      openChildCtx.updateIssue(openChildPlan.number, (entry) => {
        entry.state = "CLOSED";
        entry.stateReason = "COMPLETED";
        entry.assignees = ["plan-agent"];
        entry.subIssues = [openChildNumber];
        entry.timelineItems = [
          {
            __typename: "ClosedEvent",
            closer: { __typename: "Commit", oid: closingOid },
            createdAt: "2026-08-21T00:00:02Z",
          },
        ];
      });
      refuse(
        archive(openChildCtx, openChildPlan),
        `archive refused: child #${openChildNumber} is ongoing`,
      );
      expect(openChildCtx.issue(openChildPlan.number).state).toBe("OPEN");
      expect(openChildCtx.issue(openChildPlan.number).stateReason).toBe("REOPENED");
      expect(closureAssociationCalls(openChildCtx)).toStrictEqual([]);
      expect(openChildCtx.loadState().recorded).toHaveLength(1);

      const postCloseCtx = planCliContext();
      const postClosePlan = landedWith(postCloseCtx, TWO, { path: "unattended", confirmed: {} });
      const reopenedChildNumber = 702;
      postCloseCtx.updateState((state) => {
        state.commits = [{ oid: closingOid, associatedPullRequests: associatedPrs }];
        state.recorded = [page2Failure];
        state.issues.push({
          number: reopenedChildNumber,
          title: "child reopened after close",
          body: "<!-- plan-contract: v5 -->\n",
          state: "CLOSED",
          stateReason: "COMPLETED",
          url: `https://github.com/DocksDocks/fixture/issues/${reopenedChildNumber}`,
          createdAt: "2026-08-20T20:00:00Z",
          labels: ["plan"],
          assignees: ["plan-agent"],
          comments: [],
          updatedAt: "2026-08-20T20:00:00Z",
        });
        state.afterCloseOnce = {
          closedEvent: {
            closer: { __typename: "Commit", oid: closingOid },
            createdAt: "2026-08-21T00:00:02Z",
          },
          otherIssues: {
            [String(reopenedChildNumber)]: {
              state: "OPEN",
              stateReason: "REOPENED",
              labels: ["plan", "plan:ongoing"],
            },
          },
        };
      });
      postCloseCtx.updateIssue(postClosePlan.number, (entry) => {
        entry.assignees = ["plan-agent"];
        entry.subIssues = [reopenedChildNumber];
      });
      refuse(
        archive(postCloseCtx, postClosePlan),
        `archive refused: child #${reopenedChildNumber} is ongoing`,
      );
      expect(postCloseCtx.issue(postClosePlan.number).state).toBe("OPEN");
      expect(postCloseCtx.issue(postClosePlan.number).stateReason).toBe("REOPENED");
      expect(closureAssociationCalls(postCloseCtx)).toStrictEqual([]);
      expect(postCloseCtx.loadState().recorded).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each(["before the settle read", "before the pre-write read"] as const)(
    "archive compensation with an open child skips commit associatedPullRequests and ignores mutable PR metadata %s",
    (timing) => {
      const closingOid = "c0ffee0000000000000000000000000000000202";
      const closedEventIdentityFields =
        "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid}}}";
      const repositoryLabels = PLAN_LABELS.map(
        (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name id}`,
      ).join(" ");
      const archiveIssueFields = [
        "number title body state stateReason url createdAt updatedAt",
        issueConnectionSelection("labels", "name id"),
        issueConnectionSelection("assignedActors", "... on Actor{login}"),
        issueConnectionSelection("comments", "fullDatabaseId body createdAt author{login}"),
        "",
        `latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventIdentityFields}}}`,
        issueConnectionSelection("subIssues", ISSUE_SUMMARY_FIELDS),
        "",
      ].join(" ");
      const archiveSnapshotQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login id} repository(owner:$owner,name:$name){nameWithOwner visibility  ${repositoryLabels} issue(number:$number){${archiveIssueFields}}}}`;
      const preWriteQuery = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closedEventIdentityFields}}}}}}`;
      const labelNode = (name: string) => ({
        name,
        id: `LA_${Buffer.from(name.toLowerCase(), "utf8").toString("base64url")}`,
      });
      const commitContext = planCliContext();
      const commitPlan = landedWith(commitContext, TWO, { path: "unattended", confirmed: {} });
      const commitChildNumber = 703;
      commitContext.updateState((state) => {
        state.issues.push({
          number: commitChildNumber,
          title: "child reopened after close",
          body: "<!-- plan-contract: v5 -->\n",
          state: "CLOSED",
          stateReason: "COMPLETED",
          url: `https://github.com/DocksDocks/fixture/issues/${commitChildNumber}`,
          createdAt: "2026-08-20T20:00:00Z",
          labels: ["plan"],
          assignees: ["plan-agent"],
          comments: [],
          updatedAt: "2026-08-20T20:00:00Z",
        });
        state.afterCloseOnce = {
          closedEvent: {
            closer: { __typename: "Commit", oid: closingOid },
            createdAt: "2026-08-21T00:00:02Z",
          },
          otherIssues: {
            [String(commitChildNumber)]: {
              state: "OPEN",
              stateReason: "REOPENED",
              labels: ["plan", "plan:ongoing"],
            },
          },
        };
      });
      commitContext.updateIssue(commitPlan.number, (entry) => {
        entry.assignees = ["plan-agent"];
        entry.subIssues = [commitChildNumber];
      });
      refuse(
        archive(commitContext, commitPlan),
        `archive refused: child #${commitChildNumber} is ongoing`,
      );
      expect(commitContext.issue(commitPlan.number).state, timing).toBe("OPEN");
      expect(commitContext.issue(commitPlan.number).stateReason, timing).toBe("REOPENED");
      expect(
        commitContext
          .loadState()
          .calls.filter((call) =>
            call.some(
              (arg) =>
                arg.includes("latestClosure:timelineItems") &&
                arg.includes("associatedPullRequests"),
            ),
          ),
        timing,
      ).toStrictEqual([]);

      const prContext = planCliContext();
      const prPlan = landedWith(prContext, TWO, { path: "unattended", confirmed: {} });
      const prChildNumber = 704;
      const body = prContext.issue(prPlan.number).body;
      const initialCloser = {
        __typename: "PullRequest",
        number: prPlan.pr,
        url: prPlan.closer.url,
        state: "MERGED",
        mergedAt: "2026-08-21T00:00:00Z",
        baseRefName: "main",
        repository: { nameWithOwner: "DocksDocks/fixture" },
      };
      const mutatedCloser = {
        ...initialCloser,
        state: "CLOSED",
        mergedAt: null,
        baseRefName: "release",
      };
      const snapshotReply = (closer: Record<string, unknown>): string =>
        `${JSON.stringify({
          data: {
            viewer: { login: "plan-agent", id: "U_plan-agent" },
            repository: {
              nameWithOwner: "DocksDocks/fixture",
              visibility: "PUBLIC",
              ...Object.fromEntries(
                PLAN_LABELS.map((name) => [name.split(":").at(-1) ?? name, labelNode(name)]),
              ),
              issue: {
                number: prPlan.number,
                title: "landing files",
                body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                url: `https://github.com/DocksDocks/fixture/issues/${prPlan.number}`,
                createdAt: "2026-08-20T20:00:00Z",
                updatedAt: "2026-08-21T00:00:02Z",
                labels: {
                  nodes: [labelNode("plan"), labelNode("plan:ongoing")],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                comments: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${prPlan.number}_2`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer,
                    },
                  ],
                },
                subIssues: {
                  nodes: [
                    {
                      number: prChildNumber,
                      title: "child reopened after close",
                      state: "OPEN",
                      stateReason: "REOPENED",
                      labels: {
                        nodes: [{ name: "plan" }, { name: "plan:ongoing" }],
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        })}\n`;
      const preWriteReply = (closer: Record<string, unknown>): string =>
        `${JSON.stringify({
          data: {
            viewer: { login: "plan-agent" },
            repository: {
              issue: {
                id: `I_${prPlan.number}`,
                body,
                state: "CLOSED",
                stateReason: "COMPLETED",
                labels: {
                  nodes: [{ name: "plan" }, { name: "plan:ongoing" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                assignedActors: {
                  nodes: [{ id: "U_plan-agent", login: "plan-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                latestClosure: {
                  nodes: [
                    {
                      id: `CE_${prPlan.number}_2`,
                      createdAt: "2026-08-21T00:00:02Z",
                      closer,
                    },
                  ],
                },
              },
            },
          },
        })}\n`;
      const snapshotArgs = [
        "api",
        "graphql",
        "-f",
        `query=${archiveSnapshotQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${prPlan.number}`,
      ];
      const preWriteArgs = [
        "api",
        "graphql",
        "-f",
        `query=${preWriteQuery}`,
        "-f",
        "owner=DocksDocks",
        "-f",
        "name=fixture",
        "-F",
        `number=${prPlan.number}`,
      ];
      prContext.updateState((state) => {
        state.issues.push({
          number: prChildNumber,
          title: "child reopened after close",
          body: "<!-- plan-contract: v5 -->\n",
          state: "CLOSED",
          stateReason: "COMPLETED",
          url: `https://github.com/DocksDocks/fixture/issues/${prChildNumber}`,
          createdAt: "2026-08-20T20:00:00Z",
          labels: ["plan"],
          assignees: ["plan-agent"],
          comments: [],
          updatedAt: "2026-08-20T20:00:00Z",
        });
        state.afterCloseOnce = {
          closedEvent: {
            closer: prPlan.closer,
            createdAt: "2026-08-21T00:00:02Z",
          },
          otherIssues: {
            [String(prChildNumber)]: {
              state: "OPEN",
              stateReason: "REOPENED",
              labels: ["plan", "plan:ongoing"],
            },
          },
        };
        state.recorded =
          timing === "before the settle read"
            ? [
                { args: snapshotArgs, stdout: snapshotReply(initialCloser) },
                { args: snapshotArgs, stdout: snapshotReply(mutatedCloser) },
                { args: preWriteArgs, stdout: preWriteReply(mutatedCloser) },
              ]
            : [{ args: preWriteArgs, stdout: preWriteReply(mutatedCloser) }];
      });
      prContext.updateIssue(prPlan.number, (entry) => {
        entry.assignees = ["plan-agent"];
        entry.subIssues = [prChildNumber];
      });
      refuse(archive(prContext, prPlan), `archive refused: child #${prChildNumber} is ongoing`);
      expect(prContext.issue(prPlan.number).state, timing).toBe("OPEN");
      expect(prContext.issue(prPlan.number).stateReason, timing).toBe("REOPENED");
      expect(prContext.issue(prPlan.number).comments?.at(-1)?.body, timing).toBe(
        `Reopened: child #${prChildNumber} changed while plan #${prPlan.number} closed; work continues.`,
      );
      expect(prContext.loadState().recorded, timing).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );
});
