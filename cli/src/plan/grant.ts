/**
 * The `grant:` state of a plan (contract, Delegated decisions), with the parent read when the grant rule needs it.
 */
import { Effect } from "effect";

import { currentRepository, readSnapshot } from "./github";
import { liveDelegationLines } from "./records";
import {
  authorityEvents,
  formatGrant,
  parentAuthority,
  resolveAuthority,
  type AuthorityEvent,
} from "./reviews";
import type { PlanIssue } from "./types";

/** The authority of a plan's `events`, with one read of the parent when the grant rule needs it. */
export const resolveGrant = Effect.fn("plan.resolveGrant")(function* (
  issue: PlanIssue,
  nameWithOwner: string,
  events: ReadonlyArray<AuthorityEvent> = authorityEvents(issue),
) {
  const first = resolveAuthority(issue, nameWithOwner, events);
  if (!("readParent" in first)) return first;
  const parentRead = yield* Effect.result(
    readSnapshot(first.readParent, { comments: true, parent: true }),
  );
  return parentAuthority(
    first.event,
    first.readParent,
    parentRead._tag === "Failure"
      ? { kind: "unreadable" }
      : {
          kind: "read",
          events: authorityEvents(parentRead.success.issue),
          hasParent: Boolean(parentRead.success.issue.parent),
        },
  );
});

/**
 * The `grant:` state of a plan for the live delegation lines of `goal`, with the authority that decided it, the
 * authority events of the same pass, and the latest of them.
 */
export const readGrantDecision = Effect.fn("plan.readGrantDecision")(function* (
  issue: PlanIssue,
  goal: string,
) {
  const { nameWithOwner } = yield* currentRepository();
  const events = authorityEvents(issue);
  const authority = yield* resolveGrant(issue, nameWithOwner, events);
  return {
    authority,
    events,
    latest: events.at(-1),
    state: formatGrant(authority, liveDelegationLines(goal)),
  };
});

/** The `grant:` state of a plan for the live delegation lines of `goal`. */
export const readGrantState = Effect.fn("plan.readGrantState")(function* (
  issue: PlanIssue,
  goal: string,
) {
  return (yield* readGrantDecision(issue, goal)).state;
});
