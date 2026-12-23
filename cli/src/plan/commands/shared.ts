import { Effect, type FileSystem } from "effect";

import { parseIssueNumber, type FlagRules } from "../args";
import { token } from "../core";
import { readWriteSnapshot, type SnapshotConnections } from "../github/snapshots";
import { refuse } from "../output";
import type { PlanRead } from "../planRead";
import {
  contractVersion,
  parentRowChildren,
  parsePlan,
  statusFromIssue as statusFromIssueOf,
  type ParsedPlan,
} from "../records";
import { archiveKind } from "../reviews";
import type { PlanFiles, PlanProcess, PlanRepository, PlanWaits } from "../services";
import {
  attempt,
  type Closer,
  type IssueSummary,
  type PlanIssue,
  type WritablePlanIssue,
} from "../types";

export type PlanServices =
  | PlanProcess
  | PlanRepository
  | PlanFiles
  | PlanWaits
  | FileSystem.FileSystem;

export interface WritablePlanRead extends PlanRead {
  readonly issue: WritablePlanIssue;
  readonly labelIds: ReadonlyMap<string, string | null> | undefined;
}

export const REASON_FLAGS: FlagRules = { "--reason": {} };

export const CHILD_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "finished",
  "retired",
  "duplicate",
]);

export const scrubDashes = (text: string): string =>
  text.replaceAll("\u2014", " - ").replace(/ {2,}/g, " ");

export const isClosed = (issue: Pick<PlanIssue, "state">): boolean =>
  issue.state.toUpperCase() === "CLOSED";

export const hasPlanLabel = (issue: Pick<PlanIssue, "labels">): boolean =>
  issue.labels.some((label) => token(label.name) === "plan");

export const lacksPlanLabel = (number: number): string =>
  `plan #${number} lacks the plan label; add it with \`gh issue edit ${number} --add-label plan\``;

export const readWritablePlan = Effect.fn("plan.readWritablePlan")(function* (
  value: string | undefined,
  connections: SnapshotConnections = {},
) {
  const number = yield* attempt(() => parseIssueNumber(value));
  const { issue, viewer, labelIds } = yield* readWriteSnapshot(number, connections);
  if (!contractVersion(issue.body))
    return yield* refuse(`unreadable plan contract: #${issue.number}`);
  const foreign = issue.assignees.find((owner) => owner.login !== viewer.login);
  if (foreign) return yield* refuse(`plan #${issue.number} is owned by ${foreign.login}`);

  if (!isClosed(issue) && !hasPlanLabel(issue)) return yield* refuse(lacksPlanLabel(issue.number));

  const claim: WritablePlanIssue["claim"] = issue.assignees.length ? "assigned" : "pending";
  const writable: WritablePlanIssue = Object.assign(issue, { viewer, claim });
  const read: WritablePlanRead = {
    issue: writable,
    parsed: yield* attempt(() => parsePlan(writable.body)),
    status: statusFromIssueOf(writable),
    labelIds,
  };
  return read;
});

export function describeCloser(closer: Closer | null | undefined): string {
  if (closer?.__typename === "PullRequest") return closer.url;
  if (closer?.__typename === "Commit") return `commit ${closer.oid}`;
  return "an unknown closer";
}

export const childStatuses = (children: ReadonlyArray<IssueSummary>): Map<number, string> =>
  new Map(children.map((child) => [child.number, statusFromIssueOf(child)]));

export const parentRecoveryChildren = (
  issue: PlanIssue,
  parsed: ParsedPlan,
): Array<number> | undefined =>
  archiveKind(issue) === "parent" ? parentRowChildren(parsed) : undefined;

export const noNamedChildFinished = (
  named: ReadonlyArray<number>,
  statuses: ReadonlyMap<number, string>,
): boolean => !named.some((child) => statuses.get(child) === "finished");

export function isParentPlan({
  issue,
  parsed,
}: {
  readonly issue: Pick<PlanIssue, "children">;
  readonly parsed: ParsedPlan;
}): boolean {
  const children = new Set(issue.children.map((child) => child.number));
  const named = parentRowChildren(parsed);
  return (
    named !== undefined &&
    named.every((child) => children.has(child)) &&
    new Set(named).size === named.length &&
    named.length === children.size
  );
}
