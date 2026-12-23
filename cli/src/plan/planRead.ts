import { Effect } from "effect";

import { parseIssueNumber } from "./args";
import { readSnapshot, type SnapshotConnections } from "./github/snapshots";
import { refuse } from "./output";
import {
  contractVersion,
  parsePlan,
  statusFromIssue as statusFromIssueOf,
  type ParsedPlan,
} from "./records";
import { attempt, type PlanIssue } from "./types";

export interface PlanRead {
  readonly issue: PlanIssue;
  readonly parsed: ParsedPlan;
  readonly status: string;
}

export const planReadOf = Effect.fn("plan.planReadOf")(function* (issue: PlanIssue) {
  if (!contractVersion(issue.body))
    return yield* refuse(`unreadable plan contract: #${issue.number}`);
  const read: PlanRead = {
    issue,
    parsed: yield* attempt(() => parsePlan(issue.body)),
    status: statusFromIssueOf(issue),
  };
  return read;
});

export const readPlanIssue = Effect.fn("plan.readPlanIssue")(function* (
  value: string | undefined,
  connections: SnapshotConnections = {},
) {
  const number = yield* attempt(() => parseIssueNumber(value));
  const { issue } = yield* readSnapshot(number, connections);
  return yield* planReadOf(issue);
});
