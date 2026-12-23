import { randomUUID } from "node:crypto";
import path from "node:path";

import { Effect, Predicate, Schema } from "effect";

import type { FileError } from "../../fileOperation";
import { isPhaseLabel, token } from "../core";
import { graphqlData, parseJson, runGh } from "../ghClient";
import { stateDirectory } from "../repository";
import { PlanFiles } from "../services";
import {
  field,
  GhError,
  GraphqlError,
  PlanRefusal,
  type Closer,
  type IssueSummary,
  type PlanIssue,
  type PullRequestNode,
  type WritablePlanIssue,
} from "../types";
import {
  Connection,
  ISSUE_SUMMARY_FIELDS,
  LabelName,
  LabelWithId,
  PAGE_INFO,
  associatedNodes,
  decodeWith,
  graphql,
  issueConnectionSelection,
  issueNodes,
  issueSummaries,
  malformed,
  pullRequestNodes,
} from "./pagination";
import { currentRepository, hasNextPage, latestCloser, latestClosureSelection } from "./snapshots";

const STORED_ISSUE_FIELDS = `body state stateReason labels(first:100){nodes{name} ${PAGE_INFO}} assignedActors(first:100){nodes{... on Actor{login} ... on Node{id}} ${PAGE_INFO}}`;

const PreWriteActor = Schema.Struct({
  id: Schema.NonEmptyString,
  login: Schema.optionalKey(Schema.Unknown),
});
const StoredIssue = Schema.Struct({
  body: Schema.String,
  state: Schema.String,
  stateReason: Schema.NullOr(Schema.String),
  labels: Schema.Struct({ nodes: Schema.Array(Schema.Unknown) }),
  assignedActors: Schema.Struct({
    nodes: Schema.Array(PreWriteActor),
  }),
});
const RestIssue = Schema.Struct({ id: Schema.Int });

export type QualifyingClosureCheck =
  | {
      readonly kind: "pullRequest";
      readonly expected: PullRequestNode;
      readonly onMismatch: string;
    }
  | {
      readonly kind: "commit";
      readonly oid: string;
      readonly expected: PullRequestNode;
      readonly onMismatch: string;
    };

export interface PreWriteOptions {
  readonly children?: boolean;
  readonly closure?: boolean;
  readonly verifyQualifyingClosure?: QualifyingClosureCheck;
}

export interface PreWriteRead {
  readonly id: string;
  readonly body: string;
  readonly state: string;
  readonly stateReason: string | null;
  readonly labels: ReadonlyArray<string>;
  readonly assignees: ReadonlyArray<{ readonly id: string; readonly login?: unknown }>;
  readonly children: ReadonlyArray<IssueSummary>;
  readonly closeEvent: PlanIssue["closeEvent"];
}

const decodeGraphqlPreWrite = malformed(
  Schema.Struct({
    id: Schema.NonEmptyString,
    body: Schema.String,
    state: Schema.String,
    stateReason: Schema.NullOr(Schema.String),
  }),
  "plan issue",
);
const decodePreWriteActors = malformed(
  Schema.Array(PreWriteActor),
  "plan issue labels or assignees",
);
const decodeLabelConnection = malformed(Connection, "labels");
const decodeActorConnection = malformed(Connection, "assignedActors");
const decodeFirstLabels = malformed(Schema.Struct({ nodes: Schema.Array(LabelName) }), "labels");

const preWriteActorsRefusal = (number: number): PlanRefusal =>
  new PlanRefusal({
    message: `plan #${number} has more than 100 assignees and cannot be verified in a single GraphQL read before write; reduce them to 100 or fewer and retry`,
  });

const decodeAssociatedConnection = malformed(Connection, "associated pull requests");

const samePullRequestIdentity = (
  candidate: {
    readonly number: number;
    readonly repository: { readonly nameWithOwner: string };
  },
  expected: {
    readonly number: number;
    readonly repository: { readonly nameWithOwner: string };
  },
): boolean =>
  candidate.number === expected.number &&
  candidate.repository.nameWithOwner === expected.repository.nameWithOwner;

export const sameQualifyingPullRequest = (left: PullRequestNode, right: PullRequestNode): boolean =>
  samePullRequestIdentity(left, right) &&
  left.url === right.url &&
  left.state === right.state &&
  left.mergedAt === right.mergedAt &&
  left.baseRefName === right.baseRefName;

const hasQualifyingPullRequest = (
  nodes: ReadonlyArray<PullRequestNode>,
  expected: PullRequestNode,
): "matched" | "mismatch" | "absent" => {
  const matches = nodes.filter((candidate) => samePullRequestIdentity(candidate, expected));
  if (matches.length === 0) return "absent";
  return matches.every((candidate) => sameQualifyingPullRequest(candidate, expected))
    ? "matched"
    : "mismatch";
};

const closerKey = (closer: Closer | null | undefined): string => {
  if (closer === undefined) return "none";
  if (closer === null) return "null";
  if (closer.__typename === "PullRequest")
    return `pr:${JSON.stringify([closer.repository.nameWithOwner, closer.number, closer.url])}`;
  if (closer.__typename === "Commit") return `commit:${closer.oid}`;
  return "other";
};

export const sameCloseEvent = (
  left: PlanIssue["closeEvent"],
  right: PlanIssue["closeEvent"],
): boolean =>
  left?.id === right?.id &&
  left?.createdAt === right?.createdAt &&
  closerKey(left?.closer) === closerKey(right?.closer);

type CommitAssociationPage =
  | { readonly kind: "verified" }
  | {
      readonly kind: "paginated";
      readonly commit: Extract<Closer, { readonly __typename: "Commit" }>;
      readonly endCursor: string;
    };

const verifyPullRequestEvidence = Effect.fn("plan.verifyPullRequestEvidence")(function* (
  closeEvent: PlanIssue["closeEvent"],
  check: Extract<QualifyingClosureCheck, { readonly kind: "pullRequest" }>,
  mismatchMessage: string = check.onMismatch,
) {
  const closer = closeEvent?.closer;
  if (closer?.__typename !== "PullRequest" || !sameQualifyingPullRequest(closer, check.expected))
    return yield* new PlanRefusal({ message: mismatchMessage });
  return undefined;
});

const inspectCommitPullRequests = Effect.fn("plan.inspectCommitPullRequests")(function* (
  closeEvent: PlanIssue["closeEvent"],
  check: Extract<QualifyingClosureCheck, { readonly kind: "commit" }>,
  mismatchMessage: string = check.onMismatch,
) {
  const closer = closeEvent?.closer;
  if (closer?.__typename !== "Commit" || closer.oid !== check.oid)
    return yield* new PlanRefusal({ message: mismatchMessage });
  const connection = yield* decodeAssociatedConnection(closer.associatedPullRequests);
  const cursor = connection.pageInfo.endCursor;
  if (connection.pageInfo.hasNextPage && (cursor === null || !cursor))
    return yield* new GraphqlError({
      message: "gh api graphql returned malformed associated pull requests cursor",
    });
  const prs = yield* pullRequestNodes(connection.nodes);
  const status = hasQualifyingPullRequest(prs, check.expected);
  if (status === "mismatch") return yield* new PlanRefusal({ message: mismatchMessage });
  if (status === "matched") return { kind: "verified" } satisfies CommitAssociationPage;
  if (!connection.pageInfo.hasNextPage || cursor === null || !cursor)
    return yield* new PlanRefusal({ message: mismatchMessage });
  return {
    kind: "paginated",
    commit: closer,
    endCursor: cursor,
  } satisfies CommitAssociationPage;
});

const verifyCommitEvidenceOnPage = Effect.fn("plan.verifyCommitEvidenceOnPage")(function* (
  closeEvent: PlanIssue["closeEvent"],
  check: Extract<QualifyingClosureCheck, { readonly kind: "commit" }>,
  hydratedCursor: string | undefined,
  mismatchMessage: string,
) {
  const page = yield* inspectCommitPullRequests(closeEvent, check, mismatchMessage);
  if (
    page.kind === "paginated" &&
    (hydratedCursor === undefined || page.endCursor !== hydratedCursor)
  )
    return yield* new PlanRefusal({ message: mismatchMessage });
  return page;
});

interface ParentFacts {
  readonly id: string;
  readonly body: string;
  readonly state: string;
  readonly stateReason: string | null;
  readonly assignees: ReadonlyArray<{ readonly id: string; readonly login?: unknown }>;
  readonly closeEvent: PlanIssue["closeEvent"];
}

const sameActors = (
  left: ReadonlyArray<{ readonly id: string; readonly login?: unknown }>,
  right: ReadonlyArray<{ readonly id: string; readonly login?: unknown }>,
): boolean =>
  left.length === right.length &&
  left.every(
    (entry, index) => entry.id === right[index]?.id && entry.login === right[index]?.login,
  );

const sameParentFacts = (left: ParentFacts, right: ParentFacts): boolean =>
  left.id === right.id &&
  left.body === right.body &&
  left.state === right.state &&
  left.stateReason === right.stateReason &&
  sameActors(left.assignees, right.assignees) &&
  sameCloseEvent(left.closeEvent, right.closeEvent);

const decodeStored = malformed(StoredIssue, "stored plan issue");
const decodeStoredLabels = malformed(Schema.Array(LabelName), "labels");
const CHANGED_REMOTELY = "plan issue changed remotely; re-read and retry";

const phaseLabels = (labels: ReadonlyArray<{ readonly name: string }>): Array<string> =>
  [...new Set(labels.map((label) => token(label.name)).filter(isPhaseLabel))].sort();

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((entry, index) => entry === b[index]);

const readParentPass = Effect.fn("plan.readParentPass")(function* (
  number: number,
  includeClosure: boolean,
  closureCheck?: QualifyingClosureCheck,
  hydratedCommitCursor?: string,
) {
  const closureSelection = includeClosure
    ? ` ${latestClosureSelection(closureCheck?.kind === "commit")}`
    : "";
  const governingFields = `id body state stateReason ${issueConnectionSelection("labels", "name", "", true)} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")}${closureSelection}`;
  const firstPageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){${governingFields}}}}`;
  const nextPageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){firstLabels:labels(first:100){nodes{name}} ${governingFields}}}}`;
  const labels: Array<string> = [];
  const seen = new Set<string>();
  let firstFacts: ParentFacts | undefined;
  let firstPageLabels: ReadonlyArray<string> | undefined;
  let after: string | undefined;
  let stillHydrated = hydratedCommitCursor !== undefined;
  for (;;) {
    const raw = field(
      field(
        yield* graphql(
          after === undefined ? firstPageQuery : nextPageQuery,
          after === undefined ? { number } : { number, after },
        ),
        "repository",
      ),
      "issue",
    );
    const read = yield* decodeGraphqlPreWrite(raw);
    const labelConnection = yield* decodeLabelConnection(field(raw, "labels"));
    const actorConnection = yield* decodeActorConnection(field(raw, "assignedActors"));
    if (actorConnection.pageInfo.hasNextPage) return yield* preWriteActorsRefusal(number);
    const pageLabels = (yield* decodeStoredLabels(labelConnection.nodes)).map(
      (label) => label.name,
    );
    const assignees = yield* decodePreWriteActors(actorConnection.nodes);
    const closeEvent = includeClosure
      ? yield* latestCloser(field(raw, "latestClosure"))
      : undefined;
    if (closureCheck !== undefined) {
      if (closureCheck.kind === "pullRequest") {
        yield* verifyPullRequestEvidence(closeEvent, closureCheck, CHANGED_REMOTELY);
      } else {
        const page = yield* verifyCommitEvidenceOnPage(
          closeEvent,
          closureCheck,
          stillHydrated ? hydratedCommitCursor : undefined,
          CHANGED_REMOTELY,
        );
        if (page.kind === "verified") stillHydrated = false;
      }
    }
    const facts: ParentFacts = {
      id: read.id,
      body: read.body,
      state: read.state,
      stateReason: read.stateReason,
      assignees,
      closeEvent,
    };
    if (firstFacts === undefined || firstPageLabels === undefined) {
      firstFacts = facts;
      firstPageLabels = pageLabels;
    } else {
      const firstLabels = (yield* decodeFirstLabels(field(raw, "firstLabels"))).nodes.map(
        (label) => label.name,
      );
      if (!sameParentFacts(firstFacts, facts) || !sameList(firstPageLabels, firstLabels))
        return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
    }
    labels.push(...pageLabels);
    if (!labelConnection.pageInfo.hasNextPage) return { ...firstFacts, labels, stillHydrated };
    const cursor = labelConnection.pageInfo.endCursor;
    if (cursor === null || !cursor || seen.has(cursor))
      return yield* new GraphqlError({
        message: "gh api graphql returned malformed labels cursor",
      });
    seen.add(cursor);
    after = cursor;
  }
});

const readVerifiedParent = Effect.fn("plan.readVerifiedParent")(function* (
  number: number,
  includeClosure: boolean,
  children: ReadonlyArray<IssueSummary>,
  closureCheck?: QualifyingClosureCheck,
  hydratedCommitCursor?: string,
) {
  const pass1 = yield* readParentPass(number, includeClosure, closureCheck, hydratedCommitCursor);
  const pass2 = yield* readParentPass(
    number,
    includeClosure,
    closureCheck,
    pass1.stillHydrated ? hydratedCommitCursor : undefined,
  );
  if (!sameParentFacts(pass1, pass2) || !sameList(pass1.labels, pass2.labels))
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  const fresh: PreWriteRead = {
    id: pass2.id,
    body: pass2.body,
    state: pass2.state,
    stateReason: pass2.stateReason,
    labels: pass2.labels,
    assignees: pass2.assignees,
    children,
    closeEvent: pass2.closeEvent,
  };
  return fresh;
});

const readPreWriteOnce = Effect.fn("plan.readPreWriteOnce")(function* (
  number: number,
  options: PreWriteOptions,
) {
  const includeClosure = options.closure === true || options.verifyQualifyingClosure !== undefined;
  const query = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")}${options.children ? ` ${issueConnectionSelection("subIssues", ISSUE_SUMMARY_FIELDS)}` : ""}${includeClosure ? ` ${latestClosureSelection(options.verifyQualifyingClosure?.kind === "commit")}` : ""}}}}`;
  const raw = field(field(yield* graphql(query, { number }), "repository"), "issue");
  const read = yield* decodeGraphqlPreWrite(raw);
  const labelConnection = yield* decodeLabelConnection(field(raw, "labels"));
  const actorConnection = yield* decodeActorConnection(field(raw, "assignedActors"));
  const labelsPaginated = labelConnection.pageInfo.hasNextPage;
  const actorsPaginated = actorConnection.pageInfo.hasNextPage;
  if (actorsPaginated)
    return {
      result: undefined,
      facts: undefined,
      children: [] as ReadonlyArray<IssueSummary>,
      labelsPaginated,
      actorsPaginated,
      childrenPaginated: false,
    };
  const rawChildren = options.children ? field(raw, "subIssues") : undefined;
  let childrenPaginated = hasNextPage(rawChildren);
  let children: ReadonlyArray<IssueSummary> = [];
  if (options.children) {
    const childNodes = yield* issueNodes(number, rawChildren, "subIssues", ISSUE_SUMMARY_FIELDS);
    if (childNodes.some((node) => hasNextPage(field(node, "labels")))) childrenPaginated = true;
    children = yield* issueSummaries(childNodes, "sub-issues");
  }
  const actorNodes = yield* decodePreWriteActors(actorConnection.nodes);
  const closeEvent = includeClosure ? yield* latestCloser(field(raw, "latestClosure")) : undefined;
  const facts: ParentFacts = {
    id: read.id,
    body: read.body,
    state: read.state,
    stateReason: read.stateReason,
    assignees: actorNodes,
    closeEvent,
  };
  if (labelsPaginated)
    return {
      result: undefined,
      facts,
      children,
      labelsPaginated,
      actorsPaginated: false,
      childrenPaginated,
    };
  const labelNames = (yield* decodeStoredLabels(labelConnection.nodes)).map((label) => label.name);
  const result: PreWriteRead = {
    ...facts,
    labels: labelNames,
    children,
  };
  return { result, facts, children, labelsPaginated, actorsPaginated: false, childrenPaginated };
});

export const preWriteIssue = Effect.fn("plan.preWriteIssue")(function* (
  number: number,
  options: PreWriteOptions = {},
) {
  const includeClosure = options.closure === true || options.verifyQualifyingClosure !== undefined;
  const first = yield* readPreWriteOnce(number, options);
  if (first.actorsPaginated || first.facts === undefined)
    return yield* preWriteActorsRefusal(number);
  const closureCheck = options.verifyQualifyingClosure;
  let hydratedCommitCursor: string | undefined;
  if (closureCheck !== undefined) {
    if (closureCheck.kind === "pullRequest") {
      yield* verifyPullRequestEvidence(first.facts.closeEvent, closureCheck);
    } else {
      const firstAssociation = yield* inspectCommitPullRequests(
        first.facts.closeEvent,
        closureCheck,
      );
      if (firstAssociation.kind === "paginated") {
        const hydrated = yield* pullRequestNodes(yield* associatedNodes(firstAssociation.commit));
        if (hasQualifyingPullRequest(hydrated, closureCheck.expected) !== "matched")
          return yield* new PlanRefusal({ message: closureCheck.onMismatch });
        hydratedCommitCursor = firstAssociation.endCursor;
      }
    }
  }
  const commitPaginated = hydratedCommitCursor !== undefined;
  if (first.labelsPaginated || first.result === undefined) {
    const verified = yield* readVerifiedParent(
      number,
      includeClosure,
      first.children,
      closureCheck,
      hydratedCommitCursor,
    );
    if (commitPaginated && !sameParentFacts(first.facts, verified))
      return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
    return verified;
  }
  if (!first.childrenPaginated && !commitPaginated) return first.result;
  const parentQuery = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")}${includeClosure ? ` ${latestClosureSelection(closureCheck?.kind === "commit")}` : ""}}}}`;
  const raw = field(field(yield* graphql(parentQuery, { number }), "repository"), "issue");
  const read = yield* decodeGraphqlPreWrite(raw);
  const labelConnection = yield* decodeLabelConnection(field(raw, "labels"));
  const actorConnection = yield* decodeActorConnection(field(raw, "assignedActors"));
  if (actorConnection.pageInfo.hasNextPage) return yield* preWriteActorsRefusal(number);
  if (labelConnection.pageInfo.hasNextPage) {
    if (commitPaginated) return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
    return yield* readVerifiedParent(
      number,
      includeClosure,
      first.children,
      closureCheck,
      hydratedCommitCursor,
    );
  }
  const labelNames = (yield* decodeStoredLabels(labelConnection.nodes)).map((label) => label.name);
  const actorNodes = yield* decodePreWriteActors(actorConnection.nodes);
  const closeEvent = includeClosure ? yield* latestCloser(field(raw, "latestClosure")) : undefined;
  if (closureCheck !== undefined) {
    if (closureCheck.kind === "pullRequest") {
      yield* verifyPullRequestEvidence(closeEvent, closureCheck, closureCheck.onMismatch);
    } else {
      yield* verifyCommitEvidenceOnPage(
        closeEvent,
        closureCheck,
        hydratedCommitCursor,
        commitPaginated ? CHANGED_REMOTELY : closureCheck.onMismatch,
      );
    }
  }
  const fresh: PreWriteRead = {
    id: read.id,
    body: read.body,
    state: read.state,
    stateReason: read.stateReason,
    labels: labelNames,
    assignees: actorNodes,
    children: first.children,
    closeEvent,
  };
  if (
    commitPaginated &&
    (!sameParentFacts(first.facts, fresh) || !sameList(first.result.labels, fresh.labels))
  )
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  return fresh;
});

const decodeCreatedLabel = malformed(LabelWithId, "repository labels");

export const addComment = Effect.fn("plan.addComment")(function* (issueId: string, body: string) {
  return yield* graphqlData([
    "-f",
    "query=mutation($issue:ID!,$body:String!){addComment(input:{subjectId:$issue,body:$body}){clientMutationId}}",
    "-f",
    `issue=${issueId}`,
    "-f",
    `body=${body}`,
  ]);
});

export const closeIssue = Effect.fn("plan.closeIssue")(function* (
  nameWithOwner: string,
  number: number,
  reason: "completed" | "not planned",
  comment: string | undefined,
) {
  yield* runGh([
    "issue",
    "close",
    String(number),
    "--reason",
    reason,
    ...(comment === undefined ? [] : ["--comment", comment]),
    "--repo",
    nameWithOwner,
  ]);
});

export const createdLabelId = Effect.fn("plan.createdLabelId")(function* (name: string) {
  const { nameWithOwner } = yield* currentRepository();
  yield* runGh(["label", "create", name, "--repo", nameWithOwner]);
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){label(name:${JSON.stringify(name)}){name id}}}`;
  const label = yield* decodeCreatedLabel(
    field(field(yield* graphql(query), "repository"), "label"),
  );
  if (token(label.name) !== name)
    return yield* new GraphqlError({
      message: "gh api graphql returned malformed repository labels",
    });
  return label.id;
});

export const withBodyFile = <A, E, R>(
  body: string,
  use: (file: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | FileError, R | PlanFiles> =>
  Effect.acquireUseRelease(
    stateDirectory().pipe(
      Effect.map((directory) => path.join(directory, `body-${process.pid}-${randomUUID()}.md`)),
    ),
    (file) =>
      PlanFiles.use((files) => files.createExclusive(file, body, 0o600)).pipe(
        Effect.andThen(use(file)),
      ),
    (file) => PlanFiles.use((files) => files.remove(file)),
  );

export interface IssueWrite {
  readonly body?: string;
  readonly add?: string;
  readonly remove?: ReadonlyArray<string>;
  readonly labelIds?: ReadonlyMap<string, string | null>;
  readonly state?: string;
  readonly stateReason?: string | null;
  readonly phases?: ReadonlyArray<string>;
  readonly verify?: boolean;
}

interface MutationField {
  readonly mutation: string;
  readonly input: string;
  readonly payload: "issue" | "labelable";
}

export interface ExpectedIssue {
  readonly state?: string;
  readonly stateReason?: string | null;
  readonly phases?: ReadonlyArray<string>;
  readonly base?: boolean;
}

export const refuseChangedIssue = Effect.fn("plan.refuseChangedIssue")(function* (
  issue: WritablePlanIssue,
  current: PreWriteRead,
  {
    state = issue.state,
    stateReason = issue.stateReason,
    phases = phaseLabels(issue.labels),
    base = false,
  }: ExpectedIssue = {},
) {
  const names = current.labels;
  const closed = state.toUpperCase() === "CLOSED";
  const reason = (value: string | null | undefined): string => {
    const text = String(value);
    return Predicate.isNullish(value) ? "" : text.toUpperCase();
  };
  if (
    current.body !== issue.body ||
    current.state.toUpperCase() !== state.toUpperCase() ||
    (closed && reason(current.stateReason) !== reason(stateReason)) ||
    ((base || !closed) && !names.some((name) => token(name) === "plan")) ||
    !sameList(phaseLabels(names.map((name) => ({ name }))), [...phases].sort())
  )
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  const owners = new Set(issue.assignees.map((owner) => owner.login));
  const { viewer, claim } = issue;
  const foreign = current.assignees.find(
    (owner) =>
      !(claim === "pending" && owner.id === viewer.id) &&
      !(
        Predicate.isString(owner.login) &&
        (owners.has(owner.login) || owner.login === viewer.login)
      ),
  );
  if (foreign)
    return yield* new PlanRefusal({
      message: `plan #${issue.number} is owned by ${String(foreign.login)}`,
    });
  if (owners.size > 0 && current.assignees.length === 0)
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });

  if (claim === "confirmed" && !current.assignees.some((owner) => owner.login === viewer.login))
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  return current;
});

export const writeIssueIfUnchanged = Effect.fn("plan.writeIssueIfUnchanged")(function* (
  issue: WritablePlanIssue,
  { body, add, remove = [], labelIds, state, stateReason, phases, verify = false }: IssueWrite = {},
) {
  const claims = issue.claim === "pending";
  const sends = body !== undefined || !!add || remove.length > 0 || claims;
  if (!sends && !verify) return undefined;
  const addId = add ? (labelIds?.get(add) ?? (yield* createdLabelId(add))) : undefined;
  const current = yield* refuseChangedIssue(issue, yield* preWriteIssue(issue.number), {
    ...(state && { state }),
    ...(stateReason !== undefined && { stateReason }),
    ...(phases && { phases }),
  });
  const removed = new Set(remove.map(token));
  const removeIds = issue.labels
    .filter((label) => removed.has(token(label.name)))
    .map((label) => label.id);
  if (body === undefined && addId === undefined && removeIds.length === 0 && !claims)
    return undefined;
  const idLists: Array<readonly [string, ReadonlyArray<string>]> = [];
  const fields: Array<MutationField> = [];
  if (body !== undefined || claims) {
    const input = ["id:$issue"];
    if (body !== undefined) input.push("body:$body");
    if (claims) {
      idLists.push([
        "assignees",
        [...new Set([...current.assignees.map((owner) => owner.id), issue.viewer.id])],
      ]);
      input.push("assigneeIds:$assignees");
    }
    fields.push({ mutation: "updateIssue", input: input.join(","), payload: "issue" });
  }
  if (addId !== undefined) {
    idLists.push(["add", [addId]]);
    fields.push({
      mutation: "addLabelsToLabelable",
      input: "labelableId:$issue,labelIds:$add",
      payload: "labelable",
    });
  }
  if (removeIds.length) {
    idLists.push(["remove", removeIds]);
    fields.push({
      mutation: "removeLabelsFromLabelable",
      input: "labelableId:$issue,labelIds:$remove",
      payload: "labelable",
    });
  }
  const declarations = [
    "$issue:ID!",
    ...(body === undefined ? [] : ["$body:String!"]),
    ...idLists.map(([name]) => `$${name}:[ID!]!`),
  ];
  const selections = fields.map(({ mutation, input, payload }, index) => {
    const stored =
      payload === "issue"
        ? `issue{${STORED_ISSUE_FIELDS}}`
        : `labelable{... on Issue{${STORED_ISSUE_FIELDS}}}`;
    return `${mutation}(input:{${input}}){${index === fields.length - 1 ? stored : "clientMutationId"}}`;
  });
  const send = (bodyFile?: string) =>
    graphqlData([
      "-f",
      `query=mutation(${declarations.join(",")}){${selections.join(" ")}}`,
      "-f",
      `issue=${current.id}`,
      ...(bodyFile === undefined ? [] : ["-F", `body=@${bodyFile}`]),
      ...idLists.flatMap(([name, ids]) => ids.flatMap((id) => ["-f", `${name}[]=${id}`])),
    ]);
  const data = body === undefined ? yield* send() : yield* withBodyFile(body, send);
  const last = fields[fields.length - 1];
  const rawStored = field(field(data, last.mutation), last.payload);
  const stored = yield* decodeStored(rawStored);
  if (body !== undefined && stored.body !== body)
    return yield* new PlanRefusal({ message: "plan issue body differs after edit" });
  const storedAssignees = yield* decodePreWriteActors(
    yield* issueNodes(
      issue.number,
      field(rawStored, "assignedActors"),
      "assignedActors",
      "... on Actor{login} ... on Node{id}",
    ),
  );
  if (claims) {
    if (!storedAssignees.some((owner) => owner.id === issue.viewer.id))
      return yield* new PlanRefusal({
        message: "plan issue claim did not land; re-read and retry",
      });
    issue.claim = "confirmed";
  }
  const storedLabels = yield* decodeStoredLabels(
    yield* issueNodes(issue.number, field(rawStored, "labels"), "labels", "name"),
  );
  const before = phases ?? phaseLabels(issue.labels);
  const expected = phaseLabels([
    ...before.filter((label) => !removed.has(label)).map((name) => ({ name })),
    ...(add ? [{ name: add }] : []),
  ]);
  if (!sameList(phaseLabels(storedLabels), expected))
    return yield* new PlanRefusal({ message: "plan issue labels differ after edit" });
  if (verify) {
    const expectedState = (state ?? issue.state).toUpperCase();
    const expectedReason = stateReason !== undefined ? stateReason : issue.stateReason;
    const closed = expectedState === "CLOSED";
    const reasonText = (value: string | null | undefined): string =>
      Predicate.isNullish(value) ? "" : value.toUpperCase();
    if (
      stored.body !== (body ?? issue.body) ||
      stored.state.toUpperCase() !== expectedState ||
      (closed && reasonText(stored.stateReason) !== reasonText(expectedReason)) ||
      (!closed && !storedLabels.some((label) => token(label.name) === "plan"))
    )
      return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
    const owners = new Set(issue.assignees.map((owner) => owner.login));
    const foreign = storedAssignees.find(
      (owner) =>
        !(
          Predicate.isString(owner.login) &&
          (owners.has(owner.login) || owner.login === issue.viewer.login)
        ),
    );
    if (foreign)
      return yield* new PlanRefusal({
        message: `plan #${issue.number} is owned by ${String(foreign.login)}`,
      });
    if (
      (owners.size > 0 && storedAssignees.length === 0) ||
      (issue.claim === "confirmed" &&
        !storedAssignees.some((owner) => owner.login === issue.viewer.login))
    )
      return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  }
  return storedAssignees.map((owner) => owner.id);
});

const decodeRestIssue = decodeWith(
  RestIssue,
  () => new GhError({ message: "gh api returned a malformed issue" }),
);

export const linkSubIssue = Effect.fn("plan.linkSubIssue")(
  function* (parent: number, number: number) {
    const { nameWithOwner } = yield* currentRepository();
    const child = yield* decodeRestIssue(
      yield* parseJson(yield* runGh(["api", `repos/${nameWithOwner}/issues/${number}`]), "gh api"),
    );
    yield* runGh([
      "api",
      `repos/${nameWithOwner}/issues/${parent}/sub_issues`,
      "--method",
      "POST",
      "-F",
      `sub_issue_id=${child.id}`,
    ]);
  },
  (effect, parent, number) =>
    Effect.mapError(
      effect,
      (error) =>
        new GhError({
          message: `plan #${number} was created, but its link to parent #${parent} failed: ${error.message}`,
        }),
    ),
);
