import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  QUOTE,
  ULTRA_LINE,
  at,
  post,
  postUltra,
  runStart,
  ultraEvent,
  withGoal,
} from "../../lib/plan/grantFixtures";
import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResultLike,
  body,
  expectSuccess,
  planCliContext,
} from "../../lib/plan/harness";
import { editPlanInProcess, runPlanInProcess } from "../../lib/plan/inProcess";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// Authority events and the `grant:` line of `show` (contract, Delegated decisions).

const YOLO_LINE = "Yolo: the user delegated every decision except the merge to the agent.";
const delegatedLine = (quote: string): string =>
  `Delegated: the user delegated the design and tradeoff decisions to the agent. User: "${quote}"`;

function setCreatedAt(
  context: PlanCliContext,
  number: number,
  id: string,
  createdAt: string,
): void {
  context.updateIssue(number, (entry) => {
    const comment = entry.comments?.find((candidate) => String(candidate.id) === id);
    if (comment === undefined) throw new Error(`plan #${number} has no comment ${id}`);
    comment.createdAt = createdAt;
  });
}

// The output of `show`, after a check that the grant line follows the reviews line and the authority line follows it.
function parseShow(
  shown: PlanResultLike,
  number: number,
): {
  readonly grant: string | undefined;
  readonly authority: string | undefined;
  readonly lines: ReadonlyArray<string>;
} {
  expectSuccess(shown, `show #${number}`);
  const lines = shown.stdout.split("\n");
  expect(lines[1]).toMatch(/^reviews: /);
  expect(lines[2]).toMatch(/^loops: /);
  expect(lines[3]).toMatch(/^grant: /);
  expect(lines[4]).toMatch(/^authority: /);
  return { grant: lines[3], authority: lines[4], lines };
}

function showCli(context: PlanCliContext, number: number) {
  return parseShow(context.run("show", String(number)), number);
}

async function show(context: PlanCliContext, number: number) {
  return parseShow(await runPlanInProcess(context, ["show", String(number)]), number);
}

const grantLine = async (context: PlanCliContext, number: number): Promise<string | undefined> =>
  (await show(context, number)).grant;

const grantLineCli = (context: PlanCliContext, number: number): string | undefined =>
  showCli(context, number).grant;

function draftPlan(context: PlanCliContext, title: string, text = body()): number {
  const number = context.stubPlan(text);
  context.updateIssue(number, (entry) => {
    entry.title = title;
    entry.labels = ["plan", "plan:drafting"];
  });
  return number;
}

// A child plan of `parent` whose Goal holds `lines`.
function childWithGoal(
  context: PlanCliContext,
  parent: number,
  ...lines: ReadonlyArray<string>
): number {
  const child = draftPlan(context, "child plan", withGoal(...lines));
  context.updateIssue(parent, (entry) => {
    entry.subIssues = [...(entry.subIssues ?? []), child];
  });
  return child;
}

// The SHA-256 of the stored body of comment `id`, which the authority line prints.
function bodyHash(context: PlanCliContext, number: number, id: string): string {
  const comment = context.issue(number).comments?.find((entry) => String(entry.id) === id);
  if (comment === undefined) throw new Error(`plan #${number} has no comment ${id}`);
  return createHash("sha256").update(comment.body, "utf8").digest("hex");
}

const latestLine = (context: PlanCliContext, number: number, id: string): string =>
  `authority: latest comment ${id} sha256 ${bodyHash(context, number, id)}`;

function linkedUltraChild(context: PlanCliContext): {
  readonly plan: number;
  readonly again: string;
  readonly child: number;
  readonly linked: string;
} {
  const plan = draftPlan(context, "authority line", withGoal(ULTRA_LINE));
  const again = postUltra(context, plan, "none");
  const child = childWithGoal(context, plan, ULTRA_LINE);
  const started = post(context, child, "The ultra-yolo run started.");
  const linked = post(context, child, ultraEvent(QUOTE, "none", runStart(Number(started)), again));
  return { plan, again, child, linked };
}

const endedAdvice = (parent: number, id: string): string =>
  `advice: parent #${parent} comment ${id} ended the grant; remove the delegation line from Goal, with no new event`;

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan grant", () => {
  it(
    "show prints grant: none for a plan without an authority event or a delegation line",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "no grant");
      expect(await grantLine(context, plan)).toBe("grant: none");
      post(context, plan, "## Plan review (round 1)\n\nplan-review: pass");
      post(context, plan, "Delegation granted to the agent, as discussed.");
      expect(await grantLine(context, plan)).toBe("grant: none");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a trusted grant event with its matching Delegated line is in force",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "delegated grant", withGoal(delegatedLine(QUOTE)));
      const grant = post(context, plan, `Delegation grant: ${QUOTE}`);
      expect(await grantLine(context, plan)).toBe(
        `grant: in force (delegated) by comment ${grant}`,
      );
      // The quotes compare after trimming and without one pair of surrounding double quotes.
      const quoted = post(context, plan, `Delegation grant: "${QUOTE}"`);
      expect(await grantLine(context, plan)).toBe(
        `grant: in force (delegated) by comment ${quoted}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a trusted yolo grant event with the yolo line is in force",
    () => {
      const context = planCliContext();
      const plan = draftPlan(context, "yolo grant", withGoal(YOLO_LINE));
      const grant = post(context, plan, "Delegation grant: yolo: go for the best durable solution");
      expect(grantLineCli(context, plan)).toBe(`grant: in force (yolo) by comment ${grant}`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a revocation ends the grant, also when the user types it by hand",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "revoked grant", withGoal(YOLO_LINE));
      for (const revocation of [
        "Delegation revoked",
        'Delegation revoked\n"stop deciding for me"',
        "**Delegation revoked**",
        "`delegation REVOKED`",
        "\n  _Delegation Revoked_  \n",
      ]) {
        const grant = post(context, plan, "Delegation grant: yolo: go");
        expect(await grantLine(context, plan), revocation).toBe(
          `grant: in force (yolo) by comment ${grant}`,
        );
        const revoked = post(context, plan, revocation);
        expect(await grantLine(context, plan), revocation).toBe(
          `grant: ended by revocation comment ${revoked}`,
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "only trusted events count: an untrusted author and two assignees give no grant",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "untrusted grant", withGoal(YOLO_LINE));
      post(context, plan, "Delegation grant: yolo: go", "foreign-agent");
      const untrusted = "grant: none; the Goal delegation line has no trusted authority event";
      expect(await grantLine(context, plan)).toBe(untrusted);
      const grant = post(context, plan, "Delegation grant: yolo: go");
      expect(await grantLine(context, plan)).toBe(`grant: in force (yolo) by comment ${grant}`);
      post(context, plan, "Delegation revoked", "foreign-agent");
      expect(await grantLine(context, plan), "an untrusted revocation").toBe(
        `grant: in force (yolo) by comment ${grant}`,
      );
      context.updateIssue(plan, (entry) => {
        entry.assignees = ["plan-agent", "foreign-agent"];
      });
      expect(await grantLine(context, plan)).toBe(untrusted);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a live delegation line without a trusted event gives no grant",
    async () => {
      const context = planCliContext();
      for (const line of [YOLO_LINE, delegatedLine(QUOTE)]) {
        const plan = draftPlan(context, "line without event", withGoal(line));
        expect(await grantLine(context, plan)).toBe(
          "grant: none; the Goal delegation line has no trusted authority event",
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a Goal line that does not match the deciding event gives no grant",
    async () => {
      const context = planCliContext();
      const mismatch = (id: string): string =>
        `the Goal delegation line does not match comment ${id}`;
      const twoLines = (id: string): string => `the Goal has 2 delegation lines for comment ${id}`;
      const noLine = (id: string): string => `the Goal has no delegation line for comment ${id}`;
      const typographic = delegatedLine(QUOTE).replace(/"(.*)"$/, "\u201c$1\u201d");
      const cases: ReadonlyArray<
        readonly [string, ReadonlyArray<string>, string, (id: string) => string]
      > = [
        ["a quote mismatch", [delegatedLine(QUOTE)], "Delegation grant: go fast", mismatch],
        ["typographic quotes", [typographic], `Delegation grant: ${QUOTE}`, mismatch],
        ["a yolo line for a Delegated event", [YOLO_LINE], `Delegation grant: ${QUOTE}`, mismatch],
        [
          "a Delegated line for a yolo event",
          [delegatedLine(QUOTE)],
          `Delegation grant: yolo: ${QUOTE}`,
          mismatch,
        ],
        [
          "both lines",
          [YOLO_LINE, "", delegatedLine(QUOTE)],
          "Delegation grant: yolo: go",
          twoLines,
        ],
        ["no line", [], "Delegation grant: yolo: go", noLine],
      ];
      for (const [name, lines, event, reason] of cases) {
        const plan = draftPlan(context, name, lines.length ? withGoal(...lines) : body());
        const id = post(context, plan, event);
        expect(await grantLine(context, plan), name).toBe(`grant: none; ${reason(id)}`);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a quoted, decorated, or fenced event line and a fenced or indented Goal line do not count",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "quoted events", withGoal(YOLO_LINE));
      for (const text of [
        "> Delegation grant: yolo: go",
        "**Delegation grant: yolo: go**",
        "`Delegation grant: yolo: go`",
        " Delegation grant: yolo: go",
        "delegation grant: yolo: go",
        "```\nDelegation grant: yolo: go\n```",
        "As agreed:\nDelegation grant: yolo: go",
      ]) {
        post(context, plan, text);
      }
      expect(await grantLine(context, plan)).toBe(
        "grant: none; the Goal delegation line has no trusted authority event",
      );
      for (const lines of [["```text", YOLO_LINE, "```"], [`    ${YOLO_LINE}`]]) {
        const example = draftPlan(context, "example line", withGoal(...lines));
        const grant = post(context, example, "Delegation grant: yolo: go");
        expect(await grantLine(context, example)).toBe(
          `grant: none; the Goal has no delegation line for comment ${grant}`,
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a narrowed yolo grant is in force as the narrower Delegated grant",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "narrowed yolo", withGoal(YOLO_LINE));
      post(context, plan, "Delegation grant: yolo: go");
      post(context, plan, "Delegation revoked");
      const narrowed = post(context, plan, `Delegation grant: ${QUOTE}`);
      expect(await grantLine(context, plan)).toBe(
        `grant: none; the Goal delegation line does not match comment ${narrowed}`,
      );
      context.updateIssue(plan, (entry) => {
        entry.body = withGoal(delegatedLine(QUOTE));
      });
      expect(await grantLine(context, plan)).toBe(
        `grant: in force (delegated) by comment ${narrowed}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a child grant with a Parent event link holds only while that event is the parent latest",
    async () => {
      const context = planCliContext();
      const parent = draftPlan(context, "parent plan", withGoal(YOLO_LINE));
      const parentGrant = post(context, parent, "Delegation grant: yolo: go");
      const child = childWithGoal(context, parent, YOLO_LINE);
      const childGrant = post(
        context,
        child,
        `Delegation grant: yolo: go\nParent event: ${parentGrant}`,
      );
      expect(await grantLine(context, child)).toBe(
        `grant: in force (yolo) by comment ${childGrant}`,
      );
      const revoked = post(context, parent, "Delegation revoked");
      expect(await grantLine(context, child)).toBe(
        `grant: ended by parent #${parent} comment ${revoked}`,
      );
      // A parent event ends the linked grant whatever its timestamp, also one older than the child grant.
      setCreatedAt(context, parent, revoked, at(Number(parentGrant) + 0.5));
      expect(await grantLine(context, child)).toBe(
        `grant: ended by parent #${parent} comment ${revoked}`,
      );
      // A new parent grant ends it too, and a child grant that copies the new event holds.
      const newGrant = post(context, parent, "Delegation grant: yolo: go again");
      expect(await grantLine(context, child)).toBe(
        `grant: ended by parent #${parent} comment ${newGrant}`,
      );
      const copied = childWithGoal(context, parent, YOLO_LINE);
      const copiedGrant = post(
        context,
        copied,
        `Delegation grant: yolo: go again\nParent event: ${newGrant}`,
      );
      expect(await grantLine(context, copied)).toBe(
        `grant: in force (yolo) by comment ${copiedGrant}`,
      );
      // A link in another form, such as the comment URL, never matches.
      const urlLink = childWithGoal(context, parent, YOLO_LINE);
      const url = `${context.issue(parent).url}#issuecomment-${newGrant}`;
      post(context, urlLink, `Delegation grant: yolo: go again\nParent event: ${url}`);
      expect(await grantLine(context, urlLink)).toBe(
        `grant: ended by parent #${parent} comment ${newGrant}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a child grant without a Parent event link ends at a parent event that is not older",
    async () => {
      const context = planCliContext();
      const parent = draftPlan(context, "parent plan", withGoal(YOLO_LINE));
      post(context, parent, "Delegation grant: yolo: go");
      const child = childWithGoal(context, parent, YOLO_LINE);
      // A child without a grant event gives no grant and does not read the parent.
      const parentReads = context.issue(parent).graphqlReads ?? 0;
      expect(await grantLine(context, child)).toBe(
        "grant: none; the Goal delegation line has no trusted authority event",
      );
      expect(context.issue(parent).graphqlReads ?? 0, "no parent read without a child grant").toBe(
        parentReads,
      );
      const childGrant = post(context, child, "Delegation grant: yolo: go on the child");
      expect(await grantLine(context, child), "an older parent event").toBe(
        `grant: in force (yolo) by comment ${childGrant}`,
      );
      const revoked = post(context, parent, "Delegation revoked");
      expect(await grantLine(context, child), "a newer event").toBe(
        `grant: ended by parent #${parent} comment ${revoked}`,
      );
      setCreatedAt(context, parent, revoked, at(Number(childGrant) - 0.5));
      expect(await grantLine(context, child), "an older timestamp").toBe(
        `grant: in force (yolo) by comment ${childGrant}`,
      );
      // Equal timestamps cannot prove the order, so the parent event ends the grant (fail closed).
      setCreatedAt(context, parent, revoked, at(Number(childGrant)));
      expect(await grantLine(context, child), "an equal timestamp").toBe(
        `grant: ended by parent #${parent} comment ${revoked}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a Parent event line on a plan without a parent gives no grant",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "no parent", withGoal(YOLO_LINE));
      const grant = post(context, plan, "Delegation grant: yolo: go\nParent event: 6982300228");
      expect(await grantLine(context, plan)).toBe(
        `grant: none; comment ${grant} names a parent event, but the plan has no parent`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a parent in another repository, an unreadable parent, or a parent without trusted events gives no grant",
    async () => {
      const context = planCliContext();
      const foreign = draftPlan(context, "foreign parent", withGoal(YOLO_LINE));
      context.updateIssue(foreign, (entry) => {
        entry.foreignParent = { number: 7, nameWithOwner: "DocksDocks/other" };
      });
      post(context, foreign, "Delegation grant: yolo: go");
      expect(await grantLine(context, foreign)).toBe(
        "grant: none; parent #7 is in another repository (DocksDocks/other)",
      );

      const parent = draftPlan(context, "unreadable parent", withGoal(YOLO_LINE));
      const child = childWithGoal(context, parent, YOLO_LINE);
      post(context, child, "Delegation grant: yolo: go");
      context.updateIssue(parent, (entry) => {
        entry.readError = "HTTP 502: Bad Gateway";
      });
      expect(await grantLine(context, child)).toBe(`grant: none; parent #${parent} cannot be read`);

      const shared = draftPlan(context, "shared parent", withGoal(YOLO_LINE));
      const parentGrant = post(context, shared, "Delegation grant: yolo: go");
      const linked = childWithGoal(context, shared, YOLO_LINE);
      post(context, linked, `Delegation grant: yolo: go\nParent event: ${parentGrant}`);
      context.updateIssue(shared, (entry) => {
        entry.assignees = ["plan-agent", "foreign-agent"];
      });
      expect(await grantLine(context, linked)).toBe(
        `grant: none; parent #${shared} has no trusted authority event`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show advises the removal of a child line only when a parent event ended the grant",
    async () => {
      const context = planCliContext();
      const parent = draftPlan(context, "parent plan", withGoal(YOLO_LINE));
      const parentGrant = post(context, parent, "Delegation grant: yolo: go");
      const child = childWithGoal(context, parent, YOLO_LINE);
      post(context, child, `Delegation grant: yolo: go\nParent event: ${parentGrant}`);
      expect(
        (await show(context, child)).lines.some((line) => line.includes("ended the grant")),
        "a grant in force",
      ).toBe(false);
      const revoked = post(context, parent, "Delegation revoked");
      expect(
        (await show(context, child)).lines.includes(endedAdvice(parent, revoked)),
        "a live line after the end",
      ).toBe(true);
      context.updateIssue(child, (entry) => {
        entry.body = body();
      });
      const removed = await show(context, child);
      expect(removed.grant).toBe(`grant: ended by parent #${parent} comment ${revoked}`);
      expect(
        removed.lines.some((line) => line.includes("ended the grant")),
        "no line to remove",
      ).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show --body writes the grant line to stderr with the other metadata",
    () => {
      const context = planCliContext();
      const plan = draftPlan(context, "body grant", withGoal(YOLO_LINE));
      const grant = post(context, plan, "Delegation grant: yolo: go");
      const shown = context.run("show", String(plan), "--body");
      expectSuccess(shown, "show --body");
      expect(shown.stdout).toBe(context.issue(plan).body);
      expect(shown.stderr.split("\n").slice(1, 4)).toStrictEqual([
        "reviews: plan=none code=none",
        "loops: plan none; code none",
        `grant: in force (yolo) by comment ${grant}`,
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "an ultra-yolo grant with its prior event and the ultra-yolo line is in force until a revocation",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "ultra-yolo grant", withGoal(ULTRA_LINE));
      const grant = postUltra(context, plan, "none");
      expect(await grantLine(context, plan)).toBe(
        `grant: in force (ultra-yolo) by comment ${grant}`,
      );
      const revoked = post(context, plan, "Delegation revoked");
      expect(await grantLine(context, plan)).toBe(`grant: ended by revocation comment ${revoked}`);
      // A new run names the revocation as its prior event, so its grant holds again.
      const again = postUltra(context, plan, revoked);
      expect(await grantLine(context, plan)).toBe(
        `grant: in force (ultra-yolo) by comment ${again}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "an ultra-yolo grant must match the ultra-yolo line",
    async () => {
      const context = planCliContext();
      const yolo = draftPlan(context, "ultra-yolo event, yolo line", withGoal(YOLO_LINE));
      const grant = postUltra(context, yolo, "none");
      expect(await grantLine(context, yolo)).toBe(
        `grant: none; the Goal delegation line does not match comment ${grant}`,
      );
      const ultra = draftPlan(context, "yolo event, ultra-yolo line", withGoal(ULTRA_LINE));
      const yoloGrant = post(context, ultra, "Delegation grant: yolo: go");
      expect(await grantLine(context, ultra)).toBe(
        `grant: none; the Goal delegation line does not match comment ${yoloGrant}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a Delegation grant: ultra-yolo: event keeps the meaning of a stored record, a Delegated grant",
    async () => {
      const context = planCliContext();
      const quote = `ultra-yolo: ${QUOTE}`;
      const plan = draftPlan(context, "old prefix", withGoal(delegatedLine(quote)));
      const grant = post(context, plan, `Delegation grant: ${quote}`);
      expect(await grantLine(context, plan)).toBe(
        `grant: in force (delegated) by comment ${grant}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // Each case posts on a fresh plan and returns the reason that `show` names for the grant.
  const bindingCases: ReadonlyArray<
    readonly [string, (context: PlanCliContext, plan: number) => string]
  > = [
    [
      "a revocation between the prior event and the grant",
      (context, plan) => {
        const first = postUltra(context, plan, "none");
        const revoked = post(context, plan, "Delegation revoked");
        const id = postUltra(context, plan, first);
        return `comment ${id} names prior event ${first}, but comment ${revoked} came between`;
      },
    ],
    [
      "no prior event named while an earlier event exists",
      (context, plan) => {
        const revoked = post(context, plan, "Delegation revoked");
        const id = postUltra(context, plan, "none");
        return `comment ${id} names no prior event, but comment ${revoked} came before it`;
      },
    ],
    [
      "a prior event that is no earlier authority event",
      (context, plan) => {
        const id = postUltra(context, plan, "6982300228");
        return `comment ${id} names prior event 6982300228, which is not an earlier trusted authority event`;
      },
    ],
    [
      "no Prior event line",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const id = post(
          context,
          plan,
          `Ultra-yolo grant: ${QUOTE}\nRun start: ${runStart(Number(started))}`,
        );
        return `comment ${id} has no valid Prior event line`;
      },
    ],
    [
      "a Run start that is not a Date header",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const id = post(context, plan, ultraEvent(QUOTE, "none", at(Number(started))));
        return `comment ${id} has no valid Run start line`;
      },
    ],
    [
      "a prior event in the same second as the run start",
      (context, plan) => {
        const revoked = post(context, plan, "Delegation revoked");
        const id = post(context, plan, ultraEvent(QUOTE, revoked, runStart(Number(revoked))));
        return `comment ${id} names prior event ${revoked}, which is not older than its run start`;
      },
    ],
    [
      "a grant in the same second as the run start",
      (context, plan) => {
        const next = context.loadState().nextComment ?? 1;
        const id = post(context, plan, ultraEvent(QUOTE, "none", runStart(next)));
        return `comment ${id} is not newer than its run start`;
      },
    ],
    [
      "a revocation after the run start that the grant names as its prior event",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const revoked = post(context, plan, "Delegation revoked");
        const id = post(context, plan, ultraEvent(QUOTE, revoked, runStart(Number(started))));
        return `comment ${id} names prior event ${revoked}, which is not older than its run start`;
      },
    ],
    [
      "a Parent event line after a blank line",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const event = ultraEvent(QUOTE, "none", runStart(Number(started)));
        const id = post(context, plan, `${event}\n\nParent event: 6982300228`);
        return `comment ${id} has a line after its Run start line that is not one exact Parent event line`;
      },
    ],
    [
      "a malformed Parent event line",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const event = ultraEvent(QUOTE, "none", runStart(Number(started)), "#6982300228");
        const id = post(context, plan, event);
        return `comment ${id} has a line after its Run start line that is not one exact Parent event line`;
      },
    ],
    // Only one terminal line ending is removed, so padding or a blank line after the metadata refuses the grant.
    [
      "a padded Parent event line",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const event = ultraEvent(QUOTE, "none", runStart(Number(started)), "6982300228");
        const id = post(context, plan, `${event} \n`);
        return `comment ${id} has a line after its Run start line that is not one exact Parent event line`;
      },
    ],
    [
      "a padded Run start line",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const id = post(context, plan, `${ultraEvent(QUOTE, "none", runStart(Number(started)))} `);
        return `comment ${id} has no valid Run start line`;
      },
    ],
    [
      "a blank line after the Run start line",
      (context, plan) => {
        const started = post(context, plan, "The ultra-yolo run started.");
        const id = post(
          context,
          plan,
          `${ultraEvent(QUOTE, "none", runStart(Number(started)))}\n\n`,
        );
        return `comment ${id} has a line after its Run start line that is not one exact Parent event line`;
      },
    ],
  ];
  it.each(bindingCases)(
    "an ultra-yolo grant is refused for %s",
    async (name, build) => {
      const context = planCliContext();
      const plan = draftPlan(context, name, withGoal(ULTRA_LINE));
      const reason = build(context, plan);
      expect(await grantLine(context, plan)).toBe(`grant: none; ${reason}`);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "an ultra-yolo grant with one terminal line ending is in force",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "terminal line ending", withGoal(ULTRA_LINE));
      let prior = "none";
      for (const ending of ["\n", "\r\n"]) {
        const started = post(context, plan, "The ultra-yolo run started.");
        const event = ultraEvent(QUOTE, prior, runStart(Number(started)));
        prior = post(context, plan, `${event}${ending}`);
        expect(await grantLine(context, plan), JSON.stringify(ending)).toBe(
          `grant: in force (ultra-yolo) by comment ${prior}`,
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show names the latest trusted authority event, a hand-typed revocation included",
    async () => {
      const context = planCliContext();
      const hashOf = (number: number, id: string): string => bodyHash(context, number, id);
      const latest = (number: number, id: string): string => latestLine(context, number, id);
      const plan = draftPlan(context, "authority line", withGoal(ULTRA_LINE));
      expect((await show(context, plan)).authority).toBe("authority: none");
      post(context, plan, "Delegation grant: yolo: go", "foreign-agent");
      post(context, plan, "The run started.");
      expect((await show(context, plan)).authority, "no trusted event").toBe("authority: none");
      const grant = postUltra(context, plan, "none");
      expect((await show(context, plan)).authority).toBe(latest(plan, grant));
      // An edit that keeps the grant in force changes the printed hash, so it cannot pass as the posted body.
      const posted = hashOf(plan, grant);
      context.updateIssue(plan, (entry) => {
        const comment = entry.comments?.find((candidate) => String(candidate.id) === grant);
        if (comment) comment.body = comment.body.replace(QUOTE, "decide it yourself");
      });
      const edited = await show(context, plan);
      expect(edited.grant, "the edited grant stays in force").toBe(
        `grant: in force (ultra-yolo) by comment ${grant}`,
      );
      expect(edited.authority).toBe(latest(plan, grant));
      expect(edited.authority).not.toContain(posted);
      const revoked = post(context, plan, "\n  _Delegation Revoked_  \n");
      post(context, plan, "Delegation revoked", "foreign-agent");
      expect(
        (await show(context, plan)).authority,
        "a hand-typed revocation after a blank line",
      ).toBe(latest(plan, revoked));
      // A new run that names that event as its prior event gets its grant.
      const again = postUltra(context, plan, revoked);
      const shown = await show(context, plan);
      expect(shown.grant).toBe(`grant: in force (ultra-yolo) by comment ${again}`);
      expect(shown.authority).toBe(latest(plan, again));
      // A linked child also names the parent grant that keeps its grant in force, with the hash of that body.
      const child = childWithGoal(context, plan, ULTRA_LINE);
      const started = post(context, child, "The ultra-yolo run started.");
      const linked = post(
        context,
        child,
        ultraEvent(QUOTE, "none", runStart(Number(started)), again),
      );
      const childShown = await show(context, child);
      expect(childShown.grant).toBe(`grant: in force (ultra-yolo) by comment ${linked}`);
      expect(childShown.authority).toBe(
        `${latest(child, linked)} parent comment ${again} sha256 ${hashOf(plan, again)}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show --body refuses a linked child whose body, events, or parent link change between its reads",
    async () => {
      const context = planCliContext();
      const hashOf = (number: number, id: string): string => bodyHash(context, number, id);
      const latest = (number: number, id: string): string => latestLine(context, number, id);
      const { plan, again, child, linked } = linkedUltraChild(context);
      // show --body reads the child again after its parent and comment reads and refuses a change in between: a
      // removed record, then a revocation. Each change lands at the next read of the parent.
      const bare = context.issue(child).body;
      context.updateIssue(child, (entry) => {
        entry.body = `${bare}- Verified grant: comment ${linked}, run start Wed, 02 Dec 2026 10:00:00 GMT\n`;
      });
      const showBody = () => runPlanInProcess(context, ["show", String(child), "--body"]);
      // A passing show --body sends the metadata, the child and parent bindings included, to stderr, and only the
      // issue body to stdout.
      const passed = await showBody();
      expectSuccess(passed, "show --body of an unchanged child");
      expect(passed.stderr.split("\n")).toContain(
        `${latest(child, linked)} parent comment ${again} sha256 ${hashOf(plan, again)}`,
      );
      expect(passed.stdout).toBe(context.issue(child).body);
      const atParentRead = (fields: Record<string, unknown>): void =>
        context.updateIssue(plan, (entry) => {
          entry.pendingChanges = [
            { afterReads: entry.graphqlReads ?? 0, otherIssues: { [String(child)]: fields } },
          ];
        });
      atParentRead({ body: bare });
      const removed = await showBody();
      expect(removed.status).toBe(1);
      expect(removed.stderr).toContain(`plan #${child} changed while show read it (the body)`);
      expect(removed.stdout).toBe("");
      post(context, child, "Delegation revoked");
      const comments = context.issue(child).comments ?? [];
      context.updateIssue(child, (entry) => {
        entry.comments = comments.slice(0, -1);
      });
      atParentRead({ comments });
      const ended = await showBody();
      expect(ended.status).toBe(1);
      expect(ended.stderr).toContain(
        `plan #${child} changed while show read it (the trusted authority events)`,
      );
      // A new linked grant names that revocation as its prior event. An edit of its own body under the same ID, a
      // removed parent link, and a removed prior event each land at the parent read and are refused.
      const prior = String(context.issue(child).comments?.at(-1)?.id);
      const restart = post(context, child, "The ultra-yolo run started.");
      const relinked = post(
        context,
        child,
        ultraEvent(QUOTE, prior, runStart(Number(restart)), again),
      );
      expect((await show(context, child)).grant).toBe(
        `grant: in force (ultra-yolo) by comment ${relinked}`,
      );
      const refusedFor = async (what: string): Promise<void> => {
        const result = await showBody();
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain(`plan #${child} changed while show read it (${what})`);
        expect(result.stdout).toBe("");
      };
      const current = context.issue(child).comments ?? [];
      atParentRead({
        comments: current.map((comment) =>
          String(comment.id) === relinked
            ? { ...comment, body: comment.body.replace(QUOTE, "decide it yourself") }
            : comment,
        ),
      });
      await refusedFor("the trusted authority events");
      context.updateIssue(child, (entry) => {
        entry.comments = current;
      });
      context.updateIssue(plan, (entry) => {
        entry.pendingChanges = [
          {
            afterReads: entry.graphqlReads ?? 0,
            subIssues: (entry.subIssues ?? []).filter((number) => number !== child),
          },
        ];
      });
      await refusedFor("the parent link");
      context.updateIssue(plan, (entry) => {
        entry.subIssues = [...(entry.subIssues ?? []), child];
      });
      expect((await show(context, child)).grant).toBe(
        `grant: in force (ultra-yolo) by comment ${relinked}`,
      );
      // A detach that only the paged re-read sees: the link is gone at that read and back at the last read.
      const linkedChildren = context.issue(plan).subIssues ?? [];
      context.updateIssue(child, (entry) => {
        const reads = entry.graphqlReads ?? 0;
        const subIssues = (list: Array<number>) => ({
          otherIssues: { [String(plan)]: { subIssues: list } },
        });
        entry.pendingChanges = [
          {
            afterReads: reads + 1,
            ...subIssues(linkedChildren.filter((number) => number !== child)),
          },
          { afterReads: reads + 2, ...subIssues(linkedChildren) },
        ];
      });
      await refusedFor("the parent link");
      expect((await show(context, child)).grant).toBe(
        `grant: in force (ultra-yolo) by comment ${relinked}`,
      );
      // A detach that only the last read sees: it lands after the comment-bearing re-read.
      context.updateIssue(child, (entry) => {
        entry.pendingChanges = [
          {
            afterReads: (entry.graphqlReads ?? 0) + 2,
            otherIssues: {
              [String(plan)]: { subIssues: linkedChildren.filter((number) => number !== child) },
            },
          },
        ];
      });
      await refusedFor("the parent link");
      context.updateIssue(plan, (entry) => {
        entry.subIssues = linkedChildren;
      });
      expect((await show(context, child)).grant).toBe(
        `grant: in force (ultra-yolo) by comment ${relinked}`,
      );
      atParentRead({
        comments: (context.issue(child).comments ?? []).filter(
          (comment) => String(comment.id) !== prior,
        ),
      });
      await refusedFor("the trusted authority events");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show --body refuses a plan with two comment pages whose body changes at the second page",
    async () => {
      const context = planCliContext();
      // A plan with more than one comment page: a record removed while the second read pages the comments is seen by
      // the last read of the body. A plan with no trusted event refuses a change of its owners alone.
      const paged = draftPlan(context, "paged plan", withGoal(ULTRA_LINE));
      const pagedBody = context.issue(paged).body;
      context.updateIssue(paged, (entry) => {
        entry.body = `${pagedBody}- Verified grant: comment 1, run start Wed, 02 Dec 2026 10:00:00 GMT\n`;
        entry.comments = Array.from({ length: 120 }, (_, index) => ({
          id: 900000 + index,
          body: `note ${index}`,
          author: "foreign-agent",
          createdAt: "2026-08-20T20:00:00Z",
        }));
      });
      const pagedShow = () => runPlanInProcess(context, ["show", String(paged), "--body"]);
      expectSuccess(await pagedShow(), "show --body of a plan with two comment pages");
      // The first read and its second page, then the second read: the change lands at its second page.
      context.updateIssue(paged, (entry) => {
        entry.pendingChanges = [{ afterReads: (entry.graphqlReads ?? 0) + 3, body: pagedBody }];
      });
      const pagedResult = await pagedShow();
      expect(pagedResult.status).toBe(1);
      expect(pagedResult.stderr).toContain(`plan #${paged} changed while show read it (the body)`);
      expect(pagedResult.stdout).toBe("");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show --body refuses a change of the owners or the body that only one read sees",
    async () => {
      const context = planCliContext();
      // A change that only the paged re-read sees (it lands there and is undone at the last read), or only the last
      // read sees: each comparison refuses on its own.
      const owned = draftPlan(context, "owned plan", withGoal(ULTRA_LINE));
      const { assignees: owners = [], body: ownedBody } = context.issue(owned);
      const refusesOwned = async (
        change: Record<string, unknown>,
        undo: Record<string, unknown> | undefined,
        what: string,
      ): Promise<void> => {
        context.updateIssue(owned, (entry) => {
          const reads = entry.graphqlReads ?? 0;
          entry.pendingChanges = undo
            ? [
                { afterReads: reads + 1, ...change },
                { afterReads: reads + 2, ...undo },
              ]
            : [{ afterReads: reads + 2, ...change }];
        });
        const result = await runPlanInProcess(context, ["show", String(owned), "--body"]);
        expect(result.status, what).toBe(1);
        expect(result.stderr).toContain(`plan #${owned} changed while show read it (${what})`);
        expect(result.stdout).toBe("");
        context.updateIssue(owned, (entry) => {
          entry.assignees = owners;
          entry.body = ownedBody;
        });
      };
      const twoOwners = { assignees: [...owners, "foreign-agent"] };
      await refusesOwned(twoOwners, { assignees: owners }, "the owners");
      await refusesOwned(twoOwners, undefined, "the owners");
      await refusesOwned({ body: `${ownedBody}\nnote\n` }, { body: ownedBody }, "the body");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "show names no parent comment for a child event without a Parent event line or a child without a delegation line",
    async () => {
      const context = planCliContext();
      const latest = (number: number, id: string): string => latestLine(context, number, id);
      const { plan, again } = linkedUltraChild(context);
      // A child event without `Parent event:` names no parent comment on the line.
      const direct = childWithGoal(context, plan, ULTRA_LINE);
      const directStart = post(context, direct, "The ultra-yolo run started.");
      const own = post(context, direct, ultraEvent(QUOTE, "none", runStart(Number(directStart))));
      const directShown = await show(context, direct);
      expect(directShown.grant).toBe(`grant: in force (ultra-yolo) by comment ${own}`);
      expect(directShown.authority).toBe(latest(direct, own));
      // A valid linked event whose child has no delegation line puts no grant in force, so the line names no parent.
      const unlined = childWithGoal(context, plan);
      const unlinedStart = post(context, unlined, "The ultra-yolo run started.");
      const idle = post(
        context,
        unlined,
        ultraEvent(QUOTE, "none", runStart(Number(unlinedStart)), again),
      );
      const unlinedShown = await show(context, unlined);
      expect(unlinedShown.grant).toBe(
        `grant: none; the Goal has no delegation line for comment ${idle}`,
      );
      expect(unlinedShown.authority).toBe(latest(unlined, idle));
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a linked child event with a displaced Parent event line is refused, not read as a direct grant",
    async () => {
      const context = planCliContext();
      const parent = draftPlan(context, "ultra-yolo parent", withGoal(ULTRA_LINE));
      const parentGrant = postUltra(context, parent, "none");
      const child = childWithGoal(context, parent, ULTRA_LINE);
      const started = post(context, child, "The ultra-yolo run started.");
      const event = ultraEvent(QUOTE, "none", runStart(Number(started)));
      const id = post(context, child, `${event}\n\nParent event: ${parentGrant}`);
      expect(await grantLine(context, child)).toBe(
        `grant: none; comment ${id} has a line after its Run start line that is not one exact Parent event line`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "an edit that only removes a child line after a parent event ended the grant needs no plan-review round",
    async () => {
      const context = planCliContext();
      const round = /plan review passed before this edit/;
      const removeLine = (text: string): string => text.replace(`\n${ULTRA_LINE}\n`, "");
      const parent = draftPlan(context, "ultra-yolo parent", withGoal(ULTRA_LINE));
      const parentGrant = postUltra(context, parent, "none");
      const child = childWithGoal(context, parent, ULTRA_LINE);
      postUltra(context, child, "none", { parentEvent: parentGrant });
      post(context, child, "### Plan review round 1\n\nPlan-review: pass\n\nNone.");
      const revoked = post(context, parent, "Delegation revoked");
      expect(await grantLine(context, child)).toBe(
        `grant: ended by parent #${parent} comment ${revoked}`,
      );
      const removal = await editPlanInProcess(context, child, removeLine);
      expectSuccess(removal, "remove the child line");
      expect(removal.stdout).not.toMatch(round);

      // The removal after the plan's own revocation, and a removal beside another Goal change, stay reviewed work.
      const own = draftPlan(context, "own revocation", withGoal(ULTRA_LINE));
      postUltra(context, own, "none");
      post(context, own, "### Plan review round 1\n\nPlan-review: pass\n\nNone.");
      post(context, own, "Delegation revoked");
      const ownRemoval = await editPlanInProcess(context, own, removeLine);
      expectSuccess(ownRemoval, "remove the line after the plan's own revocation");
      expect(ownRemoval.stdout).toMatch(round);
      const other = childWithGoal(context, parent, ULTRA_LINE);
      postUltra(context, other, "none", { parentEvent: revoked });
      post(context, other, "### Plan review round 1\n\nPlan-review: pass\n\nNone.");
      postUltra(context, parent, revoked);
      const widened = await editPlanInProcess(context, other, (text) =>
        removeLine(text).replace("Fix the parser.", "Fix the parser and the printer."),
      );
      expectSuccess(widened, "remove the line and change the goal");
      expect(widened.stdout).toMatch(round);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "an inherited ultra-yolo grant holds while the parent ultra-yolo grant is the parent latest",
    async () => {
      const context = planCliContext();
      const parent = draftPlan(context, "ultra-yolo parent", withGoal(ULTRA_LINE));
      const parentGrant = postUltra(context, parent, "none");
      const child = childWithGoal(context, parent, ULTRA_LINE);
      const childGrant = postUltra(context, child, "none", { parentEvent: parentGrant });
      expect(await grantLine(context, child)).toBe(
        `grant: in force (ultra-yolo) by comment ${childGrant}`,
      );
      const revoked = post(context, parent, "Delegation revoked");
      expect(await grantLine(context, child)).toBe(
        `grant: ended by parent #${parent} comment ${revoked}`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a grandchild gets no inherited ultra-yolo grant, so merge authority passes one level down only",
    async () => {
      const context = planCliContext();
      const parent = draftPlan(context, "ultra-yolo parent", withGoal(ULTRA_LINE));
      const parentGrant = postUltra(context, parent, "none");
      const child = childWithGoal(context, parent, ULTRA_LINE);
      const childGrant = postUltra(context, child, "none", { parentEvent: parentGrant });
      const grandchild = childWithGoal(context, child, ULTRA_LINE);
      postUltra(context, grandchild, "none", { parentEvent: childGrant });
      expect(await grantLine(context, grandchild)).toBe(
        `grant: none; parent #${child} has a parent, so its ultra-yolo grant does not pass down`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "an inherited ultra-yolo grant needs a parent grant that passes its own prior-event check",
    async () => {
      const context = planCliContext();
      const parent = draftPlan(context, "unbound parent", withGoal(ULTRA_LINE));
      const earlier = post(context, parent, "Delegation revoked");
      const parentGrant = postUltra(context, parent, "none");
      const child = childWithGoal(context, parent, ULTRA_LINE);
      postUltra(context, child, "none", { parentEvent: parentGrant });
      expect(await grantLine(context, child)).toBe(
        `grant: none; parent #${parent}: comment ${parentGrant} names no prior event, but comment ${earlier} came before it`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "a yolo parent grant, or an ultra-yolo parent grant with another quote, passes no ultra-yolo grant down",
    async () => {
      const context = planCliContext();
      const yoloParent = draftPlan(context, "yolo parent", withGoal(YOLO_LINE));
      const yoloGrant = post(context, yoloParent, `Delegation grant: yolo: ${QUOTE}`);
      const yoloChild = childWithGoal(context, yoloParent, ULTRA_LINE);
      postUltra(context, yoloChild, "none", { parentEvent: yoloGrant });
      expect(await grantLine(context, yoloChild)).toBe(
        `grant: none; parent #${yoloParent} comment ${yoloGrant} is not an ultra-yolo grant`,
      );
      const otherParent = draftPlan(context, "other quote", withGoal(ULTRA_LINE));
      const otherGrant = postUltra(context, otherParent, "none", { quote: "merge it all" });
      const otherChild = childWithGoal(context, otherParent, ULTRA_LINE);
      postUltra(context, otherChild, "none", { parentEvent: otherGrant });
      expect(await grantLine(context, otherChild)).toBe(
        `grant: none; parent #${otherParent} comment ${otherGrant} is not an ultra-yolo grant`,
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // A linked child grant under a yolo parent grant, for the advice of `edit` with several live delegation lines.
  function linkedChild(context: PlanCliContext): {
    readonly parent: number;
    readonly child: number;
  } {
    const parent = draftPlan(context, "yolo parent", withGoal(YOLO_LINE));
    const parentGrant = post(context, parent, "Delegation grant: yolo: go");
    const child = childWithGoal(context, parent, YOLO_LINE);
    post(context, child, `Delegation grant: yolo: go\nParent event: ${parentGrant}`);
    return { parent, child };
  }

  const withLines =
    (...lines: ReadonlyArray<string>) =>
    (text: string): string =>
      text.replace(`\n${YOLO_LINE}\n`, `\n${lines.join("\n")}\n`);

  it(
    "edit gives no removal advice for two delegation lines when the parent of the plan cannot be read (#313)",
    async () => {
      const context = planCliContext();
      const { parent, child } = linkedChild(context);
      context.updateIssue(parent, (entry) => {
        entry.readError = "HTTP 502: Bad Gateway";
      });
      const edited = await editPlanInProcess(context, child, withLines(ULTRA_LINE, YOLO_LINE));
      expectSuccess(edited, "edit in a second delegation line");
      expect(edited.stdout).toContain(
        `advice: the Goal has 2 live delegation lines, and parent #${parent} cannot be read, so no line was checked against a grant event; run edit again when the parent can be read\n`,
      );
      expect(edited.stdout).not.toContain("remove them");
      expect(edited.stdout).not.toContain("remove the others");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "edit checks the delegation lines of an unassigned plan with the owner that its claim confirmed (#313)",
    async () => {
      const context = planCliContext();
      const plan = draftPlan(context, "unassigned plan", withGoal(YOLO_LINE));
      const grant = post(context, plan, "Delegation grant: yolo: go");
      context.updateIssue(plan, (entry) => {
        entry.assignees = [];
      });
      const edited = await editPlanInProcess(context, plan, withLines(ULTRA_LINE, YOLO_LINE));
      expectSuccess(edited, "edit an unassigned plan");
      expect(edited.stdout).toContain(
        `advice: the Goal has 2 live delegation lines; keep only the line that matches the grant event comment ${grant}, "${YOLO_LINE}", and remove the others\n`,
      );
      expect(context.issue(plan).assignees).toStrictEqual(["plan-agent"]);
      // A bot that GitHub assigns right before the write shows only in `assignedActors` of the write response, so the
      // viewer is not the sole owner and no comment counts.
      context.updateState((state) => {
        state.beforeMutationOnce = { issue: plan, botAssignees: ["ci-bot"] };
      });
      const withBot = await editPlanInProcess(context, plan, (text) =>
        text.replace(`${ULTRA_LINE}\n${YOLO_LINE}\n`, `${YOLO_LINE}\n${ULTRA_LINE}\n`),
      );
      expectSuccess(withBot, "edit a plan that a bot also owns after the write");
      expect(withBot.stdout).toContain(
        "advice: the Goal has 2 live delegation lines, and no valid trusted grant event matches one of them; remove them\n",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "edit reads the parent once for the delegation lines of a child (#313)",
    () => {
      const context = planCliContext();
      const { parent, child } = linkedChild(context);
      context.updateState((state) => {
        state.calls = [];
      });
      const edited = context.edit(child, withLines(ULTRA_LINE, delegatedLine(QUOTE), YOLO_LINE));
      expectSuccess(edited, "edit in three delegation lines");
      expect(edited.stdout).toContain(`, "${YOLO_LINE}", and remove the others\n`);
      const parentReads = context
        .loadState()
        .calls.filter((call) => call.includes(`number=${parent}`));
      expect(parentReads).toHaveLength(1);
    },
    SPAWN_TIMEOUT_MS,
  );
});
