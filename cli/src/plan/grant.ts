/**
 * The `grant:` state of a plan (contract, Delegated decisions), with the parent read when the grant rule needs it, and
 * the reads and rechecks of `show <n> --body`, which `land-check` repeats at its grant gate.
 */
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
  // A parent snapshot of another issue or another repository than the parent link names is no parent read.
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

/** The plan read `plan`, the repository of that read, and its grant decision. */
const withGrant = Effect.fn("plan.withGrant")(function* (plan: PlanRead) {
  const repository = yield* currentRepository();
  const grant = yield* readGrantDecision(plan.issue, plan.parsed.sections.get("Goal") ?? "");
  return { plan, repository, grant };
});

/**
 * The plan `value` with its comments and parent link besides the `connections`, the repository of that read, from
 * before the parent read of the grant rule, and its grant decision.
 */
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

// The `authority:` line of `show`, from one decision: the latest trusted authority event on the plan issue itself,
// with the SHA-256 of its body, and, when that decision puts a linked child grant in force, the parent comment that it
// names and the SHA-256 of that body. The bytes that decide the grant are the bytes that the hashes cover, so a run
// compares them with the bodies it posted. Only the printed bodies are hashed.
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

// What changed on plan `issue` since the read that `show` decided on, as two more reads of the issue give it: the
// body, the owners, the parent link, and the trusted authority events, IDs and bodies, from a read with every comment
// page, then the body, the owners, and the parent link from a last read after those pages. `events` are the deciding
// events.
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

/** The connections of a `show` read. */
export const SHOW_CONNECTIONS: SnapshotConnections = { closure: true, children: true };
/** The connections of the first read of `show <n> --body`, which the grant decision needs too. */
export const SHOWN_READ: SnapshotConnections = {
  ...SHOW_CONNECTIONS,
  comments: true,
  parent: true,
};

/**
 * The rechecks of `show <n> --body` after its first read `issue` (`SHOWN_READ`): the plan and its grant decision,
 * then, because the grant decision read the parent and the comment pages after the plan issue, two more reads of the
 * plan issue. Returns the read, the `authority:` line, and what changed in between: its body, owners, parent link, or
 * trusted authority events.
 */
export const shownChangesOf = Effect.fn("plan.shownChangesOf")(function* (issue: PlanIssue) {
  const read = yield* withGrant(yield* planReadOf(issue));
  const changes = yield* changesSinceRead(issue, read.grant.events);
  return {
    ...read,
    changes,
    authority: authorityLine(read.grant.latest, read.grant.authority, read.grant.state),
  };
});

/** The message of `show` when the plan changed while it read it. */
export const changedWhileShown = (number: number, changes: ReadonlyArray<string>): string =>
  `plan #${number} changed while show read it (${changes.join(", ")}); nothing was printed; run show again`;

/** The reads and rechecks of `show <n> --body`, which refuse when anything changed in between. */
export const readShownPlan = Effect.fn("plan.readShownPlan")(function* (value: string | undefined) {
  const number = yield* attempt(() => parseIssueNumber(value));
  const { issue } = yield* readSnapshot(number, SHOWN_READ);
  const read = yield* shownChangesOf(issue);
  if (read.changes.length)
    return yield* refuse(changedWhileShown(read.plan.issue.number, read.changes));
  return read;
});
