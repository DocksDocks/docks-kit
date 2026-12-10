import { createHash } from "node:crypto";

import { Effect } from "effect";

import { currentRepository, readSnapshot, type SnapshotConnections } from "./github";
import { refuse } from "./output";
import { planReadOf, readPlanIssue, type PlanRead } from "./planRead";
import { liveDelegationLines, parseIssueNumber } from "./records";
import {
  authorityEvents,
  formatGrant,
  parentAuthority,
  resolveAuthority,
  type Authority,
  type AuthorityEvent,
  type GrantState,
} from "./reviews";
import { attempt, type PlanIssue } from "./types";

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

  const parentRepository =
    parentRead._tag === "Failure" ? undefined : (yield* currentRepository()).nameWithOwner;
  return parentAuthority(
    first.event,
    first.readParent,
    parentRead._tag === "Failure" ||
      parentRead.success.issue.number !== first.readParent ||
      parentRepository !== issue.parent?.repository.nameWithOwner
      ? { kind: "unreadable" }
      : {
          kind: "read",
          events: authorityEvents(parentRead.success.issue),
          hasParent: Boolean(parentRead.success.issue.parent),
        },
  );
});

const readGrantDecision = Effect.fn("plan.readGrantDecision")(function* (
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

export const readGrantState = Effect.fn("plan.readGrantState")(function* (
  issue: PlanIssue,
  goal: string,
) {
  return (yield* readGrantDecision(issue, goal)).state;
});

const withGrant = Effect.fn("plan.withGrant")(function* (plan: PlanRead) {
  const repository = yield* currentRepository();
  const grant = yield* readGrantDecision(plan.issue, plan.parsed.sections.get("Goal") ?? "");
  return { plan, repository, grant };
});

export const readPlanGrant = Effect.fn("plan.readPlanGrant")(function* (
  value: string | undefined,
  connections: SnapshotConnections = {},
) {
  return yield* withGrant(
    yield* readPlanIssue(value, { ...connections, comments: true, parent: true }),
  );
});

export const inForce = (state: GrantState): boolean => state.line.startsWith("grant: in force ");

const bodyHash = (event: AuthorityEvent): string =>
  createHash("sha256").update(event.body, "utf8").digest("hex");

export function authorityLine(
  latest: AuthorityEvent | undefined,
  authority: Authority,
  state: GrantState,
): string {
  if (!latest) return "authority: none";
  const parent =
    authority.kind === "event" && authority.parent && inForce(state)
      ? ` parent comment ${authority.parent.id} sha256 ${bodyHash(authority.parent)}`
      : "";
  return `authority: latest comment ${latest.id} sha256 ${bodyHash(latest)}${parent}`;
}

const changesSinceRead = Effect.fn("plan.changesSinceRead")(function* (
  issue: PlanIssue,
  events: ReadonlyArray<AuthorityEvent>,
) {
  const { issue: paged } = yield* readSnapshot(issue.number, { comments: true, parent: true });
  const { issue: last } = yield* readSnapshot(issue.number, { parent: true });
  const owners = (source: PlanIssue): string =>
    source.assignees
      .map((owner) => owner.login)
      .sort()
      .join(" ");
  const parent = (source: PlanIssue): string =>
    source.parent ? `${source.parent.repository.nameWithOwner}#${source.parent.number}` : "none";
  const pagedEvents = authorityEvents(paged);
  const sameEvents =
    pagedEvents.length === events.length &&
    pagedEvents.every(
      (event, index) => event.id === events[index].id && event.body === events[index].body,
    );
  const changes: Array<string> = [];
  if (paged.body !== issue.body || last.body !== issue.body) changes.push("the body");
  if (owners(paged) !== owners(issue) || owners(last) !== owners(issue)) changes.push("the owners");
  if (parent(paged) !== parent(issue) || parent(last) !== parent(issue))
    changes.push("the parent link");
  if (!sameEvents) changes.push("the trusted authority events");
  return changes;
});

export const SHOW_CONNECTIONS: SnapshotConnections = { closure: true, children: true };

export const SHOWN_READ: SnapshotConnections = {
  ...SHOW_CONNECTIONS,
  comments: true,
  parent: true,
};

export const shownChangesOf = Effect.fn("plan.shownChangesOf")(function* (issue: PlanIssue) {
  const read = yield* withGrant(yield* planReadOf(issue));
  const changes = yield* changesSinceRead(issue, read.grant.events);
  return {
    ...read,
    changes,
    authority: authorityLine(read.grant.latest, read.grant.authority, read.grant.state),
  };
});

export const changedWhileShown = (number: number, changes: ReadonlyArray<string>): string =>
  `plan #${number} changed while show read it (${changes.join(", ")}); nothing was printed; run show again`;

export const readShownPlan = Effect.fn("plan.readShownPlan")(function* (value: string | undefined) {
  const number = yield* attempt(() => parseIssueNumber(value));
  const { issue } = yield* readSnapshot(number, SHOWN_READ);
  const read = yield* shownChangesOf(issue);
  if (read.changes.length)
    return yield* refuse(changedWhileShown(read.plan.issue.number, read.changes));
  return read;
});
