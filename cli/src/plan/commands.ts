import path from "node:path";

import { Effect, type FileSystem } from "effect";

import {
  isFlagProblem,
  parseIssueNumber,
  parseOptions,
  parseRepoTarget,
  readFlags,
  ROUND_NUMBER,
  valuesAt,
  type FlagRules,
} from "./args";
import { baseBlob, checkoutState } from "./checkout";
import { PLAN_COMMAND_CHOICES, PLAN_COMMAND_NAMES } from "./commandNames";
import { gateReason, isCalendarTime, isPhaseLabel, PLAN_STATUSES, stepId, token } from "./core";
import { GH_MISSING, ghOutput, ghResult, graphqlData, runGh } from "./ghClient";
import { gitCommand } from "./git";
import { githubTime, lockFiling, ownerIssuesSince, unlockFiling } from "./github/filingLock";
import { associatedNodes, issueSummaries, pullRequestNodes } from "./github/pagination";
import { pinRepository, readFollowUpIssue } from "./github/pinnedRead";
import { readPullRequest, type MergedPullRequest } from "./github/pullRequest";
import {
  currentRepository,
  readRepositorySnapshot,
  readSnapshot,
  readWriteSnapshot,
  type SnapshotConnections,
} from "./github/snapshots";
import {
  addComment,
  closeIssue,
  createdLabelId,
  linkSubIssue,
  preWriteIssue,
  refuseChangedIssue,
  sameCloseEvent,
  sameQualifyingPullRequest,
  withBodyFile,
  writeIssueIfUnchanged,
  type QualifyingClosureCheck,
} from "./github/writes";
import { blankFencedRegions, hasClosingKeyword } from "./markdown";
import {
  delegationLinesRemovedOnly,
  findingListChange,
  holdsFindingList,
  plannedWorkChanges,
  postPassAdvice,
  scopeChanged,
  type ReplayReading,
} from "./planChanges";
import {
  ACCEPTANCE_HEADER,
  ACCEPTANCE_SEPARATOR,
  adviceLines,
  bodyDigest,
  budgetAdvice,
  changedLines,
  contractVersion,
  dependencyStep,
  headerStrip,
  labelsToRemove,
  LEGACY_MARKER,
  liveDelegationLines,
  MARKER,
  normalizePlan,
  parentRowChildren,
  parsePlan,
  refuseMalformedSteps,
  refuseStuck,
  render,
  replaceTable,
  RESEARCH_PLACEHOLDER,
  researchFilled,
  STEP_STATUSES,
  stepCells,
  STEPS_HEADER,
  STEPS_SEPARATOR,
  STUCK_ADVICE,
  stuckClosed,
  terminal,
  statusFromIssue as statusFromIssueOf,
  writablePlan,
  type NormalizeOptions,
  type ParsedPlan,
  type Step,
} from "./records";
import { argumentBytes, asBytes } from "./bytes";
import { formatBlocked, splitBlocked } from "./blockedLine";
import { staleDays, staleReport } from "./staleReport";
import { reviewDirectory } from "./repository";
import { OBJECT_ID } from "./objectId";
import {
  archiveKind,
  completionResponse,
  cycleComments,
  decidingRecord,
  decisionLines,
  filingReceipts,
  followUpUrl,
  holdsFilingLock,
  isIssueUrl,
  landingRecord,
  parentRecord,
  pendingResponseMismatch,
  receiptsByPending,
  PLAN_PASS_FIELD,
  recorded,
  reviewVerdicts,
  trustedComments,
  type CommentSource,
} from "./reviews";
import { completesPlanPass, planRoundReceipt } from "./dispositionRecords";
import { dispositions, DISPOSITIONS_FLAGS } from "./dispositions";
import { cellCommand, gatedBodyReason, goalClosures, strictPlan } from "./strictPlan";
import { LAND_CHECK_FLAGS, LAND_CONFIRM_FLAGS, landCheck, landConfirm } from "./landing";
import { boundReceipt } from "./receipts";
import { readTimelineTrust } from "./timelineTrust";
import { checkLandingProof } from "./landingRecord";
import { RECORD_FLAGS, recordComment } from "./recordComment";
import { COMMENT_FLAGS, roundComment } from "./roundComment";
import { planFollowUps } from "./followUps";
import { listedPlans, openPlanPages, PLAN_LIST_LIMIT, type PlanSource } from "./planListing";
import { loopsLine } from "./reviewLoops";
import { planStats, STATS_FLAGS } from "./stats";
import { INPUTS_FLAGS, reviewInputs } from "./roundInputs";
import { authorityLine, formatGrant, inForce, type Authority, type GrantState } from "./grantEvent";
import {
  readGrantState,
  readPlanGrant,
  readShownPlan,
  resolveGrant,
  SHOW_CONNECTIONS,
} from "./grantRead";
import { printErrorLine, printLine, refuse, writeOut } from "./output";
import { readPlanIssue, type PlanRead } from "./planRead";
import {
  PlanFiles,
  PlanProcess,
  PlanServicesLive,
  PlanWaits,
  type PlanRepository,
} from "./services";
import {
  attempt,
  fail,
  field,
  GhError,
  GitError,
  GraphqlError,
  PlanRefusal,
  sameName,
  UnknownCreateError,
  type Closer,
  type IssueSummary,
  type PlanFailure,
  type PlanIssue,
  type PullRequestNode,
  type WritablePlanIssue,
} from "./types";

type PlanServices = PlanProcess | PlanRepository | PlanFiles | PlanWaits | FileSystem.FileSystem;

const NEW_FLAGS: FlagRules = {
  "--title": {},
  "--goal": {},
  "--mode": {},
  "--label": { repeatable: true },
  "--parent": {},
};
const SHOW_FLAGS: FlagRules = { "--body": { takesNoValue: true } };
const EDIT_FLAGS: FlagRules = { "--file": {} };
const REASON_FLAGS: FlagRules = { "--reason": {} };
const PR_FLAGS: FlagRules = { "--pr": {} };
const LIST_FLAGS: FlagRules = { "--status": {}, "--stale": {} };
const FOLLOW_UP_FLAGS: FlagRules = {
  "--repo": {},
  "--pending": {},
  "--phase": {},
  "--round": {},
  "--title": {},
  "--body-file": {},
  "--reviewed-blob": {},
  "--locked": { takesNoValue: true },
  "--reuse-only": { takesNoValue: true },
  "--confirmed-at": {},
};

const CLOSE_WAIT_PAUSES_MS = [250, 500, 1000, 2000];
const CLOSE_WAIT_READS = 34;
const REOPEN_SETTLE_MS = 10_000;

const CHILD_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["finished", "retired", "duplicate"]);

const ORIGIN_SUFFIX = Buffer.from(".origin");

const scrubDashes = (text: string): string =>
  text.replaceAll("\u2014", " - ").replace(/ {2,}/g, " ");

const printAdvice = Effect.fn("plan.printAdvice")(function* (
  text: string,
  status: string,
  extra: ReadonlyArray<string> = [],
  options: NormalizeOptions = {},
) {
  for (const message of yield* attempt(() => adviceLines(text, status, extra, options)))
    yield* printLine(`advice: ${message}`);
});

const isClosed = (issue: Pick<PlanIssue, "state">): boolean =>
  issue.state.toUpperCase() === "CLOSED";

interface WritablePlanRead extends PlanRead {
  readonly issue: WritablePlanIssue;
  readonly labelIds: ReadonlyMap<string, string | null> | undefined;
}

const hasPlanLabel = (issue: Pick<PlanIssue, "labels">): boolean =>
  issue.labels.some((label) => token(label.name) === "plan");

const lacksPlanLabel = (number: number): string =>
  `plan #${number} lacks the plan label; add it with \`gh issue edit ${number} --add-label plan\``;

const readWritablePlan = Effect.fn("plan.readWritablePlan")(function* (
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

function workStarted(issue: PlanIssue, recordStatus: string): boolean {
  if (recordStatus !== "drafting" && recordStatus !== "planned") return true;
  return issue.history.some((label) => token(label.name) === "plan:ongoing");
}

const writeMarker = (issue: PlanIssue, status: string): string =>
  contractVersion(issue.body) === 5 || !workStarted(issue, status) ? MARKER : LEGACY_MARKER;

function openPlanOf(issue: PlanIssue, login: string | undefined): boolean {
  return (
    contractVersion(issue.body) > 0 &&
    issue.state.toUpperCase() === "OPEN" &&
    hasPlanLabel(issue) &&
    PLAN_STATUSES.has(statusFromIssueOf(issue)) &&
    issue.assignees.length === 1 &&
    issue.assignees[0].login === login
  );
}

function describeCloser(closer: Closer | null | undefined): string {
  if (closer?.__typename === "PullRequest") return closer.url;
  if (closer?.__typename === "Commit") return `commit ${closer.oid}`;
  return "an unknown closer";
}

const exportPlan = Effect.fn("plan.export")(function* (args: ReadonlyArray<string>) {
  if (args.length !== 1) return yield* refuse("export requires one issue");
  const { issue } = yield* readPlanIssue(args[0]);

  const directory = yield* reviewDirectory();
  const files = yield* PlanFiles;
  yield* files.ensurePrivateDirectory(Buffer.from(directory, "latin1"));
  const destination = path.join(directory, `plan-${issue.number}.md`);
  const destinationBytes = Buffer.from(destination, "latin1");
  const originBytes = Buffer.from(`${destination}.origin`, "latin1");
  yield* files.writeFile(destinationBytes, issue.body, 0o600);
  yield* files.writeFile(originBytes, `${bodyDigest(issue.body)}\n`, 0o600);
  yield* files.chmod(destinationBytes, 0o600);
  yield* files.chmod(originBytes, 0o600);
  yield* writeOut(Buffer.from(`${destination}\n`, "latin1"));
  return undefined;
});

const readOrigin = Effect.fn("plan.readOrigin")(function* (planFile: string, planBytes: Buffer) {
  const source = `${planFile}.origin`;
  const files = yield* PlanFiles;
  const read = yield* Effect.result(files.readFile(Buffer.concat([planBytes, ORIGIN_SUFFIX])));
  if (read._tag === "Failure") {
    if (read.failure.code === "ENOENT") return undefined;
    return yield* refuse(`unreadable export provenance: ${source}`);
  }
  const digest = read.success.trim();
  if (!/^[0-9a-f]{64}$/.test(digest))
    return yield* refuse(`unreadable export provenance: ${source}`);
  return digest;
});

const createPlan = Effect.fn("plan.new")(function* (args: ReadonlyArray<string>) {
  const options = yield* attempt(() => parseOptions(args, NEW_FLAGS));
  const title = options.values.get("--title");
  const goal = options.values.get("--goal");
  const mode = options.values.get("--mode");
  const parentValue = options.values.get("--parent");
  if (!title?.trim() || goal === undefined || !goal.trim())
    return yield* refuse("new requires --title and --goal");
  const extras = options.lists.get("--label") ?? [];
  for (const label of extras)
    if (/^plan(?::|$)/i.test(label)) return yield* refuse(`reserved label namespace: ${label}`);
  const parent =
    parentValue === undefined
      ? undefined
      : yield* attempt(() => parseIssueNumber(parentValue, "parent issue"));

  const goalLines = goal.split("\n");
  const goalText = blankFencedRegions(goal)
    .split("\n")
    .map((masked, index) => {
      const line = goalLines[index];
      return /^ {0,3}##[ \t]/.test(masked) ? line.replace(/^( {0,3})##/, "$1###") : line;
    })
    .join("\n");
  const source = `## Goal\n${goalText}\n## Research\n${RESEARCH_PLACEHOLDER}\n## Steps\n${STEPS_HEADER}\n${STEPS_SEPARATOR}\n## Acceptance\n${ACCEPTANCE_HEADER}\n${ACCEPTANCE_SEPARATOR}`;
  const { body } = yield* attempt(() => writablePlan(source, { mode }));

  const snapshotOptions = { acting: true, labelLookup: true, namesOnly: true };
  const { missingLabels } =
    parent === undefined
      ? yield* readRepositorySnapshot(snapshotOptions)
      : yield* readSnapshot(parent, snapshotOptions).pipe(
          Effect.filterOrFail(
            (snapshot) => openPlanOf(snapshot.issue, snapshot.login),
            () => refuse(`parent #${parent} is not an open plan`),
          ),
        );
  const { nameWithOwner } = yield* currentRepository();
  for (const label of missingLabels)
    yield* runGh(["label", "create", label, "--repo", nameWithOwner]);
  const { url, pendingParent } = yield* withBodyFile(body, (file) =>
    Effect.gen(function* () {
      const argv = [
        "issue",
        "create",
        "--title",
        scrubDashes(title).trim(),
        "--body-file",
        file,
        "--label",
        "plan",
        "--label",
        "plan:drafting",
        "--assignee",
        "@me",
        ...extras.flatMap((label) => ["--label", label]),
        "--repo",
        nameWithOwner,
      ];
      if (parent === undefined)
        return { url: (yield* runGh(argv)).trim(), pendingParent: undefined };
      const withParent = [...argv, "--parent", String(parent)];
      const result = yield* ghResult(withParent);

      if (result.status !== 0 && /unknown flag: --parent\b/.test(result.stderr))
        return { url: (yield* runGh(argv)).trim(), pendingParent: parent };
      return { url: (yield* ghOutput(withParent, result)).trim(), pendingParent: undefined };
    }),
  );
  const number = /\/issues\/([1-9]\d*)\/?$/.exec(url)?.[1];
  if (!number)
    return yield* new GhError({ message: "gh issue create returned an invalid issue URL" });
  if (pendingParent !== undefined) yield* linkSubIssue(pendingParent, Number(number));
  yield* printLine(`plan created: #${number} ${url}`);
  yield* printAdvice(source, "drafting", [], { mode });
  return undefined;
});

function delegationLinesAdvice(authority: Authority, lines: ReadonlyArray<string>): string {
  if (authority.kind === "parentUnreadable")
    return `the Goal has ${lines.length} live delegation lines, and parent #${authority.parent} cannot be read, so no line was checked against a grant event; run edit again when the parent can be read`;
  if (authority.kind === "event") {
    const kept = lines.find((line) => inForce(formatGrant(authority, [line])));
    if (kept !== undefined)
      return `the Goal has ${lines.length} live delegation lines; keep only the line that matches the grant event comment ${authority.event.id}, "${kept}", and remove the others`;
  }
  return `the Goal has ${lines.length} live delegation lines, and no valid trusted grant event matches one of them; remove them`;
}

const showPlan = Effect.fn("plan.show")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const read = readFlags(flags, SHOW_FLAGS);
  if (!value || isFlagProblem(read))
    return yield* refuse("show requires an issue and optional --body");
  const metadataOf = (
    { issue, status }: PlanRead,
    grant: { readonly state: GrantState },
    authority: string,
  ): string => {
    const reviews = reviewVerdicts(issue);
    return [
      headerStrip(issue, status),
      `reviews: plan=${reviews.plan ?? "none"} code=${reviews.code ?? "none"}`,
      loopsLine(trustedComments(issue)),
      grant.state.line,

      authority,
      ...issue.children.map(
        (child) => `child #${child.number} · ${statusFromIssueOf(child)} · ${child.title}`,
      ),
    ].join("\n");
  };
  if (read.switches.has("--body")) {
    const shown = yield* readShownPlan(value);
    yield* printErrorLine(metadataOf(shown.plan, shown.grant, shown.authority));
    yield* writeOut(shown.plan.issue.body);
    return undefined;
  }
  const { plan, grant } = yield* readPlanGrant(value, SHOW_CONNECTIONS);
  const { issue, parsed, status } = plan;
  yield* printLine(
    metadataOf(plan, grant, authorityLine(grant.latest, grant.authority, grant.state)),
  );
  const unfinished =
    status === "finished" ? parsed.steps.find((step) => !terminal(step.status)) : undefined;
  const extra = unfinished ? [unfinishedStepAdvice(issue, unfinished)] : [];
  if (stuckClosed(issue)) extra.push(STUCK_ADVICE);
  if (status === "finished") extra.push(...closedChildAdvice(issue, parsed));
  extra.push(...budgetAdvice(issue.body, parsed, issue.comments.length), ...grant.state.advice);
  yield* printAdvice(issue.body, status, extra);
  return undefined;
});

function unfinishedStepAdvice(issue: PlanIssue, step: Step): string {
  const closer = issue.closeEvent?.closer;
  const closed = `plan is closed as completed while step ${step.id} is ${step.status}; closed by ${describeCloser(closer)}`;
  const finish = `run step ${issue.number} ${step.id} done if the merged work finished it`;

  const rest =
    contractVersion(issue.body) === 5
      ? "otherwise open a new plan with new for the remaining work"
      : closer?.__typename === "PullRequest"
        ? `otherwise run reopen ${issue.number} --pr ${closer.number}`
        : closer?.__typename === "Commit"
          ? `otherwise run reopen ${issue.number} --pr <pr> when a merged pull request <pr> holds commit ${closer.oid.slice(0, 7)} and closes this plan, or open a new plan with new for the remaining work`
          : "otherwise reopen the plan by hand only if that close was a mistake";
  return `${closed}; ${finish}; ${rest}`;
}

const childStatuses = (children: ReadonlyArray<IssueSummary>): Map<number, string> =>
  new Map(children.map((child) => [child.number, statusFromIssueOf(child)]));

const parentRecoveryChildren = (issue: PlanIssue, parsed: ParsedPlan): Array<number> | undefined =>
  archiveKind(issue) === "parent" ? parentRowChildren(parsed) : undefined;

const noNamedChildFinished = (
  named: ReadonlyArray<number>,
  statuses: ReadonlyMap<number, string>,
): boolean => !named.some((child) => statuses.get(child) === "finished");

function closedChildAdvice(issue: PlanIssue, parsed: ParsedPlan): Array<string> {
  const recovery = `run archive ${issue.number} again to reopen it safely`;
  const statuses = childStatuses(issue.children);
  const named = parentRecoveryChildren(issue, parsed);
  const advice: Array<string> = [];
  for (const [child, status] of statuses)
    if (!CHILD_TERMINAL_STATUSES.has(status))
      advice.push(`plan is closed as completed while child #${child} is ${status}; ${recovery}`);
  if (!named) return advice;
  for (const child of named)
    if (!statuses.has(child))
      advice.push(
        `plan names child #${child}, which is not linked; relink it or edit the row; ${recovery}`,
      );
  if (noNamedChildFinished(named, statuses))
    advice.push(`plan is closed as completed but no child finished; ${recovery}`);
  return advice;
}

function refuseFrozenChanges(
  issue: PlanIssue,
  parsed: ParsedPlan,
  incoming: ReadonlyArray<Step>,
): void {
  refuseMalformedSteps(parsed);
  const frozen = (detail: string): never =>
    fail(`step state is frozen once work starts: ${detail}`);
  const ids = new Set(parsed.steps.map((row) => row.id));
  const last = incoming.reduce((position, row, index) => (ids.has(row.id) ? index : position), -1);
  const frozenKeys = ["id", "display", "depends", "effect", "status"] as const;
  for (const row of parsed.steps) {
    const matches = incoming.filter((next) => next.id === row.id);
    if (matches.length !== 1) frozen(`step ${row.id} removed or duplicated`);
    for (const key of frozenKeys)
      if (matches[0][key] !== row[key]) frozen(`step ${row.id} ${key} changed`);
  }
  incoming.forEach((row, index) => {
    if (!ids.has(row.id) && (isClosed(issue) || row.status !== "planned" || index < last))
      frozen(`new step ${row.id} must append as planned on an open plan`);
  });
}

const editPlan = Effect.fn("plan.edit")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const options = yield* attempt(() => parseOptions(flags, EDIT_FLAGS));
  const file = options.values.get("--file");
  if (!file) return yield* refuse("edit requires an issue and --file");

  const flagBytes = yield* argumentBytes(flags);
  if (!flagBytes.ok) return yield* refuse(flagBytes.cause);
  const fileBytes = Buffer.from(
    valuesAt(options, flagBytes.value).values.get("--file") ?? asBytes(file),
    "latin1",
  );
  const originBytes = Buffer.concat([fileBytes, ORIGIN_SUFFIX]);
  const { issue, parsed, status } = yield* readWritablePlan(value, {
    history: true,
    comments: true,
    parent: true,

    children: true,
  });
  const origin = yield* readOrigin(file, fileBytes);
  if (!origin)
    return yield* refuse(
      `missing export provenance: ${file}.origin does not exist; run \`docks-kit plan export ${issue.number}\` and re-apply the edit`,
    );
  if (origin !== bodyDigest(issue.body))
    return yield* refuse(
      `stale export: ${file} was exported from a superseded body; run \`docks-kit plan export ${issue.number}\` and re-apply the edit`,
    );
  const files = yield* PlanFiles;
  const started = workStarted(issue, status);
  const source = yield* files.readFile(fileBytes);
  const { body } = yield* attempt(() =>
    writablePlan(source, { marker: writeMarker(issue, status) }),
  );
  const incomingPlan = yield* attempt(() => parsePlan(body));
  const incoming = incomingPlan.steps;
  yield* attempt(() => refuseMalformedSteps(incomingPlan));
  const seenIds = new Set<string>();
  for (const row of incoming) {
    if (seenIds.has(row.id))
      return yield* refuse(`duplicate step id after normalization: ${row.id}`);
    seenIds.add(row.id);
  }
  if (started) yield* attempt(() => refuseFrozenChanges(issue, parsed, incoming));

  const label = `plan #${issue.number}`;
  const { nameWithOwner } = yield* currentRepository();
  const gated = yield* gatedBodyReason(body, label, issue.number, nameWithOwner);
  if (gated !== undefined) return yield* refuse(gated);
  const strictBefore = yield* Effect.result(attempt(() => strictPlan(issue.body, label)));
  const strictAfter = yield* Effect.result(attempt(() => strictPlan(body, label)));
  const reading: ReplayReading =
    strictAfter._tag === "Failure"
      ? { kind: "publishedRefused", before: parsed, after: incomingPlan }
      : strictBefore._tag === "Failure"
        ? { kind: "preEditRefused" }
        : { kind: "read", before: strictBefore.success, after: strictAfter.success };
  const lists = findingListChange(reading);
  yield* files.writeFile(fileBytes, body);
  const owners = yield* writeIssueIfUnchanged(issue, { body });

  const owned: PlanIssue = {
    ...issue,
    assignees:
      owners?.length === 1 && owners[0] === issue.viewer.id ? [{ login: issue.viewer.login }] : [],
  };

  yield* files.writeFile(originBytes, `${bodyDigest(body)}\n`, 0o600);
  yield* files.chmod(originBytes, 0o600);
  const changes = changedLines(issue.body, body);
  yield* printLine(headerStrip(issue, status));
  yield* printLine(`changed: ${changes.length} line(s)`);
  for (const line of changes) yield* printLine(line);
  const passed = reviewVerdicts(issue).plan === "pass";
  let changedWork = passed ? plannedWorkChanges(parsed, incomingPlan) : [];

  if (changedWork.includes("Goal") && delegationLinesRemovedOnly(parsed, incomingPlan)) {
    const grant = yield* readGrantState(owned, parsed.sections.get("Goal") ?? "");
    if (grant.line.startsWith("grant: ended by parent "))
      changedWork = changedWork.filter((name) => name !== "Goal");
  }

  const plans = [parsed, incomingPlan];
  const closes = yield* Effect.result(
    attempt(() =>
      plans.some(
        (plan) =>
          goalClosures(plan.sections.get("Goal") ?? "", label, issue.number, nameWithOwner).length >
          0,
      ),
    ),
  );
  const extra: Array<string> = passed
    ? [
        ...postPassAdvice(changedWork, parsed, incomingPlan, {
          parent: isParentPlan({ issue, parsed: incomingPlan }),
          narrow:
            !planPassRecorded(issue) ||
            plans.some(holdsFindingList) ||
            closes._tag === "Failure" ||
            closes.success,
          lists,
        }),
      ]
    : [];

  const delegationLines = liveDelegationLines(incomingPlan.sections.get("Goal") ?? "");
  if (delegationLines.length > 1) {
    extra.push(delegationLinesAdvice(yield* resolveGrant(owned, nameWithOwner), delegationLines));
  }
  if (started && contractVersion(issue.body) === 5 && scopeChanged(parsed, incomingPlan))
    extra.push(
      `check for new scope; move new work into a child plan (new --parent ${issue.number})`,
    );
  const [archiveRow, ...otherRows] = incomingPlan.acceptance;
  const command = cellCommand(archiveRow?.[1] ?? "") ?? archiveRow?.[1];
  const archiveRowHolds =
    archiveRow !== undefined &&
    otherRows.length === 0 &&
    (command === `docks-kit plan archive ${issue.number}` ||
      command === `./docks-kit plan archive ${issue.number}`) &&
    new RegExp(String.raw`\bplan #${issue.number} finished\b`).test(archiveRow[2] ?? "");
  if (isParentPlan({ issue, parsed: incomingPlan }) && !archiveRowHolds)
    extra.push(
      `a parent's Acceptance holds one row: \`docks-kit plan archive ${issue.number}\` prints \`plan #${issue.number} finished\``,
    );
  extra.push(...budgetAdvice(body, incomingPlan, issue.comments.length));
  yield* printAdvice(source, status, extra);
  return undefined;
});

const setPlanStatus = Effect.fn("plan.status")(function* (args: ReadonlyArray<string>) {
  const [value, raw, ...flags] = args;
  const target = token(raw ?? "");
  const reason = (yield* attempt(() => parseOptions(flags, REASON_FLAGS))).values.get("--reason");
  if (!PLAN_STATUSES.has(target)) return yield* refuse(`unknown plan status: ${target}`);
  if (target === "blocked" && (!reason?.trim() || /[\r\n]/.test(reason)))
    return yield* refuse("blocked status requires --reason as single-line text");
  const { issue, parsed, status, labelIds } = yield* readWritablePlan(value, {
    history: true,
    labelLookup: true,
  });
  if (isClosed(issue))
    return yield* refuse(`plan #${issue.number} is closed; status applies to open plans`);
  if (workStarted(issue, status) && !["ongoing", "blocked"].includes(target))
    return yield* refuse(`illegal plan status transition: ${status} -> ${target}`);
  if (["planned", "ongoing"].includes(target) && !researchFilled(parsed))
    return yield* refuse(`status ${target} requires a filled Research section`);
  const { rest } = splitBlocked(parsed.sections.get("Open questions") ?? "");
  parsed.sections.set(
    "Open questions",
    formatBlocked(rest, target === "blocked" ? reason : undefined),
  );
  const source = render(parsed.sections);
  const { body } = yield* attempt(() =>
    writablePlan(source, { marker: writeMarker(issue, status) }),
  );
  yield* writeIssueIfUnchanged(issue, {
    body,
    add: `plan:${target}`,
    remove: labelsToRemove(issue.labels, target),
    ...(labelIds === undefined ? {} : { labelIds }),
  });
  yield* printLine(`plan #${issue.number} status: ${status} -> ${target}`);
  yield* printAdvice(issue.body, target);
  return undefined;
});

const setStepStatus = Effect.fn("plan.step")(function* (args: ReadonlyArray<string>) {
  if (args.length !== 3) return yield* refuse("step requires an issue, step id, and status");
  const [value, id, raw] = args;
  const target = token(raw);
  const { issue, parsed, status } = yield* readWritablePlan(value);
  if (!STEP_STATUSES.has(target)) return yield* refuse(`unknown step status: ${target}`);
  if (status !== "ongoing" && status !== "finished")
    return yield* refuse(`plan status is ${status}; expected ongoing`);
  yield* attempt(() => refuseMalformedSteps(parsed));
  const row = parsed.steps.find((step) => step.id === stepId(id));
  if (!row) return yield* refuse(`unknown step id: ${id}`);
  const current = row.status;
  if (status === "finished" && !terminal(target))
    return yield* refuse(
      contractVersion(issue.body) === 5
        ? `plan #${issue.number} is finished; open a new plan with new for the work of step ${row.id}`
        : `plan #${issue.number} is finished; reopen it before moving step ${row.id} to ${target}`,
    );
  if (terminal(current) && current !== target)
    return yield* refuse(`illegal step status transition: ${current} -> ${target}`);
  const advice = (yield* attempt(() => normalizePlan(issue.body))).advice.filter((message) =>
    message.startsWith("Mode defaulted"),
  );
  const unfinished = row.depends
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "-" && !terminal(dependencyStep(parsed.steps, part)?.status));
  if (["in-flight", "done"].includes(target) && unfinished.length)
    advice.push(`step ${row.id} has unfinished dependency ${unfinished.join(", ")}`);
  row.status = target;
  replaceTable(
    parsed.sections,
    "Steps",
    STEPS_HEADER,
    STEPS_SEPARATOR,
    parsed.steps.map(stepCells),
  );
  const source = render(parsed.sections);
  const { body } = yield* attempt(() =>
    writablePlan(source, { marker: writeMarker(issue, status) }),
  );
  yield* writeIssueIfUnchanged(issue, { body });
  yield* printLine(`plan #${issue.number} step ${row.id}: ${current} -> ${target}`);
  yield* printAdvice(source, status, advice);
  return undefined;
});

const listPlans = Effect.fn("plan.list")(function* (args: ReadonlyArray<string>) {
  const { values } = yield* attempt(() => parseOptions(args, LIST_FLAGS));
  const selected = values.get("--status");
  const staleValue = values.get("--stale");
  const stale = staleValue === undefined ? undefined : yield* attempt(() => staleDays(staleValue));
  let listed: number;
  if (stale === undefined) {
    const { plans } = yield* listedPlans(PLAN_LIST_LIMIT);
    yield* printPlanList(plans, selected);
    listed = plans.length;
  } else {
    const { repository, nodes } = yield* openPlanPages;
    const issues = yield* issueSummaries(nodes, "plan issues");
    yield* staleReport(repository, nodes, issues, stale, selected);
    listed = issues.length;
  }
  if (listed >= PLAN_LIST_LIMIT)
    yield* printLine(`advice: list stopped at ${PLAN_LIST_LIMIT} plans; more plans may exist`);
});

const printPlanList = Effect.fn("plan.printPlanList")(function* (
  plans: ReadonlyArray<PlanSource>,
  selected: string | undefined,
) {
  const isOpen = (plan: PlanSource): boolean => plan.state.toUpperCase() !== "CLOSED";
  const ordered = [...plans].sort(
    (a, b) => Number(isOpen(b)) - Number(isOpen(a)) || a.number - b.number,
  );
  for (const plan of ordered) {
    const status =
      isOpen(plan) && !contractVersion(plan.body) ? "unreadable" : statusFromIssueOf(plan);
    if (!selected || status === token(selected))
      yield* printLine(`${status}\t#${plan.number}\t${plan.title}`);
  }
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

function planPassRecorded(issue: CommentSource): boolean {
  const deciding = decidingRecord(issue, "plan");
  if (deciding?.verdict !== "pass" || deciding.round === undefined) return false;
  const record = typeof deciding.record === "string" ? undefined : deciding.record.comment;
  const response = completionResponse(deciding, record, deciding.round);
  if (typeof response === "string") return false;
  const decisions = decisionLines(response.body);
  const pass = decisions.length === 1 ? PLAN_PASS_FIELD.exec(decisions[0]) : null;
  return (
    pass !== null &&
    Number(pass[2]) === deciding.round &&
    completesPlanPass(pass[1], deciding.round)
  );
}

function isParentPlan({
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

const archivePlan = Effect.fn("plan.archive")(function* (args: ReadonlyArray<string>) {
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

  const waits = yield* PlanWaits;
  for (let reads = 1; !isClosed(observed.issue) && reads < CLOSE_WAIT_READS; reads += 1) {
    yield* waits.sleep(CLOSE_WAIT_PAUSES_MS[Math.min(reads, CLOSE_WAIT_PAUSES_MS.length) - 1]);
    observed = yield* read();
  }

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

const retirePlan = Effect.fn("plan.retire")(function* (args: ReadonlyArray<string>) {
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

const bodyBlobId = Effect.fn("plan.bodyBlobId")(function* (body: string) {
  const result = yield* gitCommand(
    ["--no-replace-objects", "hash-object", "--no-filters", "--stdin"],
    "hash-object",
    { input: body },
  );
  const oid = result.stdout.trim();
  if (!OBJECT_ID.test(oid))
    return yield* new GitError({ message: "git hash-object printed no blob ID" });
  return oid;
});

const createFollowUp = Effect.fn("plan.createFollowUp")(function* (
  argv: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  body: string,
) {
  const unknown = (detail: string) =>
    new UnknownCreateError({
      message: `gh issue create ${detail}: the create result is unknown; run this follow-up once more with --reuse-only: it only reuses an issue that holds the marker`,
    });
  const processes = yield* PlanProcess;
  const result = yield* processes
    .run("gh", argv, { env, input: body })
    .pipe(Effect.mapError((error) => unknown(`failed: ${error.message}`)));
  if (result.error?.code === "ENOENT") return yield* new GhError({ message: GH_MISSING });
  if (result.error) return yield* unknown(`failed: ${result.error.message}`);
  if (result.status !== 0)
    return yield* unknown(`failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  const url = result.stdout.trim();
  if (!isIssueUrl(url)) return yield* unknown("printed no issue URL");
  return url;
});

const FILING_WINDOW_MS = 10 * 60 * 1000;

const secondsIso = (time: number): string => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");

const fileFollowUp = Effect.fn("plan.follow-up")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const number = yield* attempt(() => parseIssueNumber(value));
  const parsed = yield* attempt(() => parseOptions(flags, FOLLOW_UP_FLAGS));
  const options = parsed.values;
  const repo = options.get("--repo");
  const pending = options.get("--pending");
  const phase = options.get("--phase");
  const roundValue = options.get("--round");
  const title = options.get("--title");
  const bodyFile = options.get("--body-file");
  const reviewedBlob = options.get("--reviewed-blob");
  const confirmedAt = options.get("--confirmed-at");
  const reuseOnly = parsed.switches.has("--reuse-only") || confirmedAt !== undefined;
  if (
    !repo ||
    !pending ||
    !phase ||
    roundValue === undefined ||
    !title?.trim() ||
    !bodyFile ||
    reviewedBlob === undefined ||
    !parsed.switches.has("--locked")
  )
    return yield* refuse(
      "follow-up requires --repo, --pending, --phase, --round, --title, --body-file, --reviewed-blob, and --locked",
    );
  if (confirmedAt !== undefined && confirmedAt !== "now" && !isCalendarTime(confirmedAt))
    return yield* refuse(
      `invalid --confirmed-at: ${confirmedAt} (use now or a time such as 2026-12-16T12:00:00Z)`,
    );
  const target = yield* attempt(() => parseRepoTarget(repo));
  if (!/^[1-9]\d*$/.test(pending)) return yield* refuse(`invalid --pending: ${pending}`);
  if (phase !== "plan" && phase !== "code")
    return yield* refuse(`invalid --phase: ${phase} (use plan or code)`);
  if (!ROUND_NUMBER.test(roundValue)) return yield* refuse(`invalid --round: ${roundValue}`);

  if (phase === "plan" && Number(roundValue) < 3)
    return yield* refuse(`invalid --round: ${roundValue} (a plan filing pass is round 3 or later)`);
  const round = roundValue;
  if (phase === "plan" && !OBJECT_ID.test(reviewedBlob))
    return yield* refuse(`--phase plan requires --reviewed-blob <oid>, not ${reviewedBlob}`);
  if (phase === "code" && reviewedBlob !== "-")
    return yield* refuse(`--phase code requires --reviewed-blob -, not ${reviewedBlob}`);
  const noIssueCreated = <A, E, R>(
    effect: Effect.Effect<A, E | PlanRefusal, R>,
  ): Effect.Effect<A, E | PlanRefusal, R> =>
    Effect.mapError(effect, (error) =>
      error instanceof PlanRefusal ? refuse(`${error.message}; no issue created`) : error,
    );
  const pinned = yield* pinRepository(target, (reason) => refuse(`${reason}; no issue created`));
  const read = yield* noIssueCreated(readFollowUpIssue(pinned, number, pending));
  if (!contractVersion(read.body)) return yield* refuse(`unreadable plan contract: #${number}`);
  const { login, actors, actorCount, comment } = read;
  if (actorCount !== 1 || actors.length !== 1 || actors[0] !== login)
    return yield* refuse(
      `plan #${number} is not owned by ${login} alone (assigned: ${actors.join(", ") || "none"}; count ${actorCount}); no issue created`,
    );
  const author = comment.author?.login;
  if (author !== login)
    return yield* refuse(
      `comment ${pending} is by ${author ?? "a deleted account"}, not ${login}; no issue created`,
    );
  if (comment.lastEditedAt !== null)
    return yield* refuse(`comment ${pending} was edited; no issue created`);
  const mismatch = pendingResponseMismatch(comment.body, phase, round);
  if (mismatch?.kind === "header")
    return yield* refuse(
      `comment ${pending} does not start with the pending header of ${phase} round ${round} (line ${mismatch.line}); no issue created`,
    );
  if (mismatch?.kind === "extra")
    return yield* refuse(
      `comment ${pending} holds another pass or pending line (line ${mismatch.line}); no issue created`,
    );
  const asFilingRefusal = <A>(thunk: () => A) =>
    attempt(thunk).pipe(
      Effect.mapError((error) => refuse(`${gateReason(error.message)}; no issue created`)),
    );
  const trust = yield* readTimelineTrust(pinned, number, "the filing read", {
    env: pinned.env,
    strict: true,
  });
  if (trust.kind === "untrusted") return yield* refuse(`${trust.message}; no issue created`);
  const deciding = decidingRecord(
    { assignees: [{ login: trust.owner }], comments: trust.trusted },
    phase,
  );
  if (deciding === undefined)
    return yield* refuse(`plan #${number} has no ${phase} review; no issue created`);
  if (deciding.round !== Number(round))
    return yield* refuse(
      `the latest ${phase} review is round ${deciding.round ?? "unknown"}, not round ${round}; no issue created`,
    );
  if (deciding.verdict !== "pass")
    return yield* refuse(
      `the ${phase} review of round ${round} reads ${deciding.verdict}, not pass; no issue created`,
    );
  const response = deciding.window.find((entry) => entry.fullDatabaseId === pending);
  if (response === undefined)
    return yield* refuse(
      `comment ${pending} does not follow the ${phase} review of round ${round}; no issue created`,
    );
  const locked = holdsFilingLock(comment.body);
  if (phase === "plan")
    yield* asFilingRefusal(() =>
      planRoundReceipt(deciding.review.body, Number(round), reviewedBlob),
    );
  const windowReceipts = filingReceipts(deciding, response, undefined);
  const laterReceipts = receiptsByPending(trust.trusted)(pending).filter(
    (later) =>
      !windowReceipts.some(
        (candidate) => candidate.comment.fullDatabaseId === later.comment.fullDatabaseId,
      ),
  );
  const receipt = yield* asFilingRefusal(() =>
    boundReceipt([...windowReceipts, ...laterReceipts], pending),
  );
  if (receipt !== undefined)
    return yield* printLine(
      `resolved: ${followUpUrl(receipt.lines[0]) ?? ""} by receipt ${receipt.comment.fullDatabaseId}`,
    );

  const marker = `Pending response: ${trust.url}#issuecomment-${pending}`;
  const issuesUrl = trust.url.slice(0, trust.url.lastIndexOf("/") + 1);
  const filingTitle = `Follow-up review findings (#${number}, ${phase} pass round ${round})`;
  const pendingAt = Date.parse(response.createdAt);
  const since = response.createdAt;
  const listedSince = secondsIso(pendingAt - 1000);
  const matching = Effect.fn("plan.follow-up.matching")(function* (
    release: Effect.Effect<string | undefined, never, PlanProcess>,
  ) {
    const issues = yield* noIssueCreated(ownerIssuesSince(pinned, login, listedSince)).pipe(
      Effect.catch((error) =>
        Effect.flatMap(release, (kept) =>
          Effect.fail(kept === undefined ? error : refuse(`${kept}; ${error.message}`)),
        ),
      ),
    );
    const found = issues.filter(
      (issue) =>
        issue.createdAt >= Math.floor(pendingAt / 1000) * 1000 &&
        (issue.body.split(/\r?\n/).some((line) => sameName(line, marker)) ||
          (!locked && issue.title === filingTitle)),
    );
    if (found.length > 1)
      return yield* refuse(
        `issues ${found.map((issue) => `#${issue.number}`).join(", ")} that ${login} created since ${since} match comment ${pending}; no issue created`,
      );
    const [match] = found;
    if (match === undefined) return undefined;
    const canonical = `${issuesUrl}${match.number}`;
    if (!isIssueUrl(match.url) || !sameName(match.url, canonical))
      return yield* refuse(
        `issue #${match.number} matches comment ${pending}, but GitHub lists it as ${match.url}, not ${canonical}; no issue created`,
      );
    return match;
  });

  const body = locked ? yield* (yield* PlanFiles).readFile(bodyFile) : "";
  const current =
    phase === "plan" && locked && !reuseOnly ? yield* bodyBlobId(read.body) : reviewedBlob;
  const lock = locked ? yield* noIssueCreated(lockFiling(pinned, pending, login)) : undefined;
  const creating = lock?.acquiredNow === true && !reuseOnly ? lock : undefined;
  const found = yield* matching(
    creating === undefined ? Effect.undefined : unlockFiling(pinned, pending, creating),
  );
  if (found !== undefined) return yield* printLine(`reused: ${found.url}`);
  if (creating !== undefined) {
    if (current !== reviewedBlob) {
      const kept = yield* unlockFiling(pinned, pending, creating);
      return yield* refuse(
        `plan #${number} body is blob ${current}, not the reviewed export ${reviewedBlob}${kept === undefined ? "" : `; ${kept}`}; no issue created`,
      );
    }
    const content = `${body}${body.endsWith("\n") ? "" : "\n"}\n${marker}\n`;
    const argv = ["issue", "create", "--title", title, "--body-file", "-", "--repo", repo];
    return yield* printLine(yield* createFollowUp(argv, pinned.env, content));
  }

  if (confirmedAt === undefined)
    return yield* refuse(
      `comment ${pending}: no issue that ${login} created since ${since} holds its marker; ask the user to confirm that the earlier session stopped and that no other session works on the plan, then run follow-up with --confirmed-at now; no issue created`,
    );
  const attemptAt = lock?.createdAt ?? pendingAt;
  const now = yield* noIssueCreated(githubTime(pinned));
  if (confirmedAt === "now") {
    const confirmed = secondsIso(now);
    return yield* refuse(
      `confirmation time ${confirmed}; run follow-up again with --confirmed-at ${confirmed} after ${secondsIso(Math.max(now, attemptAt) + FILING_WINDOW_MS)}; no issue created`,
    );
  }
  const until = Math.max(Date.parse(confirmedAt), attemptAt) + FILING_WINDOW_MS;
  if (now < until)
    return yield* refuse(
      `comment ${pending}: run follow-up again with --confirmed-at ${confirmedAt} after ${secondsIso(until)}, ${Math.ceil((until - now) / 1000)} s from now; no issue created`,
    );
  const late = yield* matching(Effect.undefined);
  if (late !== undefined) return yield* printLine(`reused: ${late.url}`);
  return yield* refuse(
    `no issue matches comment ${pending} at ${secondsIso(now)}; file the issue by hand as ${login} with the line ${marker} now, then run follow-up again with --reuse-only; no issue created`,
  );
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

const reopenPlan = Effect.fn("plan.reopen")(function* (args: ReadonlyArray<string>) {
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
  const waits = yield* PlanWaits;
  let observed = yield* read();
  let observedClosure = yield* closedByPullRequest(observed.issue, pullRequest);
  for (let reads = 1; !observedClosure.matched; reads += 1) {
    if (reads === CLOSE_WAIT_READS) {
      if (isClosed(observed.issue))
        return yield* refuse(
          `plan #${number} was closed by ${describeCloser(observed.issue.closeEvent?.closer)} before pull request #${pullRequest.number} merged; reopen it by hand only if that close was a mistake`,
        );
      return yield* refuse(
        `GitHub has not closed plan #${number} for pull request #${pullRequest.number} yet; run reopen again once it has`,
      );
    }
    yield* waits.sleep(CLOSE_WAIT_PAUSES_MS[Math.min(reads, CLOSE_WAIT_PAUSES_MS.length) - 1]);
    observed = yield* read();
    observedClosure = yield* closedByPullRequest(observed.issue, pullRequest);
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

type ExitCode = (args: ReadonlyArray<string>) => Effect.Effect<number, never, PlanServices>;

interface PlanCommand {
  readonly flags: FlagRules;
  readonly run: ExitCode;
}

const printFailure = (error: PlanFailure): Effect.Effect<number> =>
  printErrorLine(error.message).pipe(Effect.as(1));

const exitCode =
  (
    run: (args: ReadonlyArray<string>) => Effect.Effect<unknown, PlanFailure, PlanServices>,
  ): ExitCode =>
  (args) =>
    run(args).pipe(
      Effect.as(0),
      Effect.catchTags({
        PlanRefusal: printFailure,
        GhError: printFailure,
        GraphqlError: printFailure,
        GitError: printFailure,
        FileError: printFailure,
        SpawnError: printFailure,
        UnknownCreateError: (error) => printErrorLine(error.message).pipe(Effect.as(3)),
        UnknownPostError: (error) => printErrorLine(error.message).pipe(Effect.as(3)),
      }),
    );

type PlanCommandName = (typeof PLAN_COMMAND_NAMES)[number];

const COMMANDS: Readonly<Record<PlanCommandName, PlanCommand>> = {
  new: { flags: NEW_FLAGS, run: exitCode(createPlan) },
  show: { flags: SHOW_FLAGS, run: exitCode(showPlan) },
  export: { flags: {}, run: exitCode(exportPlan) },
  edit: { flags: EDIT_FLAGS, run: exitCode(editPlan) },
  status: { flags: REASON_FLAGS, run: exitCode(setPlanStatus) },
  step: { flags: {}, run: exitCode(setStepStatus) },
  list: { flags: LIST_FLAGS, run: exitCode(listPlans) },
  stats: { flags: STATS_FLAGS, run: exitCode(planStats) },
  archive: { flags: PR_FLAGS, run: exitCode(archivePlan) },
  retire: { flags: REASON_FLAGS, run: exitCode(retirePlan) },
  reopen: { flags: PR_FLAGS, run: exitCode(reopenPlan) },
  "follow-up": { flags: FOLLOW_UP_FLAGS, run: exitCode(fileFollowUp) },
  "follow-ups": { flags: {}, run: exitCode(planFollowUps) },
  dispositions: { flags: DISPOSITIONS_FLAGS, run: exitCode(dispositions) },
  "land-check": { flags: LAND_CHECK_FLAGS, run: exitCode(landCheck) },
  "land-confirm": { flags: LAND_CONFIRM_FLAGS, run: exitCode(landConfirm) },
  "review-inputs": { flags: INPUTS_FLAGS, run: exitCode(reviewInputs) },
  "round-comment": { flags: COMMENT_FLAGS, run: exitCode(roundComment) },
  record: { flags: RECORD_FLAGS, run: exitCode(recordComment) },
  "base-blob": {
    flags: {},
    run: (args) =>
      baseBlob(args).pipe(
        Effect.catchTag("SpawnError", (error) => printErrorLine(error.message).pipe(Effect.as(2))),
      ),
  },
  "checkout-state": { flags: {}, run: checkoutState },
};

export const PLAN_COMMANDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map(
  PLAN_COMMAND_NAMES.map((name) => [name, Object.keys(COMMANDS[name].flags)]),
);

const USAGE = `usage: docks-kit plan <${PLAN_COMMAND_CHOICES}> ...`;

const isPlanCommand = (name: string | undefined): name is PlanCommandName =>
  name !== undefined && Object.hasOwn(COMMANDS, name);

export const runPlan = Effect.fn("plan.run")(function* (args: ReadonlyArray<string>) {
  const command = args[0];
  if (!isPlanCommand(command)) return yield* printFailure(refuse(USAGE));
  return yield* COMMANDS[command].run(args.slice(1));
}, Effect.provide(PlanServicesLive));
