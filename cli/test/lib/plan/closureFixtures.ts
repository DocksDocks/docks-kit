import { issueConnectionSelection } from "../../../src/plan/github/pagination";
import { PLAN_LABELS } from "../../../src/plan/records";
import type { StubReference } from "../../fixtures/gh-stub/state";

export const CLOSED_EVENT_IDENTITY_FIELDS =
  "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid}}}";

export const CLOSED_EVENT_COMMIT_FIELDS =
  "... on ClosedEvent{id createdAt closer{__typename ... on PullRequest{number url state mergedAt baseRefName repository{nameWithOwner}} ... on Commit{oid associatedPullRequests(first:100){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}";

const COMMIT_ASSOCIATED_PRS_PAGE_QUERY =
  "query($owner:String!,$name:String!,$oid:String!,$after:String!){repository(owner:$owner,name:$name){commit:object(expression:$oid){... on Commit{associatedPullRequests(first:100,after:$after){nodes{number url state mergedAt baseRefName repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}}";

const PLAN_LABEL_SELECTIONS = PLAN_LABELS.map(
  (name) => `${name.split(":").at(-1)}:label(name:"${name}"){name id}`,
).join(" ");

export const EXTRA_LABELS: ReadonlyArray<string> = Array.from(
  { length: 99 },
  (_, index) => `topic:${index}`,
);

export const EXTRA_BOTS: ReadonlyArray<string> = Array.from(
  { length: 100 },
  (_, index) => `bot-${index}`,
);

export const EXTRA_ASSOCIATED_PRS: ReadonlyArray<StubReference> = Array.from(
  { length: 100 },
  (_, index) => ({
    number: 5000 + index,
    baseRefName: "main",
  }),
);

const planLabelNode = (name: string): { readonly name: string; readonly id: string } => ({
  name,
  id: `LA_${Buffer.from(name.toLowerCase(), "utf8").toString("base64url")}`,
});

export function snapshotQuery(issueFields: string): string {
  return `query($owner:String!,$name:String!,$number:Int!){viewer{login id} repository(owner:$owner,name:$name){nameWithOwner visibility  ${PLAN_LABEL_SELECTIONS} issue(number:$number){${issueFields}}}}`;
}

const REOPEN_ISSUE_FIELDS = [
  "number title body state stateReason url createdAt updatedAt",
  issueConnectionSelection("labels", "name id"),
  issueConnectionSelection("assignedActors", "... on Actor{login}"),
  "",
  "",
  `latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${CLOSED_EVENT_COMMIT_FIELDS}}}`,
  "",
  "",
].join(" ");

export const REOPEN_SNAPSHOT_QUERY = snapshotQuery(REOPEN_ISSUE_FIELDS);

export function preWriteIssueQuery(closureFields: string): string {
  return `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closureFields}}}}}}`;
}

export function parentIssueQuery(closureFields: string): string {
  return `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id body state stateReason ${issueConnectionSelection("labels", "name")} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closureFields}}}}}}`;
}

export function paginatedIssueQuery(closureFields: string, includeFirstLabels: boolean): string {
  const prefix = includeFirstLabels ? "firstLabels:labels(first:100){nodes{name}} " : "";
  return `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){${prefix}id body state stateReason ${issueConnectionSelection("labels", "name", "", true)} ${issueConnectionSelection("assignedActors", "... on Actor{login} ... on Node{id}")} latestClosure:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{${closureFields}}}}}}`;
}

export function graphqlIssueArgs(
  query: string,
  issueNumber: number,
  options: { readonly templateOwner?: boolean; readonly after?: string } = {},
): Array<string> {
  return [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    ...(options.templateOwner
      ? ["-F", "owner={owner}", "-F", "name={repo}"]
      : ["-f", "owner=DocksDocks", "-f", "name=fixture"]),
    "-F",
    `number=${issueNumber}`,
    ...(options.after === undefined ? [] : ["-f", `after=${options.after}`]),
  ];
}

export function commitAssociatedPrsPageArgs(
  oid: string,
  after = "associatedPullRequests:100",
): Array<string> {
  return [
    "api",
    "graphql",
    "-f",
    `query=${COMMIT_ASSOCIATED_PRS_PAGE_QUERY}`,
    "-f",
    "owner=DocksDocks",
    "-f",
    "name=fixture",
    "-f",
    `oid=${oid}`,
    "-f",
    `after=${after}`,
  ];
}

export function mergedPrNode(
  number: number,
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    number,
    url: `https://github.com/DocksDocks/fixture/pull/${number}`,
    state: "MERGED",
    mergedAt: "2026-08-21T00:00:00Z",
    baseRefName: "main",
    repository: { nameWithOwner: "DocksDocks/fixture" },
    ...overrides,
  };
}

export const UNRELATED_PAGE1_PRS: ReadonlyArray<Record<string, unknown>> = EXTRA_ASSOCIATED_PRS.map(
  (entry) => mergedPrNode(entry.number ?? 0),
);

export function commitCloserNode(
  oid: string,
  associatedPullRequests?: {
    readonly nodes: ReadonlyArray<Record<string, unknown>>;
    readonly hasNextPage?: boolean;
    readonly endCursor?: string | null;
  },
): Record<string, unknown> {
  if (associatedPullRequests === undefined) return { __typename: "Commit", oid };
  return {
    __typename: "Commit",
    oid,
    associatedPullRequests: {
      nodes: associatedPullRequests.nodes,
      pageInfo: {
        hasNextPage: associatedPullRequests.hasNextPage ?? false,
        endCursor: associatedPullRequests.endCursor ?? null,
      },
    },
  };
}

export function closedIssueReply(options: {
  readonly issueNumber: number;
  readonly body: string;
  readonly labelNodes: ReadonlyArray<{ readonly name: string }>;
  readonly closer: Record<string, unknown>;
  readonly includeViewer?: boolean;
  readonly firstLabelNodes?: ReadonlyArray<{ readonly name: string }>;
  readonly labelsPageInfo?: { readonly hasNextPage: boolean; readonly endCursor: string | null };
  readonly assignedActors?: ReadonlyArray<Record<string, unknown>>;
  readonly closureId?: string;
}): string {
  return `${JSON.stringify({
    data: {
      ...(options.includeViewer ? { viewer: { login: "plan-agent" } } : {}),
      repository: {
        issue: {
          ...(options.firstLabelNodes ? { firstLabels: { nodes: options.firstLabelNodes } } : {}),
          id: `I_${options.issueNumber}`,
          body: options.body,
          state: "CLOSED",
          stateReason: "COMPLETED",
          labels: {
            nodes: options.labelNodes,
            pageInfo: options.labelsPageInfo ?? { hasNextPage: false, endCursor: null },
          },
          assignedActors: {
            nodes: options.assignedActors ?? [{ id: "U_plan-agent", login: "plan-agent" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
          latestClosure: {
            nodes: [
              {
                id: options.closureId ?? `CE_${options.issueNumber}_1`,
                createdAt: "2026-08-21T00:00:02Z",
                closer: options.closer,
              },
            ],
          },
        },
      },
    },
  })}\n`;
}

export function closedSnapshotReply(options: {
  readonly issueNumber: number;
  readonly title: string;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly labels: ReadonlyArray<string>;
  readonly closer: Record<string, unknown>;
  readonly closureId?: string;
  readonly extraIssueFields?: Readonly<Record<string, unknown>>;
}): string {
  return `${JSON.stringify({
    data: {
      viewer: { login: "plan-agent", id: "U_plan-agent" },
      repository: {
        nameWithOwner: "DocksDocks/fixture",
        visibility: "PUBLIC",
        ...Object.fromEntries(
          PLAN_LABELS.map((name) => [name.split(":").at(-1) ?? name, planLabelNode(name)]),
        ),
        issue: {
          number: options.issueNumber,
          title: options.title,
          body: options.body,
          state: "CLOSED",
          stateReason: "COMPLETED",
          url: `https://github.com/DocksDocks/fixture/issues/${options.issueNumber}`,
          createdAt: options.createdAt,
          updatedAt: options.updatedAt,
          labels: {
            nodes: options.labels.map(planLabelNode),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
          assignedActors: {
            nodes: [{ login: "plan-agent" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
          latestClosure: {
            nodes: [
              {
                id: options.closureId ?? `CE_${options.issueNumber}_1`,
                createdAt: "2026-08-21T00:00:02Z",
                closer: options.closer,
              },
            ],
          },
          ...options.extraIssueFields,
        },
      },
    },
  })}\n`;
}
