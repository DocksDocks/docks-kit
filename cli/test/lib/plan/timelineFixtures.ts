import { timelineBatchQuery } from "../../../src/plan/timelineTrust";
import type { StubState } from "../../fixtures/gh-stub/state.ts";
import type { PlanCliContext } from "./harness";

export const TIMELINE_HOST = "github.com";
export const TIMELINE_OWNER = "DocksDocks";
export const TIMELINE_REPO = "fixture";
export const TIMELINE_VIEWER = "plan-agent";

export type TimelineNode = Readonly<Record<string, unknown>>;

export interface TimelineBatchEntry {
  readonly number: number;
  readonly node: TimelineNode;
  readonly labeledEvents?: boolean;
}

export function issueCommentNode(options: {
  readonly id: number | string;
  readonly body: string;
  readonly createdAt: string;
  readonly author?: string;
  readonly lastEditedAt?: string | null;
}): TimelineNode {
  return {
    __typename: "IssueComment",
    fullDatabaseId: String(options.id),
    author: { login: options.author ?? TIMELINE_VIEWER },
    createdAt: options.createdAt,
    lastEditedAt: options.lastEditedAt ?? null,
    body: options.body,
  };
}

export function timelineIssueNode(options: {
  readonly number: number;
  readonly nodes: ReadonlyArray<TimelineNode>;
  readonly assignees?: ReadonlyArray<string>;
  readonly labeledEvents?: ReadonlyArray<TimelineNode>;
}): TimelineNode {
  const assignees = options.assignees ?? [TIMELINE_VIEWER];
  return {
    url: `https://${TIMELINE_HOST}/${TIMELINE_OWNER}/${TIMELINE_REPO}/issues/${options.number}`,
    assignedActors: {
      totalCount: assignees.length,
      nodes: assignees.map((login) => ({ login })),
    },
    timelineItems: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: options.nodes,
    },
    ...(options.labeledEvents === undefined
      ? {}
      : {
          labeledEvents: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: options.labeledEvents,
          },
        }),
  };
}

export function timelineBatchReply(
  entries: ReadonlyArray<TimelineBatchEntry>,
  options: {
    readonly status?: number;
    readonly stderr?: string;
    readonly errors?: ReadonlyArray<unknown>;
    readonly overrides?: Readonly<Record<string, unknown>>;
  } = {},
): NonNullable<StubState["recorded"]>[number] {
  const ordered = [...entries].sort((a, b) => a.number - b.number);
  const repository: Record<string, unknown> = Object.fromEntries(
    ordered.map((entry) => [`i${entry.number}`, entry.node]),
  );
  if (options.overrides !== undefined) {
    Object.assign(repository, options.overrides);
  }
  const payload =
    options.errors === undefined
      ? { data: { repository } }
      : { data: { repository }, errors: options.errors };
  return {
    args: [
      "api",
      "graphql",
      "--hostname",
      TIMELINE_HOST,
      "-f",
      `owner=${TIMELINE_OWNER}`,
      "-f",
      `repo=${TIMELINE_REPO}`,
      "-f",
      `query=${timelineBatchQuery(
        ordered.map(({ number, labeledEvents }) => ({
          number,
          ...(labeledEvents === undefined ? {} : { labeledEvents }),
        })),
      )}`,
    ],
    stdout: `${JSON.stringify(payload)}\n`,
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
  };
}

export function recordTimelineBatch(
  context: PlanCliContext,
  entries: ReadonlyArray<TimelineBatchEntry>,
  options: { readonly runs?: number; readonly replace?: boolean } = {},
): void {
  const runs = options.runs ?? 1;
  const reply = timelineBatchReply(entries);
  const replies = Array.from({ length: runs }, () => reply);
  context.updateState((state) => {
    state.recorded = options.replace === true ? replies : [...(state.recorded ?? []), ...replies];
  });
}
