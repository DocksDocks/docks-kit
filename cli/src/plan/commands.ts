/**
 * The subcommands of `docks-kit plan`, one function each, and the dispatcher. Each port keeps the arguments, the
 * output lines, and the refusals of plan.mjs; a line that named `plan.mjs` names `docks-kit plan`.
 */
import { createHash } from "node:crypto";
import path from "node:path";

import { Effect } from "effect";

import { baseBlob, checkoutState } from "./checkout";
import {
  associatedNodes,
  connectionNodes,
  createdLabelId,
  currentRepository,
  ghOutput,
  ghResult,
  graphql,
  graphqlData,
  ISSUE_SUMMARY_FIELDS,
  issueConnectionSelection,
  issueSummaries,
  linkSubIssue,
  preWriteIssue,
  refuseChangedIssue,
  parseJson,
  pullRequestNodes,
  readPullRequest,
  readRepositorySnapshot,
  readFollowUpIssue,
  readSnapshot,
  readWriteSnapshot,
  runGh,
  withBodyFile,
  writeIssueIfUnchanged,
  type MergedPullRequest,
  type SnapshotConnections,
} from "./github";
import {
  ACCEPTANCE_HEADER,
  ACCEPTANCE_SEPARATOR,
  adviceLines,
  blankFencedRegions,
  bodyDigest,
  budgetAdvice,
  changedLines,
  contractVersion,
  dependencyStep,
  delegationLinesRemovedOnly,
  hasClosingKeyword,
  headerStrip,
  isPhaseLabel,
  labelsToRemove,
  LEGACY_MARKER,
  liveDelegationLines,
  MARKER,
  normalizePlan,
  parentRowChildren,
  parseIssueNumber,
  parseOptions,
  parsePlan,
  PLAN_STATUSES,
  plannedWorkChanges,
  refuseMalformedSteps,
  refuseStuck,
  render,
  replaceTable,
  RESEARCH_PLACEHOLDER,
  researchFilled,
  scopeChanged,
  STEP_STATUSES,
  stepCells,
  stepId,
  STEPS_HEADER,
  STEPS_SEPARATOR,
  STUCK_ADVICE,
  stuckClosed,
  terminal,
  token,
  statusFromIssue as statusFromIssueOf,
  type NormalizeOptions,
  type ParsedPlan,
  type Step,
} from "./records";
import { argumentBytes, asBytes } from "./bytes";
import { reviewDirectory } from "./repository";
import {
  archiveKind,
  authorityEvents,
  cycleComments,
  formatGrant,
  landingRecord,
  parentAuthority,
  parentRecord,
  recorded,
  resolveAuthority,
  reviewVerdicts,
  trustedComments,
  type Authority,
  type AuthorityEvent,
  type GrantState,
} from "./reviews";
import { PlanFiles, PlanProcess, PlanWaits, type PlanRepository } from "./services";
import {
  attempt,
  fail,
  field,
  GhError,
  GitError,
  GraphqlError,
  PlanRefusal,
  UnknownCreateError,
  type Closer,
  type IssueSummary,
  type PlanFailure,
  type PlanIssue,
  type WritablePlanIssue,
} from "./types";

export type PlanServices = PlanProcess | PlanRepository | PlanFiles | PlanWaits;

// `list` reads the newest plans first, as `gh issue list` did, so the 500-plan cap keeps the same plans.
const PLAN_LIST_ARGS =
  ',labels:["plan"],states:[OPEN,CLOSED],orderBy:{field:CREATED_AT,direction:DESC}';
const PLAN_LIST_LIMIT = 500;
// The open plans, in the order of the plan list, for the body classification of `list`.
const OPEN_PLAN_ARGS = ',labels:["plan"],states:[OPEN],orderBy:{field:CREATED_AT,direction:DESC}';
// GitHub closes a plan for a merged pull request a while after the merge. `archive` reads an open plan up to
// CLOSE_WAIT_READS times until it reads closed, and `reopen` until GitHub records the close by that pull request.
// Between reads they pause for the next entry of CLOSE_WAIT_PAUSES_MS, and the last entry repeats: about 60 s in all.
// Once the close shows, `reopen` waits REOPEN_SETTLE_MS before it reads the plan again and writes. A reopen 1 s after
// GitHub closed a plan for a merged pull request raced that close and left the issue stuck closed with reason
// REOPENED (#90).
const CLOSE_WAIT_PAUSES_MS = [250, 500, 1000, 2000];
const CLOSE_WAIT_READS = 34;
const REOPEN_SETTLE_MS = 10_000;
// A child plan that closed as completed, not planned, or duplicate runs no more work.
const CHILD_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["finished", "retired", "duplicate"]);
const USAGE =
  "usage: docks-kit plan <new|show|export|edit|status|step|list|archive|retire|reopen|follow-up> ...";
const FOLLOW_UP_OPTIONS: ReadonlySet<string> = new Set([
  "--repo",
  "--pending",
  "--phase",
  "--round",
  "--title",
  "--body-file",
  "--reviewed-blob",
]);
// The line of a pending response, which `follow-up` requires in the comment that `--pending` names.
const PENDING_LINE = "Follow-up issue: pending";
// An object ID of a SHA-1 or a SHA-256 repository: a blob ID or a commit.
const BLOB_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// The pass line of a pending response that files, by phase: Plan pass item 3 names its round, Code pass item 4 the
// reviewed head of its round.
const FILING_LINE = {
  plan: (round: string) => `Plan pass: item 3, round ${round}`,
  code: () => "Landing: Code pass item 4, reviewed head <sha>",
} as const;
// A pass declaration of a manager response: a `Plan pass:` or a `Landing:` line.
const PASS_DECLARATION = /^(?:Plan pass|Landing):/;
const FILE_OPTION: ReadonlySet<string> = new Set(["--file"]);
// The provenance file of an export is the plan file with this suffix.
const ORIGIN_SUFFIX = Buffer.from(".origin");

/** Write domain output to stdout as is. */
const writeOut = (text: string | Uint8Array): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(text);
  });
const printLine = (line: string): Effect.Effect<void> => writeOut(`${line}\n`);
const printErrorLine = (line: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${line}\n`);
  });

const refuse = (message: string): PlanRefusal => new PlanRefusal({ message });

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
  String(issue.state).toUpperCase() === "CLOSED";

/** A plan issue with its parsed body and its derived status. */
interface PlanRead {
  readonly issue: PlanIssue;
  readonly parsed: ParsedPlan;
  readonly status: string;
}

/** A plan read for a write: the issue prepared for mutation and the plan label ids that the read looked up. */
interface WritablePlanRead extends PlanRead {
  readonly issue: WritablePlanIssue;
  readonly labelIds: ReadonlyMap<string, string | null> | undefined;
}

const hasPlanLabel = (issue: Pick<PlanIssue, "labels">): boolean =>
  issue.labels.some((label) => token(label.name) === "plan");

const lacksPlanLabel = (number: number): string =>
  `plan #${number} lacks the plan label; add it with \`gh issue edit ${number} --add-label plan\``;

const readPlanIssue = Effect.fn("plan.readPlanIssue")(function* (
  value: string | undefined,
  connections: SnapshotConnections = {},
) {
  const number = yield* attempt(() => parseIssueNumber(value));
  const { issue } = yield* readSnapshot(number, connections);
  if (!contractVersion(issue.body))
    return yield* refuse(`unreadable plan contract: #${issue.number}`);
  const read: PlanRead = {
    issue,
    parsed: yield* attempt(() => parsePlan(issue.body)),
    status: statusFromIssueOf(issue),
  };
  return read;
});

// The read of a plan for a write: it refuses a foreign owner and an open plan without the base label, and prepares the
// issue for the acting viewer.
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
  // `list` finds plans by the base label, so a write keeps an open plan findable.
  if (!isClosed(issue) && !hasPlanLabel(issue)) return yield* refuse(lacksPlanLabel(issue.number));
  // The write claims an unassigned plan for the acting viewer.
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

// A started v3 or v4 plan keeps the partial-pull-request flow, so each write keeps it at v4. Every other write
// writes v5 (E2).
const writeMarker = (issue: PlanIssue, status: string): string =>
  contractVersion(issue.body) === 5 || !workStarted(issue, status) ? MARKER : LEGACY_MARKER;

// A child plan needs a parent that the acting login owns alone and that is still open as a plan with its base `plan`
// label, so that `list` finds it (E1).
function openPlanOf(issue: PlanIssue, login: string | undefined): boolean {
  return (
    contractVersion(issue.body) > 0 &&
    String(issue.state).toUpperCase() === "OPEN" &&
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

function sameCloseEvent(left: PlanIssue["closeEvent"], right: PlanIssue["closeEvent"]): boolean {
  return (
    left?.createdAt === right?.createdAt &&
    describeCloser(left?.closer) === describeCloser(right?.closer)
  );
}

const exportPlan = Effect.fn("plan.export")(function* (args: ReadonlyArray<string>) {
  if (args.length !== 1) return yield* refuse("export requires one issue");
  const { issue } = yield* readPlanIssue(args[0]);
  // A byte string, one character per byte, so a folder whose path is not UTF-8 keeps its bytes.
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
});

/**
 * The recorded digest of `<planFile>.origin`, or undefined when the file does not exist. `planFile` is the text of
 * the path for messages, and `planBytes` its bytes.
 */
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
  const options = yield* attempt(() =>
    parseOptions(
      args,
      new Set(["--title", "--goal", "--mode", "--label", "--parent"]),
      new Set(["--label"]),
    ),
  );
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
  // `new` creates the issue with label names and `@me`, so it reads no node ids (#213, R20).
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
  const goalLines = goal.split("\n");
  const goalText = blankFencedRegions(goal)
    .split("\n")
    .map((masked, index) => {
      const line = goalLines[index];
      return /^ {0,3}##[ \t]/.test(masked) ? line.replace(/^( {0,3})##/, "$1###") : line;
    })
    .join("\n");
  const source = `## Goal\n${goalText}\n## Research\n${RESEARCH_PLACEHOLDER}\n## Steps\n${STEPS_HEADER}\n${STEPS_SEPARATOR}\n## Acceptance\n${ACCEPTANCE_HEADER}\n${ACCEPTANCE_SEPARATOR}`;
  const { body } = yield* attempt(() => normalizePlan(source, { mode }));
  const { url, pendingParent } = yield* withBodyFile(body, (file) =>
    Effect.gen(function* () {
      const argv = [
        "issue",
        "create",
        "--title",
        title.replaceAll("\u2014", " - ").replace(/ {2,}/g, " ").trim(),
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
      // gh refuses an unknown flag before it creates anything, so the plain create runs once.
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
});

/** The authority of a plan's `events`, with one read of the parent when the grant rule needs it. */
const resolveGrant = Effect.fn("plan.resolveGrant")(function* (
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

/** The `grant:` state of a plan for the live delegation lines of `goal`. */
const readGrantState = Effect.fn("plan.readGrantState")(function* (issue: PlanIssue, goal: string) {
  return (yield* readGrantDecision(issue, goal)).state;
});

const inForce = (state: GrantState): boolean => state.line.startsWith("grant: in force ");

const bodyHash = (event: AuthorityEvent): string =>
  createHash("sha256").update(event.body, "utf8").digest("hex");

// The `authority:` line of `show`, from one decision: the latest trusted authority event on the plan issue itself,
// with the SHA-256 of its body, and, when that decision puts a linked child grant in force, the parent comment that it
// names and the SHA-256 of that body. The bytes that decide the grant are the bytes that the hashes cover, so a run
// compares them with the bodies it posted. Only the printed bodies are hashed.
function authorityLine(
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

// The advice for a Goal with more than one live delegation line, which `show` reads as no grant: the one line that
// the deciding grant event puts in force alone, or why no line was checked or matched.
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

const showPlan = Effect.fn("plan.show")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  if (!value || flags.length > 1 || flags.some((flag) => flag !== "--body"))
    return yield* refuse("show requires an issue and optional --body");
  const connections = { comments: true, closure: true, children: true, parent: true };
  const { issue, parsed, status } = yield* readPlanIssue(value, connections);
  const reviews = reviewVerdicts(issue);
  const {
    authority,
    events,
    latest,
    state: grant,
  } = yield* readGrantDecision(issue, parsed.sections.get("Goal") ?? "");
  const metadata = [
    headerStrip(issue, status),
    `reviews: plan=${reviews.plan ?? "none"} code=${reviews.code ?? "none"}`,
    grant.line,
    // The latest trusted authority event by the parser of the `grant:` line, so a run names it as its prior event.
    authorityLine(latest, authority, grant),
    ...issue.children.map(
      (child) => `child #${child.number} · ${statusFromIssueOf(child)} · ${child.title}`,
    ),
  ].join("\n");
  if (flags.length) {
    // The grant decision read the parent and the comment pages after the plan issue, so read the plan issue again and
    // print only when its body, owners, parent link, and trusted authority events did not change in between.
    const changes = yield* changesSinceRead(issue, events);
    if (changes.length)
      return yield* refuse(
        `plan #${issue.number} changed while show read it (${changes.join(", ")}); nothing was printed; run show again`,
      );
    yield* printErrorLine(metadata);
    yield* writeOut(issue.body);
    return;
  }
  yield* printLine(metadata);
  const unfinished =
    status === "finished" ? parsed.steps.find((step) => !terminal(step.status)) : undefined;
  const extra = unfinished ? [unfinishedStepAdvice(issue, unfinished)] : [];
  if (stuckClosed(issue)) extra.push(STUCK_ADVICE);
  if (status === "finished") extra.push(...closedChildAdvice(issue, parsed));
  extra.push(...budgetAdvice(issue.body, parsed, issue.comments.length), ...grant.advice);
  yield* printAdvice(issue.body, status, extra);
});

// The repair for a plan closed as completed while a step is open. A plain reopen right after a close can leave the plan
// stuck (#90), so the advice names the helper's own paths: the step, when the merged work finished it; `reopen --pr` for
// a v3 or v4 plan that a pull request closed; a new plan for a v5 plan, because `new --parent` refuses a closed parent.
function unfinishedStepAdvice(issue: PlanIssue, step: Step): string {
  const closer = issue.closeEvent?.closer;
  const closed = `plan is closed as completed while step ${step.id} is ${step.status}; closed by ${describeCloser(closer)}`;
  const finish = `run step ${issue.number} ${step.id} done if the merged work finished it`;
  // `reopen --pr` also accepts a commit of a merged pull request that closes the plan (`closedByPullRequest`); it finds
  // and checks that pull request itself, so the advice names the condition and the way without that pull request.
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

// The children that the rows of a parent name, for the parent recovery rules. They apply only while the latest trusted
// archive record says that the plan was archived as a parent: a plan archived with its landing pull request, or one
// that no archive record names, landed or closed without the child proof, so these rules would misread it.
const parentRecoveryChildren = (issue: PlanIssue, parsed: ParsedPlan): Array<number> | undefined =>
  archiveKind(issue) === "parent" ? parentRowChildren(parsed) : undefined;

// Whether no named child is linked and finished. `statuses` maps each linked child to its status.
const noNamedChildFinished = (
  named: ReadonlyArray<number>,
  statuses: ReadonlyMap<number, string>,
): boolean => !named.some((child) => statuses.get(child) === "finished");

// The open work that `archive` reopens safely on a plan closed as completed (see openWork): a linked child that is not
// terminal and, on a parent that no merged pull request closed, a row that names a child that is not linked or rows
// that name no finished child.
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

// The edit rules once work started: each step keeps its id, display, Depends, Effect, and Status, and a new step
// appends as planned on an open plan.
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
  const file = (yield* attempt(() => parseOptions(flags, FILE_OPTION))).values.get("--file");
  if (!file) return yield* refuse("edit requires an issue and --file");
  // The bytes of the path from the command line; `file` is its text for messages.
  const flagBytes = yield* argumentBytes(flags);
  if (!flagBytes.ok) return yield* refuse(flagBytes.cause);
  const fileBytes = Buffer.from(
    (yield* attempt(() => parseOptions(flagBytes.value, FILE_OPTION))).values.get("--file") ??
      asBytes(file),
    "latin1",
  );
  const originBytes = Buffer.concat([fileBytes, ORIGIN_SUFFIX]);
  const { issue, parsed, status } = yield* readWritablePlan(value, {
    history: true,
    comments: true,
    parent: true,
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
    normalizePlan(source, { marker: writeMarker(issue, status) }),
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
  yield* files.writeFile(fileBytes, body);
  const owners = yield* writeIssueIfUnchanged(issue, { body });
  // The grant reads after the write trust only the owner set that the write stored: the viewer is the sole owner only
  // when that set is exactly the viewer, so the claim of an unassigned plan counts and no other owner does.
  const owned: PlanIssue = {
    ...issue,
    assignees:
      owners?.length === 1 && owners[0] === issue.viewer.id ? [{ login: issue.viewer.login }] : [],
  };
  // Refresh provenance only after the remote write, so a failed write can be retried with the same file (#78).
  yield* files.writeFile(originBytes, `${bodyDigest(body)}\n`, 0o600);
  yield* files.chmod(originBytes, 0o600);
  const changes = changedLines(issue.body, body);
  yield* printLine(headerStrip(issue, status));
  yield* printLine(`changed: ${changes.length} line(s)`);
  for (const line of changes) yield* printLine(line);
  let changedWork =
    reviewVerdicts(issue).plan === "pass" ? plannedWorkChanges(parsed, incomingPlan) : [];
  // The removal of a child's delegation line after a parent event ended its grant only removes authority (contract,
  // Authority events), so it needs no plan-review round. The parent is read only for such an edit.
  if (changedWork.includes("Goal") && delegationLinesRemovedOnly(parsed, incomingPlan)) {
    const grant = yield* readGrantState(owned, parsed.sections.get("Goal") ?? "");
    if (grant.line.startsWith("grant: ended by parent "))
      changedWork = changedWork.filter((name) => name !== "Goal");
  }
  const extra = changedWork.length
    ? [
        `plan review passed before this edit; changed sections: ${changedWork.join(", ")}; review all such edits in one plan-review round before code that depends on them or the next code-review round`,
      ]
    : [];
  // With more than one live delegation line, `show` reads no grant. The advice reads the grant events once.
  const delegationLines = liveDelegationLines(incomingPlan.sections.get("Goal") ?? "");
  if (delegationLines.length > 1) {
    const { nameWithOwner } = yield* currentRepository();
    extra.push(delegationLinesAdvice(yield* resolveGrant(owned, nameWithOwner), delegationLines));
  }
  if (started && contractVersion(issue.body) === 5 && scopeChanged(parsed, incomingPlan))
    extra.push(
      `check for new scope; move new work into a child plan (new --parent ${issue.number})`,
    );
  extra.push(...budgetAdvice(body, incomingPlan, issue.comments.length));
  yield* printAdvice(source, status, extra);
});

const setPlanStatus = Effect.fn("plan.status")(function* (args: ReadonlyArray<string>) {
  const [value, raw, ...flags] = args;
  const target = token(raw ?? "");
  const reason = (yield* attempt(() => parseOptions(flags, new Set(["--reason"])))).values.get(
    "--reason",
  );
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
  const content = (parsed.sections.get("Open questions") ?? "").replace(
    /^Blocked:[^\n]*\n?\s*/i,
    "",
  );
  parsed.sections.set(
    "Open questions",
    `${target === "blocked" ? `Blocked: ${reason}\n\n` : ""}${content}`.trim(),
  );
  const source = render(parsed.sections);
  const { body } = yield* attempt(() =>
    normalizePlan(source, { marker: writeMarker(issue, status) }),
  );
  yield* writeIssueIfUnchanged(issue, {
    body,
    add: `plan:${target}`,
    remove: labelsToRemove(issue.labels, target),
    ...(labelIds === undefined ? {} : { labelIds }),
  });
  yield* printLine(`plan #${issue.number} status: ${status} -> ${target}`);
  yield* printAdvice(issue.body, target);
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
      `plan #${issue.number} is finished; reopen it before moving step ${row.id} to ${target}`,
    );
  if (status !== "finished" && terminal(current) && current !== target)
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
    normalizePlan(source, { marker: writeMarker(issue, status) }),
  );
  yield* writeIssueIfUnchanged(issue, { body });
  yield* printLine(`plan #${issue.number} step ${row.id}: ${current} -> ${target}`);
  yield* printAdvice(source, status, advice);
});

const listPlans = Effect.fn("plan.list")(function* (args: ReadonlyArray<string>) {
  const selected = (yield* attempt(() => parseOptions(args, new Set(["--status"])))).values.get(
    "--status",
  );
  // One GraphQL query per 100 plans; like every snapshot, it names the repository through gh's {owner}/{repo}. The first
  // page also tells whether the repository has issues, as `gh issue list` refused a repository without them.
  const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){nameWithOwner hasIssuesEnabled ${issueConnectionSelection("issues", ISSUE_SUMMARY_FIELDS, PLAN_LIST_ARGS, true)}}}`;
  const repository = (variables: Readonly<Record<string, string>> = {}) =>
    graphql(query, variables).pipe(Effect.map((data) => field(data, "repository")));
  const first = yield* repository();
  if (field(first, "hasIssuesEnabled") === false)
    return yield* refuse(`issues are disabled in ${String(field(first, "nameWithOwner"))}`);
  const nodes = yield* connectionNodes(
    field(first, "issues"),
    "plan issues",
    (after) => repository({ after }).pipe(Effect.map((data) => field(data, "issues"))),
    PLAN_LIST_LIMIT,
  );
  const issues = yield* issueSummaries(nodes.slice(0, PLAN_LIST_LIMIT), "plan issues");
  const unreadable = yield* unmarkedOpenPlans(
    issues.filter((issue) => issue.state.toUpperCase() !== "CLOSED").map((issue) => issue.number),
  );
  issues.sort(
    (a, b) =>
      Number(a.state.toUpperCase() === "CLOSED") - Number(b.state.toUpperCase() === "CLOSED") ||
      a.number - b.number,
  );
  for (const issue of issues) {
    const status = unreadable.has(issue.number) ? "unreadable" : statusFromIssueOf(issue);
    if (!selected || status === token(selected))
      yield* printLine(`${status}\t#${issue.number}\t${issue.title}`);
  }
  if (issues.length >= PLAN_LIST_LIMIT)
    yield* printLine("advice: list stopped at 500 plans; more plans may exist");
});

// The open plans of `numbers`, the retained open rows of `list`, whose body has no contract marker: `show` refuses them
// as unreadable, so `list` names them so too. Only open bodies are read, newest first as `list` reads them, 100 to a
// request. A retained row whose body the pages miss changed while `list` read; the list refuses rather than guess.
const unmarkedOpenPlans = Effect.fn("plan.unmarkedOpenPlans")(function* (
  numbers: ReadonlyArray<number>,
) {
  const unmarked = new Set<number>();
  if (numbers.length === 0) return unmarked;
  const query = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){${issueConnectionSelection("issues", "number body", OPEN_PLAN_ARGS, true)}}}`;
  const page = (variables: Readonly<Record<string, string>> = {}) =>
    graphql(query, variables).pipe(
      Effect.map((data) => field(field(data, "repository"), "issues")),
    );
  const nodes = yield* connectionNodes(
    yield* page(),
    "open plan bodies",
    (after) => page({ after }),
    numbers.length,
  );
  const bodies = new Map<number, string>();
  for (const node of nodes) {
    const number = field(node, "number");
    const text = field(node, "body");
    if (typeof number !== "number" || typeof text !== "string")
      return yield* new GraphqlError({
        message: "gh api graphql returned malformed open plan bodies",
      });
    bodies.set(number, text);
  }
  for (const number of numbers) {
    const text = bodies.get(number);
    if (text === undefined)
      return yield* refuse("the plan list changed while list read it; run list again");
    if (!contractVersion(text)) unmarked.add(number);
  }
  return unmarked;
});

// GitHub closes a plan for its merged pull request a while after the merge, so an archive takes the plan open and
// ongoing as well as closed and finished. A plan finishes only after each of its child plans closed (E1).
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

// The first child of the plan that has a new status in a fresh read: a new child, a child with another status, or a
// child that is no longer linked (status `unlinked`). Undefined when the children are as the snapshot read them.
const changedChild = Effect.fn("plan.changedChild")(function* (issue: PlanIssue) {
  const before = childStatuses(issue.children);
  const now = childStatuses((yield* readSnapshot(issue.number, { children: true })).issue.children);
  const number = [...now.keys(), ...before.keys()].find(
    (child) => before.get(child) !== now.get(child),
  );
  const work: ChildWork | undefined =
    number === undefined ? undefined : { number, status: now.get(number) ?? "unlinked" };
  return work;
});

// A rerun cannot take a close back, so the close runs only while the plan keeps the snapshot children with their
// statuses (a child that reopened or a new child is open work) and the snapshot body, state, labels, and owners. The
// issue is read last, right before the close.
const refuseChangedBeforeClose = Effect.fn("plan.refuseChangedBeforeClose")(function* (
  plan: WritablePlanRead,
) {
  if (yield* changedChild(plan.issue))
    return yield* refuse("plan issue changed remotely; re-read and retry");
  yield* refuseChangedIssue(plan.issue, yield* preWriteIssue(plan.issue.number));
});

// The open work of a plan that reads closed as completed, as one child and its status, or undefined when it shows none.
// A child that is not terminal is open work on every plan. On a plan archived as a parent, after archive's own close,
// `snapshot` holds the children of its pre-close read, and a child that is new, a child that is no longer linked
// (status `unlinked`), or child rows that name no finished child count too. On such a plan without a snapshot, a row
// that names a child that is not linked, and rows that name no finished child, count too.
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

// The read of a plan for archive's recovery and close checks.
const archiveConnections: SnapshotConnections = {
  comments: true,
  children: true,
  closure: true,
  labelLookup: true,
};

// Archive found open `work` on `observed`, a plan that it closed or that reads closed as completed. It reopens the plan
// as `reopen` does, after the settle wait, while the settled read still shows the same close and open work, and then
// refuses with that work. A plan that someone reopened gets no write.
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
          return openWork(plan, snapshot) !== undefined;
        }),
      comment: `Reopened: child #${work.number} changed while plan #${number} closed; work continues.`,
    });
  return yield* refuse(`archive refused: child #${work.number} is ${work.status}`);
});

// A close cannot see a child change that races it, so archive reads the plan again after its own close and compares
// the children with `snapshot`, the children of its pre-close read.
const checkAfterOwnClose = Effect.fn("plan.checkAfterOwnClose")(function* (
  number: number,
  snapshot: ReadonlyArray<IssueSummary>,
) {
  const after = yield* readWritablePlan(String(number), archiveConnections);
  const work = openWork(after, snapshot);
  if (work) return yield* reopenForOpenWork(after, work, snapshot);
  if (!isClosed(after.issue))
    return yield* refuse("plan issue changed remotely; re-read and retry");
});

// A parent holds one row per child plan, with Files `-` and Done when `child #<c> finished`, and every child has its
// row (E1). Any other plan with children landed work of its own, so it needs the proof of `--pr`.
function isParentPlan({ issue, parsed }: PlanRead): boolean {
  const children = new Set(issue.children.map((child) => child.number));
  const named = parentRowChildren(parsed);
  return (
    named !== undefined &&
    named.every((child) => children.has(child)) &&
    new Set(named).size === named.length &&
    named.length === children.size
  );
}

// An unassigned plan is claimed before archive closes it, so that the record of the close is a trusted comment when the
// read after the close needs it.
const claimBeforeClose = Effect.fn("plan.claimBeforeClose")(function* (plan: WritablePlanRead) {
  if (plan.issue.claim === "pending") yield* writeIssueIfUnchanged(plan.issue);
});

// Post the archive `record` on a plan that archive did not close itself, unless a rerun posted it already.
const postRecordOnce = Effect.fn("plan.postRecordOnce")(function* (
  plan: WritablePlanRead,
  record: string,
) {
  if (recorded(plan.issue, record)) return;
  const current = yield* preWriteIssue(plan.issue.number);
  yield* refuseChangedIssue(plan.issue, current);
  const { id } = current;
  yield* graphqlData([
    "-f",
    "query=mutation($issue:ID!,$body:String!){addComment(input:{subjectId:$issue,body:$body}){clientMutationId}}",
    "-f",
    `issue=${id}`,
    "-f",
    `body=${record}`,
  ]);
});

// The archive of a parent plan: its work landed through its child plans, so a child that closed as completed is the
// landing proof, and the parent needs no pull request and no code review (E1). A plan that reads closed as completed
// while its children show open work, such as after a failed read that followed the close, is reopened safely. The
// close posts the parent archive record.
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
    // gh posts the comment before it closes, so the record of a close that failed after it is not posted again.
    const comment = recorded(plan.issue, record) ? [] : ["--comment", record];
    const { nameWithOwner } = yield* currentRepository();
    yield* runGh([
      "issue",
      "close",
      String(number),
      "--reason",
      "completed",
      ...comment,
      "--repo",
      nameWithOwner,
    ]);
    yield* checkAfterOwnClose(number, children);
  } else {
    // A trusted record needs one owner, so the claim lands before the record.
    yield* claimBeforeClose(plan);
    yield* postRecordOnce(plan, record);
  }
  yield* writeIssueIfUnchanged(plan.issue, {
    remove: labelsToRemove(plan.issue.labels),
    state: "CLOSED",
    stateReason: "COMPLETED",
  });
  yield* printLine(`plan #${number} finished (all ${children.length} children finished)`);
});

// The archive of a plan whose work landed through the pull request that `--pr` names. That pull request is the landing
// proof: the latest close of the plan can come from a commit, another pull request, or a person.
const archivePlan = Effect.fn("plan.archive")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const pr = (yield* attempt(() => parseOptions(flags, new Set(["--pr"])))).values.get("--pr");
  if (!value) return yield* refuse("archive requires an issue and --pr");
  if (pr === undefined) return yield* archiveParent(yield* attempt(() => parseIssueNumber(value)));
  const number = yield* attempt(() => parseIssueNumber(value));
  const pullRequest = yield* readPullRequest(
    yield* attempt(() => parseIssueNumber(pr, "pull request")),
    number,
  );
  if (!pullRequest.merged)
    return yield* refuse(`pull request #${pullRequest.number} is not merged`);
  // GitHub marks a pull request merged when its head commit reaches the base branch another way (an indirect merge),
  // so the landing proof is a merge commit that the pull request's own merge made.
  if (!pullRequest.landedByItself)
    return yield* refuse(
      `pull request #${pullRequest.number} did not land by its own merge: its merge commit is missing, is its head commit, or belongs to another pull request`,
    );
  // Each read is a snapshot for the write: it checks ownership, decides the claim, and must still be archivable. A plan
  // that reads closed as completed while a child shows open work, such as after a failed read that followed archive's
  // close, is reopened safely before the archive refusals.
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
  // A state change that races GitHub's own close for a merge can leave the plan stuck (#90), so an open plan gets the
  // waits of reopen before archive closes it.
  const waits = yield* PlanWaits;
  for (let reads = 1; !isClosed(observed.issue) && reads < CLOSE_WAIT_READS; reads += 1) {
    yield* waits.sleep(CLOSE_WAIT_PAUSES_MS[Math.min(reads, CLOSE_WAIT_PAUSES_MS.length) - 1]);
    observed = yield* read();
  }
  // The close comes before the label removal: a failed close leaves the plan ongoing and a failed removal leaves it
  // finished, so a rerun archives it either way. Without its phase label, an open plan would no longer be archivable.
  const record = landingRecord(pullRequest.number);
  if (!isClosed(observed.issue)) {
    yield* refuseChangedBeforeClose(observed);
    // One comment explains the close and holds the archive record.
    const comment = `Closed by archive: pull request #${pullRequest.number} merged into ${defaultBranch} and closes this plan, but GitHub left the plan open.\n\n${record}`;
    // gh posts the comment before it closes, so the comment of a close that failed after it is not posted again.
    const commented = cycleComments(observed.issue).some((entry) => entry.body === comment);
    yield* runGh([
      "issue",
      "close",
      String(number),
      "--reason",
      "completed",
      ...(commented ? [] : ["--comment", comment]),
      "--repo",
      nameWithOwner,
    ]);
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
});

const retirePlan = Effect.fn("plan.retire")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const reason = (yield* attempt(() => parseOptions(flags, new Set(["--reason"])))).values.get(
    "--reason",
  );
  if (reason === undefined || !reason.trim() || /[\r\n]/.test(reason))
    return yield* refuse("retire requires a single-line --reason");
  const { issue, status } = yield* readWritablePlan(value);
  if (isClosed(issue)) return yield* refuse(`cannot retire a ${status} plan`);
  // The pre-write read runs even when nothing is removed or claimed: a rerun cannot take the close back.
  const remove = labelsToRemove(issue.labels);
  const wrote = remove.length > 0 || issue.claim === "pending";
  yield* writeIssueIfUnchanged(issue, { remove, verify: true });
  // After its own write, retire reads the plan once more right before the close, which then holds no phase label.
  if (wrote) yield* writeIssueIfUnchanged(issue, { verify: true, phases: [] });
  const { nameWithOwner } = yield* currentRepository();
  yield* runGh([
    "issue",
    "close",
    String(issue.number),
    "--reason",
    "not planned",
    "--comment",
    reason.replaceAll("\u2014", " - ").replace(/ {2,}/g, " "),
    "--repo",
    nameWithOwner,
  ]);
  yield* printLine(`plan #${issue.number} retired`);
});

/** The blob ID that `git hash-object --no-filters` gives the bytes that `export` writes for `body`. */
const bodyBlobId = Effect.fn("plan.bodyBlobId")(function* (body: string) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run(
    "git",
    ["--no-replace-objects", "hash-object", "--no-filters", "--stdin"],
    { input: body },
  );
  if (result.error?.code === "ENOENT")
    return yield* new GitError({ message: "git is not installed or not on PATH" });
  if (result.error)
    return yield* new GitError({ message: `git hash-object failed: ${result.error.message}` });
  if (result.status !== 0)
    return yield* new GitError({
      message: `git hash-object failed: ${result.stderr.trim() || `exit ${result.status}`}`,
    });
  const oid = result.stdout.trim();
  if (!BLOB_ID.test(oid))
    return yield* new GitError({ message: "git hash-object printed no blob ID" });
  return oid;
});

/** Run the create of `follow-up`: a failure once gh started, or output without an issue URL, leaves the result unknown. */
const createFollowUp = Effect.fn("plan.createFollowUp")(function* (
  argv: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const unknown = (detail: string) =>
    new UnknownCreateError({
      message: `gh issue create ${detail}: the create result is unknown; do not retry`,
    });
  const processes = yield* PlanProcess;
  const result = yield* processes
    .run("gh", argv, { env })
    .pipe(Effect.mapError((error) => unknown(`failed: ${error.message}`)));
  if (result.error?.code === "ENOENT")
    return yield* new GhError({ message: "gh is not installed or not on PATH" });
  if (result.error) return yield* unknown(`failed: ${result.error.message}`);
  if (result.status !== 0)
    return yield* unknown(`failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  const url = result.stdout.trim();
  if (!/^https:\/\/\S+\/issues\/[1-9]\d*$/.test(url)) return yield* unknown("printed no issue URL");
  return url;
});

// A line of a Markdown container that a pending response must not hold (D19): after optional spaces, a code fence of
// backticks or tildes, a blockquote, or an HTML comment delimiter; or 4 or more leading spaces.
const CONTAINER_LINE = /^ *(?:```|~~~|>|<!--|-->)|^ {4}/;

/**
 * The number (from 1) of the first line of `body` that belongs to or opens a Markdown container (`CONTAINER_LINE`, a
 * tab, or `<!--` anywhere), or undefined. A pending response without one shows every line as text, so its pass and
 * pending lines need no Markdown parser.
 */
const containerLine = (lines: ReadonlyArray<string>): number | undefined => {
  const index = lines.findIndex(
    (line) => CONTAINER_LINE.test(line) || line.includes("\t") || line.includes("<!--"),
  );
  return index < 0 ? undefined : index + 1;
};

/**
 * `follow-up <n> --repo <host>/<owner>/<repo> --pending <c> --phase <plan|code> --round <k> --title <t> --body-file <f>
 * --reviewed-blob <oid|->`: the follow-up issue of a passing review round, in four GitHub calls: `gh auth token` for
 * `<host>`, whose token goes to the next three as their only credential, in their child environment; the paginated
 * read of `readFollowUpIssue`, which compares the issue facts on every page and finds comment `<c>`; its final read of
 * the issue facts and comment `<c>`; and `gh issue create`. Only the final read authorizes the create: the body holds
 * the plan marker, the login is the sole assigned actor, and comment `<c>` is that login's unedited manager response to
 * round `<k>` with no Markdown container line (D19), exactly one pass line, the one of its phase and round, and
 * exactly one pending line, each at column 0; for a plan pass, the body has the blob ID `<oid>` of the reviewed export,
 * and a code pass passes `-`. A refusal creates nothing and exits 1; a create that started and failed exits 3
 * (UnknownCreateError).
 */
const fileFollowUp = Effect.fn("plan.follow-up")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const number = yield* attempt(() => parseIssueNumber(value));
  const options = (yield* attempt(() => parseOptions(flags, FOLLOW_UP_OPTIONS))).values;
  const repo = options.get("--repo");
  const pending = options.get("--pending");
  const phase = options.get("--phase");
  const roundValue = options.get("--round");
  const title = options.get("--title");
  const bodyFile = options.get("--body-file");
  const reviewedBlob = options.get("--reviewed-blob");
  if (
    !repo ||
    !pending ||
    !phase ||
    !roundValue ||
    !title?.trim() ||
    !bodyFile ||
    reviewedBlob === undefined
  )
    return yield* refuse(
      "follow-up requires --repo, --pending, --phase, --round, --title, --body-file, and --reviewed-blob",
    );
  const target = /^([^/\s]+)\/([^/\s]+)\/([^/\s]+)$/.exec(repo);
  if (!target) return yield* refuse(`invalid --repo: ${repo} (use <host>/<owner>/<repo>)`);
  if (!/^[1-9]\d*$/.test(pending)) return yield* refuse(`invalid --pending: ${pending}`);
  if (phase !== "plan" && phase !== "code")
    return yield* refuse(`invalid --phase: ${phase} (use plan or code)`);
  const roundNumber = Number(roundValue);
  if (!/^[1-9]\d*$/.test(roundValue) || !Number.isSafeInteger(roundNumber) || roundNumber < 3)
    return yield* refuse(`invalid --round: ${roundValue} (a filing pass is round 3 or later)`);
  const round = roundValue;
  if (phase === "plan" && !BLOB_ID.test(reviewedBlob))
    return yield* refuse(`--phase plan requires --reviewed-blob <oid>, not ${reviewedBlob}`);
  if (phase === "code" && reviewedBlob !== "-")
    return yield* refuse(`--phase code requires --reviewed-blob -, not ${reviewedBlob}`);
  const [, host, owner, name] = target;
  const credential = (yield* runGh(["auth", "token", "--hostname", host])).trim();
  if (!credential)
    return yield* refuse(`gh auth token printed no token for ${host}; no issue created`);
  // GH_TOKEN authenticates github.com and ghe.com, GH_ENTERPRISE_TOKEN other hosts; both outrank stored logins.
  const env = { ...process.env, GH_TOKEN: credential, GH_ENTERPRISE_TOKEN: credential };
  const read = yield* readFollowUpIssue({ host, owner, name, env }, number, pending);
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
  if (comment.body.split("\n")[0].replace(/\s+$/, "") !== `#### Manager response to round ${round}`)
    return yield* refuse(
      `comment ${pending} is no manager response to round ${round}; no issue created`,
    );
  const lines = comment.body.split("\n").map((line) => line.replace(/\r$/, ""));
  const container = containerLine(lines);
  if (container !== undefined)
    return yield* refuse(
      `comment ${pending} holds a quote, code, indented line, tab, or HTML comment (line ${container}); no issue created`,
    );
  const texts = lines.map((line) => line.trim());
  const declarations = lines.filter((_, index) => PASS_DECLARATION.test(texts[index]));
  if (declarations.length > 1)
    return yield* refuse(
      `comment ${pending} holds ${declarations.length} pass lines, not one; no issue created`,
    );
  const declaration = declarations[0]?.replace(/\s+$/, "");
  const matches =
    phase === "plan"
      ? declaration === FILING_LINE.plan(round)
      : BLOB_ID.test(
          /^Landing: Code pass item 4, reviewed head (\S+)$/.exec(declaration ?? "")?.[1] ?? "",
        );
  if (!matches)
    return yield* refuse(
      `comment ${pending} holds no \`${FILING_LINE[phase](round)}\` line; no issue created`,
    );
  const pendingLines = lines.filter((_, index) => texts[index] === PENDING_LINE);
  if (pendingLines.length !== 1 || pendingLines[0].replace(/\s+$/, "") !== PENDING_LINE)
    return yield* refuse(
      pendingLines.length > 1
        ? `comment ${pending} holds ${pendingLines.length} \`${PENDING_LINE}\` lines, not one; no issue created`
        : `comment ${pending} holds no \`${PENDING_LINE}\` line at column 0; no issue created`,
    );
  if (phase === "plan") {
    const current = yield* bodyBlobId(read.body);
    if (current !== reviewedBlob)
      return yield* refuse(
        `plan #${number} body is blob ${current}, not the reviewed export ${reviewedBlob}; no issue created`,
      );
  }
  const argv = ["issue", "create", "--title", title, "--body-file", bodyFile, "--repo", repo];
  yield* printLine(yield* createFollowUp(argv, env));
});

// Whether the latest close of the plan came from the merged pull request, directly or through a commit associated
// with it; false while that close predates the merge or the plan has none. Refuses a stuck plan and a close by
// another closer after the merge.
const closedByPullRequest = Effect.fn("plan.closedByPullRequest")(function* (
  issue: PlanIssue,
  pullRequest: MergedPullRequest,
) {
  yield* attempt(() => refuseStuck(issue));
  const { closeEvent } = issue;
  if (!closeEvent || Date.parse(closeEvent.createdAt) < Date.parse(pullRequest.mergedAt))
    return false;
  const { closer } = closeEvent;
  const { nameWithOwner } = yield* currentRepository();
  const isPullRequest = (candidate: {
    readonly number: number;
    readonly repository: { readonly nameWithOwner: string };
  }): boolean =>
    candidate.number === pullRequest.number && candidate.repository.nameWithOwner === nameWithOwner;
  const fromPullRequest =
    closer?.__typename === "PullRequest"
      ? isPullRequest(closer)
      : closer?.__typename === "Commit" &&
        (yield* pullRequestNodes(yield* associatedNodes(closer))).some(isPullRequest);
  if (!fromPullRequest)
    return yield* refuse(
      `plan #${issue.number} was closed by ${describeCloser(closer)} after pull request #${pullRequest.number} merged; reopen it by hand only if that close was a mistake`,
    );
  return true;
});

/** One top-level field of a write request: the mutation, its input, and the field of its payload. */
interface MutationCall {
  readonly name: string;
  readonly input: string;
  readonly payload: string;
}

// The first write request reopens the plan and claims an unassigned plan, so the claim lands with the state change. It
// changes no label that the plan holds; only when the plan has no phase label, as after a finished archive, does it add
// `plan:ongoing`. Before it, the pre-write read compares the close, the body, and the base and phase labels with the
// settled read and refuses a foreign owner by name; the acting login may have become an owner. The last GraphQL read
// then must show the owners of the pre-write read, or the reopen refuses. GitHub runs later
// fields after a failed field, so `comment` goes in a second request, after the reopen landed: a failed reopen posts no
// "Reopened:" comment. Right before the comment, a GraphQL read must show an open plan with the base label, exactly the
// expected phase label, and the acting login as its single owner; a plan that reads closed again was closed by someone
// after the write, and the refusal names `command`, whose rerun reads that close and decides again.
const writeReopen = Effect.fn("plan.writeReopen")(function* (
  plan: WritablePlanRead,
  comment: string,
  command: string,
) {
  const { issue, labelIds } = plan;
  const { login } = issue.viewer;
  const phases = issue.labels.map((label) => token(label.name)).filter(isPhaseLabel);
  const restoresPhase = phases.length === 0;
  // A plan that already lacks the base label gets its repair, not a retry that meets the same refusal.
  if (!hasPlanLabel(issue)) return yield* refuse(lacksPlanLabel(issue.number));
  // The phase label that the reopened plan must hold before its comment; `status` repairs to it.
  const expectedPhase = phases.length === 1 ? phases[0] : "plan:ongoing";
  const phaseLabelId = restoresPhase
    ? (labelIds?.get("plan:ongoing") ?? (yield* createdLabelId("plan:ongoing")))
    : undefined;
  // The pre-write read: the observed close, the body, the base label that the open plan needs, and the settled phase
  // labels. An owner other than the snapshot owners and the acting login is refused by name.
  const before = yield* preWriteIssue(issue.number);
  yield* attempt(() =>
    refuseStuck({
      number: issue.number,
      state: before.state,
      stateReason: before.stateReason ?? null,
    }),
  );
  const { id, assignees } = yield* refuseChangedIssue(issue, before, { phases, base: true });
  // The last read before the reopen, with GraphQL: the close event that the pre-write read cannot show must still be
  // the settled one, and the state, body, labels, and owners must still be those of the pre-write read.
  const settled = (yield* readSnapshot(issue.number, { closure: true })).issue;
  yield* attempt(() => refuseStuck(settled));
  const known = new Set([...assignees.map((owner) => String(owner.login)), login]);
  const foreign = settled.assignees.find((owner) => !known.has(owner.login));
  if (foreign) return yield* refuse(`plan #${issue.number} is owned by ${foreign.login}`);
  if (
    !sameCloseEvent(settled.closeEvent, issue.closeEvent) ||
    settled.state !== before.state ||
    settled.stateReason !== (before.stateReason ?? null) ||
    settled.body !== before.body ||
    !sameSet(settled.labels.map((label) => token(label.name)).filter(isPhaseLabel), phases) ||
    !hasPlanLabel(settled) ||
    !sameSet(
      settled.assignees.map((owner) => owner.login),
      assignees.map((owner) => String(owner.login)),
    )
  )
    return yield* refuse(
      `plan #${issue.number} changed during the settle wait; run ${command} again`,
    );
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
  // The last field returns the stored state, which shows whether GitHub left the plan stuck.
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
    // GitHub answers the reopen of a stuck plan with "Could not reopen the issue." (#90); the request is not retried.
    // Any other failure is reported with what the plan reads now; no comment was posted.
    Effect.catch((error) =>
      readSnapshot(issue.number).pipe(
        Effect.flatMap(({ issue: now }) =>
          attempt(() => refuseStuck(now)).pipe(
            Effect.andThen(
              refuse(
                `${isClosed(now) ? `the reopen request of plan #${issue.number} failed` : `plan #${issue.number} reopened, but its request failed`} (${error.message}); it reads ${String(now.state).toLowerCase()} with phase labels ${phaseList(now.labels)} and owners ${now.assignees.map((owner) => owner.login).join(", ") || "none"}; no comment was posted; ${reopenRecovery(now, login, expectedPhase, command, comment)}`,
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
  // The last read before the comment, with GraphQL, so bot owners count: the comment is a trusted record only when the
  // plan is open, has the base label and the expected phase label, and has the acting login as its single owner.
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
});

// The next step after a reopen that stopped before its comment landed, from what the plan reads now: a plan that GitHub
// left stuck goes to GitHub Support; a closed plan gets the rerun; on an open plan, each repair that blocks the comment,
// in order: another owner to settle by hand, the base `plan` label, and `status`, which claims an unassigned plan and
// sets the expected phase label; then the comment, which only the single owner can post as a trusted record.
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

// The second write of a reopen. When it fails, the comments show whether it landed: a trusted comment with its text that
// is newer than the close that this reopen observed belongs to this attempt.
const postReopenComment = Effect.fn("plan.postReopenComment")(function* (
  reopened: ReopenedPlan,
  expectedPhase: string,
  comment: string,
  command: string,
) {
  yield* graphqlData([
    "-f",
    "query=mutation($issue:ID!,$body:String!){addComment(input:{subjectId:$issue,body:$body}){clientMutationId}}",
    "-f",
    `issue=${reopened.id}`,
    "-f",
    `body=${comment}`,
  ]).pipe(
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
  readonly read: () => Effect.Effect<WritablePlanRead, PlanFailure, PlanServices>;
  readonly command: string;
  readonly stillReopenable: (plan: PlanRead) => Effect.Effect<boolean, PlanFailure, PlanServices>;
  readonly comment: string;
}

// A reopen right after a close can leave the plan stuck closed with reason REOPENED (#90). So a reopen of `observed`, a
// plan that reads closed, waits REOPEN_SETTLE_MS and reads the plan again. It writes only while that read shows the
// same close as completed and `stillReopenable` accepts it. When someone reopened the plan during the wait, it writes
// nothing and returns that read.
const settleAndReopen = Effect.fn("plan.settleAndReopen")(function* ({
  observed,
  read,
  command,
  stillReopenable,
  comment,
}: SettleOptions) {
  yield* (yield* PlanWaits).sleep(REOPEN_SETTLE_MS);
  const current = yield* read();
  const sameClose =
    (yield* stillReopenable(current)) &&
    sameCloseEvent(current.issue.closeEvent, observed.issue.closeEvent);
  if (isClosed(current.issue) && (current.status !== "finished" || !sameClose))
    return yield* refuse(
      `plan #${current.issue.number} changed during the settle wait; run ${command} again`,
    );
  if (!isClosed(current.issue)) return current;
  yield* writeReopen(current, comment, command);
  return undefined;
});

// A v5 plan lands each pull request through a child plan with `Closes #<child>`, so a partial pull request never
// closes it (E2). The refusal comes before the pull request read, whatever the state of that pull request. `gh issue
// view` resolves the repository as the GraphQL reads do, and it is no GraphQL read of the plan, so the reads that the
// close waits count stay the same.
const refuseChildPlanReopen = Effect.fn("plan.refuseChildPlanReopen")(function* (number: number) {
  const viewed = yield* parseJson(
    yield* runGh(["issue", "view", String(number), "--json", "body"]),
    "gh issue view",
  );
  const body = field(viewed, "body");
  if (typeof body !== "string")
    return yield* new GhError({ message: "gh issue view returned malformed plan issue" });
  if (contractVersion(body) === 5)
    return yield* refuse(
      `plan #${number} uses child plans; a partial pull request is not allowed (open a child plan with new --parent ${number})`,
    );
});

// The reopen after a partial pull request closed the plan through its linked branch (#90).
const reopenPlan = Effect.fn("plan.reopen")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const pr = (yield* attempt(() => parseOptions(flags, new Set(["--pr"])))).values.get("--pr");
  if (!value || !pr) return yield* refuse("reopen requires an issue and --pr");
  const number = yield* attempt(() => parseIssueNumber(value));
  const prNumber = yield* attempt(() => parseIssueNumber(pr, "pull request"));
  yield* refuseChildPlanReopen(number);
  const pullRequest = yield* readPullRequest(prNumber, number);
  if (!pullRequest.merged)
    return yield* refuse(`pull request #${pullRequest.number} is not merged`);
  if (!pullRequest.closesPlan) {
    yield* printLine(
      `pull request #${pullRequest.number} does not close plan #${number}; nothing to reopen`,
    );
    return;
  }
  // Each read is a snapshot for the write and checks ownership; writeReopen decides the claim from its pre-write read.
  const read = () => readWritablePlan(String(number), { closure: true, labelLookup: true });
  const waits = yield* PlanWaits;
  let observed = yield* read();
  for (let reads = 1; !(yield* closedByPullRequest(observed.issue, pullRequest)); reads += 1) {
    if (reads === CLOSE_WAIT_READS) {
      // GitHub cannot close a closed issue, so a plan that still reads closed by an earlier close never gets the
      // close from this merge; telling the caller to run reopen again would loop forever.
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
  }
  // A plan that reads open was reopened after that close.
  if (!isClosed(observed.issue)) {
    yield* printLine(`plan #${number} is open: ${observed.status}`);
    return;
  }
  const current = yield* settleAndReopen({
    observed,
    read,
    command: "reopen",
    stillReopenable: (plan) => closedByPullRequest(plan.issue, pullRequest),
    comment: `Reopened: partial pull request #${pullRequest.number} closed this plan through its linked branch. Work continues.`,
  });
  if (current) yield* printLine(`plan #${number} is open: ${current.status}`);
});

const COMMANDS: Readonly<
  Record<string, (args: ReadonlyArray<string>) => Effect.Effect<unknown, PlanFailure, PlanServices>>
> = {
  new: createPlan,
  show: showPlan,
  export: exportPlan,
  edit: editPlan,
  status: setPlanStatus,
  step: setStepStatus,
  list: listPlans,
  archive: archivePlan,
  retire: retirePlan,
  reopen: reopenPlan,
  "follow-up": fileFollowUp,
};

const printFailure = (error: PlanFailure): Effect.Effect<number> =>
  printErrorLine(error.message).pipe(Effect.as(1));

/**
 * Run `docks-kit plan <args>` and return its exit code. A plan command prints a failure as its message on stderr and
 * exits 1, as plan.mjs did; a `follow-up` whose create result is unknown exits 3. `base-blob` and `checkout-state` keep
 * the exit codes of their shell scripts.
 */
export const runPlan = Effect.fn("plan.run")(function* (args: ReadonlyArray<string>) {
  const [command, ...rest] = args;
  if (command === "base-blob")
    return yield* baseBlob(rest).pipe(
      Effect.catchTag("SpawnError", (error) => printErrorLine(error.message).pipe(Effect.as(2))),
    );
  if (command === "checkout-state") return yield* checkoutState(rest);
  const run =
    command !== undefined && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  const outcome = run === undefined ? Effect.fail(refuse(USAGE)) : run(rest);
  return yield* outcome.pipe(
    Effect.as(0),
    Effect.catchTags({
      PlanRefusal: printFailure,
      GhError: printFailure,
      GraphqlError: printFailure,
      GitError: printFailure,
      FileError: printFailure,
      SpawnError: printFailure,
      UnknownCreateError: (error) => printErrorLine(error.message).pipe(Effect.as(3)),
    }),
  );
});
