import { Effect, Predicate, Schema } from "effect";

export class PlanRefusal extends Schema.TaggedError<
  PlanRefusal,
  { readonly brand: unique symbol }
>()("PlanRefusal", {
  message: Schema.String,
}) {}

export class GhError extends Schema.TaggedError<GhError, { readonly brand: unique symbol }>()(
  "GhError",
  {
    message: Schema.String,
  },
) {}

export class GraphqlError extends Schema.TaggedError<
  GraphqlError,
  { readonly brand: unique symbol }
>()("GraphqlError", {
  message: Schema.String,
}) {}

export class GitError extends Schema.TaggedError<GitError, { readonly brand: unique symbol }>()(
  "GitError",
  {
    message: Schema.String,
  },
) {}

export class FileError extends Schema.TaggedError<FileError, { readonly brand: unique symbol }>()(
  "FileError",
  {
    message: Schema.String,
    code: Schema.optional(Schema.String),
  },
) {}

export class SpawnError extends Schema.TaggedError<SpawnError, { readonly brand: unique symbol }>()(
  "SpawnError",
  {
    message: Schema.String,
  },
) {}

export class LateStartError extends Schema.TaggedError<
  LateStartError,
  { readonly brand: unique symbol }
>()("LateStartError", {
  message: Schema.String,
}) {}

export class UnknownCreateError extends Schema.TaggedError<
  UnknownCreateError,
  { readonly brand: unique symbol }
>()("UnknownCreateError", {
  message: Schema.String,
}) {}

export class UnknownPostError extends Schema.TaggedError<
  UnknownPostError,
  { readonly brand: unique symbol }
>()("UnknownPostError", {
  message: Schema.String,
}) {}

export type PlanFailure =
  | PlanRefusal
  | GhError
  | GraphqlError
  | GitError
  | FileError
  | SpawnError
  | UnknownCreateError
  | UnknownPostError;

export const fail = (message: string): never => {
  throw new PlanRefusal({ message });
};

export const attempt = <A>(thunk: () => A): Effect.Effect<A, PlanRefusal> =>
  Effect.try({
    try: thunk,
    catch: (error) =>
      error instanceof PlanRefusal
        ? error
        : new PlanRefusal({ message: error instanceof Error ? error.message : String(error) }),
  });

export const field = (value: unknown, key: string): unknown =>
  Predicate.hasProperty(value, key) ? value[key] : undefined;
export const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce((current, key) => field(current, key), value);
export const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
export const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
export const sameName = (left: unknown, right: string): boolean =>
  typeof left === "string" && left.toLowerCase() === right.toLowerCase();

export interface RepositoryInfo {
  readonly nameWithOwner: string;
  readonly visibility: string;
  readonly defaultBranch: string | undefined;
}

export interface LabelNode {
  readonly name: string;
  readonly id: string;
}

export interface NamedLabel {
  readonly name: string;
}

interface Actor {
  readonly login: string;
}

export interface IssueComment {
  readonly fullDatabaseId: string;
  readonly body: string;
  readonly createdAt: string;
  readonly author: Actor | null;
}

export interface PullRequestNode {
  readonly number: number;
  readonly url: string;
  readonly state: string;
  readonly mergedAt: string | null;
  readonly baseRefName: string;
  readonly repository: { readonly nameWithOwner: string };
}

type CommitCloser = {
  readonly __typename: "Commit";
  readonly oid: string;
  readonly associatedPullRequests?: unknown;
};

export type Closer =
  | ({ readonly __typename: "PullRequest" } & PullRequestNode)
  | CommitCloser
  | { readonly __typename: "Other" };

export interface IssueSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly stateReason: string | null;
  readonly labels: ReadonlyArray<NamedLabel>;
}

export interface ParentLink {
  readonly number: number;
  readonly repository: { readonly nameWithOwner: string };
}

export interface PlanIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly stateReason: string | null;
  readonly url: string;
  readonly labels: ReadonlyArray<LabelNode>;
  readonly assignees: ReadonlyArray<Actor>;
  readonly comments: ReadonlyArray<IssueComment>;
  readonly history: ReadonlyArray<NamedLabel>;

  readonly closeEvent: { readonly createdAt: string; readonly closer: Closer | null } | undefined;
  readonly children: ReadonlyArray<IssueSummary>;
  readonly parent: ParentLink | null | undefined;
}

export interface WritablePlanIssue extends PlanIssue {
  readonly viewer: { readonly id: string; readonly login: string };

  claim: "assigned" | "pending" | "confirmed";
}

export interface StatusSource {
  readonly state: string;
  readonly stateReason: string | null;
  readonly labels: ReadonlyArray<NamedLabel>;
}
