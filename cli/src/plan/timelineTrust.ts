import { Effect } from "effect";

import { chunksOf, isCalendarTime } from "./core";
import { ghFailure, ghResult, ghResultAsync } from "./ghClient";
import { classifyGraphqlBatch } from "./graphqlBatch";
import { holdsRoundHeading } from "./reviewVerdict";
import { ReadConcurrency } from "./services";
import { at, field, type IssueComment, list, sameName, text } from "./types";

export const TIMELINE_TRUST_QUERY =
  "query($owner: String!, $repo: String!, $n: Int!, $endCursor: String) { repository(owner: $owner, name: $repo) { issue(number: $n) { url assignedActors(first: 100) { totalCount nodes { ... on Actor { login } } } timelineItems(itemTypes: [ISSUE_COMMENT, COMMENT_DELETED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT], first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { __typename ... on IssueComment { fullDatabaseId author { login } createdAt lastEditedAt body } ... on CommentDeletedEvent { createdAt } ... on AssignedEvent { createdAt } ... on UnassignedEvent { createdAt } } } } } }";

const TIMELINE_TRUST_ISSUE_FIELDS =
  "url assignedActors(first: 100) { totalCount nodes { ... on Actor { login } } } timelineItems(itemTypes: [ISSUE_COMMENT, COMMENT_DELETED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT], first: 100) { pageInfo { hasNextPage endCursor } nodes { __typename ... on IssueComment { fullDatabaseId author { login } createdAt lastEditedAt body } ... on CommentDeletedEvent { createdAt } ... on AssignedEvent { createdAt } ... on UnassignedEvent { createdAt } } }";

const LABELED_EVENTS_FIELD =
  "labeledEvents: timelineItems(itemTypes: [LABELED_EVENT], first: 100) { pageInfo { hasNextPage endCursor } nodes { ... on LabeledEvent { createdAt label { name } } } }";

export const TIMELINE_BATCH_SIZE = 15;

export interface TimelineBatchRequest {
  readonly number: number;
  readonly read: string;
  readonly labeledEvents?: boolean;
}

export interface LabeledEventEntry {
  readonly name: string | undefined;
  readonly createdAt: string;
}

export interface LabeledEventPage {
  readonly events: ReadonlyArray<LabeledEventEntry>;
  readonly complete: boolean;
}

export interface TimelineBatchEntry {
  readonly trust: TimelineTrust;
  readonly labeledEvents: LabeledEventPage | undefined;
}

export const timelineBatchQuery = (
  entries: ReadonlyArray<Pick<TimelineBatchRequest, "number" | "labeledEvents">>,
): string =>
  `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${entries
    .map(
      (entry) =>
        `i${entry.number}: issue(number: ${entry.number}) { ${TIMELINE_TRUST_ISSUE_FIELDS}${entry.labeledEvents === true ? ` ${LABELED_EVENTS_FIELD}` : ""} }`,
    )
    .join(" ")} } }`;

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
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly strict?: boolean;
    readonly async?: boolean;
  } = {},
) {
  const argv = [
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
  ];
  const processOptions = options.env === undefined ? {} : { env: options.env };
  const result =
    options.async === true
      ? yield* ghResultAsync(argv, processOptions)
      : yield* ghResult(argv, processOptions);
  if (result.status !== 0) {
    const trust: TimelineTrust = {
      kind: "untrusted",
      failure: "read-failed",
      message: `cannot read ${read}: ${ghFailure(result)}`,
    };
    return trust;
  }
  const url = `https://${repository.host}/${repository.owner}/${repository.name}/issues/${number}`;
  return timelineTrust(result.stdout, { number, url }, read, options);
});

const isCalendarValue = (value: unknown): boolean =>
  typeof value === "string" && isCalendarTime(value);

const POSITIVE_ID = /^[1-9]\d*$/;
const isPositiveId = (value: unknown): value is string =>
  typeof value === "string" && POSITIVE_ID.test(value);

const formatDiagnostic = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "number" ||
        typeof value === "boolean" ||
        value === null ||
        value === undefined
      ? String(value)
      : typeof value;

function invalidEntry(node: unknown): string | undefined {
  const kind = at(node, "__typename");
  if (kind === "IssueComment") {
    const id = at(node, "fullDatabaseId");
    if (!isPositiveId(id))
      return `comment ${formatDiagnostic(id)} with no positive integer fullDatabaseId`;
    return typeof at(node, "body") === "string" && isCalendarValue(at(node, "createdAt"))
      ? undefined
      : `comment ${id} with no string body or calendar-time createdAt`;
  }
  if (kind === "AssignedEvent" || kind === "UnassignedEvent")
    return isCalendarValue(at(node, "createdAt"))
      ? undefined
      : `an ${kind} with no calendar-time createdAt`;
  return undefined;
}

export function evaluateTimelinePages(
  pages: ReadonlyArray<unknown>,
  issue: { readonly number: number; readonly url: string },
  read: string,
  options: { readonly strict?: boolean } = {},
): TimelineTrust {
  const untrusted = (failure: TimelineFailure, message: string): TimelineTrust => ({
    kind: "untrusted",
    failure,
    message,
  });
  let owner: string | undefined;
  let url = issue.url;
  const nodes: Array<unknown> = [];
  for (const page of pages) {
    const errors = field(page, "errors");
    if (errors !== undefined && (!Array.isArray(errors) || errors.length > 0))
      return untrusted("read-errors", `${read} returned errors`);
    const node = at(page, "data", "repository", "issue");
    if (!sameName(at(node, "url"), issue.url))
      return untrusted(
        "other-issue",
        `plan #${issue.number} reads as ${formatDiagnostic(at(node, "url"))}, not ${issue.url}`,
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
  const comments: Array<TimelineComment> = [];
  for (const node of nodes) {
    if (at(node, "__typename") !== "IssueComment") continue;
    const fullDatabaseId = at(node, "fullDatabaseId");
    if (!isPositiveId(fullDatabaseId))
      return untrusted(
        "invalid-entry",
        `${read} holds comment ${formatDiagnostic(fullDatabaseId)} with no positive integer fullDatabaseId`,
      );
    comments.push({
      fullDatabaseId,
      body: text(at(node, "body")) ?? "",
      createdAt: formatDiagnostic(at(node, "createdAt")),
      author: { login: text(at(node, "author", "login")) ?? "" },
      lastEditedAt: at(node, "lastEditedAt"),
    });
  }
  const edited = comments.find((comment) => comment.lastEditedAt !== null);
  if (edited !== undefined)
    return untrusted(
      "edited-comment",
      `comment ${edited.fullDatabaseId} was edited (its lastEditedAt is not null)`,
    );
  const firstRound = comments.find((comment) => holdsRoundHeading(comment.body));
  if (firstRound !== undefined) {
    const firstAt = Date.parse(firstRound.createdAt);
    if (!Number.isFinite(firstAt))
      return untrusted(
        "owner-changed",
        `the first review round comment ${firstRound.fullDatabaseId} has an invalid createdAt ${firstRound.createdAt}`,
      );
    const changed = nodes.find((node) => {
      const kind = at(node, "__typename");
      if (kind !== "AssignedEvent" && kind !== "UnassignedEvent") return false;
      const eventAt = Date.parse(formatDiagnostic(at(node, "createdAt")));
      return !Number.isFinite(eventAt) || eventAt >= firstAt;
    });
    if (changed !== undefined)
      return untrusted(
        "owner-changed",
        `the owner changed at ${formatDiagnostic(at(changed, "createdAt"))}, not before the first review round comment`,
      );
  }
  return {
    kind: "trusted",
    owner,
    url,
    trusted: comments.filter((comment) => comment.author?.login === owner),
  };
}

export function timelineTrust(
  output: string,
  issue: { readonly number: number; readonly url: string },
  read: string,
  options: { readonly strict?: boolean } = {},
): TimelineTrust {
  const pages = jsonDocuments(output);
  if (pages === undefined)
    return {
      kind: "untrusted",
      failure: "invalid-json",
      message: `${read} returned invalid JSON`,
    };
  return evaluateTimelinePages(pages, issue, read, options);
}

function labeledEventPage(node: unknown): LabeledEventPage | undefined {
  const connection = field(node, "labeledEvents");
  if (typeof connection !== "object" || connection === null) return undefined;
  const hasNextPage = at(connection, "pageInfo", "hasNextPage");
  const rawNodes = field(connection, "nodes");
  if (typeof hasNextPage !== "boolean" || !Array.isArray(rawNodes)) return undefined;
  const events: Array<LabeledEventEntry> = [];
  for (const entry of rawNodes) {
    const createdAt = text(field(entry, "createdAt"));
    if (createdAt === undefined || !Number.isFinite(Date.parse(createdAt))) return undefined;
    const label = field(entry, "label");
    if (label !== null && (typeof label !== "object" || typeof field(label, "name") !== "string"))
      return undefined;
    events.push({ name: label === null ? undefined : text(field(label, "name")), createdAt });
  }
  return { events, complete: !hasNextPage };
}

export const readTimelineTrustBatch = Effect.fn("plan.readTimelineTrustBatch")(function* (
  repository: { readonly host: string; readonly owner: string; readonly name: string },
  requests: ReadonlyArray<TimelineBatchRequest>,
  options: { readonly env?: NodeJS.ProcessEnv; readonly strict?: boolean } = {},
) {
  const results = new Map<number, TimelineBatchEntry>();
  if (requests.length === 0) return results;
  const concurrency = yield* ReadConcurrency;
  const processOptions = options.env === undefined ? {} : { env: options.env };
  const chunks = chunksOf(requests, TIMELINE_BATCH_SIZE);
  const chunkReplies = yield* Effect.forEach(
    chunks,
    (chunk) =>
      ghResultAsync(
        [
          "api",
          "graphql",
          "--hostname",
          repository.host,
          "-f",
          `owner=${repository.owner}`,
          "-f",
          `repo=${repository.name}`,
          "-f",
          `query=${timelineBatchQuery(chunk)}`,
        ],
        processOptions,
      ).pipe(Effect.map((result) => ({ chunk, result }))),
    { concurrency },
  );

  const needsPagination: Array<{
    readonly req: TimelineBatchRequest;
    readonly labeledEvents: LabeledEventPage | undefined;
  }> = [];

  for (const { chunk, result } of chunkReplies) {
    const docs = jsonDocuments(result.stdout);
    const doc = docs !== undefined && docs.length === 1 ? docs[0] : undefined;
    if (doc === undefined) {
      const failure = result.status !== 0 ? "read-failed" : "invalid-json";
      const detail = ghFailure(result);
      for (const req of chunk) {
        results.set(req.number, {
          trust: {
            kind: "untrusted",
            failure,
            message:
              failure === "read-failed"
                ? `cannot read ${req.read}: ${detail}`
                : `${req.read} returned invalid JSON`,
          },
          labeledEvents: undefined,
        });
      }
      continue;
    }

    const requestsByAlias = new Map(chunk.map((req) => [`i${req.number}`, req]));
    const classified = classifyGraphqlBatch(doc, {
      aliases: new Set(requestsByAlias.keys()),
      fieldErrorPredicates: (alias, fieldName) =>
        fieldName === "labeledEvents" && requestsByAlias.get(alias)?.labeledEvents === true,
    });
    const { repo: repoNode, hasRepo, aliasErrors, fieldErrors } = classified;
    const hasGlobalError = classified.malformedErrors || classified.globalErrors.length > 0;
    const labeledEventErrors = new Set(
      [...fieldErrors.entries()]
        .filter(([, fields]) => fields.has("labeledEvents"))
        .map(([alias]) => alias),
    );

    const unexplainedNonZero =
      result.status !== 0 &&
      (result.status === null ||
        hasGlobalError ||
        !classified.hasErrorsKey ||
        classified.malformedErrors ||
        (aliasErrors.size === 0 && labeledEventErrors.size === 0));
    if (hasGlobalError || !hasRepo || unexplainedNonZero) {
      const failure =
        unexplainedNonZero || (result.status !== 0 && !hasRepo) ? "read-failed" : "read-errors";
      const detail = ghFailure(result);
      for (const req of chunk) {
        results.set(req.number, {
          trust: {
            kind: "untrusted",
            failure,
            message:
              failure === "read-failed"
                ? `cannot read ${req.read}: ${detail}`
                : `${req.read} returned errors`,
          },
          labeledEvents: undefined,
        });
      }
      continue;
    }

    for (const req of chunk) {
      const alias = `i${req.number}`;
      const node = field(repoNode, alias);
      if (
        req.labeledEvents === true &&
        (aliasErrors.has(alias) ||
          (labeledEventErrors.has(alias) && (node === null || node === undefined)))
      ) {
        needsPagination.push({ req, labeledEvents: undefined });
        continue;
      }
      if (aliasErrors.has(alias)) {
        results.set(req.number, {
          trust: {
            kind: "untrusted",
            failure: "read-errors",
            message: `${req.read} returned errors`,
          },
          labeledEvents: undefined,
        });
        continue;
      }
      const labeled =
        req.labeledEvents === true && !labeledEventErrors.has(alias)
          ? labeledEventPage(node)
          : undefined;
      if (at(node, "timelineItems", "pageInfo", "hasNextPage") === true) {
        needsPagination.push({ req, labeledEvents: labeled });
        continue;
      }
      const url = `https://${repository.host}/${repository.owner}/${repository.name}/issues/${req.number}`;
      results.set(req.number, {
        trust: evaluateTimelinePages(
          [{ data: { repository: { issue: node } } }],
          { number: req.number, url },
          req.read,
          options,
        ),
        labeledEvents: labeled,
      });
    }
  }

  if (needsPagination.length > 0) {
    const paginated = yield* Effect.forEach(
      needsPagination,
      ({ req, labeledEvents }) =>
        readTimelineTrust(repository, req.number, req.read, { ...options, async: true }).pipe(
          Effect.map((trust) => ({ number: req.number, trust, labeledEvents })),
        ),
      { concurrency },
    );
    for (const entry of paginated)
      results.set(entry.number, { trust: entry.trust, labeledEvents: entry.labeledEvents });
  }

  return results;
});
