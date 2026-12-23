import { Effect } from "effect";

import { BRANCH_NAME, sha256Hex } from "../core";
import { checkPlanReceipt } from "../dispositionRecords";
import {
  readBoundedPlanFile,
  replayDispositions,
  reviewedExport,
  type GateArguments,
} from "../dispositions";
import { ghJsonRead, restRead } from "../ghClient";
import { gitCommand } from "../git";
import { graphql } from "../github/pagination";
import { currentRepository, readSnapshot } from "../github/snapshots";
import { changedWhileShown } from "../grantEvent";
import { shownChangesOf } from "../grantRead";
import { boundReceipt } from "../receipts";
import { contractVersion, parsePlan } from "../records";
import { isPendingFilingLine, receiptsByPending } from "../reviews";
import { PlanFiles, PlanRepository } from "../services";
import { bodyClosures } from "../strictPlan";
import { readTimelineTrust } from "../timelineTrust";
import { at, attempt, field, list, sameName, text } from "../types";
import { requiredCheck } from "./checksGate";
import {
  ASK,
  BACK,
  displayed,
  NEITHER,
  stop,
  type GateStop,
  type LandCheckArguments,
  type RequiredCheck,
  type Target,
} from "./shared";

export const BRANCH_GATE_QUERY =
  "query($owner:String!,$name:String!,$number:Int!,$pr:Int!){repository(owner:$owner,name:$name){nameWithOwner visibility defaultBranchRef{name} issue(number:$number){url body linkedBranches(first:100){totalCount nodes{ref{name repository{nameWithOwner}}}} closedByPullRequestsReferences(first:100,includeClosedPrs:true){totalCount nodes{number state repository{nameWithOwner}}}} pullRequest(number:$pr){state headRepositoryOwner{login} headRepository{name} headRefName headRefOid baseRefName baseRefOid body}}}";
const LINKED_ISSUES_QUERY =
  "query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){isMergeQueueEnabled closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}";
export const TARGET_GATE_QUERY =
  "query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequest(number:$pr){headRefOid baseRefName baseRefOid}}}";

const CHECKLIST_LIMIT = 65_536;

const gitCall = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = process.env) =>
  gitCommand(args, args.join(" "), { env, allowNonZero: true, mapEnoent: false });

const PUSH_URL_FORMS = [
  /^https:\/\/([^/@:\s]+)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
  /^git@([^:\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
  /^ssh:\/\/git@([^/:\s]+)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/,
];

const pushTarget = Effect.fn("plan.landing.pushTarget")(function* () {
  const urls = yield* gitCall(["remote", "get-url", "--push", "--all", "origin"]);
  if (urls.status !== 0) return yield* stop("origin has no push URL");
  const named = urls.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      for (const form of PUSH_URL_FORMS) {
        const match = form.exec(line);
        if (match) return { host: match[1], owner: match[2], name: match[3] };
      }
      return undefined;
    });
  const [first] = named;
  const key = (entry: (typeof named)[number]): string =>
    entry === undefined ? "" : `${entry.host}/${entry.owner}/${entry.name}`.toLowerCase();
  if (
    first === undefined ||
    named.some((entry) => entry === undefined || key(entry) !== key(first))
  )
    return yield* stop("the push URLs of origin do not name one repository");
  const target: Target = {
    host: first.host,
    owner: first.owner,
    name: first.name,
    nameWithOwner: `${first.owner}/${first.name}`,
  };
  return target;
});

export const branchGate = Effect.fn("plan.landing.branchGate")(function* (
  options: LandCheckArguments,
  clear: Effect.Effect<void, GateStop, PlanFiles>,
) {
  const target = yield* pushTarget();

  const { GIT_CONFIG: _ignored, ...env } = process.env;
  const group = yield* gitCall(["config", "--get-all", "remotes.origin"], env);
  if (group.status === 0) return yield* stop("origin is also a remote group");
  if (group.status !== 1 || group.stdout !== "")
    return yield* stop(`git config --get-all remotes.origin exits ${group.status}`);
  const repository = yield* PlanRepository;
  repository.target = { host: target.host, nameWithOwner: target.nameWithOwner };
  const branchData = yield* graphql(BRANCH_GATE_QUERY, {
    number: options.number,
    pr: Number(options.pr),
  });
  const repoNode = field(branchData, "repository");
  const nameWithOwner = text(field(repoNode, "nameWithOwner")) ?? "";
  if (nameWithOwner.toLowerCase() !== target.nameWithOwner.toLowerCase())
    return yield* stop(
      `${target.host}/${target.nameWithOwner} resolves to ${nameWithOwner || String(field(repoNode, "nameWithOwner"))}`,
    );
  const defaultBranchRead = text(at(repoNode, "defaultBranchRef", "name"));
  repository.current = {
    nameWithOwner,
    visibility: text(field(repoNode, "visibility")) ?? "",
    defaultBranch: defaultBranchRead,
  };
  const issueNode = field(repoNode, "issue");
  const issueBody = text(field(issueNode, "body"));
  if (issueBody === undefined || !contractVersion(issueBody))
    return yield* stop(`unreadable plan contract: #${options.number}`);
  yield* attempt(() => parsePlan(issueBody));
  const issueUrlRead = text(field(issueNode, "url")) ?? String(field(issueNode, "url"));
  const issueUrl = `https://${target.host}/${target.nameWithOwner}/issues/${options.number}`;
  if (!sameName(issueUrlRead, issueUrl))
    return yield* stop(`plan #${options.number} reads as ${issueUrlRead}, not ${issueUrl}`);
  const defaultBranch = defaultBranchRead ?? "";
  if (!BRANCH_NAME.test(defaultBranch))
    return yield* stop(`the default branch ${defaultBranch} is outside [A-Za-z0-9._/-]`, ASK);

  const head = yield* gitCall(["symbolic-ref", "--quiet", "HEAD"]);
  const ref = head.stdout.replace(/\n$/, "");
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
  if (head.status !== 0 || branch === "") return yield* stop("the checkout is on no branch");
  if (branch === defaultBranch)
    return yield* stop(`the checkout is on the default branch ${defaultBranch}`);
  const connection = (name: string, kind: string) => {
    const nodes = list(at(issueNode, name, "nodes"));
    const total = at(issueNode, name, "totalCount");
    return total === nodes.length
      ? Effect.succeed(nodes)
      : Effect.fail(
          stop(
            `#${options.number} reads totalCount ${displayed(total, nodes.length)} for ${nodes.length} ${kind}`,
          ),
        );
  };
  const branches = (yield* connection("linkedBranches", "linked branches"))
    .filter((node) =>
      sameName(at(node, "ref", "repository", "nameWithOwner"), target.nameWithOwner),
    )
    .map((node) => text(at(node, "ref", "name")) ?? "");
  const closers = (yield* connection("closedByPullRequestsReferences", "closing pull requests"))
    .filter(
      (node) =>
        at(node, "state") === "OPEN" &&
        sameName(at(node, "repository", "nameWithOwner"), target.nameWithOwner),
    )
    .map((node) => displayed(at(node, "number"), Number(options.pr)));
  if (closers.length !== 1 || closers[0] !== options.pr)
    return yield* stop(
      `#${options.number} has open closing pull requests ${closers.join(", ") || "none"}, not ${options.pr}`,
    );
  if (branches.length > 1)
    return yield* stop(`#${options.number} links ${branches.length} branches`, ASK);
  if (branches.length === 1 && branches[0] !== branch)
    return yield* stop(`#${options.number} links branch ${branches[0]}, not ${branch}`);
  const url = `https://${target.host}/${target.nameWithOwner}/pull/${options.pr}`;
  const pull = field(repoNode, "pullRequest");
  const state = text(at(pull, "state"));
  if (state !== "OPEN") return yield* stop(`pull request ${options.pr} is ${state}, not OPEN`);
  yield* clear;
  const from = `${displayed(at(pull, "headRepositoryOwner", "login"), target.owner)}/${displayed(at(pull, "headRepository", "name"), target.name)}`;
  if (!sameName(from, target.nameWithOwner))
    return yield* stop(
      `pull request ${options.pr} comes from ${from}, not ${target.nameWithOwner}`,
    );
  const headRef = text(at(pull, "headRefName"));
  if (headRef !== branch)
    return yield* stop(`pull request ${options.pr} has head branch ${headRef}, not ${branch}`);
  const baseRef = text(at(pull, "baseRefName"));
  if (baseRef !== defaultBranch)
    return yield* stop(
      `pull request ${options.pr} has base branch ${baseRef}, not ${defaultBranch}`,
    );
  const headOid = text(at(pull, "headRefOid"));
  if (headOid !== options.head)
    return yield* stop(`pull request ${options.pr} has head ${headOid}, not ${options.head}`, BACK);
  const baseOid = text(at(pull, "baseRefOid"));
  if (baseOid !== options.base)
    return yield* stop(`pull request ${options.pr} has base ${baseOid}, not ${options.base}`, BACK);
  return { target, defaultBranch, branch, url, body: text(at(pull, "body")) ?? "" };
});

const TASK_ITEM = /^- \[[x ]\] \S/;
const HEADING = /^(?:##|###) (.*)$/;
const BULLET = /^- (?:[\p{L}\p{N}]|`[^`])/u;
const CLOSING_LINE = /^Closes (?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)?#[0-9]+$/;
const TEXT_LINE = /^[\p{L}\p{N}]/u;
const LIST_NUMBER = /^[0-9]+[.)]/;
const HEADING_MARKUP = /[*_`[\]<>\\&!~]/;
const RUN_HEADING = /^## Plan run: [A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[0-9]+ (.*)$/;

function headingTitle(line: string, first: boolean): string | undefined {
  const title = HEADING.exec(line)?.[1];
  if (title === undefined || !TEXT_LINE.test(title)) return undefined;
  const checked = (first ? RUN_HEADING.exec(line)?.[1] : undefined) ?? title;
  return !HEADING_MARKUP.test(checked) && !checked.trimEnd().endsWith("#") ? title : undefined;
}

export const checklistGate = Effect.fn("plan.landing.checklistGate")(function* (
  options: LandCheckArguments,
  checklistBytes: string,
  url: string,
  gateOneBody: string,
) {
  const read = yield* readBoundedPlanFile("the --checklist file", checklistBytes, CHECKLIST_LIMIT);
  const expected = read
    .toString("utf8")
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  if (expected.length === 0) return yield* stop("the --checklist file holds no item");
  const malformed = expected.findIndex((line) => !TASK_ITEM.test(line));
  if (malformed >= 0)
    return yield* stop(`the --checklist file line ${malformed + 1} is not a task item`);
  const body = text(
    at(
      yield* ghJsonRead(["pr", "view", url, "--json", "body"], `pull request ${options.pr}`),
      "body",
    ),
  );
  if (body !== gateOneBody) return yield* stop("the body changed since gate 1");
  if (body.includes("\t")) return yield* stop("the body holds a tab");
  const unified = body.replaceAll("\r\n", "\n");
  if (unified.includes("\r")) return yield* stop("the body holds a bare CR");
  const lines = unified.split("\n");
  const firstHeading = lines.findIndex((line) => HEADING.test(line));

  let footer: number | undefined;
  for (const [index, line] of lines.entries()) {
    const closing = CLOSING_LINE.test(line);
    if (closing) footer ??= index;
    const allowed =
      line === "" ||
      closing ||
      (footer === undefined &&
        (headingTitle(line, index === firstHeading) !== undefined ||
          TASK_ITEM.test(line) ||
          BULLET.test(line) ||
          (TEXT_LINE.test(line) && !LIST_NUMBER.test(line))));
    if (!allowed) return yield* stop(`body line ${index + 1} is outside the grammar`);
  }

  let checklist: number | undefined;
  for (const [index, line] of lines.entries()) {
    const title = headingTitle(line, index === firstHeading);
    if (title === undefined) continue;
    if (checklist !== undefined)
      return yield* stop(`body line ${index + 1} is a heading after the Checklist heading`);
    if (title.trimEnd().toLowerCase() !== "checklist") continue;
    if (line !== "## Checklist")
      return yield* stop(`body line ${index + 1} is a second Checklist heading`);
    checklist = index;
  }
  if (checklist === undefined) return yield* stop("the body has no Checklist heading");
  const end = footer ?? lines.length;
  const items: Array<string> = [];
  for (let index = checklist + 1; index < end; index += 1) {
    const line = lines[index];
    if (line === "") continue;
    if (!TASK_ITEM.test(line)) return yield* stop(`Checklist line ${index + 1} is not a task item`);
    items.push(line.trimEnd());
  }
  if (items.join("\n") !== expected.join("\n"))
    return yield* stop("the Checklist items differ from the --checklist file");
  const unticked = items.findIndex((item) => !item.startsWith("- [x] "));
  if (unticked >= 0) return yield* stop(`Checklist item ${unticked + 1} is not ticked`);
  return items.length;
});

export const ruleGate = Effect.fn("plan.landing.ruleGate")(function* (
  target: Target,
  defaultBranch: string,
  required: RequiredCheck,
) {
  const again = yield* requiredCheck(target, defaultBranch);
  if (
    again.context !== required.context ||
    again.app !== required.app ||
    again.ruleset !== required.ruleset ||
    again.strict !== required.strict
  )
    return yield* stop(`the rules of ${defaultBranch} changed since gate 2`);
  if (again.strict !== true)
    return yield* stop(`the rule of ruleset ${String(again.ruleset)} is not strict`);
  return undefined;
});

export const rulesetGate = Effect.fn("plan.landing.rulesetGate")(function* (
  target: Target,
  rulesetId: unknown,
) {
  const ruleset = yield* restRead(target, `rulesets/${String(rulesetId)}`);
  const enforcement = displayed(at(ruleset, "enforcement"), "active");
  const bypass = displayed(at(ruleset, "current_user_can_bypass"), "never");
  if (enforcement !== "active" || bypass !== "never")
    return yield* stop(
      `ruleset ${String(rulesetId)} reads enforcement ${enforcement}, bypass ${bypass}`,
    );
  return undefined;
});

const bodyLines = (body: string): Array<string> => body.split(/\r?\n/);

const filingCheck = Effect.fn("plan.landing.filingCheck")(function* (
  target: Target,
  number: number,
) {
  const trust = yield* readTimelineTrust(target, number, "the filing read");
  if (trust.kind === "untrusted") return yield* stop(trust.message);
  const { trusted } = trust;

  const receipts = receiptsByPending(trusted);
  for (const comment of trusted) {
    const id = comment.fullDatabaseId;
    if (!comment.body.split(/\r\n|\r|\n/).some(isPendingFilingLine)) continue;
    const receipt = yield* attempt(() => boundReceipt(receipts(id), id));
    if (receipt === undefined) return yield* stop(`the pending response ${id} has no receipt`);
  }
  return undefined;
});

const identity = (node: unknown): string =>
  `${displayed(at(node, "repository", "nameWithOwner"), "").toLowerCase()}#${displayed(at(node, "number"), 0)}`;

export const dispositionsGate = Effect.fn("plan.landing.dispositionsGate")(function* (
  options: LandCheckArguments,
  bytes: { readonly exportFile: string; readonly results: string | undefined },
  target: Target,
) {
  const exported = yield* reviewedExport(options.exportFile, bytes.exportFile, options.blob);
  const exportLabel = "the reviewed export";
  const { issue } = yield* readSnapshot(options.number, { comments: true, parent: true });
  if (!contractVersion(issue.body))
    return yield* stop(`unreadable plan contract: #${issue.number}`);
  yield* attempt(() => checkPlanReceipt(issue, options.blob));
  const { nameWithOwner } = yield* currentRepository();
  const closures = yield* attempt(() =>
    bodyClosures(exported, exportLabel, options.number, nameWithOwner),
  );
  const gated = closures.length > 0;
  if (gated && (options.round === undefined || options.results === undefined))
    return yield* stop(
      `the reviewed export closes ${closures.join(", ")}, so the plan needs --round and --results`,
    );
  if (!gated && (options.round !== undefined || options.results !== undefined))
    return yield* stop(
      "the reviewed export closes no other issue, so the plan takes no --round or --results",
    );
  const live = yield* attempt(() =>
    bodyClosures(issue.body, `plan #${issue.number}`, options.number, nameWithOwner),
  );
  if ([...live].sort().join(" ") !== [...closures].sort().join(" "))
    return yield* stop(
      `the live Goal closes ${live.join(", ") || "no other issue"}, not ${closures.join(", ") || "no other issue"}`,
    );
  const digest = sha256Hex(issue.body);
  let counted = "";
  if (gated) {
    yield* filingCheck(target, options.number);
    const gate: GateArguments = {
      issue: String(options.number),
      exportFile: options.exportFile,
      head: options.head,
      blob: options.blob,
      round: Number(options.round),
      resultsFile: options.results,
    };
    const { results } = yield* replayDispositions(gate, {
      ...gate,
      exportFile: bytes.exportFile,
      resultsFile: bytes.results,
    });
    if (results === undefined) return yield* stop("the replay returned no results");
    const { outcomes } = results;
    const open = outcomes.filter((outcome) => outcome.kind === "open");
    if (open.length > 0)
      return yield* stop(
        `${open.length} of ${outcomes.length} IDs and parts open: ${open
          .map(
            (outcome) =>
              `${outcome.id} (${outcome.kind === "open" ? outcome.rows.join(", ") : ""})`,
          )
          .join(", ")}`,
      );
    counted = `${outcomes.length} of ${outcomes.length} IDs and parts fixed or rejected, `;
  }

  const linkAction = gated ? NEITHER : ASK;
  const read = yield* Effect.result(graphql(LINKED_ISSUES_QUERY, { pr: Number(options.pr) }));
  if (read._tag === "Failure") return yield* stop(read.failure.message, linkAction);
  const pull = at(read.success, "repository", "pullRequest");
  if (at(pull, "isMergeQueueEnabled") !== false)
    return yield* stop(`pull request ${options.pr} uses a merge queue`, linkAction);
  const nodes = list(at(pull, "closingIssuesReferences", "nodes"));
  const total = at(pull, "closingIssuesReferences", "totalCount");
  if (typeof total !== "number" || total >= 100 || total !== nodes.length)
    return yield* stop(
      `pull request ${options.pr} reads totalCount ${displayed(total, nodes.length)} for ${nodes.length} linked issues`,
      linkAction,
    );
  const expected = [`${target.nameWithOwner.toLowerCase()}#${options.number}`, ...closures];
  const linked = nodes.map(identity);
  if ([...linked].sort().join(" ") !== [...expected].sort().join(" "))
    return yield* stop(
      `pull request ${options.pr} links ${linked.join(", ")}, not ${expected.join(", ")}`,
      linkAction,
    );
  return {
    digest,
    line: gated
      ? `${counted}links ${expected.join(", ")}, no merge queue`
      : `ungated, links ${expected.join(", ")}, no merge queue`,
  };
});

export const targetGate = Effect.fn("plan.landing.targetGate")(function* (
  options: LandCheckArguments,
  defaultBranch: string,
) {
  const data = yield* graphql(TARGET_GATE_QUERY, { pr: Number(options.pr) });
  const repository = field(data, "repository");
  const pull = field(repository, "pullRequest");
  if (at(pull, "headRefOid") !== options.head)
    return yield* stop(
      `pull request ${options.pr} has head ${displayed(at(pull, "headRefOid"), options.head)}, not ${options.head}`,
      BACK,
    );
  if (at(pull, "baseRefOid") !== options.base)
    return yield* stop(
      `pull request ${options.pr} has base ${displayed(at(pull, "baseRefOid"), options.base)}, not ${options.base}`,
      BACK,
    );
  if (at(pull, "baseRefName") !== defaultBranch)
    return yield* stop(
      `pull request ${options.pr} has base branch ${displayed(at(pull, "baseRefName"), defaultBranch)}, not ${defaultBranch}`,
      BACK,
    );
  const current = at(repository, "defaultBranchRef", "name");
  if (current !== defaultBranch)
    return yield* stop(
      `the repository default is ${displayed(current, defaultBranch)}, not ${defaultBranch}`,
      BACK,
    );
  return undefined;
});

export const grantGate = Effect.fn("plan.landing.grantGate")(function* (
  options: LandCheckArguments,
  digest: string,
) {
  const { issue } = yield* readSnapshot(options.number, { comments: true, parent: true });
  if (sha256Hex(issue.body) !== digest)
    return yield* stop("the plan body changed after gate 6", NEITHER);
  const shown = yield* shownChangesOf(issue);
  const { body, number } = issue;

  if (shown.changes.includes("the body"))
    return yield* stop("the plan body changed after gate 6", NEITHER);
  if (shown.changes.length > 0) return yield* stop(changedWhileShown(number, shown.changes));
  const verified = bodyLines(body).filter((line) => line.startsWith("Verified grant:"));
  if (verified.length !== 1)
    return yield* stop(`the body holds ${verified.length} Verified grant lines`);
  const results = shown.plan.parsed.sections.get("Verification Results") ?? "";
  if (!bodyLines(results).includes(verified[0]))
    return yield* stop("the Verified grant line is outside Verification Results");
  const named = /^Verified grant: comment ([1-9][0-9]*), run start (.+)$/.exec(verified[0]);
  if (named === null) return yield* stop("the Verified grant line is malformed");
  if (named[1] !== options.grant.id)
    return yield* stop(
      `the Verified grant line names comment ${named[1]}, not ${options.grant.id}`,
    );
  const grantLine = `grant: in force (ultra-yolo) by comment ${options.grant.id}`;
  if (shown.grant.state.line !== grantLine)
    return yield* stop(`the plan reads "${shown.grant.state.line}", not "${grantLine}"`);
  const parent =
    options.parentGrant === undefined
      ? ""
      : ` parent comment ${options.parentGrant.id} sha256 ${options.parentGrant.hash}`;
  const authority = `authority: latest comment ${options.grant.id} sha256 ${options.grant.hash}${parent}`;
  if (shown.authority !== authority)
    return yield* stop(`the plan reads "${shown.authority}", not "${authority}"`);
  return grantLine.slice("grant: ".length);
});
