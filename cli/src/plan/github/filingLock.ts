import { Effect, Schema } from "effect";

import { ghFailure, ghResult } from "../ghClient";
import { PlanRefusal } from "../types";
import { CalendarTime, ParsableTime } from "./pagination";
import type { PinnedRepository } from "./pinnedRead";

const FILING_LOCK_CONTENT = "rocket";

interface IncludedResponse {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: string;
}

function includedResponse(output: string): IncludedResponse | undefined {
  const lines = output.split(/\r?\n/);
  const status = /^HTTP\/\S+ (\d{3})\b/.exec(lines[0] ?? "");
  const blank = lines.indexOf("", 1);
  if (status === null || blank < 0) return undefined;
  const headers = new Map(
    lines.slice(1, blank).flatMap((line): Array<[string, string]> => {
      const colon = line.indexOf(":");
      return colon < 0
        ? []
        : [[line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]];
    }),
  );
  return { status: Number(status[1]), headers, body: lines.slice(blank + 1).join("\n") };
}

const decodeReaction = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      content: Schema.String,
      user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
      created_at: CalendarTime,
    }),
  ),
);

interface FilingLock {
  readonly acquiredNow: boolean;
  readonly id: number;
  readonly createdAt: number;
}

export const lockFiling = Effect.fn("plan.lockFiling")(function* (
  target: PinnedRepository,
  comment: string,
  login: string,
) {
  const refuse = (reason: string) =>
    new PlanRefusal({ message: `could not lock comment ${comment}: ${reason}` });
  const result = yield* ghResult(
    [
      "api",
      "--hostname",
      target.host,
      "--include",
      "-X",
      "POST",
      `repos/${target.owner}/${target.name}/issues/comments/${comment}/reactions`,
      "-f",
      `content=${FILING_LOCK_CONTENT}`,
    ],
    { env: target.env },
  );
  if (result.status !== 0) return yield* refuse(ghFailure(result));
  const response = includedResponse(result.stdout);
  if (response === undefined) return yield* refuse("gh printed no HTTP status line");
  if (response.status !== 200 && response.status !== 201)
    return yield* refuse(`GitHub answered HTTP ${response.status}`);
  const reaction = yield* decodeReaction(response.body).pipe(
    Effect.mapError(() => refuse("GitHub returned a malformed reaction")),
  );
  if (reaction.content !== FILING_LOCK_CONTENT || reaction.user?.login !== login)
    return yield* refuse(
      `GitHub returned a reaction that is not the ${FILING_LOCK_CONTENT} of ${login}`,
    );
  const lock: FilingLock = {
    acquiredNow: response.status === 201,
    id: reaction.id,
    createdAt: Date.parse(reaction.created_at),
  };
  return lock;
});

export const unlockFiling = Effect.fn("plan.unlockFiling")(function* (
  target: PinnedRepository,
  comment: string,
  lock: FilingLock,
) {
  const failure = yield* ghResult(
    [
      "api",
      "--hostname",
      target.host,
      "-X",
      "DELETE",
      `repos/${target.owner}/${target.name}/issues/comments/${comment}/reactions/${lock.id}`,
    ],
    { env: target.env },
  ).pipe(
    Effect.map((result) => (result.status === 0 ? undefined : ghFailure(result))),
    Effect.catch((error) => Effect.succeed(error.message)),
  );
  return failure === undefined
    ? undefined
    : `the lock reaction ${lock.id} on comment ${comment} may remain: its release failed (${failure})`;
});

const OwnerIssueFields = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  created_at: ParsableTime,
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  pull_request: Schema.optionalKey(Schema.Unknown),
});
const decodeOwnerIssues = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Array(OwnerIssueFields))),
);

interface OwnerIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly createdAt: number;
}

export const ownerIssuesSince = Effect.fn("plan.ownerIssuesSince")(function* (
  target: PinnedRepository,
  login: string,
  since: string,
) {
  const refuse = (reason: string) =>
    new PlanRefusal({
      message: `cannot list the issues of ${login}: ${reason}`,
    });
  const query = new URLSearchParams({ state: "all", creator: login, since, per_page: "100" });
  const result = yield* ghResult(
    [
      "api",
      "--hostname",
      target.host,
      "--paginate",
      "--slurp",
      `repos/${target.owner}/${target.name}/issues?${query.toString()}`,
    ],
    { env: target.env },
  );
  if (result.status !== 0) return yield* refuse(ghFailure(result));
  const pages = yield* decodeOwnerIssues(result.stdout).pipe(
    Effect.mapError(() => refuse("GitHub returned a malformed issue list")),
  );
  if (pages.length === 0) return yield* refuse("gh printed no page of the issue list");
  return pages
    .flat()
    .filter((issue) => issue.pull_request === undefined && issue.user?.login === login)
    .map((issue): OwnerIssue => ({
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      url: issue.html_url,
      createdAt: Date.parse(issue.created_at),
    }));
});

export const githubTime = Effect.fn("plan.githubTime")(function* (target: PinnedRepository) {
  const refuse = (reason: string) =>
    new PlanRefusal({ message: `cannot read the time of GitHub: ${reason}` });
  const result = yield* ghResult(["api", "--hostname", target.host, "--include", "zen"], {
    env: target.env,
  });
  if (result.status !== 0) return yield* refuse(ghFailure(result));
  const time = Date.parse(includedResponse(result.stdout)?.headers.get("date") ?? "");
  if (!Number.isFinite(time)) return yield* refuse("the response has no Date header");
  return time;
});
