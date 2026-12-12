import { describe, expect, it } from "vitest";

import {
  expectSuccess,
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  planCliContext,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const HEAD = "c3".repeat(20);
const EXTENDED = "Ceiling: extended by 4";

const planRound = (round: number): string =>
  `### Plan review round ${round}\n\nPlan-review: repair\n\nNone.\n`;

const codeRound = (round: number): string =>
  `### Code review round ${round}\n\nCode-review: fixes-required\n\nNone.\n`;

const response = (round: number, line = "Repaired:\n\n- A fix."): string =>
  `#### Manager response to round ${round}\n\n${line}\n`;

function rounds(
  context: PlanCliContext,
  plan: number,
  round: (k: number) => string,
  from: number,
  to: number,
): void {
  for (let k = from; k <= to; k += 1) context.addIssueComment(plan, round(k));
}

function loops(context: PlanCliContext, plan: number): string {
  const shown = context.run("show", String(plan));
  expectSuccess(shown, `show #${plan}`);
  const lines = shown.stdout.split("\n");
  expect(lines[1]).toMatch(/^reviews: /);
  return lines[2];
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan show loops line", () => {
  it(
    "counts the rounds of the first plan loop and marks the ceiling at round 8 and past it",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("first plan loop");
      expect(loops(context, plan)).toBe("loops: plan none; code none");
      rounds(context, plan, planRound, 1, 7);
      expect(loops(context, plan)).toBe("loops: plan round 7 of 8 in loop 1; code none");
      context.addIssueComment(plan, planRound(8));
      expect(loops(context, plan)).toBe(
        "loops: plan round 8 of 8 in loop 1, at the ceiling; code none",
      );
      context.addIssueComment(plan, planRound(9));
      expect(loops(context, plan)).toBe(
        "loops: plan round 9 of 8 in loop 1, past the ceiling; code none",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "starts a new loop at the first round after a Plan pass or Landing record and keeps the round numbers",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("re-entered loops");
      rounds(context, plan, planRound, 1, 3);
      context.addIssueComment(plan, "Plan pass: item 1, round 3");
      rounds(context, plan, codeRound, 1, 6);
      expect(loops(context, plan)).toBe(
        "loops: plan complete, round 3 of 8 in loop 1; code round 6 of 6 in loop 1, at the ceiling",
      );
      context.addIssueComment(plan, planRound(4));
      context.addIssueComment(plan, codeRound(7));
      expect(loops(context, plan)).toBe(
        "loops: plan round 1 of 8 in loop 2; code round 7 of 6 in loop 1, past the ceiling",
      );
      context.addIssueComment(plan, `Landing: Code pass item 1, reviewed head ${HEAD}`);
      expect(loops(context, plan)).toBe(
        "loops: plan round 1 of 8 in loop 2; code complete, round 7 of 6 in loop 1",
      );
      context.addIssueComment(plan, codeRound(8));
      expect(loops(context, plan)).toBe(
        "loops: plan round 1 of 8 in loop 2; code round 1 of 6 in loop 2",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "raises the ceiling by 4 once for a trusted Ceiling line in a response of the current loop",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("extended loop");
      rounds(context, plan, planRound, 1, 8);
      context.addIssueComment(plan, response(8, EXTENDED), "foreign-agent");
      expect(loops(context, plan)).toBe(
        "loops: plan round 8 of 8 in loop 1, at the ceiling; code none",
      );
      context.addIssueComment(plan, response(8, EXTENDED));
      expect(loops(context, plan)).toBe("loops: plan round 8 of 12 in loop 1; code none");
      context.addIssueComment(plan, planRound(9));
      context.addIssueComment(plan, `${planRound(10)}\n${response(9, EXTENDED)}`);
      rounds(context, plan, planRound, 11, 12);
      expect(loops(context, plan)).toBe(
        "loops: plan round 12 of 12 in loop 1, at the ceiling; code none",
      );
      context.addIssueComment(plan, `${planRound(13)}\n${response(12, EXTENDED)}`);
      expect(loops(context, plan)).toBe(
        "loops: plan round 13 of 12 in loop 1, past the ceiling; code none",
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "ignores a Ceiling line of an earlier loop",
    () => {
      const context = planCliContext();
      const plan = context.createPlan("extension in an earlier loop");
      rounds(context, plan, planRound, 1, 2);
      context.addIssueComment(plan, response(2, EXTENDED));
      context.addIssueComment(plan, "Plan pass: item 1, round 2");
      rounds(context, plan, planRound, 3, 10);
      expect(loops(context, plan)).toBe(
        "loops: plan round 8 of 8 in loop 2, at the ceiling; code none",
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});
