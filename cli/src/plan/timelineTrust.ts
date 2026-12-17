import { Effect } from "effect";

import { ghResult, isCalendarTime } from "./github";
import { holdsRoundHeading } from "./reviews";
import { at, field, type IssueComment, list, sameName, text } from "./types";

export const TIMELINE_TRUST_QUERY =
  "query($owner: String!, $repo: String!, $n: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { issue(number: $n) { url assignedActors(first: 100) { totalCount nodes { ... on Actor { login } } } timelineItems(itemTypes: [ISSUE_COMMENT, COMMENT_DELETED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT], first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { __typename ... on IssueComment { fullDatabaseId author { login } createdAt lastEditedAt body } ... on CommentDeletedEvent { createdAt } ... on AssignedEvent { createdAt } ... on UnassignedEvent { createdAt } } } } } }";

type TimelineFailure =
  | "read-failed"
  | "invalid-json"
  | "read-errors"
  | "other-issue"
  | "no-single-actor"
  | "actor-differs"
  | "null-entry"
  | "incomplete"
  | "deleted-comment"
  | "edited-comment"
  | "owner-changed"
  | "invalid-entry";

export type TimelineTrust =
  | {
      readonly kind: "trusted";
      readonly owner: string;
      readonly url: string;
      readonly trusted: ReadonlyArray<IssueComment>;
    }
  | { readonly kind: "untrusted"; readonly failure: TimelineFailure; readonly message: string };

interface TimelineComment extends IssueComment {
  readonly lastEditedAt: unknown;
}

const isTimelineNode = (node: unknown): boolean =>
  typeof node === "object" && node !== null && typeof field(node, "__typename") === "string";

function jsonDocuments(output: string): Array<unknown> | undefined {
  const documents: Array<unknown> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < output.length; index += 1) {
    const char = output[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth < 0) return undefined;
      if (depth === 0) {
        try {
          documents.push(JSON.parse(output.slice(start, index + 1)));
        } catch {
          return undefined;
        }
      }
    } else if (depth === 0 && !/\s/.test(char)) return undefined;
  }
  return depth === 0 && documents.length > 0 ? documents : undefined;
}

export const readTimelineTrust = Effect.fn("plan.readTimelineTrust")(function* (
  repository: { readonly host: string; readonly owner: string; readonly name: string },
  number: number,
  read: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly strict?: boolean } = {},
) {
  const result = yield* ghResult(
    [
      "api",
      "graphql",
      "--paginate",
      "--hostname",
      repository.host,
      "-f",
      `owner=${repository.owner}`,
      "-f",
      `repo=${repository.name}`,
      "-F",
      `n=${number}`,
      "-f",
      `query=${TIMELINE_TRUST_QUERY}`,
    ],
    options.env === undefined ? {} : { env: options.env },
  );
  if (result.status !== 0) {
    const trust: TimelineTrust = {
      kind: "untrusted",
      failure: "read-failed",
      message: `cannot read ${read}: ${result.stderr.trim() || `exit ${result.status}`}`,
    };
    return trust;
  }
  const url = `https://${repository.host}/${repository.owner}/${repository.name}/issues/${number}`;
  return timelineTrust(result.stdout, { number, url }, read, options);
});

const isCalendarValue = (value: unknown): boolean =>
  typeof value === "string" && isCalendarTime(value);

function invalidEntry(node: unknown): string | undefined {
  const kind = at(node, "__typename");
  if (kind === "IssueComment")
    return typeof at(node, "body") === "string" && isCalendarValue(at(node, "createdAt"))
      ? undefined
      : `comment ${String(at(node, "fullDatabaseId"))} with no string body or calendar-time createdAt`;
  if (kind === "AssignedEvent" || kind === "UnassignedEvent")
    return isCalendarValue(at(node, "createdAt"))
      ? undefined
      : `an ${kind} with no calendar-time createdAt`;
  return undefined;
}

export function timelineTrust(
  output: string,
  issue: { readonly number: number; readonly url: string },
  read: string,
  options: { readonly strict?: boolean } = {},
): TimelineTrust {
  const untrusted = (failure: TimelineFailure, message: string): TimelineTrust => ({
    kind: "untrusted",
    failure,
    message,
  });
  const pages = jsonDocuments(output);
  if (pages === undefined) return untrusted("invalid-json", `${read} returned invalid JSON`);
  let owner: string | undefined;
  let url = issue.url;
  const nodes: Array<unknown> = [];
  for (const page of pages) {
    if (list(field(page, "errors")).length > 0)
      return untrusted("read-errors", `${read} returned errors`);
    const node = at(page, "data", "repository", "issue");
    if (!sameName(at(node, "url"), issue.url))
      return untrusted(
        "other-issue",
        `plan #${issue.number} reads as ${String(at(node, "url"))}, not ${issue.url}`,
      );
    url = String(at(node, "url"));
    const actors = list(at(node, "assignedActors", "nodes"));
    const login = text(at(actors[0], "login"));
    if (at(node, "assignedActors", "totalCount") !== 1 || actors.length !== 1 || !login)
      return untrusted("no-single-actor", `plan #${issue.number} has no single assigned actor`);
    if (owner !== undefined && owner !== login)
      return untrusted("actor-differs", `the pages of ${read} name different assigned actors`);
    owner = login;
    const timeline = at(node, "timelineItems", "nodes");
    if (!Array.isArray(timeline) || !timeline.every(isTimelineNode))
      return untrusted("null-entry", `${read} holds a missing or null timeline entry`);
    nodes.push(...timeline);
  }
  if (
    owner === undefined ||
    at(pages.at(-1), "data", "repository", "issue", "timelineItems", "pageInfo", "hasNextPage") !==
      false
  )
    return untrusted("incomplete", `${read} did not reach its last page`);
  if (nodes.some((node) => at(node, "__typename") === "CommentDeletedEvent"))
    return untrusted("deleted-comment", "the timeline holds a deleted comment");
  const invalid = options.strict === true ? nodes.map(invalidEntry).find(Boolean) : undefined;
  if (invalid !== undefined) return untrusted("invalid-entry", `${read} holds ${invalid}`);
  const comments: Array<TimelineComment> = nodes
    .filter((node) => at(node, "__typename") === "IssueComment")
    .map((node) => ({
      fullDatabaseId: String(at(node, "fullDatabaseId")),
      body: text(at(node, "body")) ?? "",
      createdAt: String(at(node, "createdAt")),
      author: { login: text(at(node, "author", "login")) ?? "" },
      lastEditedAt: at(node, "lastEditedAt"),
    }));
  const edited = comments.find((comment) => comment.lastEditedAt !== null);
  if (edited !== undefined)
    return untrusted(
      "edited-comment",
      `comment ${edited.fullDatabaseId} was edited (its lastEditedAt is not null)`,
    );
  const firstRound = comments.find((comment) => holdsRoundHeading(comment.body));
  if (firstRound !== undefined) {
    const changed = nodes.find(
      (node) =>
        (at(node, "__typename") === "AssignedEvent" ||
          at(node, "__typename") === "UnassignedEvent") &&
        Date.parse(String(at(node, "createdAt"))) >= Date.parse(firstRound.createdAt),
    );
    if (changed !== undefined)
      return untrusted(
        "owner-changed",
        `the owner changed at ${String(at(changed, "createdAt"))}, not before the first review round comment`,
      );
  }
  return {
    kind: "trusted",
    owner,
    url,
    trusted: comments.filter((comment) => comment.author?.login === owner),
  };
}
