import { createHash } from "node:crypto";

import { Effect } from "effect";

import { currentRepository, readSnapshot, type SnapshotConnections } from "./github";
import { refuse } from "./output";
import { planReadOf, readPlanIssue, type PlanRead } from "./planRead";
import { parseIssueNumber } from "./args";
import {
  DELEGATED_LINE,
  liveDelegationLines,
  ULTRA_YOLO_DELEGATION_LINE,
  YOLO_DELEGATION_LINE,
} from "./records";
import { trustedComments, type CommentSource } from "./reviews";
import { attempt, type IssueComment, type ParentLink, type PlanIssue } from "./types";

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

const GRANT_EVENT = /^Delegation grant: (?:(yolo): )?(.*\S)$/;

const ULTRA_YOLO_GRANT_EVENT = /^Ultra-yolo grant: (.*\S)$/;
const PARENT_EVENT = /^Parent event:(.*)$/;
const ULTRA_YOLO_PARENT_EVENT = /^Parent event: (\d+)$/;
const PRIOR_EVENT = /^Prior event: (\d+|none)$/;
const RUN_START = /^Run start: (.*)$/;

type GrantEvent = {
  readonly id: string;
  readonly createdAt: string;

  readonly body: string;
  readonly quote: string;
  readonly parentEvent: string | undefined;
};

type AuthorityEvent =
  | {
      readonly id: string;
      readonly createdAt: string;
      readonly body: string;
      readonly kind: "revocation";
    }
  | (GrantEvent & { readonly kind: "yolo" | "delegated" })
  | (GrantEvent & {
      readonly kind: "ultra-yolo";

      readonly priorEvent: string | null | undefined;

      readonly runStart: number | undefined;

      readonly exactForm: boolean;
    });

type UltraYoloEvent = Extract<AuthorityEvent, { readonly kind: "ultra-yolo" }>;

function delegationQuote(quote: string): string {
  const text = quote.trim();
  return /^".*"$/s.test(text) ? text.slice(1, -1) : text;
}

function runStartTime(line: string): number | undefined {
  const value = RUN_START.exec(line)?.[1];
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) || new Date(time).toUTCString() !== value ? undefined : time;
}

function authorityEvent(comment: IssueComment): AuthorityEvent | undefined {
  const { fullDatabaseId: id, createdAt, body } = comment;
  const revocation = body.trim().split(/\r?\n/)[0].replace(/[*_`]/g, "").trim().toLowerCase();
  if (revocation === "delegation revoked") return { id, createdAt, body, kind: "revocation" };

  const ultra = ULTRA_YOLO_GRANT_EVENT.exec(body.split(/\r?\n/)[0]);
  if (ultra) {
    const [, second = "", third = "", ...rest] = body.replace(/\r?\n$/, "").split(/\r?\n/);
    const prior = PRIOR_EVENT.exec(second)?.[1];
    const parentEvent = rest.length === 1 ? ULTRA_YOLO_PARENT_EVENT.exec(rest[0])?.[1] : undefined;
    return {
      id,
      createdAt,
      body,
      kind: "ultra-yolo",
      quote: ultra[1],
      parentEvent,
      priorEvent: prior === "none" ? null : prior,
      runStart: runStartTime(third),
      exactForm: rest.length === 0 || parentEvent !== undefined,
    };
  }
  const [first, second = ""] = body.split(/\r?\n/);

  const grant = GRANT_EVENT.exec(first);
  if (!grant) return undefined;
  return {
    id,
    createdAt,
    body,
    kind: grant[1] ? "yolo" : "delegated",
    quote: grant[2],
    parentEvent: PARENT_EVENT.exec(second)?.[1].trim(),
  };
}

const authorityEvents = (issue: CommentSource): Array<AuthorityEvent> =>
  trustedComments(issue).flatMap((comment) => authorityEvent(comment) ?? []);

function priorEventFailure(
  events: ReadonlyArray<AuthorityEvent>,
  grant: UltraYoloEvent,
): string | undefined {
  const { id, priorEvent, runStart } = grant;
  if (priorEvent === undefined) return `comment ${id} has no valid Prior event line`;
  if (runStart === undefined) return `comment ${id} has no valid Run start line`;
  if (!grant.exactForm)
    return `comment ${id} has a line after its Run start line that is not one exact Parent event line`;
  const earlier = events.slice(0, events.indexOf(grant));
  const before = earlier.at(-1);
  if (priorEvent === null && before)
    return `comment ${id} names no prior event, but comment ${before.id} came before it`;
  if (priorEvent !== null && before?.id !== priorEvent)
    return before && earlier.some((event) => event.id === priorEvent)
      ? `comment ${id} names prior event ${priorEvent}, but comment ${before.id} came between`
      : `comment ${id} names prior event ${priorEvent}, which is not an earlier trusted authority event`;
  if (before && Date.parse(before.createdAt) >= runStart)
    return `comment ${id} names prior event ${priorEvent}, which is not older than its run start`;
  if (Date.parse(grant.createdAt) <= runStart)
    return `comment ${id} is not newer than its run start`;
  return undefined;
}

export interface GrantState {
  readonly line: string;
  readonly advice: ReadonlyArray<string>;
}

interface GrantSource extends CommentSource {
  readonly parent: ParentLink | null | undefined;
}

type ParentRead =
  | {
      readonly kind: "read";
      readonly events: ReadonlyArray<AuthorityEvent>;
      readonly hasParent: boolean;
    }
  | { readonly kind: "unreadable" };

type GrantingEvent = Exclude<AuthorityEvent, { readonly kind: "revocation" }>;

export type Authority =
  | { readonly kind: "none" }
  | { readonly kind: "revoked"; readonly id: string }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "ended"; readonly parent: number; readonly id: string }
  | { readonly kind: "parentUnreadable"; readonly parent: number }
  | {
      readonly kind: "event";
      readonly event: GrantingEvent;

      readonly parent?: AuthorityEvent;
    };

const invalid = (reason: string): Authority => ({ kind: "invalid", reason });

function resolveAuthority(
  issue: GrantSource,
  repositoryName: string,
  events: ReadonlyArray<AuthorityEvent>,
): Authority | { readonly readParent: number; readonly event: GrantingEvent } {
  const latest = events.at(-1);
  if (!latest) return { kind: "none" };
  if (latest.kind === "revocation") return { kind: "revoked", id: latest.id };
  const failure = latest.kind === "ultra-yolo" ? priorEventFailure(events, latest) : undefined;
  if (failure) return invalid(failure);
  const { parent } = issue;
  if (!parent)
    return latest.parentEvent === undefined
      ? { kind: "event", event: latest }
      : invalid(`comment ${latest.id} names a parent event, but the plan has no parent`);
  if (parent.repository.nameWithOwner !== repositoryName)
    return invalid(
      `parent #${parent.number} is in another repository (${parent.repository.nameWithOwner})`,
    );
  return { readParent: parent.number, event: latest };
}

function parentAuthority(event: GrantingEvent, parent: number, parentRead: ParentRead): Authority {
  if (parentRead.kind === "unreadable") return { kind: "parentUnreadable", parent };
  const parentLatest = parentRead.events.at(-1);

  const ended =
    event.parentEvent === undefined
      ? parentLatest !== undefined &&
        Date.parse(parentLatest.createdAt) >= Date.parse(event.createdAt)
      : parentLatest?.id !== event.parentEvent;
  if (ended)
    return parentLatest
      ? { kind: "ended", parent, id: parentLatest.id }
      : invalid(`parent #${parent} has no trusted authority event`);

  if (event.kind === "ultra-yolo" && parentLatest && event.parentEvent !== undefined) {
    if (
      parentLatest.kind !== "ultra-yolo" ||
      delegationQuote(parentLatest.quote) !== delegationQuote(event.quote)
    )
      return invalid(`parent #${parent} comment ${parentLatest.id} is not an ultra-yolo grant`);
    if (parentRead.hasParent)
      return invalid(`parent #${parent} has a parent, so its ultra-yolo grant does not pass down`);
    const parentFailure = priorEventFailure(parentRead.events, parentLatest);
    if (parentFailure) return invalid(`parent #${parent}: ${parentFailure}`);
  }
  return {
    kind: "event",
    event,
    ...(event.parentEvent !== undefined && parentLatest ? { parent: parentLatest } : {}),
  };
}

export function formatGrant(authority: Authority, lines: ReadonlyArray<string>): GrantState {
  const none = (reason?: string): GrantState => ({
    line: reason ? `grant: none; ${reason}` : "grant: none",
    advice: [],
  });
  let state: GrantState;
  switch (authority.kind) {
    case "none":
      state = none(
        lines.length ? "the Goal delegation line has no trusted authority event" : undefined,
      );
      break;
    case "revoked":
      state = { line: `grant: ended by revocation comment ${authority.id}`, advice: [] };
      break;
    case "invalid":
      state = none(authority.reason);
      break;
    case "parentUnreadable":
      state = none(`parent #${authority.parent} cannot be read`);
      break;
    case "ended":
      state = {
        line: `grant: ended by parent #${authority.parent} comment ${authority.id}`,
        advice: lines.length
          ? [
              `parent #${authority.parent} comment ${authority.id} ended the grant; remove the delegation line from Goal, with no new event`,
            ]
          : [],
      };
      break;
    case "event": {
      const { event } = authority;
      if (lines.length !== 1)
        return none(
          lines.length
            ? `the Goal has ${lines.length} delegation lines for comment ${event.id}`
            : `the Goal has no delegation line for comment ${event.id}`,
        );
      const quote = DELEGATED_LINE.exec(lines[0])?.[1];
      const matches =
        event.kind === "yolo"
          ? lines[0] === YOLO_DELEGATION_LINE
          : event.kind === "ultra-yolo"
            ? lines[0] === ULTRA_YOLO_DELEGATION_LINE
            : quote !== undefined && delegationQuote(quote) === delegationQuote(event.quote);
      if (!matches) return none(`the Goal delegation line does not match comment ${event.id}`);
      state = { line: `grant: in force (${event.kind}) by comment ${event.id}`, advice: [] };
      break;
    }
  }
  return state;
}
