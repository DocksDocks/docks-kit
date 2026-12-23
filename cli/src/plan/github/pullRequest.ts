import { Effect, Schema } from "effect";

import { OBJECT_ID } from "../objectId";
import { field, type MergeCommit, type PlanRefusal, type PullRequestNode } from "../types";
import {
  PULL_REQUEST_CONNECTION,
  ParsableTime,
  RepositoryName,
  associatedNodes,
  connectionNodes,
  graphql,
  issueConnectionSelection,
  malformed,
  pullRequestNodes,
} from "./pagination";

const PullRequestFieldsRead = Schema.Struct({
  url: Schema.String,
  merged: Schema.Boolean,
  mergedAt: Schema.optionalKey(Schema.Unknown),
  baseRefName: Schema.String,
  body: Schema.NullOr(Schema.String),
});
const ClosingReference = Schema.Struct({ number: Schema.Int, repository: RepositoryName });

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
