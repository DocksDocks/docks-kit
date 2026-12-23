import { Effect, Schema } from "effect";

import { isCalendarTime } from "../core";
import { graphqlData, graphqlDataAsync } from "../ghClient";
import { PlanProcess, PlanRepository } from "../services";
import {
  field,
  GhError,
  GraphqlError,
  type Closer,
  type IssueSummary,
  type PullRequestNode,
  type RepositoryInfo,
  type SpawnError,
} from "../types";

const ACTING_LOGIN_ERROR =
  "cannot resolve the acting GitHub login (the GraphQL viewer.login lookup returned nothing)";

export const PAGE_INFO = "pageInfo{hasNextPage endCursor}";
export const PULL_REQUEST_FIELDS =
  "number url state mergedAt baseRefName repository{nameWithOwner}";
export const PULL_REQUEST_CONNECTION = `nodes{${PULL_REQUEST_FIELDS}} ${PAGE_INFO}`;
export const ISSUE_SUMMARY_FIELDS = `number title state stateReason labels(first:100){nodes{name} ${PAGE_INFO}}`;
export const ISSUE_LABEL_FIELDS = "name id";
export const ASSIGNEE_FIELDS = "... on Actor{login}";
export const STALE_PLAN_FIELDS = `${ISSUE_SUMMARY_FIELDS} body lastEditedAt assignedActors(first:100){nodes{${ASSIGNEE_FIELDS}}}`;

export type GhServices = PlanProcess | PlanRepository;

export type GhFailure = GhError | GraphqlError | SpawnError;

export const ParsableTime = Schema.String.check(
  Schema.makeFilter((text: string) => Number.isFinite(Date.parse(text))),
);
export const CalendarTime = Schema.String.check(Schema.makeFilter(isCalendarTime));
const NonBlankString = Schema.String.check(Schema.makeFilter((text: string) => !!text.trim()));
export const PageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
});
export const Connection = Schema.Struct({
  nodes: Schema.Array(Schema.ObjectKeyword),
  pageInfo: PageInfo,
});
export const RepositoryName = Schema.Struct({ nameWithOwner: Schema.String });
const PullRequestFields = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  url: Schema.String,
  state: Schema.String,
  mergedAt: Schema.NullOr(Schema.String),
  baseRefName: Schema.String,
  repository: RepositoryName,
});
export const LabelName = Schema.Struct({ name: Schema.String });
export const LabelWithId = Schema.Struct({ name: Schema.String, id: Schema.NonEmptyString });
export const Assignee = Schema.Struct({ login: Schema.NonEmptyString });
const SummaryFields = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  stateReason: Schema.NullOr(Schema.String),
  labels: Schema.optionalKey(Schema.Unknown),
});
export const DefaultBranch = Schema.Struct({ name: Schema.String });

export const decodeWith = <T, E>(
  schema: Schema.ConstraintDecoder<T>,
  onError: () => E,
): ((input: unknown) => Effect.Effect<T, E>) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (input) => decode(input).pipe(Effect.mapError(onError));
};

export const malformed = <T>(
  schema: Schema.ConstraintDecoder<T>,
  name: string,
): ((input: unknown) => Effect.Effect<T, GraphqlError>) =>
  decodeWith(
    schema,
    () => new GraphqlError({ message: `gh api graphql returned malformed ${name}` }),
  );

export const decodeLogin = decodeWith(
  NonBlankString,
  () => new GraphqlError({ message: ACTING_LOGIN_ERROR }),
);

export function pinnedFields(
  target: { readonly host: string; readonly owner: string; readonly name: string },
  query: string,
  variables: Readonly<Record<string, string | number>>,
): Array<string> {
  return [
    "--hostname",
    target.host,
    "-f",
    `query=${query}`,
    "-f",
    `owner=${target.owner}`,
    "-f",
    `name=${target.name}`,
    ...Object.entries(variables).flatMap(([key, value]) =>
      typeof value === "number" ? ["-F", `${key}=${value}`] : ["-f", `${key}=${value}`],
    ),
  ];
}

export const graphqlFieldsFor = (
  repository: {
    readonly target: { readonly host: string; readonly nameWithOwner: string } | undefined;
    readonly current: RepositoryInfo | undefined;
  },
  query: string,
  variables: Readonly<Record<string, string | number>>,
): Array<string> => {
  if (repository.target !== undefined) {
    const [owner, name] = repository.target.nameWithOwner.split("/");
    return pinnedFields({ host: repository.target.host, owner, name }, query, variables);
  }
  const [owner, name] =
    repository.current === undefined ? [] : repository.current.nameWithOwner.split("/");
  const fields =
    owner !== undefined && name !== undefined
      ? ["-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]
      : ["-f", `query=${query}`, "-F", "owner={owner}", "-F", "name={repo}"];
  for (const [key, value] of Object.entries(variables))
    fields.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
  return fields;
};

export const graphql = Effect.fn("plan.graphql")(function* (
  query: string,
  variables: Readonly<Record<string, string | number>> = {},
) {
  const repository = yield* PlanRepository;
  return yield* graphqlData(graphqlFieldsFor(repository, query, variables));
});

export const graphqlAsync = Effect.fn("plan.graphqlAsync")(function* (
  query: string,
  variables: Readonly<Record<string, string | number>> = {},
) {
  const repository = yield* PlanRepository;
  return yield* graphqlDataAsync(graphqlFieldsFor(repository, query, variables));
});

export function issueConnectionSelection(
  connection: string,
  nodeFields: string,
  extraArgs = "",
  after = false,
): string {
  return `${connection}(first:100${after ? ",after:$after" : ""}${extraArgs}){nodes{${nodeFields}} ${PAGE_INFO}}`;
}

export const connectionNodes = Effect.fn("plan.connectionNodes")(function* (
  initial: unknown,
  name: string,
  nextPage: (cursor: string) => Effect.Effect<unknown, GhFailure, PlanProcess | PlanRepository>,
  limit = Number.POSITIVE_INFINITY,
) {
  const decodePage = malformed(Connection, name);
  const nodes: Array<object> = [];
  const seen = new Set<string>();
  let connection = initial;
  for (;;) {
    const page = yield* decodePage(connection);
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage || nodes.length >= limit) return nodes;
    const cursor = page.pageInfo.endCursor;
    if (cursor === null || !cursor || seen.has(cursor))
      return yield* new GraphqlError({
        message: `gh api graphql returned malformed ${name} cursor`,
      });
    seen.add(cursor);
    connection = yield* nextPage(cursor);
  }
});

const decodePullRequests = malformed(Schema.Array(PullRequestFields), "closing pull requests");

export const pullRequestNodes = (
  nodes: ReadonlyArray<unknown>,
): Effect.Effect<ReadonlyArray<PullRequestNode>, GraphqlError> => decodePullRequests(nodes);

export const issueNodes = Effect.fn("plan.issueNodes")(function* (
  issueNumber: number,
  initial: unknown,
  connection: string,
  nodeFields: string,
  extraArgs = "",
) {
  const name = connection.includes(":") ? connection.split(":")[0] : connection;
  const selection = issueConnectionSelection(connection, nodeFields, extraArgs, true);
  const query = `query($owner:String!,$name:String!,$number:Int!,$after:String!){repository(owner:$owner,name:$name){issue(number:$number){${selection}}}}`;
  return yield* connectionNodes(initial, name, (after) =>
    graphql(query, { number: issueNumber, after }).pipe(
      Effect.map((data) => field(field(field(data, "repository"), "issue"), name)),
    ),
  );
});

export const associatedNodes = Effect.fn("plan.associatedNodes")(function* (
  commit: Extract<Closer, { readonly __typename: "Commit" }>,
) {
  const query = `query($owner:String!,$name:String!,$oid:String!,$after:String!){repository(owner:$owner,name:$name){commit:object(expression:$oid){... on Commit{associatedPullRequests(first:100,after:$after){${PULL_REQUEST_CONNECTION}}}}}}`;
  return yield* connectionNodes(
    commit.associatedPullRequests,
    "associated pull requests",
    (after) =>
      graphql(query, { oid: commit.oid, after }).pipe(
        Effect.map((data) =>
          field(field(field(data, "repository"), "commit"), "associatedPullRequests"),
        ),
      ),
  );
});

export const issueSummaries = Effect.fn("plan.issueSummaries")(function* (
  nodes: ReadonlyArray<object>,
  name: string,
) {
  const rows = yield* malformed(Schema.Array(SummaryFields), name)(nodes);
  const decodeLabels = malformed(Schema.Array(LabelName), name);
  const summaries: Array<IssueSummary> = [];
  for (const row of rows) {
    const labels = yield* decodeLabels(yield* issueNodes(row.number, row.labels, "labels", "name"));
    summaries.push({
      number: row.number,
      title: row.title,
      state: row.state,
      stateReason: row.stateReason,
      labels,
    });
  }
  return summaries;
});

const StalePlanNode = Schema.Struct({
  number: Schema.Int,
  body: Schema.String,
  lastEditedAt: Schema.NullOr(ParsableTime),
  assignedActors: Schema.Struct({ nodes: Schema.Array(Assignee) }),
});
const REPOSITORY_URL = /^https:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)$/;

interface StalePlan {
  readonly number: number;
  readonly body: string;
  readonly lastEditedAt: string | null;
  readonly assignees: ReadonlyArray<string>;
}

export const stalePlanFields = Effect.fn("plan.stalePlanFields")(function* (
  repository: unknown,
  nodes: ReadonlyArray<object>,
) {
  const url = REPOSITORY_URL.exec(
    (yield* malformed(Schema.Struct({ url: Schema.String }), "repository")(repository)).url,
  );
  if (url === null)
    return yield* new GraphqlError({ message: "gh api graphql returned malformed repository" });
  const rows = yield* malformed(Schema.Array(StalePlanNode), "plan issues")(nodes);
  const plans: ReadonlyArray<StalePlan> = rows.map((row) => ({
    number: row.number,
    body: row.body,
    lastEditedAt: row.lastEditedAt,
    assignees: row.assignedActors.nodes.map((actor) => actor.login),
  }));
  return { location: { host: url[1], owner: url[2], name: url[3] }, plans };
});

const LABEL_EVENT_TIME_FIELDS = "... on LabeledEvent{createdAt label{name}}";
const decodeLabelEventTimes = malformed(
  Schema.Array(Schema.Struct({ createdAt: ParsableTime, label: Schema.NullOr(LabelName) })),
  "label history",
);

export const readLabelEventTimes = Effect.fn("plan.readLabelEventTimes")(function* (
  number: number,
) {
  const query = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){${issueConnectionSelection("timelineItems", LABEL_EVENT_TIME_FIELDS, ",itemTypes:[LABELED_EVENT]", true)}}}}`;
  const page = (variables: Readonly<Record<string, string>> = {}) =>
    graphql(query, { number, ...variables }).pipe(
      Effect.map((data) => field(field(field(data, "repository"), "issue"), "timelineItems")),
    );
  const events = yield* decodeLabelEventTimes(
    yield* connectionNodes(yield* page(), "label history", (after) => page({ after })),
  );
  return events.map((event) => ({ name: event.label?.name, createdAt: event.createdAt }));
});
