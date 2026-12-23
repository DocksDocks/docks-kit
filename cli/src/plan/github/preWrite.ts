import { Effect, Schema } from "effect";

import { isPhaseLabel, token } from "../core";
import {
  field,
  GraphqlError,
  PlanRefusal,
  type Closer,
  type IssueSummary,
  type PlanIssue,
  type PullRequestNode,
} from "../types";
import {
  Connection,
  ISSUE_SUMMARY_FIELDS,
  LabelName,
  associatedNodes,
  graphql,
  issueConnectionSelection,
  issueNodes,
  issueSummaries,
  malformed,
  pullRequestNodes,
} from "./pagination";
import { hasNextPage, latestCloser, latestClosureSelection } from "./snapshots";

export const PreWriteActor = Schema.Struct({
  id: Schema.NonEmptyString,
  login: Schema.optionalKey(Schema.Unknown),
});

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
export const decodePreWriteActors = malformed(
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

export const decodeStoredLabels = malformed(Schema.Array(LabelName), "labels");
export const CHANGED_REMOTELY = "plan issue changed remotely; re-read and retry";

export const phaseLabels = (labels: ReadonlyArray<{ readonly name: string }>): Array<string> =>
  [...new Set(labels.map((label) => token(label.name)).filter(isPhaseLabel))].sort();

export const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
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
