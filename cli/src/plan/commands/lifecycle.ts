import { Effect } from "effect";

import { parseIssueNumber, parseOptions, type FlagRules } from "../args";
import { isPhaseLabel, token } from "../core";
import { graphqlData } from "../ghClient";
import { associatedNodes, pullRequestNodes } from "../github/pagination";
import {
  preWriteIssue,
  sameCloseEvent,
  sameQualifyingPullRequest,
  type QualifyingClosureCheck,
} from "../github/preWrite";
import { readPullRequest, type MergedPullRequest } from "../github/pullRequest";
import { currentRepository, readSnapshot, type SnapshotConnections } from "../github/snapshots";
import {
  addComment,
  closeIssue,
  createdLabelId,
  refuseChangedIssue,
  writeIssueIfUnchanged,
} from "../github/writes";
import { checkLandingProof } from "../landingRecord";
import { hasClosingKeyword } from "../markdown";
import { printLine, refuse } from "../output";
import type { PlanRead } from "../planRead";
import {
  contractVersion,
  labelsToRemove,
  refuseMalformedSteps,
  refuseStuck,
  statusFromIssue as statusFromIssueOf,
  stuckClosed,
  terminal,
} from "../records";
import {
  cycleComments,
  landingRecord,
  parentRecord,
  recorded,
  reviewVerdicts,
  trustedComments,
} from "../reviews";
import { PlanWaits } from "../services";
import {
  attempt,
  fail,
  field,
  GraphqlError,
  type IssueSummary,
  type PlanFailure,
  type PlanIssue,
  type PullRequestNode,
} from "../types";
import {
  CHILD_TERMINAL_STATUSES,
  childStatuses,
  describeCloser,
  hasPlanLabel,
  isClosed,
  isParentPlan,
  lacksPlanLabel,
  noNamedChildFinished,
  parentRecoveryChildren,
  readWritablePlan,
  REASON_FLAGS,
  scrubDashes,
  type PlanServices,
  type WritablePlanRead,
} from "./shared";

export const PR_FLAGS: FlagRules = { "--pr": {} };

const CLOSE_WAIT_PAUSES_MS = [250, 500, 1000, 2000];
const CLOSE_WAIT_READS = 34;
const REOPEN_SETTLE_MS = 10_000;

const waitForClose = <A, E, R>(
  initial: A,
  done: (value: A) => boolean,
  next: () => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const waits = yield* PlanWaits;
    let current = initial;
    for (let reads = 1; !done(current) && reads < CLOSE_WAIT_READS; reads += 1) {
      yield* waits.sleep(CLOSE_WAIT_PAUSES_MS[Math.min(reads, CLOSE_WAIT_PAUSES_MS.length) - 1]);
      current = yield* next();
    }
    return current;
  });

function refuseUnarchivable(plan: PlanRead, codeReview = true): void {
  const { issue, parsed, status } = plan;
  refuseStuck(issue);
  if (status !== (isClosed(issue) ? "finished" : "ongoing"))
    fail(`archive requires ongoing or finished status, found ${status}`);
  refuseMalformedSteps(parsed);
  if (parsed.steps.length === 0) fail("archive refused: no Steps rows parsed");
  const unfinished = parsed.steps.find((row) => !terminal(row.status));
  if (unfinished) fail(`archive refused: non-terminal step ${unfinished.id}`);
  if (codeReview && reviewVerdicts(issue).code !== "pass")
    fail("archive requires Code-review: pass");
  const openChild = issue.children.find(
    (child) => !CHILD_TERMINAL_STATUSES.has(statusFromIssueOf(child)),
  );
  if (openChild)
    fail(`archive refused: child #${openChild.number} is ${statusFromIssueOf(openChild)}`);
}

interface ChildWork {
  readonly number: number;
  readonly status: string;
}

const refuseChangedBeforeClose = Effect.fn("plan.refuseChangedBeforeClose")(function* (
  plan: WritablePlanRead,
) {
  const current = yield* preWriteIssue(plan.issue.number, { children: true });
  const before = childStatuses(plan.issue.children);
  const now = childStatuses(current.children);
  const changed = [...now.keys(), ...before.keys()].some(
    (child) => before.get(child) !== now.get(child),
  );
  if (changed) return yield* refuse("plan issue changed remotely; re-read and retry");
  yield* refuseChangedIssue(plan.issue, current);
  return undefined;
});

function openWork(
  { issue, parsed }: PlanRead,
  snapshot?: ReadonlyArray<IssueSummary>,
): ChildWork | undefined {
  const now = childStatuses(issue.children);
  const before = snapshot && childStatuses(snapshot);
  const named = parentRecoveryChildren(issue, parsed);
  const work = (number: number): ChildWork => ({ number, status: now.get(number) ?? "unlinked" });
  const open = [...now.keys()].find(
    (child) =>
      !CHILD_TERMINAL_STATUSES.has(now.get(child) ?? "") || (named && before?.has(child) === false),
  );
  if (open !== undefined) return work(open);
  if (!named) return undefined;
  const unlinked = (before ? [...before.keys()] : named).find((child) => !now.has(child));
  if (unlinked !== undefined) return work(unlinked);
  if (noNamedChildFinished(named, now))
    return work(named.find((child) => before?.get(child) === "finished") ?? named[0]);
  return undefined;
}

const archiveConnections: SnapshotConnections = {
  comments: true,
  children: true,
  closure: true,
  labelLookup: true,
};

const reopenForOpenWork = Effect.fn("plan.reopenForOpenWork")(function* (
  observed: PlanRead,
  work: ChildWork,
  snapshot?: ReadonlyArray<IssueSummary>,
) {
  const { number } = observed.issue;
  if (isClosed(observed.issue))
    yield* settleAndReopen({
      observed,
      read: () => readWritablePlan(String(number), archiveConnections),
      command: "archive",
      stillReopenable: (plan) =>
        attempt(() => {
          refuseStuck(plan.issue);
          return {
            matched: openWork(plan, snapshot) !== undefined,
            qualifyingPullRequest: undefined,
          } satisfies ClosureVerification;
        }),
      comment: `Reopened: child #${work.number} changed while plan #${number} closed; work continues.`,
    });
  return yield* refuse(`archive refused: child #${work.number} is ${work.status}`);
});

const checkAfterOwnClose = Effect.fn("plan.checkAfterOwnClose")(function* (
  number: number,
  snapshot: ReadonlyArray<IssueSummary>,
) {
  const after = yield* readWritablePlan(String(number), archiveConnections);
  const work = openWork(after, snapshot);
  if (work) return yield* reopenForOpenWork(after, work, snapshot);
  if (!isClosed(after.issue))
    return yield* refuse("plan issue changed remotely; re-read and retry");
  return undefined;
});

const claimBeforeClose = Effect.fn("plan.claimBeforeClose")(function* (plan: WritablePlanRead) {
  if (plan.issue.claim === "pending") yield* writeIssueIfUnchanged(plan.issue);
});

const postRecordOnce = Effect.fn("plan.postRecordOnce")(function* (
  plan: WritablePlanRead,
  record: string,
) {
  if (recorded(plan.issue, record)) return;
  const current = yield* preWriteIssue(plan.issue.number);
  yield* refuseChangedIssue(plan.issue, current);
  yield* addComment(current.id, record);
});

const archiveParent = Effect.fn("plan.archiveParent")(function* (number: number) {
  const plan = yield* readWritablePlan(String(number), archiveConnections);
  const work = plan.status === "finished" ? openWork(plan) : undefined;
  if (work) return yield* reopenForOpenWork(plan, work);
  const { children } = plan.issue;
  if (children.length === 0) return yield* refuse("archive requires an issue and --pr");
  yield* attempt(() => refuseUnarchivable(plan, false));
  if (!isParentPlan(plan))
    return yield* refuse(
      `archive refused: plan #${number} has its own landing work; archive it with --pr`,
    );
  if (!children.some((child) => statusFromIssueOf(child) === "finished"))
    return yield* refuse(
      `archive refused: no child of plan #${number} finished; retire the parent`,
    );
  const record = parentRecord(children);
  if (!isClosed(plan.issue)) {
    yield* claimBeforeClose(plan);
    yield* refuseChangedBeforeClose(plan);

    const comment = recorded(plan.issue, record) ? undefined : record;
    const { nameWithOwner } = yield* currentRepository();
    yield* closeIssue(nameWithOwner, number, "completed", comment);
    yield* checkAfterOwnClose(number, children);
  } else {
    yield* claimBeforeClose(plan);
    yield* postRecordOnce(plan, record);
  }
  yield* writeIssueIfUnchanged(plan.issue, {
    remove: labelsToRemove(plan.issue.labels),
    state: "CLOSED",
    stateReason: "COMPLETED",
  });
  const finished = children.filter((child) => statusFromIssueOf(child) === "finished").length;
  yield* printLine(
    `plan #${number} finished (${finished} of ${children.length} children finished)`,
  );
  return undefined;
});

export const archivePlan = Effect.fn("plan.archive")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const pr = (yield* attempt(() => parseOptions(flags, PR_FLAGS))).values.get("--pr");
  if (!value) return yield* refuse("archive requires an issue and --pr");
  if (pr === undefined) return yield* archiveParent(yield* attempt(() => parseIssueNumber(value)));
  const number = yield* attempt(() => parseIssueNumber(value));
  const pullRequest = yield* readPullRequest(
    yield* attempt(() => parseIssueNumber(pr, "pull request")),
    number,
  );
  if (!pullRequest.merged)
    return yield* refuse(`pull request #${pullRequest.number} is not merged`);

  if (!pullRequest.landedByItself || pullRequest.mergeCommit === null)
    return yield* refuse(
      `pull request #${pullRequest.number} did not land by its own merge: its merge commit is missing, is its head commit, or belongs to another pull request`,
    );

  yield* checkLandingProof(String(pullRequest.number), pullRequest.mergeCommit);

  const read = Effect.fn("plan.archive.read")(function* () {
    const plan = yield* readWritablePlan(String(number), {
      comments: true,
      defaultBranch: true,
      children: true,
      closure: true,
      labelLookup: true,
    });
    const work = plan.status === "finished" ? openWork(plan) : undefined;
    if (work) return yield* reopenForOpenWork(plan, work);
    yield* attempt(() => refuseUnarchivable(plan));
    return plan;
  });
  let observed = yield* read();
  const { nameWithOwner, defaultBranch } = yield* currentRepository();
  if (pullRequest.baseRefName !== defaultBranch)
    return yield* refuse(
      `pull request #${pullRequest.number} merged into ${pullRequest.baseRefName}; archive requires a merge into ${nameWithOwner}:${defaultBranch}`,
    );
  if (
    typeof pullRequest.body !== "string" ||
    !hasClosingKeyword(pullRequest.body, number, nameWithOwner)
  )
    return yield* refuse(
      `pull request #${pullRequest.number} has no closing keyword for plan #${number} in its description; ask the owner before you add \`Closes #${number}\` to the merged pull request, then run archive again`,
    );

  observed = yield* waitForClose(observed, (plan) => isClosed(plan.issue), read);

  const record = landingRecord(pullRequest.number);
  if (!isClosed(observed.issue)) {
    yield* refuseChangedBeforeClose(observed);

    const comment = `Closed by archive: pull request #${pullRequest.number} merged into ${defaultBranch} and closes this plan, but GitHub left the plan open.\n\n${record}`;

    const commented = cycleComments(observed.issue).some((entry) => entry.body === comment);
    yield* closeIssue(nameWithOwner, number, "completed", commented ? undefined : comment);
    yield* checkAfterOwnClose(number, observed.issue.children);
  } else {
    yield* claimBeforeClose(observed);
    yield* postRecordOnce(observed, record);
  }
  yield* writeIssueIfUnchanged(observed.issue, {
    remove: labelsToRemove(observed.issue.labels),
    state: "CLOSED",
    stateReason: "COMPLETED",
  });
  yield* printLine(`plan #${number} finished (closed by ${pullRequest.url})`);
  return undefined;
});

export const retirePlan = Effect.fn("plan.retire")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const reason = (yield* attempt(() => parseOptions(flags, REASON_FLAGS))).values.get("--reason");
  if (reason === undefined || !reason.trim() || /[\r\n]/.test(reason))
    return yield* refuse("retire requires a single-line --reason");
  const { issue, status } = yield* readWritablePlan(value);
  if (isClosed(issue)) return yield* refuse(`cannot retire a ${status} plan`);

  const remove = labelsToRemove(issue.labels);
  const wrote = remove.length > 0 || issue.claim === "pending";
  yield* writeIssueIfUnchanged(issue, { remove, verify: true });
  if (wrote) yield* writeIssueIfUnchanged(issue, { verify: true, phases: [] });
  const { nameWithOwner } = yield* currentRepository();
  yield* closeIssue(nameWithOwner, issue.number, "not planned", scrubDashes(reason));
  yield* printLine(`plan #${issue.number} retired`);
  return undefined;
});

type ClosureVerification =
  | { readonly matched: false }
  | {
      readonly matched: true;
      readonly qualifyingPullRequest: PullRequestNode | undefined;
    };

const closedByPullRequest = Effect.fn("plan.closedByPullRequest")(function* (
  issue: PlanIssue,
  pullRequest: MergedPullRequest,
) {
  yield* attempt(() => refuseStuck(issue));
  const { closeEvent } = issue;
  if (!closeEvent || Date.parse(closeEvent.createdAt) < Date.parse(pullRequest.mergedAt))
    return { matched: false } satisfies ClosureVerification;
  const { closer } = closeEvent;
  const { nameWithOwner } = yield* currentRepository();
  const isPullRequest = (candidate: {
    readonly number: number;
    readonly repository: { readonly nameWithOwner: string };
  }): boolean =>
    candidate.number === pullRequest.number && candidate.repository.nameWithOwner === nameWithOwner;
  let qualifyingPullRequest: PullRequestNode | undefined;
  let fromPullRequest = false;
  if (closer?.__typename === "PullRequest") {
    fromPullRequest = isPullRequest(closer);
    if (fromPullRequest) qualifyingPullRequest = closer;
  } else if (closer?.__typename === "Commit") {
    const commitPullRequests = yield* pullRequestNodes(yield* associatedNodes(closer));
    const matches = commitPullRequests.filter(isPullRequest);
    if (matches.length > 0) {
      qualifyingPullRequest = matches[0];
      fromPullRequest = matches.every((candidate) =>
        sameQualifyingPullRequest(candidate, matches[0]),
      );
    }
  }
  if (!fromPullRequest)
    return yield* refuse(
      `plan #${issue.number} was closed by ${describeCloser(closer)} after pull request #${pullRequest.number} merged; reopen it by hand only if that close was a mistake`,
    );
  return { matched: true, qualifyingPullRequest } satisfies ClosureVerification;
});

interface MutationCall {
  readonly name: string;
  readonly input: string;
  readonly payload: string;
}

const writeReopen = Effect.fn("plan.writeReopen")(function* (
  plan: WritablePlanRead,
  comment: string,
  command: string,
  expectedQualifyingPullRequest?: PullRequestNode,
) {
  const { issue, labelIds } = plan;
  const { login } = issue.viewer;
  const phases = issue.labels.map((label) => token(label.name)).filter(isPhaseLabel);
  const restoresPhase = phases.length === 0;

  if (!hasPlanLabel(issue)) return yield* refuse(lacksPlanLabel(issue.number));

  const expectedPhase = phases.length === 1 ? phases[0] : "plan:ongoing";
  const phaseLabelId = restoresPhase
    ? (labelIds?.get("plan:ongoing") ?? (yield* createdLabelId("plan:ongoing")))
    : undefined;

  const settleRefusal = `plan #${issue.number} changed during the settle wait; run ${command} again`;
  const closer = issue.closeEvent?.closer;
  let verifyQualifyingClosure: QualifyingClosureCheck | undefined;
  if (expectedQualifyingPullRequest !== undefined) {
    if (closer?.__typename === "PullRequest") {
      verifyQualifyingClosure = {
        kind: "pullRequest",
        expected: expectedQualifyingPullRequest,
        onMismatch: settleRefusal,
      };
    } else if (closer?.__typename === "Commit") {
      verifyQualifyingClosure = {
        kind: "commit",
        oid: closer.oid,
        expected: expectedQualifyingPullRequest,
        onMismatch: settleRefusal,
      };
    } else {
      return yield* refuse(settleRefusal);
    }
  }
  const before = yield* preWriteIssue(issue.number, {
    closure: true,
    ...(verifyQualifyingClosure === undefined ? {} : { verifyQualifyingClosure }),
  });
  yield* attempt(() =>
    refuseStuck({
      number: issue.number,
      state: before.state,
      stateReason: before.stateReason,
    }),
  );
  const { id, assignees } = yield* refuseChangedIssue(issue, before, { phases, base: true });
  if (!sameCloseEvent(before.closeEvent, issue.closeEvent)) return yield* refuse(settleRefusal);
  const claims = assignees.length === 0;
  const stored = `{... on Issue{state stateReason assignees(first:100){nodes{id}}}}`;
  const write: ReadonlyArray<MutationCall> = [
    { name: "reopenIssue", input: "issueId:$issue", payload: "issue" },
    ...(restoresPhase
      ? [
          {
            name: "addLabelsToLabelable",
            input: "labelableId:$issue,labelIds:$labels",
            payload: "labelable",
          },
        ]
      : []),
    ...(claims
      ? [
          {
            name: "addAssigneesToAssignable",
            input: "assignableId:$issue,assigneeIds:$assignees",
            payload: "assignable",
          },
        ]
      : []),
  ];
  const last = write[write.length - 1];

  const fields = write.map(
    ({ name, input, payload }) =>
      `${name}(input:{${input}}){${name === last.name ? `${payload}${stored}` : "clientMutationId"}}`,
  );
  const declarations = [
    "$issue:ID!",
    ...(restoresPhase ? ["$labels:[ID!]!"] : []),
    ...(claims ? ["$assignees:[ID!]!"] : []),
  ];
  const data = yield* graphqlData([
    "-f",
    `query=mutation(${declarations.join(",")}){${fields.join(" ")}}`,
    "-f",
    `issue=${id}`,
    ...(restoresPhase ? ["-f", `labels[]=${phaseLabelId}`] : []),
    ...(claims ? ["-f", `assignees[]=${issue.viewer.id}`] : []),
  ]).pipe(
    Effect.catch((error) =>
      readSnapshot(issue.number).pipe(
        Effect.flatMap(({ issue: now }) =>
          attempt(() => refuseStuck(now)).pipe(
            Effect.andThen(
              refuse(
                `${isClosed(now) ? `the reopen request of plan #${issue.number} failed` : `plan #${issue.number} reopened, but its request failed`} (${error.message}); it reads ${now.state.toLowerCase()} with phase labels ${phaseList(now.labels)} and owners ${now.assignees.map((owner) => owner.login).join(", ") || "none"}; no comment was posted; ${reopenRecovery(now, login, expectedPhase, command, comment)}`,
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const payload = field(field(data, last.name), last.payload);
  const state = field(payload, "state");
  const stateReason = field(payload, "stateReason");
  if (typeof state !== "string" || (stateReason !== null && typeof stateReason !== "string"))
    return yield* new GraphqlError({
      message: "gh api graphql returned malformed stored plan issue",
    });
  yield* attempt(() => refuseStuck({ number: issue.number, state, stateReason }));
  if (claims) {
    const owners = field(field(payload, "assignees"), "nodes");
    if (!Array.isArray(owners) || !owners.some((owner) => field(owner, "id") === issue.viewer.id)) {
      const now = (yield* readSnapshot(issue.number)).issue;
      return yield* refuse(
        `plan #${issue.number} reopened, but its claim did not land; no comment was posted; ${reopenRecovery(now, login, expectedPhase, command, comment)}`,
      );
    }
  }

  const current = (yield* readSnapshot(issue.number)).issue;
  if (
    isClosed(current) ||
    !hasPlanLabel(current) ||
    !sameSet(current.labels.map((label) => token(label.name)).filter(isPhaseLabel), [
      expectedPhase,
    ]) ||
    current.assignees.length !== 1 ||
    current.assignees[0]?.login !== login
  )
    return yield* refuse(
      `plan #${issue.number} ${isClosed(current) ? "closed again after the reopen" : `reopened, but it reads phase labels ${phaseList(current.labels)} and owners ${current.assignees.map((owner) => owner.login).join(", ") || "none"}`}; no comment was posted; ${reopenRecovery(current, login, expectedPhase, command, comment)}`,
    );
  const reopened = {
    id,
    number: current.number,
    owner: current.assignees[0].login,
    closeEvent: issue.closeEvent,
  };
  yield* postReopenComment(reopened, expectedPhase, comment, command);
  yield* printLine(`plan #${issue.number} reopened: ${statusFromIssueOf(current)}`);
  return undefined;
});

function reopenRecovery(
  now: PlanIssue,
  login: string,
  expectedPhase: string,
  command: string,
  comment: string,
): string {
  if (stuckClosed(now))
    return `GitHub left plan #${now.number} closed with reason REOPENED; ask GitHub Support to repair it`;
  if (isClosed(now)) return `run ${command} again`;
  const repairs: Array<string> = [];
  const other = now.assignees.find((owner) => owner.login !== login);
  if (other) repairs.push(`settle the ownership with ${other.login} by hand`);
  if (!hasPlanLabel(now))
    repairs.push(`add the plan label with \`gh issue edit ${now.number} --add-label plan\``);
  const phasesNow = now.labels.map((label) => token(label.name)).filter(isPhaseLabel);
  if (now.assignees.length === 0 || !sameSet(phasesNow, [expectedPhase]))
    repairs.push(
      `run status ${now.number} ${expectedPhase.slice("plan:".length)}${expectedPhase === "plan:blocked" ? " --reason <reason>" : ""} to set the phase label ${expectedPhase} and the claim`,
    );
  return [...repairs, `post this comment as the plan owner: ${comment}`].join(", then ");
}

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  new Set(a).size === new Set(b).size && a.every((entry) => b.includes(entry));

const phaseList = (labels: ReadonlyArray<{ readonly name: string }>): string =>
  labels
    .map((label) => token(label.name))
    .filter(isPhaseLabel)
    .join(", ") || "none";

interface ReopenedPlan {
  readonly id: string;
  readonly number: number;
  readonly owner: string;
  readonly closeEvent: PlanIssue["closeEvent"];
}

const postReopenComment = Effect.fn("plan.postReopenComment")(function* (
  reopened: ReopenedPlan,
  expectedPhase: string,
  comment: string,
  command: string,
) {
  yield* addComment(reopened.id, comment).pipe(
    Effect.catch((error) =>
      readSnapshot(reopened.number, { comments: true }).pipe(
        Effect.flatMap(({ issue: now }) => {
          const since = Date.parse(reopened.closeEvent?.createdAt ?? "");
          const landed = trustedComments(now).some(
            (entry) =>
              entry.body === comment &&
              Number.isFinite(since) &&
              Date.parse(entry.createdAt) > since,
          );
          if (landed) return Effect.void;
          return refuse(
            `plan #${reopened.number} ${isClosed(now) ? "closed again after the reopen" : "is open again"}, but its reopen comment did not post (${error.message}); ${reopenRecovery(now, reopened.owner, expectedPhase, command, comment)}`,
          );
        }),
      ),
    ),
  );
});

interface SettleOptions {
  readonly observed: PlanRead;
  readonly observedQualifyingPullRequest?: PullRequestNode;
  readonly read: () => Effect.Effect<WritablePlanRead, PlanFailure, PlanServices>;
  readonly command: string;
  readonly stillReopenable: (
    plan: PlanRead,
  ) => Effect.Effect<ClosureVerification, PlanFailure, PlanServices>;
  readonly comment: string;
}

const settleAndReopen = Effect.fn("plan.settleAndReopen")(function* ({
  observed,
  observedQualifyingPullRequest,
  read,
  command,
  stillReopenable,
  comment,
}: SettleOptions) {
  yield* (yield* PlanWaits).sleep(REOPEN_SETTLE_MS);
  const current = yield* read();
  const verification = yield* stillReopenable(current);
  const sameQualifying =
    observedQualifyingPullRequest === undefined && verification.matched
      ? verification.qualifyingPullRequest === undefined
      : observedQualifyingPullRequest !== undefined &&
        verification.matched &&
        verification.qualifyingPullRequest !== undefined &&
        sameQualifyingPullRequest(
          observedQualifyingPullRequest,
          verification.qualifyingPullRequest,
        );
  const sameClose =
    verification.matched &&
    sameQualifying &&
    sameCloseEvent(current.issue.closeEvent, observed.issue.closeEvent);
  if (isClosed(current.issue) && (current.status !== "finished" || !sameClose))
    return yield* refuse(
      `plan #${current.issue.number} changed during the settle wait; run ${command} again`,
    );
  if (!isClosed(current.issue)) return current;
  yield* writeReopen(
    current,
    comment,
    command,
    verification.matched ? verification.qualifyingPullRequest : undefined,
  );
  return undefined;
});

export const reopenPlan = Effect.fn("plan.reopen")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const pr = (yield* attempt(() => parseOptions(flags, PR_FLAGS))).values.get("--pr");
  if (!value || !pr) return yield* refuse("reopen requires an issue and --pr");
  const number = yield* attempt(() => parseIssueNumber(value));
  const prNumber = yield* attempt(() => parseIssueNumber(pr, "pull request"));
  const pullRequest = yield* readPullRequest(prNumber, number, {
    checkIssueBody: (body) =>
      contractVersion(body) === 5
        ? refuse(
            `plan #${number} uses child plans; a partial pull request is not allowed (open a child plan with new --parent ${number})`,
          )
        : Effect.void,
  });
  if (!pullRequest.merged)
    return yield* refuse(`pull request #${pullRequest.number} is not merged`);
  if (!pullRequest.closesPlan) {
    yield* printLine(
      `pull request #${pullRequest.number} does not close plan #${number}; nothing to reopen`,
    );
    return undefined;
  }

  const read = () =>
    readWritablePlan(String(number), { closure: "associations", labelLookup: true });
  const readObserved = () =>
    Effect.gen(function* () {
      const plan = yield* read();
      const closure = yield* closedByPullRequest(plan.issue, pullRequest);
      return { plan, closure };
    });
  const { plan: observed, closure: observedClosure } = yield* waitForClose(
    yield* readObserved(),
    ({ closure }) => closure.matched,
    readObserved,
  );
  if (!observedClosure.matched) {
    if (isClosed(observed.issue))
      return yield* refuse(
        `plan #${number} was closed by ${describeCloser(observed.issue.closeEvent?.closer)} before pull request #${pullRequest.number} merged; reopen it by hand only if that close was a mistake`,
      );
    return yield* refuse(
      `GitHub has not closed plan #${number} for pull request #${pullRequest.number} yet; run reopen again once it has`,
    );
  }

  if (!isClosed(observed.issue)) {
    yield* printLine(`plan #${number} is open: ${observed.status}`);
    return undefined;
  }
  const { nameWithOwner } = yield* currentRepository();
  const expectedPullRequest: PullRequestNode = {
    number: pullRequest.number,
    url: pullRequest.url,
    state: "MERGED",
    mergedAt: pullRequest.mergedAt,
    baseRefName: pullRequest.baseRefName,
    repository: { nameWithOwner },
  };
  if (
    observedClosure.qualifyingPullRequest === undefined ||
    !sameQualifyingPullRequest(observedClosure.qualifyingPullRequest, expectedPullRequest)
  )
    return yield* refuse(
      `plan #${number} changed while verifying pull request #${pullRequest.number}; run reopen again`,
    );
  const current = yield* settleAndReopen({
    observed,
    observedQualifyingPullRequest: observedClosure.qualifyingPullRequest,
    read,
    command: "reopen",
    stillReopenable: (plan) => closedByPullRequest(plan.issue, pullRequest),
    comment: `Reopened: partial pull request #${pullRequest.number} closed this plan through its linked branch. Work continues.`,
  });
  if (current) yield* printLine(`plan #${number} is open: ${current.status}`);
  return undefined;
});
