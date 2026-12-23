import { delimiter } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { followUpStatesQuery, planFollowUps } from "../../../src/plan/followUps";
import { PlanServicesLive } from "../../../src/plan/services";
import { timelineBatchQuery } from "../../../src/plan/timelineTrust";
import {
  body,
  expectSuccess,
  GH_STUB_DIR,
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  planCliContext,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const HOST = "github.com";
const OWNER = "DocksDocks";
const NAME = "fixture";
const AGENT = "plan-agent";
const HEAD = "a1".repeat(20);
const START = Date.parse("2026-08-21T00:00:00Z");
const NO_LINK = "no link found in the scanned scope";

interface Comment {
  readonly text: string;
  readonly author?: string;
  readonly edited?: boolean;
}

const issue = (number: number, nameWithOwner = `${OWNER}/${NAME}`): string =>
  `https://${HOST}/${nameWithOwner}/issues/${number}`;

const passLine = (phase: "plan" | "code", round: number, item: number): string =>
  phase === "plan"
    ? `Plan pass: item ${item}, round ${round}`
    : `Landing: Code pass item ${item}, reviewed head ${HEAD}`;

const pending = (phase: "plan" | "code", round: number): string =>
  [
    `#### Manager response to round ${round}`,
    "",
    passLine(phase, round, phase === "plan" ? 3 : 4),
    "",
    "Follow-up issue: pending",
    "",
    "- [medium] F1 stays open.",
    "",
  ].join("\n");

const passWithLine = (phase: "plan" | "code", round: number, url: string): string =>
  [
    `#### Manager response to round ${round}`,
    "",
    passLine(phase, round, phase === "plan" ? 3 : 4),
    "",
    `Follow-up issue: ${url}`,
    "",
  ].join("\n");

const receipt = (url: string, id: number): string => `Follow-up issue: ${url}\nFor: ${id}\n`;

function timelineEntry(number: number, comments: ReadonlyArray<Comment>) {
  const nodes = comments.map((entry, index) => ({
    __typename: "IssueComment",
    fullDatabaseId: String(index + 1),
    author: { login: entry.author ?? AGENT },
    createdAt: new Date(START + (index + 1) * 60_000).toISOString(),
    lastEditedAt: entry.edited === true ? new Date(START).toISOString() : null,
    body: entry.text,
  }));
  return {
    number,
    node: {
      url: issue(number),
      assignedActors: { totalCount: 1, nodes: [{ login: AGENT }] },
      timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
    },
  };
}

function timelinesReply(entries: ReadonlyArray<ReturnType<typeof timelineEntry>>) {
  const ordered = [...entries].sort((a, b) => a.number - b.number);
  return {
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
        repository: Object.fromEntries(ordered.map((entry) => [`i${entry.number}`, entry.node])),
      },
    })}\n`,
  };
}

function statesReply(states: Readonly<Record<number, "OPEN" | "CLOSED">>) {
  const numbers = Object.keys(states)
    .map(Number)
    .sort((a, b) => a - b);
  return {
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
      `query=${followUpStatesQuery(numbers)}`,
    ],
    stdout: `${JSON.stringify({
      data: {
        repository: Object.fromEntries(
          numbers.map((number) => [`i${number}`, { state: states[number] }]),
        ),
      },
    })}\n`,
  };
}

function record(
  context: PlanCliContext,
  replies: ReadonlyArray<{ readonly args: Array<string>; readonly stdout: string }>,
): void {
  context.updateState((state) => {
    state.recorded = [...(state.recorded ?? []), ...replies];
  });
}

function closePlan(context: PlanCliContext, number: number): void {
  context.updateIssue(number, (entry) => {
    entry.state = "CLOSED";
    entry.stateReason = "COMPLETED";
    entry.labels = ["plan"];
  });
}

function inventory(context: PlanCliContext): Array<string> {
  const result = context.run("follow-ups");
  expectSuccess(result, "follow-ups");
  expect(result.stdout).not.toMatch(/orphan/i);
  return result.stdout.split("\n").slice(0, -1);
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan follow-ups", () => {
  it(
    "reads trusted receipts bound to a pending response and legacy pass lines, once per URL, with their state",
    () => {
      const context = planCliContext();
      const plan = context.stubPlan();
      record(context, [
        timelinesReply([
          timelineEntry(plan, [
            { text: pending("code", 2) },
            { text: receipt(issue(901), 1) },
            { text: receipt(issue(905), 7) },
            { text: receipt(issue(906), 1), author: "someone-else" },
            { text: passWithLine("plan", 3, issue(902)) },
            { text: passWithLine("code", 5, issue(901)) },
          ]),
        ]),
        statesReply({ 901: "OPEN", 902: "CLOSED" }),
      ]);
      expect(inventory(context)).toStrictEqual([
        `${issue(901)}\topen\tfrom #${plan} code round 2\t${NO_LINK}`,
        `${issue(902)}\tclosed\tfrom #${plan} plan round 3\t${NO_LINK}`,
        "gaps: none",
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "links a follow-up to each open plan that names or closes it outside a fenced block",
    () => {
      const context = planCliContext();
      const source = context.stubPlan();
      const byUrl = context.stubPlan(`${body()}\nSee ${issue(901)} and ${OWNER}/${NAME}#902.\n`);
      const byNumber = context.stubPlan(`${body()}\nFixes #903. Related: #904 and #901.\n`);
      const fenced = context.stubPlan(
        `${body()}\n\`\`\`text\nCloses #905\n\`\`\`\n\nSee other/${NAME}#905 and ${issue(905, `other/${NAME}`)}.\n`,
      );
      const closed = context.stubPlan(`${body()}\nCloses #904.\n`);
      closePlan(context, closed);
      record(context, [
        timelinesReply([
          timelineEntry(
            source,
            [901, 902, 903, 904, 905].map((number, index) => ({
              text: passWithLine("code", index + 1, issue(number)),
            })),
          ),
          ...[byUrl, byNumber, fenced, closed].map((number) => timelineEntry(number, [])),
        ]),
        statesReply({ 901: "OPEN", 902: "OPEN", 903: "OPEN", 904: "OPEN", 905: "OPEN" }),
      ]);
      expect(inventory(context)).toStrictEqual([
        `${issue(901)}\topen\tfrom #${source} code round 1\tin #${byUrl} names, in #${byNumber} names`,
        `${issue(902)}\topen\tfrom #${source} code round 2\tin #${byUrl} names`,
        `${issue(903)}\topen\tfrom #${source} code round 3\tin #${byNumber} closes`,
        `${issue(904)}\topen\tfrom #${source} code round 4\tin #${byNumber} names`,
        `${issue(905)}\topen\tfrom #${source} code round 5\t${NO_LINK}`,
        "gaps: none",
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "takes no link from an open plan whose timeline fails the trust read",
    () => {
      const context = planCliContext();
      const source = context.stubPlan();
      const untrusted = context.stubPlan(`${body()}\nCloses #901.\n`);
      const trusted = context.stubPlan(`${body()}\nSee #901.\n`);
      record(context, [
        timelinesReply([
          timelineEntry(source, [{ text: passWithLine("code", 1, issue(901)) }]),
          timelineEntry(untrusted, [{ text: "A note.", edited: true }]),
          timelineEntry(trusted, []),
        ]),
        statesReply({ 901: "OPEN" }),
      ]);
      expect(inventory(context)).toStrictEqual([
        `${issue(901)}\topen\tfrom #${source} code round 1\tin #${trusted} names`,
        `gap: #${untrusted} untrusted: edited-comment: comment 1 was edited (its lastEditedAt is not null)`,
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "names an untrusted plan and a follow-up of another repository as gaps, and reads no follow-up of either",
    () => {
      const context = planCliContext();
      const untrusted = context.stubPlan();
      const trusted = context.stubPlan(`${body()}\nSee other/${NAME}#7.\n`);
      record(context, [
        timelinesReply([
          timelineEntry(untrusted, [
            { text: pending("code", 1) },
            { text: receipt(issue(901), 1), edited: true },
          ]),
          timelineEntry(trusted, [{ text: passWithLine("code", 1, issue(7, `other/${NAME}`)) }]),
        ]),
      ]);
      expect(inventory(context)).toStrictEqual([
        `gap: #${untrusted} untrusted: edited-comment: comment 2 was edited (its lastEditedAt is not null)`,
        `gap: ${issue(7, `other/${NAME}`)} from #${trusted} code round 1 is in another repository; not resolved`,
      ]);
      expect(
        context.loadState().calls.some((call) => call.some((arg) => /\bi\d+:issue\(/.test(arg))),
        "no state read of a follow-up",
      ).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "names the plan limit as a gap when the list stops at it",
    async () => {
      const context = planCliContext();
      const plans = [context.stubPlan(), context.stubPlan(), context.stubPlan()];
      record(context, [timelinesReply(plans.slice(1).map((number) => timelineEntry(number, [])))]);
      vi.stubEnv("PATH", `${GH_STUB_DIR}${delimiter}${process.env["PATH"] ?? ""}`);
      vi.stubEnv("GH_STUB_STATE", `${context.scratch}/gh-state.json`);
      const written: Array<string> = [];
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
      onTestFinished(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      });
      await Effect.runPromise(
        planFollowUps([], 2).pipe(
          Effect.provide(PlanServicesLive.pipe(Layer.provide(BunServices.layer))),
        ),
      );
      expect(written.join("")).toBe("gap: the list stopped at 2 plans; more plans may exist\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "isolates a comment-author GraphQL error to only that plan in a multi-plan batch",
    () => {
      const context = planCliContext();
      const first = context.stubPlan();
      const second = context.stubPlan();
      const third = context.stubPlan();
      const entries = [
        timelineEntry(first, [{ text: "Work continues." }]),
        timelineEntry(second, []),
        timelineEntry(third, []),
      ];
      context.updateState((state) => {
        state.recorded = [
          {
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
              `query=${timelineBatchQuery(entries.map((entry) => ({ number: entry.number })))}`,
            ],
            status: 1,
            stderr: "gh: author failed",
            stdout: `${JSON.stringify({
              data: {
                repository: Object.fromEntries(
                  entries.map((entry) => [`i${entry.number}`, entry.node]),
                ),
              },
              errors: [
                {
                  path: ["repository", `i${first}`, "timelineItems", "nodes", 0, "author"],
                  message: "Could not resolve author",
                },
              ],
            })}\n`,
          },
        ];
      });
      const result = context.run("follow-ups");
      expectSuccess(result, "follow-ups with field-local author error");
      expect(result.stdout).toBe(
        `gap: #${first} untrusted: read-errors: the timeline read of plan #${first} returned errors\n`,
      );
      expect(result.stdout).not.toContain(`#${second}`);
      expect(result.stdout).not.toContain(`#${third}`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "surfaces global and malformed GraphQL errors from the follow-up state read",
    () => {
      for (const [label, errors, expectedReason] of [
        ["global error", [{ message: "API rate limit exceeded" }], "API rate limit exceeded"],
        ["malformed errors", "not-an-array", "malformed errors"],
      ] as const) {
        const context = planCliContext();
        const plan = context.stubPlan();
        record(context, [
          timelinesReply([timelineEntry(plan, [{ text: passWithLine("code", 1, issue(901)) }])]),
          {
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
              `query=${followUpStatesQuery([901])}`,
            ],
            stdout: `${JSON.stringify({ data: null, errors })}\n`,
          },
        ]);
        expect(inventory(context), label).toStrictEqual([
          `${issue(901)}\tunknown\tfrom #${plan} code round 1\t${NO_LINK}`,
          `gap: ${issue(901)} state unknown: ${expectedReason}`,
        ]);
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
