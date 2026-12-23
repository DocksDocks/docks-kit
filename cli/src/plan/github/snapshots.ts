import { Effect, Schema } from "effect";

import { PLAN_LABELS, token } from "../core";
import { PlanRepository } from "../services";
import {
  field,
  GraphqlError,
  PlanRefusal,
  type Closer,
  type IssueComment,
  type LabelNode,
  type ParentLink,
  type PlanIssue,
  type RepositoryInfo,
  type WritablePlanIssue,
} from "../types";
import {
  ASSIGNEE_FIELDS,
  Assignee,
  DefaultBranch,
  ISSUE_LABEL_FIELDS,
  ISSUE_SUMMARY_FIELDS,
  LabelName,
  LabelWithId,
  PULL_REQUEST_CONNECTION,
  PULL_REQUEST_FIELDS,
  ParsableTime,
  RepositoryName,
  decodeLogin,
  graphql,
  issueConnectionSelection,
  issueNodes,
  issueSummaries,
  malformed,
  pullRequestNodes,
} from "./pagination";

const REPOSITORY_LABELS = PLAN_LABELS.map(
  (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name id}`,
).join(" ");

const REPOSITORY_LABEL_NAMES = PLAN_LABELS.map(
  (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name}`,
).join(" ");

const COMMENT_FIELDS = "fullDatabaseId body createdAt author{login}";
const LABELED_EVENT_FIELDS = "... on LabeledEvent{label{name}}";
const CLOSED_EVENT_IDENTITY_FIELDS = `... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{${PULL_REQUEST_FIELDS}} ... on Commit{oid}}}`;
const CLOSED_EVENT_FIELDS = `... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{${PULL_REQUEST_FIELDS}} ... on Commit{oid associatedPullRequests(first:100){${PULL_REQUEST_CONNECTION}}}}}`;

export const latestClosureSelection = (withAssociations: boolean): string =>
  `latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${withAssociations ? CLOSED_EVENT_FIELDS : CLOSED_EVENT_IDENTITY_FIELDS}}}`;

const CommitFields = Schema.Struct({
  oid: Schema.NonEmptyString,
  associatedPullRequests: Schema.optionalKey(Schema.Unknown),
});
const ClosedEvent = Schema.Struct({
  id: Schema.NonEmptyString,
  createdAt: ParsableTime,
  closer: Schema.NullOr(Schema.Struct({ __typename: Schema.NonEmptyString })),
});
const OptionalLabel = Schema.NullOr(LabelWithId);
const CommentFields = Schema.Struct({
  fullDatabaseId: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)),
  body: Schema.String,
  createdAt: ParsableTime,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
});
const LabeledEvent = Schema.Struct({ label: LabelName });
const ParentFields = Schema.NullOr(
  Schema.Struct({ number: Schema.Int, repository: RepositoryName }),
);
const IssueFields = Schema.Struct({
  number: Schema.Finite,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  stateReason: Schema.NullOr(Schema.String),
  url: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
const RepositoryFields = Schema.Struct({
  nameWithOwner: Schema.String.check(Schema.isPattern(/^[^/]+\/[^/]+$/)),
  visibility: Schema.String,
});

export interface SnapshotConnections {
  readonly labelLookup?: boolean;
  readonly comments?: boolean;
  readonly history?: boolean;
  readonly defaultBranch?: boolean;
  readonly closure?: boolean | "associations";
  readonly children?: boolean;
  readonly parent?: boolean;
}

export interface SnapshotOptions extends SnapshotConnections {
  readonly acting?: boolean;
  readonly namesOnly?: boolean;
}

interface RepositoryLabels {
  readonly labelIds: ReadonlyMap<string, string | null> | undefined;
  readonly missingLabels: ReadonlyArray<string>;
}

interface RepositorySnapshot extends RepositoryLabels {
  readonly login: string | undefined;
}

interface IssueSnapshot extends RepositorySnapshot {
  readonly issue: PlanIssue;
}

interface WriteSnapshot extends RepositoryLabels {
  readonly issue: PlanIssue;
  readonly viewer: WritablePlanIssue["viewer"];
}

const decodeClosure = malformed(
  Schema.Struct({ nodes: Schema.Array(Schema.Unknown) }),
  "latest closure",
);
const decodeClosedEvent = malformed(ClosedEvent, "latest closure");
const decodeCommit = malformed(CommitFields, "closing commit");

export const hasNextPage = (connection: unknown): boolean =>
  field(field(connection, "pageInfo"), "hasNextPage") === true;

export const latestCloser = Effect.fn("plan.latestCloser")(function* (latestClosure: unknown) {
  const { nodes } = yield* decodeClosure(latestClosure);
  if (nodes.length > 1)
    return yield* new GraphqlError({ message: "gh api graphql returned malformed latest closure" });
  if (nodes.length === 0) return undefined;
  const event = yield* decodeClosedEvent(nodes[0]);
  const rawCloser = field(nodes[0], "closer");
  let closer: Closer | null = null;
  if (event.closer?.__typename === "PullRequest")
    closer = { __typename: "PullRequest", ...(yield* pullRequestNodes([rawCloser]))[0] };
  else if (event.closer?.__typename === "Commit")
    closer = { __typename: "Commit", ...(yield* decodeCommit(rawCloser)) };
  else if (event.closer) closer = { __typename: "Other" };
  return { id: event.id, closer, createdAt: event.createdAt };
});

type ViewerFields = "" | "login" | "login id";
type LabelSelection = "none" | "names" | "ids";

function snapshotQuery(
  number: number | undefined,
  options: SnapshotConnections,
  viewerFields: ViewerFields,
  labelSelection: LabelSelection,
): string {
  const issueFields =
    number === undefined
      ? ""
      : [
          "number title body state stateReason url createdAt updatedAt",
          issueConnectionSelection("labels", ISSUE_LABEL_FIELDS),
          issueConnectionSelection("assignedActors", ASSIGNEE_FIELDS),
          options.comments ? issueConnectionSelection("comments", COMMENT_FIELDS) : "",
          options.history
            ? issueConnectionSelection(
                "history:timelineItems",
                LABELED_EVENT_FIELDS,
                ",itemTypes:[LABELED_EVENT]",
              )
            : "",
          options.closure ? latestClosureSelection(options.closure === "associations") : "",
          options.children ? issueConnectionSelection("subIssues", ISSUE_SUMMARY_FIELDS) : "",
          options.parent ? "parent{number repository{nameWithOwner}}" : "",
        ].join(" ");
  const labels =
    labelSelection === "ids"
      ? REPOSITORY_LABELS
      : labelSelection === "names"
        ? REPOSITORY_LABEL_NAMES
        : "";
  return `query($owner:String!,$name:String!${number === undefined ? "" : ",$number:Int!"}){${viewerFields ? `viewer{${viewerFields}}` : ""} repository(owner:$owner,name:$name){nameWithOwner visibility ${options.defaultBranch ? "defaultBranchRef{name}" : ""} ${labels} ${number === undefined ? "" : `issue(number:$number){${issueFields}}`}}}`;
}

const decodeRepository = malformed(RepositoryFields, "repository");
const decodeDefaultBranch = malformed(DefaultBranch, "default branch");
const decodeViewerId = malformed(Schema.NonEmptyString, "viewer");
const decodeOptionalLabel = malformed(OptionalLabel, "repository labels");
const decodeOptionalLabelName = malformed(Schema.NullOr(LabelName), "repository labels");

const queryRepository = Effect.fn("plan.queryRepository")(function* (
  number: number | undefined,
  options: SnapshotConnections,
  viewerFields: ViewerFields,
  labelSelection: LabelSelection,
) {
  const data = yield* graphql(
    snapshotQuery(number, options, viewerFields, labelSelection),
    number === undefined ? {} : { number },
  );
  const repo = field(data, "repository");
  const { nameWithOwner, visibility } = yield* decodeRepository(repo);
  const defaultBranch = options.defaultBranch
    ? (yield* decodeDefaultBranch(field(repo, "defaultBranchRef"))).name
    : undefined;
  const repository = yield* PlanRepository;
  const { target } = repository;
  if (target !== undefined && nameWithOwner.toLowerCase() !== target.nameWithOwner.toLowerCase())
    return yield* new PlanRefusal({
      message: `${target.host}/${target.nameWithOwner} resolves to ${nameWithOwner}`,
    });
  const previousDefault =
    repository.current?.nameWithOwner.toLowerCase() === nameWithOwner.toLowerCase()
      ? repository.current.defaultBranch
      : undefined;
  repository.current = {
    nameWithOwner,
    visibility,
    defaultBranch: defaultBranch ?? previousDefault,
  } satisfies RepositoryInfo;
  return { repo, viewer: field(data, "viewer") };
});

const decodeViewer = Effect.fn("plan.decodeViewer")(function* (viewer: unknown) {
  const decoded: WritablePlanIssue["viewer"] = {
    login: yield* decodeLogin(field(viewer, "login")),
    id: yield* decodeViewerId(field(viewer, "id")),
  };
  return decoded;
});

const repositoryLabels = Effect.fn("plan.repositoryLabels")(function* (
  repo: unknown,
  selection: LabelSelection,
) {
  let labelIds: Map<string, string | null> | undefined;
  const missingLabels: Array<string> = [];
  if (selection !== "none") {
    if (selection === "ids") labelIds = new Map();
    for (const name of PLAN_LABELS) {
      const raw = field(repo, name.split(":").at(-1) ?? name);
      const label = selection === "ids" ? yield* decodeOptionalLabel(raw) : null;
      const labelName =
        selection === "names" ? (yield* decodeOptionalLabelName(raw))?.name : label?.name;
      if (labelName !== undefined && token(labelName) !== name)
        return yield* new GraphqlError({
          message: "gh api graphql returned malformed repository labels",
        });
      if (labelName === undefined) missingLabels.push(name);
      labelIds?.set(name, label?.id ?? null);
    }
  }
  const labels: RepositoryLabels = { labelIds, missingLabels };
  return labels;
});

const readRepository = Effect.fn("plan.readRepository")(function* (
  number: number | undefined,
  options: SnapshotOptions,
) {
  const viewerFields = options.acting ? "login" : "";
  const labelSelection = !options.labelLookup ? "none" : options.namesOnly ? "names" : "ids";
  const { repo, viewer } = yield* queryRepository(number, options, viewerFields, labelSelection);
  const login = options.acting ? yield* decodeLogin(field(viewer, "login")) : undefined;
  const snapshot: RepositorySnapshot = {
    login,
    ...(yield* repositoryLabels(repo, labelSelection)),
  };
  return { repo, snapshot };
});

export const readRepositorySnapshot = Effect.fn("plan.readRepositorySnapshot")(function* (
  options: SnapshotOptions,
) {
  return (yield* readRepository(undefined, options)).snapshot;
});

const decodeIssue = malformed(IssueFields, "plan issue");
const ownersMessage = "plan issue labels or assignees";
const decodeIssueLabels = malformed(Schema.Array(LabelWithId), ownersMessage);
const decodeAssignees = malformed(Schema.Array(Assignee), ownersMessage);
const decodeComments = malformed(Schema.Array(CommentFields), "issue comments");
const decodeHistory = malformed(Schema.Array(LabeledEvent), "label history");
const decodeParent = malformed(ParentFields, "parent issue");

const snapshotIssue = Effect.fn("plan.snapshotIssue")(function* (
  number: number,
  repo: unknown,
  options: SnapshotConnections,
) {
  const rawIssue = field(repo, "issue");
  const issue = yield* decodeIssue(rawIssue);
  if (issue.number !== number)
    return yield* new GraphqlError({ message: "gh api graphql returned malformed plan issue" });
  const labelPages = yield* issueNodes(
    number,
    field(rawIssue, "labels"),
    "labels",
    ISSUE_LABEL_FIELDS,
  );
  const assigneePages = yield* issueNodes(
    number,
    field(rawIssue, "assignedActors"),
    "assignedActors",
    ASSIGNEE_FIELDS,
  );
  const labels: ReadonlyArray<LabelNode> = yield* decodeIssueLabels(labelPages);
  const assignees = yield* decodeAssignees(assigneePages);
  const comments: ReadonlyArray<IssueComment> = options.comments
    ? yield* decodeComments(
        yield* issueNodes(number, field(rawIssue, "comments"), "comments", COMMENT_FIELDS),
      )
    : [];
  const history = options.history
    ? (yield* decodeHistory(
        yield* issueNodes(
          number,
          field(rawIssue, "history"),
          "history:timelineItems",
          LABELED_EVENT_FIELDS,
          ",itemTypes:[LABELED_EVENT]",
        ),
      )).map((event) => event.label)
    : [];
  const closeEvent = options.closure
    ? yield* latestCloser(field(rawIssue, "latestClosure"))
    : undefined;
  const children = options.children
    ? yield* issueSummaries(
        yield* issueNodes(number, field(rawIssue, "subIssues"), "subIssues", ISSUE_SUMMARY_FIELDS),
        "sub-issues",
      )
    : [];
  const parent: ParentLink | null | undefined = options.parent
    ? yield* decodeParent(field(rawIssue, "parent"))
    : undefined;
  const planIssue: PlanIssue = {
    number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    stateReason: issue.stateReason,
    url: issue.url,
    labels,
    assignees,
    comments,
    history,
    closeEvent,
    children,
    parent,
  };
  return planIssue;
});

export const readSnapshot = Effect.fn("plan.readSnapshot")(function* (
  number: number,
  options: SnapshotOptions = {},
) {
  const { repo, snapshot } = yield* readRepository(number, options);
  const issue = yield* snapshotIssue(number, repo, options);
  const result: IssueSnapshot = { ...snapshot, issue };
  return result;
});

export const readWriteSnapshot = Effect.fn("plan.readWriteSnapshot")(function* (
  number: number,
  connections: SnapshotConnections = {},
) {
  const labelSelection = connections.labelLookup ? "ids" : "none";
  const { repo, viewer } = yield* queryRepository(number, connections, "login id", labelSelection);
  const actor = yield* decodeViewer(viewer);
  const labels = yield* repositoryLabels(repo, labelSelection);
  const result: WriteSnapshot = {
    ...labels,
    issue: yield* snapshotIssue(number, repo, connections),
    viewer: actor,
  };
  return result;
});

export const currentRepository = Effect.fn("plan.currentRepository")(function* () {
  const repository = yield* PlanRepository;
  if (repository.current === undefined)
    return yield* Effect.die(new Error("no repository was read before a write"));
  return repository.current;
});
