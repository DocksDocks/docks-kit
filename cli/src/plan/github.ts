import { randomUUID } from "node:crypto";
import path from "node:path";

import { Effect, Predicate, Schema } from "effect";

import type { FileError } from "../fileOperation";
import type { RepoTarget } from "./args";
import { OBJECT_ID } from "./objectId";
import { PLAN_LABELS, isPhaseLabel, token } from "./records";
import { stateDirectory } from "./repository";
import {
  MAX_OUTPUT_MIB,
  PlanFiles,
  PlanProcess,
  PlanRepository,
  type ClockReading,
  type ProcessOptions,
  type ProcessResult,
} from "./services";
import {
  field,
  GhError,
  GraphqlError,
  PlanRefusal,
  type Closer,
  type IssueComment,
  type IssueSummary,
  type LabelNode,
  type ParentLink,
  type PlanIssue,
  type PullRequestNode,
  type RepositoryInfo,
  type SpawnError,
  type WritablePlanIssue,
} from "./types";

const ACTING_LOGIN_ERROR =
  "cannot resolve the acting GitHub login (the GraphQL viewer.login lookup returned nothing)";
const PAGE_INFO = "pageInfo{hasNextPage endCursor}";
const PULL_REQUEST_FIELDS = "number url state mergedAt baseRefName repository{nameWithOwner}";
const PULL_REQUEST_CONNECTION = `nodes{${PULL_REQUEST_FIELDS}} ${PAGE_INFO}`;
const REPOSITORY_LABELS = PLAN_LABELS.map(
  (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name id}`,
).join(" ");

const REPOSITORY_LABEL_NAMES = PLAN_LABELS.map(
  (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name}`,
).join(" ");

const STORED_ISSUE_FIELDS = `body state stateReason labels(first:100){nodes{name} ${PAGE_INFO}} assignedActors(first:100){nodes{... on Actor{login} ... on Node{id}} ${PAGE_INFO}}`;

export const ISSUE_SUMMARY_FIELDS = `number title state stateReason labels(first:100){nodes{name} ${PAGE_INFO}}`;

const ISSUE_LABEL_FIELDS = "name id";
const ASSIGNEE_FIELDS = "... on Actor{login}";

const COMMENT_FIELDS = "fullDatabaseId body createdAt author{login}";
const LABELED_EVENT_FIELDS = "... on LabeledEvent{label{name}}";
const CLOSED_EVENT_IDENTITY_FIELDS = `... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{${PULL_REQUEST_FIELDS}} ... on Commit{oid}}}`;
const CLOSED_EVENT_FIELDS = `... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{${PULL_REQUEST_FIELDS}} ... on Commit{oid associatedPullRequests(first:100){${PULL_REQUEST_CONNECTION}}}}}`;
const latestClosureSelection = (withAssociations: boolean): string =>
  `latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${withAssociations ? CLOSED_EVENT_FIELDS : CLOSED_EVENT_IDENTITY_FIELDS}}}`;

export type GhServices = PlanProcess | PlanRepository;

export type GhFailure = GhError | GraphqlError | SpawnError;

export const ParsableTime = Schema.String.check(
  Schema.makeFilter((text: string) => Number.isFinite(Date.parse(text))),
);
const CALENDAR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
export const isCalendarTime = (text: string): boolean => {
  const time = Date.parse(text);
  return (
    CALENDAR_TIME.test(text) &&
    Number.isFinite(time) &&
    new Date(time).toISOString() === text.replace(/:(\d{2})Z$/, ":$1.000Z")
  );
};
const CalendarTime = Schema.String.check(Schema.makeFilter(isCalendarTime));
const NonBlankString = Schema.String.check(Schema.makeFilter((text: string) => !!text.trim()));
const PageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
});
const Connection = Schema.Struct({ nodes: Schema.Array(Schema.ObjectKeyword), pageInfo: PageInfo });
const RepositoryName = Schema.Struct({ nameWithOwner: Schema.String });
const PullRequestFields = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  url: Schema.String,
  state: Schema.String,
  mergedAt: Schema.NullOr(Schema.String),
  baseRefName: Schema.String,
  repository: RepositoryName,
});
const CommitFields = Schema.Struct({
  oid: Schema.NonEmptyString,
  associatedPullRequests: Schema.optionalKey(Schema.Unknown),
});
const ClosedEvent = Schema.Struct({
  id: Schema.NonEmptyString,
  createdAt: ParsableTime,
  closer: Schema.NullOr(Schema.Struct({ __typename: Schema.NonEmptyString })),
});
const LabelName = Schema.Struct({ name: Schema.String });
const LabelWithId = Schema.Struct({ name: Schema.String, id: Schema.NonEmptyString });
const OptionalLabel = Schema.NullOr(LabelWithId);
const Assignee = Schema.Struct({ login: Schema.NonEmptyString });
const CommentFields = Schema.Struct({
  fullDatabaseId: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)),
  body: Schema.String,
  createdAt: ParsableTime,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
});
const LabeledEvent = Schema.Struct({ label: LabelName });
const SummaryFields = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  stateReason: Schema.NullOr(Schema.String),
  labels: Schema.optionalKey(Schema.Unknown),
});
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
const DefaultBranch = Schema.Struct({ name: Schema.String });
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
const PullRequestFieldsRead = Schema.Struct({
  url: Schema.String,
  merged: Schema.Boolean,
  mergedAt: Schema.optionalKey(Schema.Unknown),
  baseRefName: Schema.String,
  body: Schema.NullOr(Schema.String),
});
const ClosingReference = Schema.Struct({ number: Schema.Int, repository: RepositoryName });
const RestIssue = Schema.Struct({ id: Schema.Int });

const decodeWith = <T, E>(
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

const ghCommand = (argv: ReadonlyArray<string>): string => argv.slice(0, 2).join(" ");

export const GH_MISSING = "gh is not installed or not on PATH";

const ghStarted = Effect.fn("plan.ghStarted")(function* (
  argv: ReadonlyArray<string>,
  result: ProcessResult,
) {
  if (result.error?.code === "ENOENT") return yield* new GhError({ message: GH_MISSING });
  if (result.error?.code === "ETIMEDOUT")
    return yield* new GhError({
      message: `gh ${ghCommand(argv)} did not finish within its deadline`,
    });
  if (result.error?.code === "ENOBUFS")
    return yield* new GhError({
      message: `gh ${ghCommand(argv)} output exceeded ${MAX_OUTPUT_MIB} MiB`,
    });
  if (result.error)
    return yield* new GhError({ message: `gh ${ghCommand(argv)} failed: ${result.error.message}` });
  return result;
});

export const ghResult = Effect.fn("plan.ghResult")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghStarted(argv, yield* (yield* PlanProcess).run("gh", argv, options));
});

export const ghResultAsync = Effect.fn("plan.ghResultAsync")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghStarted(argv, yield* (yield* PlanProcess).runAsync("gh", argv, options));
});

export const ghOutput = Effect.fn("plan.ghOutput")(function* (
  argv: ReadonlyArray<string>,
  result: ProcessResult,
) {
  if (result.status === 0) return result.stdout;
  const detail = result.stderr.trim() || `exit ${result.status}`;
  return yield* new GhError({ message: `gh ${ghCommand(argv)} failed: ${detail}` });
});

export const runGh = Effect.fn("plan.runGh")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghOutput(argv, yield* ghResult(argv, options));
});

const runGhAsync = Effect.fn("plan.runGhAsync")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghOutput(argv, yield* ghResultAsync(argv, options));
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const parseJson = Effect.fn("plan.parseJson")(function* (output: string, command: string) {
  return yield* decodeJson(output).pipe(
    Effect.mapError(() => new GhError({ message: `${command} returned invalid JSON` })),
  );
});

const responseData = Effect.fn("plan.responseData")(function* (output: string) {
  const response = yield* parseJson(output, "gh api graphql");
  const errors = field(response, "errors");
  if (!response || (errors !== undefined && (!Array.isArray(errors) || errors.length))) {
    const message = field(field(errors, "0"), "message");
    const detail = String(message);
    return yield* new GraphqlError({
      message: `gh api graphql returned errors: ${Predicate.isNullish(message) ? "malformed errors" : detail}`,
    });
  }
  const data = field(response, "data");
  if (!Predicate.isObjectOrArray(data))
    return yield* new GraphqlError({ message: "gh api graphql returned missing data" });
  return data;
});

export const graphqlData = Effect.fn("plan.graphqlData")(function* (
  fields: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* responseData(yield* runGh(["api", "graphql", ...fields], options));
});

const graphqlDataAsync = Effect.fn("plan.graphqlDataAsync")(function* (
  fields: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* responseData(yield* runGhAsync(["api", "graphql", ...fields], options));
});

const timedGraphqlData = Effect.fn("plan.timedGraphqlData")(function* (
  fields: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  const argv = ["api", "graphql", ...fields];
  const { result, ended } = yield* (yield* PlanProcess).runTimed("gh", argv, options);
  const data = yield* responseData(yield* ghOutput(argv, yield* ghStarted(argv, result)));
  return { data, ended };
});

const graphqlFieldsFor = (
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

const issueNodes = Effect.fn("plan.issueNodes")(function* (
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

export interface PinnedRepository {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly env: NodeJS.ProcessEnv;
}

export const pinRepository = Effect.fn("plan.pinRepository")(function* (
  target: RepoTarget,
  refuse: (reason: string) => PlanRefusal,
) {
  const credential = (yield* runGh(["auth", "token", "--hostname", target.host])).trim();
  if (!credential) return yield* refuse(`gh auth token printed no token for ${target.host}`);
  const pinned: PinnedRepository = {
    ...target,
    env: { ...process.env, GH_TOKEN: credential, GH_ENTERPRISE_TOKEN: credential },
  };
  return pinned;
});

function pinnedFields(
  target: Pick<PinnedRepository, "host" | "owner" | "name">,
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

const NAMED_COMMENT_FIELDS = "id fullDatabaseId body author{login} lastEditedAt";
const NamedComment = Schema.Struct({
  id: Schema.NonEmptyString,
  fullDatabaseId: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)),
  body: Schema.String,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  lastEditedAt: Schema.NullOr(Schema.String),
});

type NamedComment = typeof NamedComment.Type;

const PINNED_COMMENT_FIELDS = `${NAMED_COMMENT_FIELDS} createdAt`;
const PinnedComment = Schema.Struct({ ...NamedComment.fields, createdAt: ParsableTime });

type PinnedComment = typeof PinnedComment.Type;
const decodePinnedRepository = malformed(
  Schema.Struct({
    nameWithOwner: Schema.String,
    defaultBranchRef: Schema.optionalKey(Schema.NullOr(DefaultBranch)),
  }),
  "repository",
);
const decodePinnedIssue = malformed(
  Schema.Struct({
    id: Schema.optionalKey(Schema.NonEmptyString),
    number: Schema.Finite,
    url: Schema.String,
    body: Schema.String,
  }),
  "plan issue",
);
const decodePinnedActors = malformed(
  Schema.Struct({ totalCount: Schema.Int, nodes: Schema.Array(Assignee) }),
  "plan issue labels or assignees",
);
const decodePinnedComments = malformed(
  Schema.Struct({ nodes: Schema.Array(PinnedComment), pageInfo: PageInfo }),
  "issue comments",
);
const decodeNamedComments = malformed(
  Schema.Struct({ nodes: Schema.Array(NamedComment), pageInfo: PageInfo }),
  "issue comments",
);
const decodeFinalComment = malformed(Schema.NullOr(NamedComment), "issue comments");

export interface PinnedReadOptions {
  readonly refuse: (reason: string) => PlanRefusal;

  readonly nodeId?: boolean;

  readonly defaultBranch?: boolean;

  readonly comment?: string;

  readonly afterPages?: Effect.Effect<void, PlanRefusal | SpawnError, PlanProcess>;
}

interface PinnedFacts<Id extends string | undefined = string | undefined> {
  readonly login: string;
  readonly body: string;

  readonly actorCount: number;
  readonly actors: ReadonlyArray<string>;

  readonly id: Id;

  readonly defaultBranch: string | undefined;
}

export interface PinnedIssue<Id extends string | undefined = string | undefined> {
  readonly facts: PinnedFacts<Id>;
  readonly comments: ReadonlyArray<PinnedComment>;

  readonly comment:
    | { readonly paged: NamedComment; readonly final: NamedComment | null }
    | undefined;
}

const factChanges = (left: PinnedFacts, right: PinnedFacts): ReadonlyArray<string> =>
  [
    left.login !== right.login && "viewer",
    left.body !== right.body && "body",
    (left.actorCount !== right.actorCount || left.actors.join("\n") !== right.actors.join("\n")) &&
      "assigned actors",
    left.id !== right.id && "issue node ID",
    left.defaultBranch !== right.defaultBranch && "default branch",
  ].filter((change): change is string => change !== false);

function pinnedReadIssue<Observed>(
  target: PinnedRepository,
  number: number,
  options: PinnedReadOptions,
  finalRead: (
    fields: ReadonlyArray<string>,
    processOptions: ProcessOptions,
  ) => Effect.Effect<
    { readonly data: unknown; readonly observed: Observed },
    GhFailure,
    GhServices
  >,
): Effect.Effect<
  { readonly read: PinnedIssue; readonly observed: Observed },
  GhFailure | PlanRefusal,
  GhServices
> {
  return Effect.gen(function* () {
    const expected = `${target.owner}/${target.name}`;
    const expectedUrl = `https://${target.host}/${expected}/issues/${number}`;
    const { refuse } = options;

    const facts = `viewer{login} repository(owner:$owner,name:$name){nameWithOwner${options.defaultBranch ? " defaultBranchRef{name}" : ""} issue(number:$number){${options.nodeId ? "id " : ""}number url body assignedActors(first:100){totalCount nodes{${ASSIGNEE_FIELDS}}}`;
    const commentFields =
      options.comment === undefined ? PINNED_COMMENT_FIELDS : NAMED_COMMENT_FIELDS;
    const pageQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){${facts} comments(first:100,after:$after){nodes{${commentFields}} ${PAGE_INFO}}}}}`;
    const finalQuery =
      options.comment === undefined
        ? `query($owner:String!,$name:String!,$number:Int!){${facts}}}}`
        : `query($owner:String!,$name:String!,$number:Int!,$id:ID!){${facts}}} node(id:$id){... on IssueComment{${NAMED_COMMENT_FIELDS}}}}`;
    const readFacts = Effect.fn("plan.readPinnedFacts")(function* (data: unknown) {
      const login = yield* decodeLogin(field(field(data, "viewer"), "login"));
      const repo = field(data, "repository");
      const repository = yield* decodePinnedRepository(repo);
      if (repository.nameWithOwner.toLowerCase() !== expected.toLowerCase())
        return yield* refuse(`${target.host}/${expected} resolves to ${repository.nameWithOwner}`);
      const rawIssue = field(repo, "issue");
      const issue = yield* decodePinnedIssue(rawIssue);
      if (issue.number !== number || (options.nodeId === true && issue.id === undefined))
        return yield* new GraphqlError({ message: "gh api graphql returned malformed plan issue" });
      if (issue.url.toLowerCase() !== expectedUrl.toLowerCase())
        return yield* refuse(`plan #${number} reads as ${issue.url}, not ${expectedUrl}`);
      const actors = yield* decodePinnedActors(field(rawIssue, "assignedActors"));
      const read: PinnedFacts = {
        login,
        body: issue.body,
        actorCount: actors.totalCount,
        actors: actors.nodes.map((actor) => actor.login),
        id: issue.id,
        defaultBranch: repository.defaultBranchRef?.name,
      };
      return { facts: read, rawIssue };
    });
    const changed = (first: PinnedFacts, next: PinnedFacts) => {
      const changes = factChanges(first, next);
      return changes.length
        ? Effect.fail(refuse(`plan #${number} changed during the read (${changes.join(", ")})`))
        : Effect.void;
    };

    const comments: Array<PinnedComment> = [];
    let named: NamedComment | undefined;

    const takeComments = Effect.fn("plan.readPinnedComments")(function* (raw: unknown) {
      if (options.comment === undefined) {
        const page = yield* decodePinnedComments(raw);
        comments.push(...page.nodes);
        return page.pageInfo;
      }
      const page = yield* decodeNamedComments(raw);
      named ??= page.nodes.find((entry) => entry.fullDatabaseId === options.comment);
      return page.pageInfo;
    });
    const readPage = Effect.fn("plan.readPinnedPage")(function* (after: string | undefined) {
      const data = yield* graphqlData(
        pinnedFields(target, pageQuery, after === undefined ? { number } : { number, after }),
        { env: target.env },
      );
      const { facts: pageFacts, rawIssue } = yield* readFacts(data);
      return { facts: pageFacts, pageInfo: yield* takeComments(field(rawIssue, "comments")) };
    });
    const first = yield* readPage(undefined);
    const seen = new Set<string>();
    for (let pageInfo = first.pageInfo; pageInfo.hasNextPage;) {
      const cursor = pageInfo.endCursor;
      if (!cursor || seen.has(cursor))
        return yield* new GraphqlError({
          message: "gh api graphql returned malformed comments cursor",
        });
      seen.add(cursor);
      const next = yield* readPage(cursor);
      yield* changed(first.facts, next.facts);
      pageInfo = next.pageInfo;
    }
    if (options.comment !== undefined && named === undefined)
      return yield* refuse(`plan #${number} has no comment ${options.comment}`);
    if (options.afterPages !== undefined) yield* options.afterPages;
    const { data, observed } = yield* finalRead(
      pinnedFields(target, finalQuery, named === undefined ? { number } : { number, id: named.id }),
      { env: target.env },
    );
    const final = yield* readFacts(data);
    yield* changed(first.facts, final.facts);
    const read: PinnedIssue = {
      facts: final.facts,
      comments,
      comment:
        named === undefined
          ? undefined
          : { paged: named, final: yield* decodeFinalComment(field(data, "node") ?? null) },
    };
    return { read, observed };
  }).pipe(Effect.withSpan("plan.readPinnedIssue"));
}

export function readPinnedIssue(
  target: PinnedRepository,
  number: number,
  options: PinnedReadOptions & { readonly nodeId: true },
): Effect.Effect<PinnedIssue<string>, GhFailure | PlanRefusal, GhServices>;
export function readPinnedIssue(
  target: PinnedRepository,
  number: number,
  options: PinnedReadOptions,
): Effect.Effect<PinnedIssue, GhFailure | PlanRefusal, GhServices>;
export function readPinnedIssue(
  target: PinnedRepository,
  number: number,
  options: PinnedReadOptions,
): Effect.Effect<PinnedIssue, GhFailure | PlanRefusal, GhServices> {
  return Effect.map(
    pinnedReadIssue(target, number, options, (fields, processOptions) =>
      Effect.map(graphqlData(fields, processOptions), (data) => ({ data, observed: undefined })),
    ),
    ({ read }) => read,
  );
}

export function readAuthorizingIssue(
  target: PinnedRepository,
  number: number,
  options: PinnedReadOptions & { readonly nodeId: true },
): Effect.Effect<
  { readonly read: PinnedIssue<string>; readonly ended: ClockReading },
  GhFailure | PlanRefusal,
  GhServices
>;
export function readAuthorizingIssue(
  target: PinnedRepository,
  number: number,
  options: PinnedReadOptions,
): Effect.Effect<
  { readonly read: PinnedIssue; readonly ended: ClockReading },
  GhFailure | PlanRefusal,
  GhServices
> {
  return Effect.map(
    pinnedReadIssue(target, number, options, (fields, processOptions) =>
      Effect.map(timedGraphqlData(fields, processOptions), ({ data, ended }) => ({
        data,
        observed: ended,
      })),
    ),
    ({ read, observed }) => ({ read, ended: observed }),
  );
}

interface FollowUpRead {
  readonly login: string;
  readonly body: string;

  readonly actorCount: number;
  readonly actors: ReadonlyArray<string>;
  readonly comment: NamedComment;
}

export const readFollowUpIssue = Effect.fn("plan.readFollowUpIssue")(function* (
  target: PinnedRepository,
  number: number,
  pending: string,
) {
  const refuse = (message: string) => new PlanRefusal({ message: `${message}; no issue created` });
  const { facts, comment } = yield* readPinnedIssue(target, number, { refuse, comment: pending });
  if (comment === undefined) return yield* refuse(`plan #${number} has no comment ${pending}`);
  const { paged, final } = comment;
  if (!final) return yield* refuse(`comment ${pending} is gone`);
  if (
    final.fullDatabaseId !== paged.fullDatabaseId ||
    final.body !== paged.body ||
    final.lastEditedAt !== paged.lastEditedAt ||
    final.author?.login !== paged.author?.login
  )
    return yield* refuse(`comment ${pending} changed during the read`);
  const read: FollowUpRead = {
    login: facts.login,
    body: facts.body,
    actorCount: facts.actorCount,
    actors: facts.actors,
    comment: final,
  };
  return read;
});

const FILING_LOCK_CONTENT = "rocket";

interface IncludedResponse {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: string;
}

function includedResponse(output: string): IncludedResponse | undefined {
  const lines = output.split(/\r?\n/);
  const status = /^HTTP\/\S+ (\d{3})\b/.exec(lines[0] ?? "");
  const blank = lines.indexOf("", 1);
  if (status === null || blank < 0) return undefined;
  const headers = new Map(
    lines.slice(1, blank).flatMap((line): Array<[string, string]> => {
      const colon = line.indexOf(":");
      return colon < 0
        ? []
        : [[line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]];
    }),
  );
  return { status: Number(status[1]), headers, body: lines.slice(blank + 1).join("\n") };
}

const ghFailure = (result: ProcessResult): string =>
  result.stderr.trim() || `exit ${result.status}`;

const decodeReaction = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      content: Schema.String,
      user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
      created_at: CalendarTime,
    }),
  ),
);

interface FilingLock {
  readonly acquiredNow: boolean;
  readonly id: number;
  readonly createdAt: number;
}

export const lockFiling = Effect.fn("plan.lockFiling")(function* (
  target: PinnedRepository,
  comment: string,
  login: string,
) {
  const refuse = (reason: string) =>
    new PlanRefusal({ message: `could not lock comment ${comment}: ${reason}; no issue created` });
  const result = yield* ghResult(
    [
      "api",
      "--hostname",
      target.host,
      "--include",
      "-X",
      "POST",
      `repos/${target.owner}/${target.name}/issues/comments/${comment}/reactions`,
      "-f",
      `content=${FILING_LOCK_CONTENT}`,
    ],
    { env: target.env },
  );
  if (result.status !== 0) return yield* refuse(ghFailure(result));
  const response = includedResponse(result.stdout);
  if (response === undefined) return yield* refuse("gh printed no HTTP status line");
  if (response.status !== 200 && response.status !== 201)
    return yield* refuse(`GitHub answered HTTP ${response.status}`);
  const reaction = yield* decodeReaction(response.body).pipe(
    Effect.mapError(() => refuse("GitHub returned a malformed reaction")),
  );
  if (reaction.content !== FILING_LOCK_CONTENT || reaction.user?.login !== login)
    return yield* refuse(
      `GitHub returned a reaction that is not the ${FILING_LOCK_CONTENT} of ${login}`,
    );
  const lock: FilingLock = {
    acquiredNow: response.status === 201,
    id: reaction.id,
    createdAt: Date.parse(reaction.created_at),
  };
  return lock;
});

export const unlockFiling = Effect.fn("plan.unlockFiling")(function* (
  target: PinnedRepository,
  comment: string,
  lock: FilingLock,
) {
  const failure = yield* ghResult(
    [
      "api",
      "--hostname",
      target.host,
      "-X",
      "DELETE",
      `repos/${target.owner}/${target.name}/issues/comments/${comment}/reactions/${lock.id}`,
    ],
    { env: target.env },
  ).pipe(
    Effect.map((result) => (result.status === 0 ? undefined : ghFailure(result))),
    Effect.catch((error) => Effect.succeed(error.message)),
  );
  return failure === undefined
    ? undefined
    : `the lock reaction ${lock.id} on comment ${comment} may remain: its release failed (${failure})`;
});

const OwnerIssueFields = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  created_at: ParsableTime,
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  pull_request: Schema.optionalKey(Schema.Unknown),
});
const decodeOwnerIssues = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Array(OwnerIssueFields))),
);

interface OwnerIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly createdAt: number;
}

export const ownerIssuesSince = Effect.fn("plan.ownerIssuesSince")(function* (
  target: PinnedRepository,
  login: string,
  since: string,
) {
  const refuse = (reason: string) =>
    new PlanRefusal({
      message: `cannot list the issues of ${login}: ${reason}; no issue created`,
    });
  const query = new URLSearchParams({ state: "all", creator: login, since, per_page: "100" });
  const result = yield* ghResult(
    [
      "api",
      "--hostname",
      target.host,
      "--paginate",
      "--slurp",
      `repos/${target.owner}/${target.name}/issues?${query.toString()}`,
    ],
    { env: target.env },
  );
  if (result.status !== 0) return yield* refuse(ghFailure(result));
  const pages = yield* decodeOwnerIssues(result.stdout).pipe(
    Effect.mapError(() => refuse("GitHub returned a malformed issue list")),
  );
  if (pages.length === 0) return yield* refuse("gh printed no page of the issue list");
  return pages
    .flat()
    .filter((issue) => issue.pull_request === undefined && issue.user?.login === login)
    .map((issue): OwnerIssue => ({
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      url: issue.html_url,
      createdAt: Date.parse(issue.created_at),
    }));
});

export const githubTime = Effect.fn("plan.githubTime")(function* (target: PinnedRepository) {
  const refuse = (reason: string) =>
    new PlanRefusal({ message: `cannot read the time of GitHub: ${reason}; no issue created` });
  const result = yield* ghResult(["api", "--hostname", target.host, "--include", "zen"], {
    env: target.env,
  });
  if (result.status !== 0) return yield* refuse(ghFailure(result));
  const time = Date.parse(includedResponse(result.stdout)?.headers.get("date") ?? "");
  if (!Number.isFinite(time)) return yield* refuse("the response has no Date header");
  return time;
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

export const STALE_PLAN_FIELDS = `${ISSUE_SUMMARY_FIELDS} body lastEditedAt assignedActors(first:100){nodes{${ASSIGNEE_FIELDS}}}`;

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

const hasNextPage = (connection: unknown): boolean =>
  field(field(connection, "pageInfo"), "hasNextPage") === true;

const latestCloser = Effect.fn("plan.latestCloser")(function* (latestClosure: unknown) {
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
const decodeLogin = decodeWith(
  NonBlankString,
  () => new GraphqlError({ message: ACTING_LOGIN_ERROR }),
);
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
const decodePreWriteActors = malformed(Schema.Array(PreWriteActor), ownersMessage);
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

const decodeStored = malformed(StoredIssue, "stored plan issue");
const decodeStoredLabels = malformed(Schema.Array(LabelName), "labels");

const CHANGED_REMOTELY = "plan issue changed remotely; re-read and retry";

const phaseLabels = (labels: ReadonlyArray<{ readonly name: string }>): Array<string> =>
  [...new Set(labels.map((label) => token(label.name)).filter(isPhaseLabel))].sort();

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((entry, index) => entry === b[index]);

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

export interface MergedPullRequest {
  readonly number: number;
  readonly url: string;
  readonly merged: true;
  readonly mergedAt: string;
  readonly baseRefName: string;
  readonly body: string | null;
  readonly closesPlan: boolean;

  readonly landedByItself: boolean;

  readonly mergeCommit: MergeCommit | null;
}

export interface MergeCommit {
  readonly oid: string;
  readonly parents: ReadonlyArray<string>;
}

const MergeObjectId = Schema.String.check(Schema.isPattern(OBJECT_ID));
const MergeFields = Schema.Struct({
  headRefOid: Schema.String,
  mergeCommit: Schema.NullOr(
    Schema.Struct({
      oid: MergeObjectId,
      parents: Schema.Struct({
        nodes: Schema.Array(Schema.Struct({ oid: MergeObjectId })),
      }),
      associatedPullRequests: Schema.Unknown,
    }),
  ),
});
const decodeMerge = malformed(MergeFields, "pull request");

const decodeMergedAt = malformed(ParsableTime, "pull request");
const decodePullRequest = malformed(
  Schema.Struct({
    nameWithOwner: Schema.String,
    pullRequest: PullRequestFieldsRead,
  }),
  "pull request",
);
const decodeClosingReferences = malformed(
  Schema.Array(ClosingReference),
  "closing issue references",
);

const decodeIssueBody = malformed(Schema.Struct({ body: Schema.String }), "plan issue");

export const readPullRequest = Effect.fn("plan.readPullRequest")(function* (
  number: number,
  planNumber: number,
  options: {
    readonly checkIssueBody?: (body: string) => Effect.Effect<void, PlanRefusal>;
  } = {},
) {
  const references = (after: boolean): string =>
    issueConnectionSelection(
      "closingIssuesReferences",
      "number repository{nameWithOwner}",
      "",
      after,
    );
  const withIssue = options.checkIssueBody !== undefined;
  const query = `query($owner:String!,$name:String!,$pr:Int!${withIssue ? ",$plan:Int!" : ""}){repository(owner:$owner,name:$name){nameWithOwner${withIssue ? " issue(number:$plan){body}" : ""} pullRequest(number:$pr){url merged mergedAt baseRefName body headRefOid mergeCommit{oid parents(first:3){nodes{oid}} associatedPullRequests(first:100){${PULL_REQUEST_CONNECTION}}} ${references(false)}}}}`;
  const rawRepo = field(
    yield* graphql(query, withIssue ? { pr: number, plan: planNumber } : { pr: number }),
    "repository",
  );
  if (options.checkIssueBody !== undefined) {
    const issueRead = yield* decodeIssueBody(field(rawRepo, "issue"));
    yield* options.checkIssueBody(issueRead.body);
  }
  const repo = yield* decodePullRequest(rawRepo);
  const { pullRequest } = repo;
  const mergedAt = pullRequest.merged ? yield* decodeMergedAt(pullRequest.mergedAt) : undefined;
  const pageQuery = `query($owner:String!,$name:String!,$pr:Int!,$after:String!){repository(owner:$owner,name:$name){pullRequest(number:$pr){${references(true)}}}}`;
  const closed = yield* decodeClosingReferences(
    yield* connectionNodes(
      field(field(rawRepo, "pullRequest"), "closingIssuesReferences"),
      "closing issue references",
      (after) =>
        graphql(pageQuery, { pr: number, after }).pipe(
          Effect.map((data) =>
            field(field(field(data, "repository"), "pullRequest"), "closingIssuesReferences"),
          ),
        ),
    ),
  );
  const { headRefOid, mergeCommit } = yield* decodeMerge(field(rawRepo, "pullRequest"));
  if (mergedAt === undefined) return { number, merged: false } as const;
  const isThis = (candidate: PullRequestNode): boolean =>
    candidate.number === number && candidate.repository.nameWithOwner === repo.nameWithOwner;
  const landedByItself =
    mergeCommit !== null &&
    mergeCommit.oid !== headRefOid &&
    (yield* pullRequestNodes(
      yield* associatedNodes({ __typename: "Commit", ...mergeCommit }),
    )).some(isThis);
  const read: MergedPullRequest = {
    number,
    url: pullRequest.url,
    merged: true,
    mergedAt,
    baseRefName: pullRequest.baseRefName,
    body: pullRequest.body,
    closesPlan: closed.some(
      (issue) =>
        issue.number === planNumber && issue.repository.nameWithOwner === repo.nameWithOwner,
    ),
    landedByItself,
    mergeCommit:
      mergeCommit === null
        ? null
        : { oid: mergeCommit.oid, parents: mergeCommit.parents.nodes.map((parent) => parent.oid) },
  };
  return read;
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
