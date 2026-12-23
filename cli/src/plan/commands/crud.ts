import path from "node:path";

import { Effect } from "effect";

import {
  isFlagProblem,
  parseIssueNumber,
  parseOptions,
  readFlags,
  valuesAt,
  type FlagRules,
} from "../args";
import { formatBlocked, splitBlocked } from "../blockedLine";
import { argumentBytes, asBytes } from "../bytes";
import { PLAN_STATUSES, stepId, token } from "../core";
import { completesPlanPass } from "../dispositionRecords";
import { ghOutput, ghResult, runGh } from "../ghClient";
import { issueSummaries } from "../github/pagination";
import { currentRepository, readRepositorySnapshot, readSnapshot } from "../github/snapshots";
import { linkSubIssue, withBodyFile, writeIssueIfUnchanged } from "../github/writes";
import {
  authorityLine,
  formatGrant,
  inForce,
  type Authority,
  type GrantState,
} from "../grantEvent";
import {
  readGrantState,
  readPlanGrant,
  readShownPlan,
  resolveGrant,
  SHOW_CONNECTIONS,
} from "../grantRead";
import { blankFencedRegions } from "../markdown";
import { printErrorLine, printLine, refuse, writeOut } from "../output";
import {
  delegationLinesRemovedOnly,
  findingListChange,
  holdsFindingList,
  plannedWorkChanges,
  postPassAdvice,
  scopeChanged,
  type ReplayReading,
} from "../planChanges";
import { listedPlans, openPlanPages, PLAN_LIST_LIMIT, type PlanSource } from "../planListing";
import { readPlanIssue, type PlanRead } from "../planRead";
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
  parsePlan,
  refuseMalformedSteps,
  render,
  replaceTable,
  RESEARCH_PLACEHOLDER,
  researchFilled,
  statusFromIssue as statusFromIssueOf,
  STEP_STATUSES,
  stepCells,
  STEPS_HEADER,
  STEPS_SEPARATOR,
  STUCK_ADVICE,
  stuckClosed,
  terminal,
  writablePlan,
  type NormalizeOptions,
  type ParsedPlan,
  type Step,
} from "../records";
import { reviewDirectory } from "../repository";
import { loopsLine } from "../reviewLoops";
import {
  completionResponse,
  decidingRecord,
  decisionLines,
  PLAN_PASS_FIELD,
  reviewVerdicts,
  trustedComments,
  type CommentSource,
} from "../reviews";
import { PlanFiles } from "../services";
import { staleDays, staleReport } from "../staleReport";
import { cellCommand, gatedBodyReason, goalClosures, strictPlan } from "../strictPlan";
import { attempt, fail, GhError, type PlanIssue } from "../types";
import {
  CHILD_TERMINAL_STATUSES,
  childStatuses,
  describeCloser,
  hasPlanLabel,
  isClosed,
  isParentPlan,
  noNamedChildFinished,
  parentRecoveryChildren,
  readWritablePlan,
  REASON_FLAGS,
  scrubDashes,
} from "./shared";

export const NEW_FLAGS: FlagRules = {
  "--title": {},
  "--goal": {},
  "--mode": {},
  "--label": { repeatable: true },
  "--parent": {},
};
export const SHOW_FLAGS: FlagRules = { "--body": { takesNoValue: true } };
export const EDIT_FLAGS: FlagRules = { "--file": {} };
export const LIST_FLAGS: FlagRules = { "--status": {}, "--stale": {} };

const ORIGIN_SUFFIX = Buffer.from(".origin");

const printAdvice = Effect.fn("plan.printAdvice")(function* (
  text: string,
  status: string,
  extra: ReadonlyArray<string> = [],
  options: NormalizeOptions = {},
) {
  for (const message of yield* attempt(() => adviceLines(text, status, extra, options)))
    yield* printLine(`advice: ${message}`);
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

export const exportPlan = Effect.fn("plan.export")(function* (args: ReadonlyArray<string>) {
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

export const createPlan = Effect.fn("plan.new")(function* (args: ReadonlyArray<string>) {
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

export const showPlan = Effect.fn("plan.show")(function* (args: ReadonlyArray<string>) {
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

export const editPlan = Effect.fn("plan.edit")(function* (args: ReadonlyArray<string>) {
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

export const setPlanStatus = Effect.fn("plan.status")(function* (args: ReadonlyArray<string>) {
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

export const setStepStatus = Effect.fn("plan.step")(function* (args: ReadonlyArray<string>) {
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

export const listPlans = Effect.fn("plan.list")(function* (args: ReadonlyArray<string>) {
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
