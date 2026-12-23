import { Effect } from "effect";

import { refusal } from "./core";
import { parseJson } from "./ghClient";
import {
  readAuthorizingIssue,
  readPinnedIssue,
  type PinnedIssue,
  type PinnedReadOptions,
  type PinnedRepository,
} from "./github/pinnedRead";
import { trustedComments, type CommentSource } from "./reviews";
import { PlanProcess, type PublicationWindow } from "./services";
import { field, type PlanRefusal, type UnknownPostError } from "./types";

const ADD_COMMENT =
  "mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){commentEdge{node{fullDatabaseId body author{login}}}}}";

export const commentSource = (read: PinnedIssue): CommentSource => ({
  assignees:
    read.facts.actorCount === 1 && read.facts.actors.length === 1
      ? read.facts.actors.map((login) => ({ login }))
      : [],
  comments: read.comments,
});

const roundReadOptions = (
  prefix: string,
  defaultBranch: boolean,
  afterPages?: PinnedReadOptions["afterPages"],
) => ({
  refuse: (reason: string): PlanRefusal => refusal(reason, prefix),
  nodeId: true as const,
  defaultBranch,
  afterPages,
});

export const readRoundIssue = Effect.fn("plan.roundPost.readRoundIssue")(function* (
  pinned: PinnedRepository,
  number: number,
  prefix: string,
  defaultBranch: boolean,
) {
  return yield* readPinnedIssue(pinned, number, roundReadOptions(prefix, defaultBranch));
});

export const readAuthorizingRoundIssue = Effect.fn("plan.roundPost.readAuthorizingRoundIssue")(
  function* (
    pinned: PinnedRepository,
    number: number,
    prefix: string,
    defaultBranch: boolean,
    afterPages?: PinnedReadOptions["afterPages"],
  ) {
    return yield* readAuthorizingIssue(
      pinned,
      number,
      roundReadOptions(prefix, defaultBranch, afterPages),
    );
  },
);

const confirmedId = (data: unknown, login: string, body: string): string | undefined => {
  const errors = field(data, "errors");
  if (errors !== undefined && (!Array.isArray(errors) || errors.length > 0)) return undefined;
  const node = field(field(field(field(data, "data"), "addComment"), "commentEdge"), "node");
  const id = field(node, "fullDatabaseId");
  return typeof id === "string" &&
    /^[1-9]\d*$/.test(id) &&
    field(field(node, "author"), "login") === login &&
    field(node, "body") === body
    ? id
    : undefined;
};

export const postedComment = (
  read: PinnedIssue,
  body: string,
  skip: ReadonlySet<string> = new Set(),
) =>
  trustedComments(commentSource(read)).find(
    (comment) =>
      comment.body === body &&
      comment.author?.login === read.facts.login &&
      !skip.has(comment.fullDatabaseId),
  );

export const postRoundComment = Effect.fn("plan.roundPost.postRoundComment")(function* (
  prefix: string,
  pinned: PinnedRepository,
  read: PinnedIssue<string>,
  number: number,
  body: string,
  window: PublicationWindow,
  expired: PlanRefusal,
  unknown: UnknownPostError,
) {
  const processes = yield* PlanProcess;
  const request = JSON.stringify({ query: ADD_COMMENT, variables: { id: read.facts.id, body } });
  const result = yield* processes
    .runStartingBy(window, "gh", ["api", "graphql", "--hostname", pinned.host, "--input", "-"], {
      env: pinned.env,
      input: request,
    })
    .pipe(
      Effect.catchTags({
        SpawnError: () => Effect.undefined,
        LateStartError: () => Effect.fail(expired),
      }),
    );
  const response =
    result?.error === undefined && result?.status === 0 && result.stdout
      ? yield* parseJson(result.stdout, "gh api graphql").pipe(
          Effect.catchTag("GhError", () => Effect.undefined),
        )
      : undefined;
  const id = confirmedId(response, read.facts.login, body);
  if (id !== undefined) return id;

  const held = new Set(read.comments.map((comment) => comment.fullDatabaseId));
  const reconciled = yield* readRoundIssue(pinned, number, prefix, false).pipe(
    Effect.map((again) =>
      again.facts.id === read.facts.id && again.facts.login === read.facts.login
        ? postedComment(again, body, held)?.fullDatabaseId
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (reconciled !== undefined) return reconciled;
  return yield* unknown;
});
