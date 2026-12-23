import { field, text } from "./types";

export interface ClassifyBatchOptions {
  readonly aliases: ReadonlySet<string>;
  readonly fieldErrorPredicates?: (alias: string, fieldName: string) => boolean;
  readonly requireMissingNode?: boolean;
}

export interface GraphqlBatchClassification {
  readonly data: unknown;
  readonly repo: unknown;
  readonly hasRepo: boolean;
  readonly hasErrorsKey: boolean;
  readonly malformedErrors: boolean;
  readonly errors: ReadonlyArray<unknown>;
  readonly globalErrors: ReadonlyArray<unknown>;
  readonly aliasErrors: ReadonlyMap<string, ReadonlyArray<unknown>>;
  readonly fieldErrors: ReadonlyMap<string, ReadonlyMap<string, ReadonlyArray<unknown>>>;
}

export function graphqlErrorMessage(entry: unknown): string {
  const message = field(entry, "message");
  if (typeof message === "string") return message;
  if (typeof message === "number" || typeof message === "boolean") return String(message);
  return "malformed errors";
}

export function classifyGraphqlBatch(
  response: unknown,
  options: ClassifyBatchOptions,
): GraphqlBatchClassification {
  const data = field(response, "data");
  const repo = field(data, "repository");
  const hasRepo = typeof repo === "object" && repo !== null;
  const rawErrors = field(response, "errors");
  const hasErrorsKey = rawErrors !== undefined;
  const malformedErrors = hasErrorsKey && !Array.isArray(rawErrors);
  const errors: ReadonlyArray<unknown> = Array.isArray(rawErrors) ? rawErrors : [];
  const globalErrors: Array<unknown> = [];
  const aliasErrors = new Map<string, Array<unknown>>();
  const fieldErrors = new Map<string, Map<string, Array<unknown>>>();

  for (const entry of errors) {
    const entryPath = field(entry, "path");
    const first = Array.isArray(entryPath) ? entryPath[0] : undefined;
    const second = Array.isArray(entryPath) ? text(entryPath[1]) : undefined;
    const third = Array.isArray(entryPath) ? text(entryPath[2]) : undefined;
    const matchesAlias =
      typeof entry === "object" &&
      entry !== null &&
      typeof field(entry, "message") === "string" &&
      first === "repository" &&
      second !== undefined &&
      options.aliases.has(second);
    if (matchesAlias && third !== undefined && options.fieldErrorPredicates?.(second, third)) {
      let byField = fieldErrors.get(second);
      if (byField === undefined) {
        byField = new Map();
        fieldErrors.set(second, byField);
      }
      const list = byField.get(third);
      if (list === undefined) byField.set(third, [entry]);
      else list.push(entry);
    } else if (
      matchesAlias &&
      (options.requireMissingNode !== true ||
        !hasRepo ||
        field(repo, second) === null ||
        field(repo, second) === undefined)
    ) {
      const list = aliasErrors.get(second);
      if (list === undefined) aliasErrors.set(second, [entry]);
      else list.push(entry);
    } else {
      globalErrors.push(entry);
    }
  }

  return {
    data,
    repo,
    hasRepo,
    hasErrorsKey,
    malformedErrors,
    errors,
    globalErrors,
    aliasErrors,
    fieldErrors,
  };
}
