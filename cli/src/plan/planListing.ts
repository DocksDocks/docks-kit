import { Effect, Schema } from "effect";

import {
  connectionNodes,
  ghResultAsync,
  graphql,
  ISSUE_SUMMARY_FIELDS,
  issueConnectionSelection,
  issueSummaries,
  malformed,
  parseJson,
  ParsableTime,
  STALE_PLAN_FIELDS,
} from "./github";
import { refuse } from "./output";
import { PlanRepository, ReadConcurrency } from "./services";
import { field, GhError, GraphqlError, text, type IssueSummary } from "./types";

export const PLAN_LIST_LIMIT = 500;
const NAMED_PLAN_BATCH_SIZE = 20;

const PLAN_LIST_ARGS =
  ',labels:["plan"],states:[OPEN,CLOSED],orderBy:{field:CREATED_AT,direction:DESC}';
const OPEN_PLAN_ARGS = ',labels:["plan"],states:[OPEN],orderBy:{field:CREATED_AT,direction:DESC}';

interface ListingRepository {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly nameWithOwner: string;
}

export interface PlanSource extends IssueSummary {
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Selection {
  readonly repository: ListingRepository;
  readonly plans: ReadonlyArray<PlanSource>;
  readonly source: "listed" | "named";
  readonly limited: boolean;
}

const PLAN_FIELDS = `${ISSUE_SUMMARY_FIELDS} body createdAt updatedAt`;
const repositoryQuery = (variables: string, selection: string): string =>
  `query($owner:String!,$name:String!${variables}){repository(owner:$owner,name:$name){url nameWithOwner hasIssuesEnabled ${selection}}}`;

const decodeRepository = malformed(
  Schema.Struct({
    url: Schema.String.check(Schema.isPattern(/^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+$/)),
    nameWithOwner: Schema.String,
    hasIssuesEnabled: Schema.Boolean,
  }),
  "repository",
);
const decodePlanFields = malformed(
  Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      body: Schema.String,
      createdAt: ParsableTime,
      updatedAt: ParsableTime,
    }),
  ),
  "plan issues",
);

const repositoryOf = Effect.fn("plan.listing.repository")(function* (data: unknown) {
  const read = yield* decodeRepository(field(data, "repository"));
  if (!read.hasIssuesEnabled) return yield* refuse(`issues are disabled in ${read.nameWithOwner}`);
  const url = new URL(read.url);
  const [owner, name] = url.pathname.slice(1).split("/");
  const repository: ListingRepository = {
    host: url.host,
    owner,
    name,
    nameWithOwner: read.nameWithOwner,
  };
  return repository;
});

const planSources = Effect.fn("plan.listing.planSources")(function* (nodes: ReadonlyArray<object>) {
  const summaries = yield* issueSummaries(nodes, "plan issues");
  const fields = yield* decodePlanFields(nodes);
  return summaries.map((summary, index): PlanSource => ({ ...summary, ...fields[index] }));
});

const planPages = <A, E, R>(
  query: string,
  readRepository: (data: unknown) => Effect.Effect<A, E, R>,
  limit: number,
) =>
  Effect.gen(function* () {
    const first = yield* graphql(query);
    const repository = yield* readRepository(first);
    const nodes = yield* connectionNodes(
      field(field(first, "repository"), "issues"),
      "plan issues",
      (after) =>
        graphql(query, { after }).pipe(
          Effect.map((data) => field(field(data, "repository"), "issues")),
        ),
      limit,
    );
    return { repository, nodes: nodes.slice(0, limit) };
  });

export const listedPlans = Effect.fn("plan.listedPlans")(function* (limit: number) {
  const { repository, nodes } = yield* planPages(
    repositoryQuery(
      ",$after:String",
      issueConnectionSelection("issues", PLAN_FIELDS, PLAN_LIST_ARGS, true),
    ),
    repositoryOf,
    limit,
  );
  const plans = yield* planSources(nodes);
  const selection: Selection = {
    repository,
    plans,
    source: "listed",
    limited: plans.length >= limit,
  };
  return selection;
});

export const namedPlansQuery = (numbers: ReadonlyArray<number>): string =>
  repositoryQuery(
    "",
    numbers.map((number) => `i${number}:issue(number:${number}){${PLAN_FIELDS}}`).join(" "),
  );

export const namedPlans = Effect.fn("plan.namedPlans")(function* (numbers: ReadonlyArray<number>) {
  const chunks: Array<ReadonlyArray<number>> = [];
  for (let index = 0; index < numbers.length; index += NAMED_PLAN_BATCH_SIZE)
    chunks.push(numbers.slice(index, index + NAMED_PLAN_BATCH_SIZE));
  const concurrency = yield* ReadConcurrency;
  const repoState = yield* PlanRepository;
  const chunkArgs = (chunk: ReadonlyArray<number>): Array<string> => {
    const query = namedPlansQuery(chunk);
    if (repoState.target !== undefined) {
      const [owner, name] = repoState.target.nameWithOwner.split("/");
      return [
        "api",
        "graphql",
        "--hostname",
        repoState.target.host,
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
      ];
    }
    const [owner, name] =
      repoState.current === undefined ? [] : repoState.current.nameWithOwner.split("/");
    return owner !== undefined && name !== undefined
      ? ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]
      : ["api", "graphql", "-f", `query=${query}`, "-F", "owner={owner}", "-F", "name={repo}"];
  };
  const reads = yield* Effect.forEach(
    chunks,
    (chunk) => ghResultAsync(chunkArgs(chunk)).pipe(Effect.map((result) => ({ chunk, result }))),
    { concurrency },
  );
  const nodes: Array<object> = [];
  let firstData: unknown;
  for (const { chunk, result } of reads) {
    const response = yield* parseJson(result.stdout, "gh api graphql").pipe(
      Effect.catchTag("GhError", (error) =>
        result.status !== 0
          ? Effect.fail(
              new GhError({
                message: `gh api graphql failed: ${result.stderr.trim() || `exit ${result.status}`}`,
              }),
            )
          : Effect.fail(error),
      ),
    );
    const data = field(response, "data");
    const repo = field(data, "repository");
    const rawErrors = field(response, "errors");
    const malformedErrors = rawErrors !== undefined && !Array.isArray(rawErrors);
    const errors = Array.isArray(rawErrors) ? rawErrors : [];
    const errorMessage = (entry: unknown): string => {
      const message = field(entry, "message");
      if (typeof message === "string") return message;
      if (typeof message === "number" || typeof message === "boolean") return String(message);
      return "malformed errors";
    };
    const aliases = new Set(chunk.map((number) => `i${number}`));
    const aliasErrors = new Map<string, unknown>();
    let firstGlobalError: unknown;
    const hasRepo = typeof repo === "object" && repo !== null;
    for (const entry of errors) {
      const entryPath = field(entry, "path");
      const first = Array.isArray(entryPath) ? entryPath[0] : undefined;
      const second = Array.isArray(entryPath) ? text(entryPath[1]) : undefined;
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof field(entry, "message") === "string" &&
        first === "repository" &&
        second !== undefined &&
        aliases.has(second) &&
        (!hasRepo || field(repo, second) === null || field(repo, second) === undefined)
      ) {
        if (!aliasErrors.has(second)) aliasErrors.set(second, entry);
      } else if (firstGlobalError === undefined) {
        firstGlobalError = entry;
      }
    }
    if (malformedErrors) {
      if (result.status !== 0)
        return yield* new GhError({
          message: `gh api graphql failed: ${result.stderr.trim() || `exit ${result.status}`}`,
        });
      return yield* new GraphqlError({
        message: "gh api graphql returned errors: malformed errors",
      });
    }
    if (
      result.status !== 0 &&
      (result.status === null ||
        !Array.isArray(rawErrors) ||
        errors.length === 0 ||
        (firstGlobalError === undefined && aliasErrors.size === 0))
    )
      return yield* new GhError({
        message: `gh api graphql failed: ${result.stderr.trim() || `exit ${result.status}`}`,
      });
    if (!hasRepo) {
      if (errors.length > 0) {
        return yield* new GraphqlError({
          message: `gh api graphql returned errors: ${errorMessage(errors[0])}`,
        });
      }
      return yield* new GraphqlError({ message: "gh api graphql returned missing data" });
    }
    if (firstGlobalError !== undefined) {
      return yield* new GraphqlError({
        message: `gh api graphql returned errors: ${errorMessage(firstGlobalError)}`,
      });
    }
    firstData ??= data;
    for (const number of chunk) {
      const alias = `i${number}`;
      const aliasError = aliasErrors.get(alias);
      if (aliasError !== undefined) {
        return yield* new GraphqlError({
          message: `gh api graphql returned errors: ${errorMessage(aliasError)}`,
        });
      }
      const node = field(repo, alias);
      if (typeof node !== "object" || node === null)
        return yield* refuse(`issue #${number} was not found`);
      nodes.push(node);
    }
  }
  const selection: Selection = {
    repository: yield* repositoryOf(firstData),
    plans: yield* planSources(nodes),
    source: "named",
    limited: false,
  };
  return selection;
});

export const openPlanPages = planPages(
  `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){nameWithOwner hasIssuesEnabled url ${issueConnectionSelection("issues", STALE_PLAN_FIELDS, OPEN_PLAN_ARGS, true)}}}`,
  (data) => {
    const repository = field(data, "repository");
    return field(repository, "hasIssuesEnabled") === false
      ? Effect.fail(refuse(`issues are disabled in ${String(field(repository, "nameWithOwner"))}`))
      : Effect.succeed(repository);
  },
  PLAN_LIST_LIMIT,
);
