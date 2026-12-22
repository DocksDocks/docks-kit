import { describe, expect, it } from "vitest";

import { daysSince } from "../../../src/plan/staleReport";
import { TIMELINE_TRUST_QUERY, timelineBatchQuery } from "../../../src/plan/timelineTrust";
import type { StubEvent, StubIssue } from "../../fixtures/gh-stub/state.ts";
import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  body,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const HOST = "github.com";
const OWNER = "DocksDocks";
const NAME = "fixture";
const VIEWER = "plan-agent";
const DAY_MS = 86_400_000;
const PAUSE = '"paused: <what>; waits on <who>; review <YYYY-MM-DD>"';

const ago = (days: number): string =>
  new Date(Date.now() - days * DAY_MS - 3_600_000).toISOString();

const choices = (number: number): string =>
  `resume it, pause it with status ${number} blocked --reason ${PAUSE}, or retire it with retire ${number} --reason <text>`;

interface Timeline {
  readonly number: number;
  readonly assignees?: ReadonlyArray<string>;
  readonly comments: ReadonlyArray<{ readonly author: string; readonly createdAt: string }>;
}

const timelineNode = (
  context: PlanCliContext,
  { number, assignees = [VIEWER], comments }: Timeline,
): { readonly labeledEvents: boolean; readonly node: Readonly<Record<string, unknown>> } => {
  const stored = context.issue(number);
  const blocked = stored.labels.some((label) => label.toLowerCase() === "plan:blocked");
  return {
    labeledEvents: blocked,
    node: {
      url: `https://${HOST}/${OWNER}/${NAME}/issues/${number}`,
      assignedActors: {
        totalCount: assignees.length,
        nodes: assignees.map((login) => ({ login })),
      },
      timelineItems: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: comments.map((comment, index) => ({
          __typename: "IssueComment",
          fullDatabaseId: String(number * 100 + index),
          author: { login: comment.author },
          createdAt: comment.createdAt,
          lastEditedAt: null,
          body: "Work continues.",
        })),
      },
      ...(blocked
        ? {
            labeledEvents: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: (stored.events ?? [])
                .filter((event) => event.event === "labeled")
                .map((event) => ({
                  createdAt: event.createdAt ?? stored.updatedAt,
                  label: event.label ? { name: event.label.name } : null,
                })),
            },
          }
        : {}),
    },
  };
};

function recordTimelines(
  context: PlanCliContext,
  timelines: ReadonlyArray<Timeline>,
  runs = 1,
): void {
  const ordered = [...timelines].sort((a, b) => a.number - b.number);
  const built = ordered.map((entry) => ({
    number: entry.number,
    ...timelineNode(context, entry),
  }));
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
      `query=${timelineBatchQuery(built.map(({ number, labeledEvents }) => ({ number, labeledEvents })))}`,
    ],
    stdout: `${JSON.stringify({
      data: {
        repository: Object.fromEntries(built.map(({ number, node }) => [`i${number}`, node])),
      },
    })}\n`,
  };
  context.updateState((state) => {
    state.recorded = Array.from({ length: runs }, () => reply);
  });
}

const openQuestions = (text: string): string =>
  body().replace("## Open questions\n\nNone.", `## Open questions\n\n${text}`);

function plan(
  context: PlanCliContext,
  text: string,
  update: (entry: StubIssue) => void = () => undefined,
): number {
  const number = context.stubPlan(text);
  context.updateIssue(number, update);
  return number;
}

const blockedSince =
  (...events: ReadonlyArray<StubEvent>) =>
  (entry: StubIssue) => {
    entry.labels = ["plan", "plan:blocked"];
    entry.events = [...events];
  };

describe("daysSince", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");

  it("counts whole days and rounds a part day down", () => {
    expect(daysSince("2026-11-11T12:00:00Z", now)).toBe(30);
    expect(daysSince("2026-11-11T12:00:01Z", now)).toBe(29);
  });

  it("reads a time after now as zero days, never negative", () => {
    expect(daysSince("2026-12-11T12:00:05Z", now)).toBe(0);
  });
});

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan list --stale", () => {
  it(
    "counts idle days from the newest trusted comment and ignores label, title, and updatedAt changes",
    () => {
      const context = planCliContext();
      const stale = plan(context, body("in-flight"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
        entry.title = "renamed yesterday";
        entry.updatedAt = ago(1);
        entry.events = [{ event: "labeled", label: { name: "plan:ongoing" }, createdAt: ago(1) }];
      });
      const fresh = plan(context, body());
      recordTimelines(context, [
        {
          number: stale,
          comments: [
            { author: VIEWER, createdAt: ago(30) },
            { author: "someone-else", createdAt: ago(1) },
          ],
        },
        { number: fresh, comments: [{ author: VIEWER, createdAt: ago(3) }] },
      ]);
      const result = context.run("list", "--stale", "14");
      expectSuccess(result, "list --stale 14");
      expect(result.stdout).toBe(
        [
          `ongoing\t#${stale}\trenamed yesterday\tidle 30d\tnot blocked\treason absent\treview none\tassignee ${VIEWER}\towner none\tbody edit none`,
          `advice: #${stale} idle 30d; ${choices(stale)}`,
          "",
        ].join("\n"),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps a changed assignee visible with unknown activity",
    () => {
      const context = planCliContext();
      const changed = plan(context, body());
      const shared = plan(context, body(), (entry) => {
        entry.assignees = [VIEWER, "other-agent"];
      });
      recordTimelines(context, [
        {
          number: changed,
          assignees: ["new-agent"],
          comments: [{ author: "new-agent", createdAt: ago(1) }],
        },
        { number: shared, comments: [{ author: VIEWER, createdAt: ago(1) }] },
      ]);
      const result = context.run("list", "--stale", "9999");
      expectSuccess(result, "list after reassignment");
      expect(result.stdout).toBe(
        [
          `planned\t#${changed}\tplan ${changed}\tidle unknown (actor-differs)\tnot blocked\treason absent\treview none\tassignee ${VIEWER}\towner none\tbody edit none`,
          `planned\t#${shared}\tplan ${shared}\tidle unknown (actor-differs)\tnot blocked\treason absent\treview none\tassignee ${VIEWER},other-agent\towner none\tbody edit none`,
          `advice: #${changed} activity unknown: the listing and timeline report different assignees; ${choices(changed)}`,
          `advice: #${shared} activity unknown: the listing and timeline report different assignees; ${choices(shared)}`,
          "",
        ].join("\n"),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads label history only for blocked rows that survive the activity filter",
    () => {
      const context = planCliContext();
      const blocked = blockedSince({
        event: "labeled",
        label: { name: "plan:blocked" },
        createdAt: ago(5),
      });
      const fresh = plan(context, body(), blocked);
      const stale = plan(context, body(), blocked);
      const invalid = plan(context, body(), blocked);
      recordTimelines(context, [
        { number: fresh, comments: [{ author: VIEWER, createdAt: ago(3) }] },
        { number: stale, comments: [{ author: VIEWER, createdAt: ago(30) }] },
        { number: invalid, comments: [{ author: VIEWER, createdAt: "invalid" }] },
      ]);
      const result = context.run("list", "--stale", "14");
      expectSuccess(result, "list blocked plans");
      expect(result.stdout).not.toContain(`#${invalid}\t`);
      expect(result.stdout).toContain(`#${stale}\tplan ${stale}\tidle 30d\tblocked 5d`);
      expect(result.stdout).not.toContain(`#${fresh}\t`);
      const { calls } = context.loadState();
      const batchQuery = timelineBatchQuery(
        [fresh, stale, invalid].map((number) => ({ number, labeledEvents: true })),
      );
      expect(calls.filter((args) => args.includes(`query=${batchQuery}`))).toHaveLength(1);
      expect(
        calls.filter(
          (args) =>
            args.some((arg) => arg.includes("[LABELED_EVENT]")) &&
            !args.includes(`query=${batchQuery}`),
        ),
      ).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "lists a plan with two assignees as idle unknown with the trust failure, never as zero days",
    () => {
      const context = planCliContext();
      const shared = plan(context, body(), (entry) => {
        entry.assignees = [VIEWER, "other-agent"];
      });
      recordTimelines(context, [
        {
          number: shared,
          assignees: [VIEWER, "other-agent"],
          comments: [{ author: VIEWER, createdAt: ago(0) }],
        },
      ]);
      const result = context.run("list", "--stale", "9999");
      expectSuccess(result, "list --stale 9999");
      expect(result.stdout).toBe(
        [
          `planned\t#${shared}\tplan ${shared}\tidle unknown (no-single-actor)\tnot blocked\treason absent\treview none\tassignee ${VIEWER},other-agent\towner none\tbody edit none`,
          `advice: #${shared} activity unknown: plan #${shared} has no single assigned actor; ${choices(shared)}`,
          "",
        ].join("\n"),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reads legacy, malformed, absent, and structured Blocked lines without failing",
    () => {
      const context = planCliContext();
      const event = { event: "labeled", label: { name: "plan:blocked" }, createdAt: ago(2) };
      const legacy = plan(
        context,
        openQuestions("Blocked: waiting on GitHub support\u2014ticket 123\n\nNone."),
        blockedSince(event),
      );
      const malformed = plan(
        context,
        openQuestions("Blocked: waiting: GitHub support; review 2026-12-20\n\nNone."),
        blockedSince(event),
      );
      const absent = plan(context, body(), blockedSince(event));
      const structured = plan(
        context,
        openQuestions(
          "Blocked: paused: other work first; waits on plan-agent; review 2026-12-20\n\nNone.",
        ),
        (entry) => {
          blockedSince(event)(entry);
          entry.lastEditedAt = "2026-12-01T08:00:00Z";
        },
      );
      const numbers = [legacy, malformed, absent, structured];
      recordTimelines(
        context,
        numbers.map((number) => ({
          number,
          comments: [{ author: VIEWER, createdAt: ago(20) }],
        })),
      );
      const result = context.run("list", "--stale", "14");
      expectSuccess(result, "list --stale 14");
      const prefix = (number: number) =>
        `blocked\t#${number}\tplan ${number}\tidle 20d\tblocked 2d`;
      const tail = `assignee ${VIEWER}\towner none`;
      expect(result.stdout.split("\n").slice(0, 4)).toStrictEqual([
        `${prefix(legacy)}\treason legacy: waiting on GitHub support\u2014ticket 123\treview none\t${tail}\tbody edit none`,
        `${prefix(malformed)}\treason legacy: waiting: GitHub support; review 2026-12-20 (not <kind>: <what>; waits on <who>; review <YYYY-MM-DD>: no waits on <who>)\treview none\t${tail}\tbody edit none`,
        `${prefix(absent)}\treason absent\treview none\t${tail}\tbody edit none`,
        `${prefix(structured)}\treason paused: other work first; waits on plan-agent\treview 2026-12-20\t${tail}\tbody edit 2026-12-01 not counted`,
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "flags a review date before today in the advice line and leaves today and later dates out",
    () => {
      const context = planCliContext();
      const event = { event: "labeled", label: { name: "plan:blocked" }, createdAt: ago(10) };
      const reviewed = (date: string) =>
        plan(
          context,
          openQuestions(
            `Blocked: waiting: a release; waits on plan-agent; review ${date}\n\nNone.`,
          ),
          blockedSince(event),
        );
      const passed = reviewed(ago(3).slice(0, 10));
      const today = reviewed(new Date().toISOString().slice(0, 10));
      const later = reviewed(ago(-3).slice(0, 10));
      recordTimelines(
        context,
        [passed, today, later].map((number) => ({
          number,
          comments: [{ author: VIEWER, createdAt: ago(20) }],
        })),
      );
      const result = context.run("list", "--stale", "14");
      expectSuccess(result, "list --stale 14");
      expect(result.stdout.split("\n").filter((line) => line.startsWith("advice: "))).toStrictEqual(
        [
          `advice: #${passed} idle 20d; review date ${ago(3).slice(0, 10)} passed; ${choices(passed)}`,
          `advice: #${today} idle 20d; ${choices(today)}`,
          `advice: #${later} idle 20d; ${choices(later)}`,
        ],
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "counts the days blocked from the newest plan:blocked label event",
    () => {
      const context = planCliContext();
      const blocked = plan(
        context,
        openQuestions("Blocked: waiting on GitHub support\n\nNone."),
        blockedSince(
          { event: "labeled", label: { name: "plan:blocked" }, createdAt: ago(20) },
          { event: "unlabeled", label: { name: "plan:blocked" }, createdAt: ago(15) },
          { event: "labeled", label: { name: "plan:ongoing" }, createdAt: ago(15) },
          { event: "labeled", label: { name: "plan:blocked" }, createdAt: ago(5) },
        ),
      );
      recordTimelines(context, [
        { number: blocked, comments: [{ author: VIEWER, createdAt: ago(25) }] },
      ]);
      const result = context.run("list", "--stale", "0");
      expectSuccess(result, "list --stale 0");
      expect(result.stdout.split("\t").slice(3, 5)).toStrictEqual(["idle 25d", "blocked 5d"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "shows the Owner line outside a code block as the owner while status still refuses for the assignee",
    () => {
      const context = planCliContext();
      const owned = plan(
        context,
        openQuestions(`\`\`\`text\nOwner: example-only\n\`\`\`\n\nOwner: ${VIEWER}\n\nNone.`),
        (entry) => {
          entry.assignees = ["other-agent"];
        },
      );
      recordTimelines(context, [
        {
          number: owned,
          assignees: ["other-agent"],
          comments: [{ author: "other-agent", createdAt: ago(40) }],
        },
      ]);
      const result = context.run("list", "--stale", "14");
      expectSuccess(result, "list --stale 14");
      expect(result.stdout.split("\n")[0]).toBe(
        `planned\t#${owned}\tplan ${owned}\tidle 40d\tnot blocked\treason absent\treview none\tassignee other-agent\towner ${VIEWER}\tbody edit none`,
      );
      refuse(
        context.run("status", String(owned), "ongoing"),
        `plan #${owned} is owned by other-agent`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "writes nothing and prints the same bytes on a second run",
    () => {
      const context = planCliContext();
      const idle = plan(context, body());
      const shared = plan(context, body(), (entry) => {
        entry.assignees = [VIEWER, "other-agent"];
      });
      const blocked = plan(
        context,
        body(),
        blockedSince({ event: "labeled", label: { name: "plan:blocked" }, createdAt: ago(3) }),
      );
      recordTimelines(
        context,
        [
          { number: idle, comments: [{ author: VIEWER, createdAt: ago(30) }] },
          {
            number: shared,
            assignees: [VIEWER, "other-agent"],
            comments: [],
          },
          { number: blocked, comments: [] },
        ],
        2,
      );
      const first = context.run("list", "--stale", "14");
      const second = context.run("list", "--stale", "14");
      expectSuccess(first, "first list --stale 14");
      expect(second.stdout).toBe(first.stdout);
      expect(first.stdout.split("\n").filter((line) => line.startsWith("advice: "))).toHaveLength(
        3,
      );
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a --stale value that is no whole number of days",
    () => {
      const context = planCliContext();
      refuse(
        context.run("list", "--stale", "two"),
        "--stale requires a whole number of days, not two",
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan list and status keep their bytes", () => {
  it(
    "prints plain list and list --status ongoing as before",
    () => {
      const context = planCliContext();
      const planned = plan(context, body());
      const ongoing = plan(context, body(), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const blocked = plan(context, body(), blockedSince());
      const finished = plan(context, body(), (entry) => {
        entry.state = "CLOSED";
        entry.stateReason = "COMPLETED";
      });
      const unmarked = plan(context, body().replace("<!-- plan-contract: v5 -->\n\n", ""));
      const all = context.run("list");
      expectSuccess(all, "list");
      expect(all.stdout).toBe(
        [
          `planned\t#${planned}\tplan ${planned}`,
          `ongoing\t#${ongoing}\tplan ${ongoing}`,
          `blocked\t#${blocked}\tplan ${blocked}`,
          `unreadable\t#${unmarked}\tplan ${unmarked}`,
          `finished\t#${finished}\tplan ${finished}`,
          "",
        ].join("\n"),
      );
      const selected = context.run("list", "--status", "ongoing");
      expectSuccess(selected, "list --status ongoing");
      expect(selected.stdout).toBe(`ongoing\t#${ongoing}\tplan ${ongoing}\n`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "writes the same bodies for status blocked --reason and status ongoing",
    () => {
      const context = planCliContext();
      const number = plan(
        context,
        openQuestions(`Blocked: an older reason\n\nOwner: ${VIEWER}\n\nNone.`),
      );
      expectSuccess(
        context.run("status", String(number), "blocked", "--reason", "waiting on GitHub support"),
        "status blocked",
      );
      expect(context.issue(number).body).toBe(
        openQuestions(`Blocked: waiting on GitHub support\n\nOwner: ${VIEWER}\n\nNone.`),
      );
      expectSuccess(context.run("status", String(number), "ongoing"), "status ongoing");
      expect(context.issue(number).body).toBe(openQuestions(`Owner: ${VIEWER}\n\nNone.`));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "isolates field-local labeledEvents, whole-issue label, and comment-author errors in stale batches",
    () => {
      const recent = ago(2);

      const contextA = planCliContext();
      const a1 = plan(
        contextA,
        body("blocked"),
        blockedSince({ event: "labeled", label: { name: "plan:blocked" }, createdAt: ago(20) }),
      );
      const a2 = plan(contextA, body("active"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const a3 = plan(contextA, body("active"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const builtA = [a1, a2, a3].map((number) => ({
        number,
        ...timelineNode(contextA, {
          number,
          comments: [{ author: VIEWER, createdAt: recent }],
        }),
      }));
      contextA.updateState((state) => {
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
              `query=${timelineBatchQuery(builtA.map(({ number, labeledEvents }) => ({ number, labeledEvents })))}`,
            ],
            status: 1,
            stderr: "gh: labeledEvents failed",
            stdout: `${JSON.stringify({
              data: {
                repository: {
                  [`i${a1}`]: {
                    ...builtA[0]?.node,
                    labeledEvents: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [null],
                    },
                  },
                  [`i${a2}`]: builtA[1]?.node,
                  [`i${a3}`]: builtA[2]?.node,
                },
              },
              errors: [
                {
                  path: ["repository", `i${a1}`, "labeledEvents", "nodes", 0, "label"],
                  message: "Could not resolve label",
                },
              ],
            })}\n`,
          },
        ];
      });
      const resA = contextA.run("list", "--stale", "14");
      expectSuccess(resA, "list --stale 14 with labeledEvents error");
      expect(resA.stdout).toBe("");

      const contextB = planCliContext();
      const b1 = plan(
        contextB,
        body("blocked"),
        blockedSince({ event: "labeled", label: { name: "plan:blocked" }, createdAt: ago(20) }),
      );
      const b2 = plan(contextB, body("active"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const b3 = plan(contextB, body("active"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const builtB = [b1, b2, b3].map((number) => ({
        number,
        ...timelineNode(contextB, {
          number,
          comments: [{ author: VIEWER, createdAt: recent }],
        }),
      }));
      const retryNodeB1 = {
        url: `https://${HOST}/${OWNER}/${NAME}/issues/${b1}`,
        assignedActors: { totalCount: 1, nodes: [{ login: VIEWER }] },
        timelineItems: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              __typename: "IssueComment",
              fullDatabaseId: String(b1 * 100),
              author: { login: VIEWER },
              createdAt: recent,
              lastEditedAt: null,
              body: "Work continues.",
            },
          ],
        },
      };
      contextB.updateState((state) => {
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
              `query=${timelineBatchQuery(builtB.map(({ number, labeledEvents }) => ({ number, labeledEvents })))}`,
            ],
            status: 1,
            stderr: "gh: label error",
            stdout: `${JSON.stringify({
              data: {
                repository: {
                  [`i${b1}`]: null,
                  [`i${b2}`]: builtB[1]?.node,
                  [`i${b3}`]: builtB[2]?.node,
                },
              },
              errors: [{ path: ["repository", `i${b1}`], message: "Could not resolve label" }],
            })}\n`,
          },
          {
            args: [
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
              `n=${b1}`,
              "-f",
              `query=${TIMELINE_TRUST_QUERY}`,
            ],
            stdout: `${JSON.stringify({ data: { repository: { issue: retryNodeB1 } } })}\n`,
          },
        ];
      });
      const resB = contextB.run("list", "--stale", "14");
      expectSuccess(resB, "list --stale 14 with nulled blocked issue");
      expect(resB.stdout).toBe("");

      const contextC = planCliContext();
      const c1 = plan(contextC, body("active"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const c2 = plan(contextC, body("active"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const c3 = plan(contextC, body("active"), (entry) => {
        entry.labels = ["plan", "plan:ongoing"];
      });
      const builtC = [c1, c2, c3].map((number) => ({
        number,
        ...timelineNode(contextC, {
          number,
          comments: [{ author: VIEWER, createdAt: recent }],
        }),
      }));
      contextC.updateState((state) => {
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
              `query=${timelineBatchQuery(builtC.map(({ number, labeledEvents }) => ({ number, labeledEvents })))}`,
            ],
            status: 1,
            stderr: "gh: author failed",
            stdout: `${JSON.stringify({
              data: {
                repository: {
                  [`i${c1}`]: builtC[0]?.node,
                  [`i${c2}`]: builtC[1]?.node,
                  [`i${c3}`]: builtC[2]?.node,
                },
              },
              errors: [
                {
                  path: ["repository", `i${c1}`, "timelineItems", "nodes", 0, "author"],
                  message: "Could not resolve author",
                },
              ],
            })}\n`,
          },
        ];
      });
      const resC = contextC.run("list", "--stale", "14");
      expectSuccess(resC, "list --stale 14 with comment-author error");
      expect(resC.stdout).toContain(`#${c1}\t`);
      expect(resC.stdout).toContain("idle unknown (read-errors)");
      expect(resC.stdout).not.toContain(`#${c2}`);
      expect(resC.stdout).not.toContain(`#${c3}`);
    },
    SPAWN_TIMEOUT_MS,
  );
});
