import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { namedPlansQuery } from "../../../src/plan/planListing";
import { timelineBatchQuery } from "../../../src/plan/timelineTrust";
import { BUN_RUNTIME, cliEntry } from "../../lib/cliEntry";
import { tempDir } from "../../lib/extensions/harness";
import { childEnv } from "../../lib/goldenResources";
import {
  body,
  expectSuccess,
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  planCliContext,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const HOST = "github.com";
const OWNER = "DocksDocks";
const NAME = "fixture";
const NWO = `${OWNER}/${NAME}`;
const AGENT = "plan-agent";
const START = Date.parse("2026-08-21T00:00:00Z");
const MINUTE = 60_000;
const HEAD_1 = "a1".repeat(20);
const HEAD_2 = "a2".repeat(20);
const HEAD_3 = "a3".repeat(20);
const BASE_1 = "b1".repeat(20);
const BASE_2 = "b2".repeat(20);

type TimelineNode = Readonly<Record<string, unknown>>;

interface TimelineEntry {
  readonly number: number;
  readonly issue: Readonly<Record<string, unknown>>;
}

const time = (minutes: number, start = START): string =>
  new Date(start + minutes * MINUTE).toISOString();

function comment(
  id: number,
  text: string,
  options: { readonly author?: string; readonly at?: string; readonly edited?: boolean } = {},
): TimelineNode {
  return {
    __typename: "IssueComment",
    fullDatabaseId: String(id),
    author: { login: options.author ?? AGENT },
    createdAt: options.at ?? time(id),
    lastEditedAt: options.edited === true ? time(id + 1) : null,
    body: text,
  };
}

const comments = (texts: ReadonlyArray<string>, start = START): Array<TimelineNode> =>
  texts.map((text, index) => comment(index + 1, text, { at: time(index + 1, start) }));

function timeline(
  number: number,
  nodes: ReadonlyArray<TimelineNode>,
  assignees: ReadonlyArray<string> = [AGENT],
): TimelineEntry {
  return {
    number,
    issue: {
      url: `https://${HOST}/${NWO}/issues/${number}`,
      assignedActors: {
        totalCount: assignees.length,
        nodes: assignees.map((login) => ({ login })),
      },
      timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
    },
  };
}

function record(context: PlanCliContext, entries: ReadonlyArray<TimelineEntry>, runs = 1): void {
  const ordered = [...entries].sort((a, b) => a.number - b.number);
  const reply = {
    args: [
      "api",
      "graphql",
      "--hostname",
      HOST,
      "-f",
      `owner=${OWNER}`,
      "-f",
      `repo=${NAME}`,
      "-f",
      `query=${timelineBatchQuery(ordered.map((entry) => ({ number: entry.number })))}`,
    ],
    stdout: `${JSON.stringify({
      data: {
        repository: Object.fromEntries(ordered.map((entry) => [`i${entry.number}`, entry.issue])),
      },
    })}\n`,
  };
  context.updateState((state) => {
    state.recorded = [...(state.recorded ?? []), ...Array.from({ length: runs }, () => reply)];
  });
}

function recordNamed(context: PlanCliContext, numbers: ReadonlyArray<number>): void {
  const ordered = [...numbers].sort((a, b) => a - b);
  const repository = Object.fromEntries([
    ["url", `https://${HOST}/${NWO}`],
    ["nameWithOwner", NWO],
    ["hasIssuesEnabled", true],
    ...ordered.map((number) => {
      const entry = context.issue(number);
      return [
        `i${number}`,
        {
          number: entry.number,
          title: entry.title,
          state: entry.state,
          stateReason: entry.stateReason,
          labels: {
            nodes: entry.labels.map((name) => ({ name })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
          body: entry.body,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        },
      ];
    }),
  ]);
  context.updateState((state) => {
    state.recorded = [
      ...(state.recorded ?? []),
      {
        args: [
          "api",
          "graphql",
          "-f",
          `query=${namedPlansQuery(ordered)}`,
          "-F",
          "owner={owner}",
          "-F",
          "name={repo}",
        ],
        stdout: `${JSON.stringify({ data: { repository } })}\n`,
      },
    ];
  });
}

const planRound = (round: number, suffix = round === 1 ? "" : ", delta"): string =>
  `### Plan review round ${round}${suffix}\n\nPlan-review: pass\n\nNone.\n`;

const codeRound = (round: number, head: string, base: string, suffix = ""): string =>
  `### Code review round ${round}${suffix}\n\nCode-review: pass\n\n## Standards\n\nNone.\n\nReviewed head: ${head} base tip ${base}\n`;

function response(
  round: number,
  options: { readonly decision?: string; readonly repaired?: ReadonlyArray<string> } = {},
): string {
  const repaired = options.repaired ?? [];
  return [
    `#### Manager response to round ${round}`,
    "",
    ...(options.decision === undefined ? [] : [options.decision, ""]),
    "Repaired:",
    "",
    ...(repaired.length === 0 ? ["None."] : repaired.map((line) => `- ${line}`)),
    "",
    "Rejected:",
    "",
    "None.",
    "",
    "Models:",
    "",
    `- Round ${round}: Reviewer model: test/reviewer, lens full. Fallback: none.`,
    "- Manager model: test/manager",
    "",
  ].join("\n");
}

const planPass = (round: number): string => `Plan pass: item 1, round ${round}`;
const landing = (head: string): string => `Landing: Code pass item 1, reviewed head ${head}`;
const embedded = (round: string, answer: string): string => `${round}\n${answer}`;

function planLoop(passAt: number | undefined): Array<string> {
  const last = passAt ?? 1;
  return [
    planRound(1),
    ...Array.from({ length: last - 1 }, (_, index) =>
      embedded(planRound(index + 2), response(index + 1, { repaired: ["A fix."] })),
    ),
    ...(passAt === undefined ? [] : [response(passAt, { decision: planPass(passAt) })]),
  ];
}

const roundLine = (stdout: string, prefix: string): string =>
  stdout.split("\n").find((line) => line.startsWith(prefix)) ?? "";

interface DispatchSeed {
  readonly key: string;
  readonly repository?: string;
  readonly plan: number;
  readonly phase: "plan" | "code";
  readonly round: number;
  readonly reason: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly total: number | null;
  readonly cost: number | null;
}

function telemetryHome(seeds: ReadonlyArray<DispatchSeed>): string {
  const home = tempDir("stats-telemetry-");
  const env = childEnv({ HOME: home, USERPROFILE: home });
  const telemetry = (args: ReadonlyArray<string>, input = "") =>
    spawnSync(BUN_RUNTIME, [cliEntry(), "telemetry", ...args], { env, encoding: "utf8", input });
  expectSuccess(telemetry(["on"]), "telemetry on");
  const start = Date.now() + 3_600_000;
  for (const seed of seeds) {
    const row = {
      dispatchKey: seed.key,
      repository: seed.repository ?? `${HOST}/${NWO}`,
      plan: seed.plan,
      phase: seed.phase,
      round: seed.round,
      lens: "full",
      reason: seed.reason,
      agent: `${seed.phase}-reviewer`,
      models: ["test/reviewer"],
      intendedRoute: null,
      fallbackRoutes: null,
      startedAt: start + seed.startedAt,
      endedAt: start + seed.endedAt,
      tokens:
        seed.total === null
          ? null
          : { input: seed.total, output: 0, cacheRead: 0, cacheWrite: 0, total: seed.total },
      cost: seed.cost,
      ompVersion: null,
    };
    expectSuccess(telemetry(["record"], JSON.stringify(row)), `telemetry record ${seed.key}`);
  }
  return home;
}

function closePlan(context: PlanCliContext, number: number, reason: string): void {
  context.updateIssue(number, (entry) => {
    entry.state = "CLOSED";
    entry.stateReason = reason;
    entry.labels = ["plan"];
  });
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan stats", () => {
  it(
    "prints every signal that holds for one round, with an unknown reason and no redundancy claim",
    () => {
      const context = planCliContext();
      const plan = context.stubPlan(body("in-flight"));
      record(context, [
        timeline(
          plan,
          comments([
            ...planLoop(1),
            codeRound(1, HEAD_1, BASE_1),
            response(1, { repaired: ["Finding 1: the parser keeps mixed case."] }),
            planRound(2),
            response(2, { decision: planPass(2) }),
            codeRound(2, HEAD_1, BASE_2),
          ]),
        ),
      ]);
      const result = context.runWithEnv({}, "stats", "--issue", String(plan));
      expectSuccess(result, "stats");
      const line = roundLine(result.stdout, `round #${plan} code 2 full:`);
      expect(line).toContain(
        "signals base-tip-changed, same-head, plan-pass-newer, repaired-previous;",
      );
      expect(line).toContain("; reason unknown;");
      expect(result.stdout).not.toMatch(/redundan/i);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints tokens and duration as missing with a coverage of 0 rounds, and never a total of 0",
    () => {
      const context = planCliContext();
      const plan = context.stubPlan();
      record(context, [timeline(plan, comments(planLoop(3)))]);
      const result = context.runWithEnv({}, "stats", "--issue", String(plan));
      expectSuccess(result, "stats");
      const rounds = result.stdout.split("\n").filter((line) => line.startsWith("round #"));
      expect(rounds).toHaveLength(3);
      for (const line of rounds) expect(line).toMatch(/; tokens missing; duration missing$/);
      expect(result.stdout).toContain(
        "telemetry: tokens missing, duration missing; coverage 0 of 3 rounds\n",
      );
      expect(result.stdout).toContain(
        "tokens missing, duration missing (coverage 0 of 3 rounds)\n",
      );
      expect(result.stdout).not.toMatch(/(?:tokens|duration) 0\b|\b0 (?:tokens|seconds|ms)\b/);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "joins the local dispatch rows to their rounds and keeps unknown and missing for a round without a row",
    () => {
      const context = planCliContext();
      const plan = context.stubPlan();
      record(context, [timeline(plan, comments([...planLoop(3), codeRound(1, HEAD_1, BASE_1)]))]);
      const home = telemetryHome([
        {
          key: "plan-1",
          repository: `${HOST}/${NWO.toLowerCase()}`,
          plan,
          phase: "plan",
          round: 1,
          reason: "first-round",
          startedAt: 0,
          endedAt: 60_000,
          total: 1000,
          cost: 0.5,
        },
        {
          key: "plan-2a",
          plan,
          phase: "plan",
          round: 2,
          reason: "repair-check",
          startedAt: 100_000,
          endedAt: 130_000,
          total: 2000,
          cost: 1,
        },
        {
          key: "plan-2b",
          plan,
          phase: "plan",
          round: 2,
          reason: "redispatch",
          startedAt: 140_000,
          endedAt: 190_000,
          total: 3000,
          cost: 1.5,
        },
        {
          key: "other-repo",
          repository: `${HOST}/${OWNER}/other`,
          plan,
          phase: "plan",
          round: 3,
          reason: "repair-check",
          startedAt: 0,
          endedAt: 1_000,
          total: 7,
          cost: 7,
        },
        {
          key: "code-1",
          plan,
          phase: "code",
          round: 1,
          reason: "first-round",
          startedAt: 200_000,
          endedAt: 230_000,
          total: null,
          cost: null,
        },
      ]);

      const result = context.runWithEnv(
        { env: { HOME: home, USERPROFILE: home } },
        "stats",
        "--issue",
        String(plan),
      );
      expectSuccess(result, "stats with telemetry");
      expect(roundLine(result.stdout, `round #${plan} plan 1 full:`)).toMatch(
        /; reason first-round; models .*; tokens 1000, cost 0\.5000; duration 60s$/,
      );
      expect(roundLine(result.stdout, `round #${plan} plan 2 delta:`)).toMatch(
        /; reason repair-check, redispatch; models .*; tokens 5000, cost 2\.5000; duration 90s$/,
      );
      expect(roundLine(result.stdout, `round #${plan} plan 3 delta:`)).toMatch(
        /; reason unknown; models .*; tokens missing; duration missing$/,
      );
      expect(roundLine(result.stdout, `round #${plan} code 1 full:`)).toMatch(
        /; reason first-round; models .*; tokens missing; duration 30s$/,
      );
      expect(result.stdout).toContain(
        "; reasons first-round 1, repair-check 1, redispatch 1, unknown 1; tokens per round median 3000, p90 5000, max 5000, total 6000, cost 3.0000 (coverage 2 of 3 rounds); duration seconds per round median 75, p90 90, max 90, total 150 (coverage 2 of 3 rounds)\n",
      );
      expect(result.stdout).toContain(
        "; reasons first-round 1; tokens missing (coverage 0 of 1 round); duration seconds per round median 30, p90 30, max 30, total 30 (coverage 1 of 1 round)\n",
      );
      expect(result.stdout).toContain(
        "telemetry: tokens total 6000, cost 3.0000 (coverage 2 of 4 rounds); duration total 180s (coverage 3 of 4 rounds)\n",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports each untrusted plan with its failure and counts no round of it, nor a comment by a previous assignee",
    () => {
      const context = planCliContext();
      const [reassigned, shared, edited, unassigned, trusted] = Array.from({ length: 5 }, () =>
        context.stubPlan(),
      );
      const loop = planLoop(2);
      record(context, [
        timeline(reassigned, [
          ...comments(loop),
          { __typename: "AssignedEvent", createdAt: time(30) },
        ]),
        timeline(shared, comments(loop), [AGENT, "second-agent"]),
        timeline(edited, [comment(1, planRound(1)), comment(2, loop[1], { edited: true })]),
        timeline(unassigned, comments(loop), []),
        timeline(trusted, [
          { __typename: "AssignedEvent", createdAt: time(0) },
          ...comments(loop),
          comment(9, codeRound(1, HEAD_1, BASE_1), { author: "previous-agent" }),
          comment(10, response(1, { decision: landing(HEAD_1) }), { author: "previous-agent" }),
        ]),
      ]);
      const result = context.runWithEnv({}, "stats");
      expectSuccess(result, "stats");
      expect(result.stdout).toContain(
        "coverage: 5 plans listed, 0 outside the window by issue dates, 5 read, 4 untrusted and left out of every metric\n",
      );
      expect(result.stdout).toContain(
        `untrusted #${reassigned}: owner-changed: the owner changed at ${time(30)}, not before the first review round comment\n`,
      );
      expect(result.stdout).toContain(
        `untrusted #${shared}: no-single-actor: plan #${shared} has no single assigned actor\n`,
      );
      expect(result.stdout).toContain(
        `untrusted #${edited}: edited-comment: comment 2 was edited (its lastEditedAt is not null)\n`,
      );
      expect(result.stdout).toContain(
        `untrusted #${unassigned}: no-single-actor: plan #${unassigned} has no single assigned actor\n`,
      );
      expect(result.stdout).toMatch(
        new RegExp(`^cohort plan v5 full ${NWO}: loops 1; completed 1;`, "m"),
      );
      expect(result.stdout).not.toMatch(/^cohort code /m);
      expect(result.stdout).toContain(
        "telemetry: tokens missing, duration missing; coverage 0 of 2 rounds\n",
      );
      const loops = result.stdout.split("\n").filter((line) => line.startsWith("loop #"));
      expect(loops).toStrictEqual([`loop #${trusted} plan: passed; cohort v5 full; segments 2`]);
      expect(result.stdout).not.toMatch(/^round #/m);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps a blocked and a retired loop in the denominator with their rounds as lower bounds, outside the completed median",
    () => {
      const context = planCliContext();
      const [blocked, retired, landed] = Array.from({ length: 3 }, () => context.stubPlan());
      context.updateIssue(blocked, (entry) => {
        entry.labels = ["plan", "plan:blocked"];
      });
      closePlan(context, retired, "NOT_PLANNED");
      closePlan(context, landed, "COMPLETED");
      record(context, [
        timeline(
          blocked,
          comments([
            ...planLoop(1),
            ...[1, 2, 3, 4, 5].map((round) => codeRound(round, HEAD_1, BASE_1)),
          ]),
        ),
        timeline(retired, comments(planLoop(undefined))),
        timeline(
          landed,
          comments([
            ...planLoop(3),
            codeRound(1, HEAD_1, BASE_1),
            embedded(codeRound(2, HEAD_2, BASE_1), response(1, { repaired: ["A fix."] })),
            response(2, { decision: landing(HEAD_2) }),
          ]),
        ),
      ]);
      const result = context.runWithEnv({}, "stats");
      expectSuccess(result, "stats");
      expect(result.stdout).toContain(
        `cohort plan v5 full ${NWO}: loops 3; completed 2; rounds to the first decision median 2, p90 3, max 3; all rounds including re-entries median 2, p90 3, max 3 (completed loops only; excludes 1 undecided loop: open 0, blocked 0, retired 1 [#${retired} >=1], incomplete 0);`,
      );
      expect(result.stdout).toContain(
        `cohort code v5 full ${NWO}: loops 2; completed 1; rounds to the first decision median 2, p90 2, max 2; all rounds including re-entries median 2, p90 2, max 2 (completed loops only; excludes 1 undecided loop: open 0, blocked 1 [#${blocked} >=5], retired 0, incomplete 0);`,
      );
      expect(result.stdout).toContain(
        `loop #${blocked} code: blocked; cohort v5 full; segments 5 (lower bound)\n`,
      );
      expect(result.stdout).toContain(
        `loop #${retired} plan: retired; cohort v5 full; segments 1 (lower bound)\n`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports a landing receipt on an open plan without claiming it merged",
    () => {
      const context = planCliContext();
      const plan = context.stubPlan();
      record(context, [
        timeline(
          plan,
          comments([codeRound(1, HEAD_1, BASE_1), response(1, { decision: landing(HEAD_1) })]),
        ),
      ]);

      const result = context.runWithEnv({}, "stats", "--issue", String(plan));
      expectSuccess(result, "stats landing receipt");
      expect(result.stdout).toContain(`loop #${plan} code: landing recorded;`);
      expect(result.stdout).not.toContain(`loop #${plan} code: landed;`);
      expect(result.stdout).toContain("rounds to the first decision median 1, p90 1, max 1");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "uses the midpoint median and retains nearest-rank p90 for an even cohort",
    () => {
      const context = planCliContext();
      const [short, long] = [context.stubPlan(), context.stubPlan()];
      recordNamed(context, [short, long]);
      record(context, [
        timeline(short, comments(planLoop(1))),
        timeline(long, comments(planLoop(9))),
      ]);

      const result = context.runWithEnv(
        {},
        "stats",
        "--issue",
        String(short),
        "--issue",
        String(long),
      );
      expectSuccess(result, "stats even cohort");
      expect(result.stdout).toContain("rounds to the first decision median 5, p90 9, max 9");
      expect(result.stdout).toContain("all rounds including re-entries median 5, p90 9, max 9");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps an unfinished re-entry out of the complete-history distribution",
    () => {
      const context = planCliContext();
      const complete = context.stubPlan();
      const open = context.stubPlan();
      recordNamed(context, [complete, open]);
      record(context, [
        timeline(complete, comments(planLoop(1))),
        timeline(open, comments([...planLoop(1), planRound(2), planRound(3)])),
      ]);

      const result = context.runWithEnv(
        {},
        "stats",
        "--issue",
        String(complete),
        "--issue",
        String(open),
      );
      expectSuccess(result, "stats open re-entry");
      expect(result.stdout).toContain("rounds to the first decision median 1, p90 1, max 1");
      expect(result.stdout).toContain("all rounds including re-entries median 1, p90 1, max 1");
      expect(result.stdout).toContain(
        `unfinished re-entry histories 1 [#${open} >=3]; all-rounds sample 1`,
      );
      expect(result.stdout).toContain(
        `loop #${open} plan: passed; cohort v5 full; segments 1 + 2 (last open)`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "splits a loop shaped like #473 into its first segment and a re-entry, reads only, and prints the same bytes twice",
    () => {
      const context = planCliContext();
      const plan = context.stubPlan(body("done"));
      closePlan(context, plan, "COMPLETED");
      const reply = timeline(
        plan,
        comments([
          ...planLoop(23),
          codeRound(1, HEAD_1, BASE_1, ", lens correctness"),
          embedded(codeRound(2, HEAD_2, BASE_1, ", delta"), response(1, { repaired: ["A fix."] })),
          embedded(codeRound(3, HEAD_3, BASE_1, ", delta"), response(2, { repaired: ["A fix."] })),
          response(3, { decision: landing(HEAD_3) }),
          planRound(24),
          response(24, { decision: planPass(24) }),
          codeRound(4, HEAD_3, BASE_1, ", lens correctness"),
          response(4, { decision: landing(HEAD_3) }),
        ]),
      );
      record(context, [reply], 2);
      const first = context.runWithEnv({}, "stats", "--issue", String(plan));
      const second = context.runWithEnv({}, "stats", "--issue", String(plan));
      expectSuccess(first, "first stats");
      expect(first.stdout).toContain(
        `loop #${plan} plan: passed; cohort v5 full; segments 23 + 1\n`,
      );
      expect(first.stdout).toContain(
        `loop #${plan} code: landing recorded; cohort v5 panel; segments 3 + 1\n`,
      );
      expect(roundLine(first.stdout, `round #${plan} code 4 panel:`)).toContain(
        "segment 2; signals same-head, plan-pass-newer, re-entry;",
      );
      expect(roundLine(first.stdout, `round #${plan} plan 24 delta:`)).toContain(
        "segment 2; signals re-entry;",
      );
      expect(first.stdout).toContain(
        `cohort plan v5 full ${NWO}: loops 1; completed 1; rounds to the first decision median 23, p90 23, max 23; all rounds including re-entries median 24, p90 24, max 24 (`,
      );
      expect(first.stdout).toContain(
        "; rounds with signal: repaired-previous 22, re-entry 1; tokens missing",
      );
      expect(first.stdout).toContain(
        "; rounds with signal: base-tip-changed 0, base-tip-unknown 0, same-head 1, plan-pass-newer 1, repaired-previous 2, re-entry 1; tokens missing",
      );
      expect(first.stdout).not.toMatch(/^round #\d+ plan .*(?:base-tip|same-head)/m);
      expect(second.stdout).toBe(first.stdout);
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gives a response inside a plan round comment to the plan round of its number, not to a later code round",
    () => {
      const context = planCliContext();
      const plan = context.stubPlan(body("in-flight"));
      record(context, [
        timeline(
          plan,
          comments([
            ...planLoop(2).slice(0, 2),
            planPass(2),
            codeRound(1, HEAD_1, BASE_1),
            embedded(codeRound(2, HEAD_2, BASE_1), response(1, { repaired: ["A fix."] })),
            embedded(planRound(3), response(2, { repaired: ["Finding 1: a plan fix."] })),
          ]),
        ),
      ]);
      const result = context.runWithEnv({}, "stats", "--issue", String(plan));
      expectSuccess(result, "stats");
      expect(roundLine(result.stdout, `round #${plan} plan 3 delta:`)).toContain(
        "segment 2; signals repaired-previous, re-entry;",
      );
      expect(roundLine(result.stdout, `round #${plan} code 2 full:`)).toContain(
        "; models missing;",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "selects loops by their first round comment and marks a window that ends after now as partial",
    () => {
      const context = planCliContext();
      const [early, late] = Array.from({ length: 2 }, () => context.stubPlan());
      for (const number of [early, late])
        context.updateIssue(number, (entry) => {
          entry.createdAt = "2026-08-01T00:00:00.000Z";
          entry.updatedAt = "2026-08-30T00:00:00.000Z";
        });
      const replies = [
        timeline(early, comments(planLoop(1), Date.parse("2026-08-10T00:00:00Z"))),
        timeline(late, comments(planLoop(1), Date.parse("2026-08-25T00:00:00Z"))),
      ];
      const loops = (stdout: string): Array<string> =>
        stdout.split("\n").filter((line) => line.startsWith("loop #"));

      record(context, replies);
      const since = context.runWithEnv(
        {},
        "stats",
        "--since",
        "2026-08-20",
        "--until",
        "2026-08-31",
      );
      expectSuccess(since, "stats --since");
      expect(since.stdout).toContain(
        "window: first round from 2026-08-20 to 2026-08-31 (12 days)\n",
      );
      expect(loops(since.stdout)).toStrictEqual([
        `loop #${late} plan: passed; cohort v5 full; segments 1`,
      ]);

      record(context, replies);
      const until = context.runWithEnv({}, "stats", "--until", "2026-08-15");
      expectSuccess(until, "stats --until");
      expect(until.stdout).toContain("window: first round on or before 2026-08-15\n");
      expect(loops(until.stdout)).toStrictEqual([
        `loop #${early} plan: passed; cohort v5 full; segments 1`,
      ]);

      record(context, replies);
      const partial = context.runWithEnv(
        {},
        "stats",
        "--since",
        "2026-08-01",
        "--until",
        "2999-12-31",
      );
      expectSuccess(partial, "stats partial");
      expect(partial.stdout).toMatch(/^window: .*; partial: --until is after now$/m);
      expect(loops(partial.stdout)).toHaveLength(2);
    },
    SPAWN_TIMEOUT_MS,
  );
});
