/**
 * The read of a plan issue for a command that does not write it: the issue, its parsed body, and its derived status.
 */
import { Effect } from "effect";

import { readSnapshot, type SnapshotConnections } from "./github";
import { refuse } from "./output";
import {
  contractVersion,
  parseIssueNumber,
  parsePlan,
  statusFromIssue as statusFromIssueOf,
  type ParsedPlan,
} from "./records";
import { attempt, type PlanIssue } from "./types";

/** A plan issue with its parsed body and its derived status. */
export interface PlanRead {
  readonly issue: PlanIssue;
  readonly parsed: ParsedPlan;
  readonly status: string;
}

/** The plan read of a snapshot `issue`: its contract marker, its parsed body, and its derived status. */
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
