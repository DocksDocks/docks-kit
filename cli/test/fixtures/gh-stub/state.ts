/**
 * The JSON state file of the fake gh (`GH_STUB_STATE`). The plan suites write
 * it through the harness, and the fake gh reads it, changes it, and writes it
 * back on each call. Every field that a case can set is optional unless the
 * harness always writes it. The shapes are type aliases, not interfaces, so
 * that a value also fits the open object type of a GraphQL response.
 */

/** A comment as a case stores it. `author` is a login or a GraphQL actor. */
export type StubComment = {
  id: number;
  body: string;
  author?: string | { login?: string } | null;
  user?: { login?: string };
  createdAt?: string;
  updatedAt?: string;
  url?: string;
  /** When the comment was last edited; null or unset for an unedited comment. */
  lastEditedAt?: string | null;
  /** The reactions on the comment, one per login and content, as the REST reaction endpoints store them. */
  reactions?: Array<StubReaction>;
};

/** A reaction on a comment: its REST id, its author, its content (`rocket`), and when it was added. */
export type StubReaction = { id: number; login: string; content: string; created_at: string };

/** A timeline item of the filing check's trust read that is not a comment. */
export type StubTrustEvent = {
  __typename: "CommentDeletedEvent" | "AssignedEvent" | "UnassignedEvent";
  createdAt: string;
};

/** A REST issue event, such as `{ event: "labeled", label: { name } }`. */
export type StubEvent = {
  event?: string;
  label?: { name: string };
  createdAt?: string;
};

/**
 * A pull request or commit reference that closed an issue, or that a commit
 * lists as associated. The fake gh completes it from `state.prs`.
 */
export type StubReference = {
  __typename?: string;
  number?: number;
  oid?: string;
  url?: string;
  state?: string;
  mergedAt?: string | null;
  body?: string | null;
  baseRefName?: string | null;
  repository?:
    | string
    | { nameWithOwner?: string; name?: string; owner?: { login?: string } }
    | null;
};

/** One timeline item: a ClosedEvent with its closer and its time. */
export type StubTimelineItem = {
  __typename?: string;
  closer?: StubReference | null;
  createdAt?: string;
};

export type StubIssue = {
  number: number;
  title: string;
  body: string;
  state: string;
  stateReason: string | null;
  labels: Array<string>;
  assignees?: Array<string>;
  /** Bot owners, which GitHub lists in `assignedActors` but not in `assignees`. */
  botAssignees?: Array<string>;
  /** The `totalCount` of `assignedActors`, when it differs from the listed actors. */
  assignedActorCount?: number;
  url: string;
  createdAt: string;
  updatedAt: string;
  lastEditedAt?: string | null;
  comments?: Array<StubComment>;
  events?: Array<StubEvent>;
  subIssues?: Array<number>;
  pendingChanges?: Array<StubChange>;
  graphqlReads?: number;
  timelineItems?: Array<StubTimelineItem>;
  /** Fails every GraphQL read that selects the issue. */
  readError?: string;
  /** A parent in another repository. */
  foreignParent?: { number: number; nameWithOwner: string };
  /** How many write fields set the assignees of the issue, also when the list did not change. */
  assigneeWrites?: number;
  /** The issue node ID, which `I_<number>` is when unset; a change of it stands for another issue under the number. */
  nodeId?: string;
  /** The login that created the issue, which the REST issue list filters by `creator`; the viewer when unset. */
  author?: string;
  /** A pull request, which the REST issue list shows with a `pull_request` field. */
  pullRequest?: boolean;
  /** The deleted-comment and assignment events of the trust read, besides the comments. */
  trustEvents?: Array<StubTrustEvent>;
};

/**
 * A change that lands on an issue: the fields that change, a ClosedEvent to
 * add, and the fields that change on other issues at the same time.
 */
export type StubChange = Partial<StubIssue> & {
  afterReads?: number;
  closedEvent?: { closer?: StubReference | null; createdAt?: string };
  otherIssues?: Record<string, Partial<StubIssue>>;
};

export type StubPullRequest = {
  number: number;
  url?: string;
  title?: string;
  state?: string;
  mergedAt?: string | null;
  mergedBy?: unknown;
  mergeStateStatus?: string;
  baseRefName?: string | null;
  headRefName?: string;
  body?: string | null;
  repository: string;
  closingIssuesReferences?: Array<number>;
  /** The head commit; `head<number>` when unset. */
  headRefOid?: string;
  /**
   * The merge commit, the pull request numbers that GitHub associates with it, and its parent oids (the object IDs of
   * the names `base<head>` and of the head when unset); null when unset.
   */
  mergeCommit?: { oid: string; associatedPullRequests?: Array<number>; parents?: Array<string> } | null;
};

export type StubCommit = {
  oid: string;
  repository?: string;
  associatedPullRequests?: Array<StubReference>;
};

export type StubGraphqlErrorEntry = {
  message?: string;
  type?: string;
  path?: Array<string>;
};

/**
 * A GraphQL fault for the next request: a message, a list of errors, or an
 * object whose `on` limits it to one stage (`snapshot`, `list`, `page`,
 * `mutation`).
 */
export type StubGraphqlError =
  | string
  | Array<StubGraphqlErrorEntry>
  | { on?: string; errors?: Array<StubGraphqlErrorEntry>; message?: string };

export type StubLabel = { color: string; description?: string };

export type StubState = {
  repo: {
    nameWithOwner: string;
    visibility: string;
    /** False for a repository with issues turned off; true when unset. */
    hasIssuesEnabled?: boolean;
    defaultBranchRef?: { name: string } | null;
    /** Earlier names (`<owner>/<name>`) that GitHub still resolves to this repository, as after a rename. */
    formerNames?: Array<string>;
  };
  repositoryDefaults?: Record<string, string>;
  viewerLogin?: string;
  labels: Record<string, StubLabel>;
  issues: Array<StubIssue>;
  prs: Array<StubPullRequest>;
  commits?: Array<StubCommit>;
  nextIssue: number;
  nextComment?: number;
  clock?: number;
  /** The argv of each gh call, in call order. */
  calls: Array<Array<string>>;
  /**
   * Recorded GitHub responses. A call whose argv equals the `args` of an entry gets the first such entry's `stdout`,
   * `stderr`, and `status` (0 when unset) before any other handler runs, and the entry is removed, so identical calls
   * replay in order. With no entry left, the other handlers serve the call.
   */
  recorded?: Array<{ args: Array<string>; stdout?: string; stderr?: string; status?: number }>;
  /**
   * Endpoint replay: the pages of each `gh api` endpoint, or of `run list`, or the exit code of a failed request. A
   * call to a missing key fails as a 404.
   */
  pages?: Record<string, { pages: Array<unknown> } | { exit: number }>;
  remoteChange?: { issue: number; viewsBeforeChange: number; body?: string };
  /**
   * A call with exactly the argv `args`, or with an argument that contains `contains`, gives issue `issue` this body,
   * once, before that call is served; with `next`, before the first later call with an argument that contains `next`.
   * `armed` marks that the first call came.
   */
  bodyAfterCall?: {
    args?: Array<string>;
    contains?: string;
    next?: string;
    armed?: boolean;
    issue: number;
    body: string;
  };
  graphqlError?: StubGraphqlError;
  graphqlMissingData?: { on?: string; data?: unknown };
  graphqlMissingCursor?: { on?: string; field: string };
  repoError?: string;
  viewerError?: string;
  issueEditError?: string;
  labelRemovalErrorOnce?: string;
  subIssueErrorOnce?: string;
  reopenLeavesClosed?: boolean;
  afterMutationOnce?: StubChange & { issue: number };
  /** The label fields of the next write request succeed without adding or removing a label. */
  mutationKeepsLabelsOnce?: boolean;
  /** The next field that sets assignees (updateIssue or addAssigneesToAssignable) succeeds without changing them. */
  mutationDropsAssigneesOnce?: boolean;
  /** A change, in the form of a scheduled change, that lands right after one `gh label create`. */
  afterLabelCreateOnce?: StubChange & { issue: number };
  /** The viewer and the repository labels answer without node ids. */
  nodeIdsMissing?: boolean;
  /** A change, in the form of a scheduled change, that lands right before the fields of one write request run. */
  beforeMutationOnce?: StubChange & { issue: number };
  /** The next addComment field fails with this message and posts nothing. */
  addCommentErrorOnce?: string;
  /** The next addComment field posts its comment and then fails with this message. */
  addCommentErrorAfterPostOnce?: string;
  /**
   * The next addComment field posts nothing and answers with the node of the comment that it would post, as a failed
   * request whose response still names a comment: with `error`, the response holds that GraphQL error; gh exits with
   * `exit`.
   */
  addCommentFailsWithNodeOnce?: { error?: string; exit: 0 | 1 };
  /**
   * A change, in the form of a scheduled change, that lands right after one `gh issue view` of the issue: the first
   * view once the issue has served `afterReads` GraphQL reads. The view shows the issue before the change.
   */
  afterIssueViewOnce?: StubChange & { issue: number };
  /**
   * The next addComment field posts its comment and answers with these fields of the comment node in place of the
   * posted ones, as a response that names another comment or author.
   */
  addCommentEdgeOnce?: { fullDatabaseId?: string; author?: string | null; body?: string };
  /** The bytes that each `gh api graphql --input` call read, in call order. */
  inputs?: Array<string>;
  /** The viewer login of the requests after the next write request, as when another credential answers them. */
  viewerAfterMutationOnce?: string;
  /**
   * The argv that the next GraphQL read of an issue runs in the working folder of gh before it answers, as a local
   * change, such as a fetch that moves a ref, that lands while the helper reads GitHub.
   */
  commandOnReadOnce?: Array<string>;
  /**
   * The next GraphQL read of an issue (`read`), or the next addComment field once it has posted its comment (`post`),
   * stores the state and then answers nothing until it is killed, as a request that stalls.
   */
  stallOnce?: "read" | "post";
  /**
   * The issue whose next `gh issue view` that lists the viewer as an assignee shows that assignee with its node id and
   * without its login.
   */
  issueViewOmitsViewerLoginOnce?: number;
  /** The next `gh issue create` fails with this message and creates nothing. */
  issueCreateErrorOnce?: string;
  /** The next `gh issue create` creates the issue and then fails with this message, as a lost response. */
  issueCreateLostOnce?: string;
  /** The next `gh issue create` creates the issue and prints this text in place of its URL. */
  issueCreatePrintsOnce?: string;
  /** The REST id of the next reaction; 1 when unset. */
  nextReaction?: number;
  /** The next reaction POST fails with this message and adds nothing. */
  reactionErrorOnce?: string;
  /** The next reaction DELETE fails with this message and removes nothing. */
  reactionDeleteErrorOnce?: string;
  /** The next reaction POST stores as usual and answers with this status line, content, login (`null` for no user), or time. */
  reactionBodyOnce?: { status?: string; content?: string; login?: string | null; createdAt?: string };
  /** The trust read leaves out the body of the comment with this ID. */
  trustReadOmitsBodyOf?: number;
  /** The next `gh api --include zen` first adds this issue of the viewer, as an issue that a slow create made visible. */
  issueBeforeTimeReadOnce?: { title: string; body: string };
  /** The next REST issue list fails with this message. */
  issueListErrorOnce?: string;
  /** The next REST issue list exits 0 and prints this text in place of its pages. */
  issueListPrintsOnce?: string;
  /** The next `gh api --include zen` answers with no `Date` header. */
  timeReadOmitsDateOnce?: boolean;
  /** What `gh auth token` prints; a fixed test token when unset. */
  authToken?: string;
  /** `gh auth token` fails with this message. */
  authTokenError?: string;
  /** Record the command and the `GH_TOKEN` and `GH_ENTERPRISE_TOKEN` of each gh call in `tokens`. */
  recordTokens?: boolean;
  tokens?: Array<[string, string | null, string | null]>;
  ghLacksParentFlag?: boolean;
  dropCreateAssignee?: boolean;
  issueCloseErrorBeforeWriteOnce?: string;
  issueCloseErrorAfterCommentOnce?: string;
  afterCloseOnce?: StubChange & { graphqlError?: StubGraphqlError };
};

function isStateObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArgv(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((arg: unknown) => typeof arg === "string");
}

function isStubState(value: unknown): value is StubState {
  if (!isStateObject(value)) return false;
  const { repo, labels, issues, prs, nextIssue, calls, recorded, pages } = value;
  return (
    isStateObject(repo) &&
    typeof repo["nameWithOwner"] === "string" &&
    typeof repo["visibility"] === "string" &&
    isStateObject(labels) &&
    Array.isArray(issues) &&
    issues.every(
      (issue: unknown) =>
        isStateObject(issue) && typeof issue["number"] === "number" && Array.isArray(issue["labels"]),
    ) &&
    Array.isArray(prs) &&
    prs.every(
      (pr: unknown) =>
        isStateObject(pr) && typeof pr["number"] === "number" && typeof pr["repository"] === "string",
    ) &&
    typeof nextIssue === "number" &&
    (calls === undefined || calls === null || (Array.isArray(calls) && calls.every(isArgv))) &&
    (recorded === undefined ||
      recorded === null ||
      (Array.isArray(recorded) &&
        recorded.every((entry: unknown) => isStateObject(entry) && isArgv(entry["args"])))) &&
    (pages === undefined ||
      (isStateObject(pages) &&
        Object.values(pages).every(
          (entry) =>
            isStateObject(entry) &&
            (typeof entry["exit"] === "number" || Array.isArray(entry["pages"])),
        )))
  );
}

export function parseStubState(text: string): StubState {
  const state: unknown = JSON.parse(text);
  if (!isStubState(state)) throw new TypeError("invalid gh stub state");
  return state;
}
