/**
 * The GitHub side of the round commands: the pinned read of the plan, the comments that the trust rule reads from it,
 * and the one post of a round comment with its reconciliation read (D9).
 */
import { Effect } from "effect";

import { refusal } from "./gateGit";
import {
  parseJson,
  readAuthorizingIssue,
  readPinnedIssue,
  type PinnedIssue,
  type PinnedReadOptions,
  type PinnedRepository,
} from "./github";
import { trustedComments, type CommentSource } from "./reviews";
import { PlanProcess, type PublicationWindow } from "./services";
import { field, type PlanRefusal, type UnknownPostError } from "./types";

const ADD_COMMENT =
  "mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){commentEdge{node{fullDatabaseId body author{login}}}}}";

/**
 * The plan as the trust rule reads it from a pinned read: every comment, and the sole assignee only when the read
 * counts one assigned actor and lists one, so that a read whose count and list disagree trusts no comment.
 */
export const commentSource = (read: PinnedIssue): CommentSource => ({
  assignees:
    read.facts.actorCount === 1 && read.facts.actors.length === 1
      ? read.facts.actors.map((login) => ({ login }))
      : [],
  comments: read.comments,
});

/** The options of the pinned read of a round command, with its refusals after `prefix`. */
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

/** The pinned read of a round command, with its refusals after `prefix`; the result holds its final read. */
export const readRoundIssue = Effect.fn("plan.roundPost.readRoundIssue")(function* (
  pinned: PinnedRepository,
  number: number,
  prefix: string,
  defaultBranch: boolean,
) {
  return yield* readPinnedIssue(pinned, number, roundReadOptions(prefix, defaultBranch));
});

/**
 * `readRoundIssue` for the read that authorizes a round comment, with the clocks read when the gh call of its final
 * read ended: the start of the publication window. `afterPages` runs after the last comments page and before the
 * final read.
 */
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

/**
 * The posted comment of a mutation response: its ID when the response holds no `errors` and its node names the viewer
 * and the exact body.
 */
const confirmedId = (data: unknown, login: string, body: string): string | undefined => {
  if (field(data, "errors") !== undefined) return undefined;
  const node = field(field(field(field(data, "data"), "addComment"), "commentEdge"), "node");
  const id = field(node, "fullDatabaseId");
  return typeof id === "string" &&
    /^[1-9]\d*$/.test(id) &&
    field(field(node, "author"), "login") === login &&
    field(node, "body") === body
    ? id
    : undefined;
};

/**
 * The trusted comment of the viewer with the exact body `body`, from a pinned read, skipping the comments whose IDs
 * `skip` holds.
 */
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

/**
 * Post `body` on the issue node of the last read with the pinned credential, as one JSON request body on stdin, and
 * confirm it by the mutation result or by one reconciliation read; otherwise the post is unknown. The mutation starts
 * only while `window` is open, checked once the request is built and in the same step as the spawn; a mutation that
 * would start later fails with `expired`, posts nothing, and reads nothing, and a started one runs to the child
 * deadline. Only a successful mutation, a child that exits 0 with a response that holds no `errors`, confirms the post
 * by its result: a failed request can still print a comment node, so it gets the reconciliation read, as a mutation
 * that passes the child deadline does. The read confirms the post only when it names the issue node and the viewer
 * that authorized the mutation. Returns the ID of the posted comment.
 */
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
  // The reconciliation counts only a comment that the authorizing read did not hold, so an older comment with the same
  // body, such as the record of an earlier round on the same head, never confirms this post.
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
