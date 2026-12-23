import { Effect, Schema } from "effect";

import type { RepoTarget } from "../args";
import { graphqlData, runGh, timedGraphqlData } from "../ghClient";
import { PlanProcess, type ClockReading, type ProcessOptions } from "../services";
import { field, GraphqlError, PlanRefusal, type SpawnError } from "../types";
import {
  ASSIGNEE_FIELDS,
  Assignee,
  DefaultBranch,
  PAGE_INFO,
  PageInfo,
  ParsableTime,
  decodeLogin,
  malformed,
  pinnedFields,
  type GhFailure,
  type GhServices,
} from "./pagination";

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
  const refuse = (message: string) => new PlanRefusal({ message });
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
