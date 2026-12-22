import { Effect, Predicate, Schema } from "effect";

import { MAX_OUTPUT_MIB, PlanProcess, type ProcessOptions, type ProcessResult } from "./services";
import { field, GhError, GraphqlError } from "./types";

export const GH_MISSING = "gh is not installed or not on PATH";

export interface GhRepoTarget {
  readonly host: string;
  readonly nameWithOwner: string;
}

const ghCommand = (argv: ReadonlyArray<string>): string => argv.slice(0, 2).join(" ");

export const ghFailure = (result: ProcessResult): string =>
  result.stderr.trim() || `exit ${result.status}`;

const ghStarted = Effect.fn("plan.ghStarted")(function* (
  argv: ReadonlyArray<string>,
  result: ProcessResult,
) {
  if (result.error?.code === "ENOENT") return yield* new GhError({ message: GH_MISSING });
  if (result.error?.code === "ETIMEDOUT")
    return yield* new GhError({
      message: `gh ${ghCommand(argv)} did not finish within its deadline`,
    });
  if (result.error?.code === "ENOBUFS")
    return yield* new GhError({
      message: `gh ${ghCommand(argv)} output exceeded ${MAX_OUTPUT_MIB} MiB`,
    });
  if (result.error)
    return yield* new GhError({ message: `gh ${ghCommand(argv)} failed: ${result.error.message}` });
  return result;
});

export const ghResult = Effect.fn("plan.ghResult")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghStarted(argv, yield* (yield* PlanProcess).run("gh", argv, options));
});

export const ghResultAsync = Effect.fn("plan.ghResultAsync")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghStarted(argv, yield* (yield* PlanProcess).runAsync("gh", argv, options));
});

export const ghOutput = Effect.fn("plan.ghOutput")(function* (
  argv: ReadonlyArray<string>,
  result: ProcessResult,
) {
  if (result.status === 0) return result.stdout;
  return yield* new GhError({ message: `gh ${ghCommand(argv)} failed: ${ghFailure(result)}` });
});

export const runGh = Effect.fn("plan.runGh")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghOutput(argv, yield* ghResult(argv, options));
});

const runGhAsync = Effect.fn("plan.runGhAsync")(function* (
  argv: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* ghOutput(argv, yield* ghResultAsync(argv, options));
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const parseJson = Effect.fn("plan.parseJson")(function* (output: string, command: string) {
  return yield* decodeJson(output).pipe(
    Effect.mapError(() => new GhError({ message: `${command} returned invalid JSON` })),
  );
});

const responseData = Effect.fn("plan.responseData")(function* (output: string) {
  const response = yield* parseJson(output, "gh api graphql");
  const errors = field(response, "errors");
  if (!response || (errors !== undefined && (!Array.isArray(errors) || errors.length))) {
    const message = field(field(errors, "0"), "message");
    const detail = String(message);
    return yield* new GraphqlError({
      message: `gh api graphql returned errors: ${Predicate.isNullish(message) ? "malformed errors" : detail}`,
    });
  }
  const data = field(response, "data");
  if (!Predicate.isObjectOrArray(data))
    return yield* new GraphqlError({ message: "gh api graphql returned missing data" });
  return data;
});

export const graphqlData = Effect.fn("plan.graphqlData")(function* (
  fields: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* responseData(yield* runGh(["api", "graphql", ...fields], options));
});

export const graphqlDataAsync = Effect.fn("plan.graphqlDataAsync")(function* (
  fields: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  return yield* responseData(yield* runGhAsync(["api", "graphql", ...fields], options));
});

export const timedGraphqlData = Effect.fn("plan.timedGraphqlData")(function* (
  fields: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  const argv = ["api", "graphql", ...fields];
  const { result, ended } = yield* (yield* PlanProcess).runTimed("gh", argv, options);
  const data = yield* responseData(yield* ghOutput(argv, yield* ghStarted(argv, result)));
  return { data, ended };
});

export const ghRead = Effect.fn("plan.ghClient.ghRead")(function* (
  argv: ReadonlyArray<string>,
  what: string,
  options: ProcessOptions = {},
) {
  const result = yield* ghResult(argv, options);
  if (result.status !== 0)
    return yield* new GhError({ message: `cannot read ${what}: ${ghFailure(result)}` });
  return result.stdout;
});

const ghReadAsync = Effect.fn("plan.ghClient.ghReadAsync")(function* (
  argv: ReadonlyArray<string>,
  what: string,
  options: ProcessOptions = {},
) {
  const result = yield* ghResultAsync(argv, options);
  if (result.status !== 0)
    return yield* new GhError({ message: `cannot read ${what}: ${ghFailure(result)}` });
  return result.stdout;
});

export const ghJsonRead = Effect.fn("plan.ghClient.ghJsonRead")(function* (
  argv: ReadonlyArray<string>,
  what: string,
  options: ProcessOptions = {},
) {
  const stdout = yield* ghRead(argv, what, options);
  return yield* parseJson(stdout, "gh").pipe(
    Effect.mapError(
      () => new GhError({ message: `cannot read ${what}: gh returned invalid JSON` }),
    ),
  );
});

export const ghJsonReadAsync = Effect.fn("plan.ghClient.ghJsonReadAsync")(function* (
  argv: ReadonlyArray<string>,
  what: string,
  options: ProcessOptions = {},
) {
  const stdout = yield* ghReadAsync(argv, what, options);
  return yield* parseJson(stdout, "gh").pipe(
    Effect.mapError(
      () => new GhError({ message: `cannot read ${what}: gh returned invalid JSON` }),
    ),
  );
});

export const restRead = (target: GhRepoTarget, route: string, options: ProcessOptions = {}) =>
  ghJsonRead(
    ["api", "--hostname", target.host, `repos/${target.nameWithOwner}/${route}`],
    route,
    options,
  );

export const restReadAsync = (target: GhRepoTarget, route: string, options: ProcessOptions = {}) =>
  ghJsonReadAsync(
    ["api", "--hostname", target.host, `repos/${target.nameWithOwner}/${route}`],
    route,
    options,
  );

export const restPages = (target: GhRepoTarget, route: string, options: ProcessOptions = {}) =>
  ghJsonRead(
    [
      "api",
      "--hostname",
      target.host,
      `repos/${target.nameWithOwner}/${route}`,
      "--paginate",
      "--slurp",
    ],
    route,
    options,
  );

export const restPagesAsync = (target: GhRepoTarget, route: string, options: ProcessOptions = {}) =>
  ghJsonReadAsync(
    [
      "api",
      "--hostname",
      target.host,
      `repos/${target.nameWithOwner}/${route}`,
      "--paginate",
      "--slurp",
    ],
    route,
    options,
  );
