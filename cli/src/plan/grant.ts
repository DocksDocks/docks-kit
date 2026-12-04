/**
 * The `grant:` state of a plan (contract, Delegated decisions), with the parent read when the grant rule needs it.
 */
import { Effect } from "effect";

import { currentRepository, readSnapshot } from "./github";
import { authorityEvents, grantState, type GrantState } from "./reviews";
import type { PlanIssue } from "./types";

/** The `grant:` state of a plan, with the parent read when the grant rule needs it. */
export const readGrantState = Effect.fn("plan.readGrantState")(function* (
  issue: PlanIssue,
  goal: string,
) {
  const { nameWithOwner } = yield* currentRepository();
  const first = grantState(issue, goal, nameWithOwner);
  if (!("readParent" in first)) return first;
  const parentRead = yield* Effect.result(
    readSnapshot(first.readParent, { comments: true, parent: true }),
  );
  const second = grantState(
    issue,
    goal,
    nameWithOwner,
    parentRead._tag === "Failure"
      ? { kind: "unreadable" }
      : {
          kind: "read",
          events: authorityEvents(parentRead.success.issue),
          hasParent: Boolean(parentRead.success.issue.parent),
        },
  );
  const state: GrantState = "readParent" in second ? { line: "grant: none", advice: [] } : second;
  return state;
});
