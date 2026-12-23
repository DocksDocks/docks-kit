/**
 * The fake gh of the plan suites. The executable `gh` beside this file loads
 * it, and the harness puts that folder first on PATH.
 *
 * Protocol: `GH_STUB_STATE` names a JSON state file (see `state.ts`). Each
 * call appends its argv to `state.calls`, replays a recorded response for its
 * argv when `state.recorded` holds one, answers from `state.pages` when it is
 * set, or else serves the request from the
 * state, and writes the state back. The fake gh simulates issues, labels, comments,
 * pull requests, commits, and sub-issues. A GraphQL response holds only the
 * fields that the query selects, so a query that selects too little fails as
 * it would on GitHub.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  parseStubState,
  type StubChange,
  type StubComment,
  type StubGraphqlErrorEntry,
  type StubIssue,
  type StubReference,
  type StubState,
} from "./state.ts";

/** A value that a GraphQL argument or a `gh api` field holds. */
type Variable = null | undefined | boolean | number | string | Array<Variable> | VariableRecord;
type VariableRecord = { [key: string]: Variable };

/** The response key and the arguments of a field whose stored value is a function. */
type FieldSelection = { readonly alias: string; readonly args: Map<string, string> };

/**
 * An object as the fake gh renders it before selection. A function field
 * reads its arguments, such as a connection.
 */
type GqlValue =
  | null
  | undefined
  | boolean
  | number
  | string
  | Array<GqlValue>
  | GqlObject
  | ((selection: FieldSelection) => GqlValue);
type GqlObject = { [key: string]: GqlValue };

export interface GhStubOptions {
  readonly input?: string | Uint8Array;
  readonly cwd?: string;
  readonly readHostStdin?: boolean;
  readonly resolvePath?: (file: string) => string;
}

export interface GhStubResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

class StubExit {
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

// Write to a descriptor synchronously: process.exit() after console.log() truncates large responses.
function writeAll(descriptor: number, text: string): void {
  const buffer = Buffer.from(text);
  for (let offset = 0; offset < buffer.length; ) {
    try {
      offset += fs.writeSync(descriptor, buffer, offset);
    } catch (error) {
      if (errorCode(error) !== "EAGAIN") throw error;
    }
  }
}

export function invokeGhStub(
  rawArgs: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = process.env,
  options: GhStubOptions = {},
): GhStubResult {
  const stdoutChunks: Array<string> = [];
  const stderrChunks: Array<string> = [];
  const args = [...rawArgs];
  function exit(code: number): never {
    throw new StubExit(code);
  }
  const writeOut = (text: string): void => {
    stdoutChunks.push(text);
  };
  const writeErr = (text: string): void => {
    stderrChunks.push(text);
  };
  const emit = (text: string): void => {
    writeOut(`${text}\n`);
  };
  const emitError = (text: string): void => {
    writeErr(`${text}\n`);
  };
  const effectiveCwd = options.cwd ?? process.cwd();
  const resolveLocalPath = (file: string): string =>
    path.isAbsolute(file) ? file : path.resolve(effectiveCwd, file);
  const readInputText = (file: string): string => {
    if (file === "-") {
      if (options.input !== undefined) {
        return typeof options.input === "string"
          ? options.input
          : Buffer.from(options.input).toString("utf8");
      }
      if (options.readHostStdin === true) {
        return fs.readFileSync(0, "utf8");
      }
      return "";
    }
    const target = options.resolvePath ? options.resolvePath(file) : resolveLocalPath(file);
    return fs.readFileSync(target, "utf8");
  };

  try {
    const rawStatePath = env["GH_STUB_STATE"];
    if (!rawStatePath) {
      emitError("GH_STUB_STATE is required");
      exit(2);
    }
    const statePath = resolveLocalPath(rawStatePath);

    const state = parseStubState(fs.readFileSync(statePath, "utf8"));
    state.calls ??= [];
    state.calls.push([...args]);
    if (state.recordTokens)
      (state.tokens ??= []).push([
        args.slice(0, 2).join(" "),
        env["GH_TOKEN"] ?? null,
        env["GH_ENTERPRISE_TOKEN"] ?? null,
      ]);
    const swap = state.bodyAfterCall;
    if (swap !== undefined) {
      const holds = (text: string | undefined) =>
        text !== undefined && args.some((argument) => argument.includes(text));
      const matches =
        (swap.args !== undefined &&
          swap.args.length === args.length &&
          swap.args.every((argument, index) => argument === args[index])) ||
        holds(swap.contains);
      let due = false;
      if (swap.armed === true) due = holds(swap.next);
      else if (matches) {
        if (swap.next === undefined) due = true;
        else swap.armed = true;
      }
      if (due) {
        const issue = state.issues.find((entry) => entry.number === swap.issue);
        if (issue === undefined) throw new Error(`bodyAfterCall names no issue ${swap.issue}`);
        issue.body = swap.body;
        touch(issue);
        delete state.bodyAfterCall;
      }
    }

    const save = (): void => {
      fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
    };

    function die(message: string): never {
      save();
      emitError(message);
      exit(1);
    }

    // Store the state, then answer nothing until the caller kills this process at its deadline, as a request that stalls.
    // A caller without a deadline gets a failure after 30 s instead of an answer.
    function stall(): never {
      save();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
      die("the stalled request was not killed");
    }

/** The options of `gh api` and `gh run list` that take a value. */
const OPTIONS_WITH_VALUE = new Set([
  "--jq",
  "-q",
  "-X",
  "--method",
  "-f",
  "--raw-field",
  "-F",
  "--field",
  "-H",
  "--header",
  "-R",
  "--repo",
  "-w",
  "--workflow",
  "-e",
  "--event",
  "-L",
  "--limit",
  "--json",
  "--hostname",
]);

/** The endpoint of `gh api` (`run list` for `gh run list`), its paging flags, and its `--jq` filter. */
function invocation(): {
  readonly key: string;
  readonly paginate: boolean;
  readonly slurp: boolean;
  readonly filter: string | undefined;
} {
  const runList = args[0] === "run" && args[1] === "list";
  let endpoint: string | undefined;
  let paginate = false;
  let slurp = false;
  let filter: string | undefined;
  for (let index = runList ? 2 : 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--paginate") paginate = true;
    else if (arg === "--slurp") slurp = true;
    else if (OPTIONS_WITH_VALUE.has(arg)) {
      if (arg === "--jq" || arg === "-q") filter = args[index + 1];
      index += 1;
    } else if (!arg.startsWith("-") && endpoint === undefined) endpoint = arg;
  }
  return { key: runList ? "run list" : (endpoint ?? ""), paginate, slurp, filter };
}

// Like gh 2.106.0, refuse `--slurp` without `--paginate` and `--slurp` with `--jq` before any request.
if (args[0] === "api") {
  const call = invocation();
  if (call.slurp && !call.paginate) die("`--paginate` required when passing `--slurp`");
  if (call.slurp && call.filter !== undefined)
    die("the `--slurp` option is not supported with `--jq` or `--template`");
}

// A recorded response answers its argv before every other handler, once: the first remaining entry with equal argv
// is removed, so identical calls replay in order across processes.
const recordedIndex = (state.recorded ?? []).findIndex(
  (entry) =>
    entry.args.length === args.length &&
    entry.args.every((argument, index) => argument === args[index]),
);
if (recordedIndex >= 0) {
  const [reply] = (state.recorded ?? []).splice(recordedIndex, 1);
  save();
  if (reply?.stdout) writeOut(reply.stdout);
  if (reply?.stderr) writeErr(reply.stderr);
  exit(reply?.status ?? 0);
}

// With `state.pages`, `gh api <endpoint>` and `gh run list` answer from the pages of their key, as gh prints them:
// the first page, or every page with `--paginate`, as one array with `--slurp`, each through `jq -r` with `--jq`.
if (state.pages !== undefined && (args[0] === "api" || (args[0] === "run" && args[1] === "list"))) {
  const call = invocation();
  const entry = state.pages[call.key];
  if (entry === undefined) die("gh: Not Found (HTTP 404)");
  save();
  if ("exit" in entry) {
    emitError(`gh: request failed for ${call.key}`);
    exit(entry.exit);
  }
  const pages = call.paginate ? entry.pages : entry.pages.slice(0, 1);
  if (call.slurp) emit(JSON.stringify(pages));
  for (const page of call.slurp ? [] : pages) {
    if (call.filter === undefined) {
      emit(JSON.stringify(page));
      continue;
    }
    const jq = spawnSync("jq", ["-r", call.filter], {
      input: JSON.stringify(page),
      encoding: "utf8",
      env,
    });
    if (jq.error) throw jq.error;
    writeOut(jq.stdout);
    if (jq.status !== 0) {
      emitError(jq.stderr.trimEnd());
      exit(jq.status ?? 1);
    }
  }
  exit(0);
}

function values(flag: string): Array<string> {
  const found: Array<string> = [];
  for (let index = 0; index < args.length; index += 1) {
    const next = args[index + 1];
    if (args[index] === flag && next !== undefined) found.push(next);
  }
  return found;
}

function flagValue(flag: string): string | undefined {
  return values(flag).at(-1);
}

function issueNumber(position = 2): number {
  const number = Number((args[position] ?? "").replace(/^#/, ""));
  if (!Number.isInteger(number) || number < 1) die(`invalid issue number: ${args[position] ?? ""}`);
  return number;
}

function issueByNumber(number: number): StubIssue {
  const issue = state.issues.find((entry) => entry.number === number);
  if (!issue) die(`issue not found: ${number}`);
  return issue;
}

// Node ids are opaque to the helper, as on GitHub. An issue id names the issue number unless the fixture sets one, a
// label id the lowercase label name (repository labels are unique by case-insensitive name), and a user id the login.
function issueNodeId(issue: StubIssue): string {
  return issue.nodeId ?? `I_${issue.number}`;
}

function labelNodeId(name: string): string {
  return `LA_${Buffer.from(name.toLowerCase(), "utf8").toString("base64url")}`;
}

function userNodeId(login: string): string {
  return `U_${login}`;
}

// REST names an issue by its database id; the fake gh derives it from the issue number.
function issueDatabaseId(issue: StubIssue): number {
  return 100_000 + issue.number;
}

// Add `child` to the sub-issues of `parent`, as GitHub does for `issue create --parent` and the REST sub-issues API.
function addSubIssue(parent: StubIssue, child: StubIssue): void {
  if (parent.number === child.number) die("an issue cannot be its own sub-issue");
  if (state.issues.some((entry) => (entry.subIssues ?? []).includes(child.number)))
    die(`issue ${child.number} already has a parent`);
  parent.subIssues = [...(parent.subIssues ?? []), child.number];
  touch(parent);
}

function variableText(value: Variable): string {
  if (value === null || typeof value !== "object") return String(value);
  if (!Array.isArray(value)) {
    if (Object.hasOwn(value, "toString"))
      throw new TypeError("Cannot convert object to primitive value");
    return Object.prototype.toString.call(value);
  }
  let text = "";
  for (let i = 0; i < value.length; i += 1) {
    if (i > 0) text += ",";
    const item = value[i];
    if (item !== undefined && item !== null) text += variableText(item);
  }
  return text;
}

function issueByNodeId(id: Variable): StubIssue {
  const issue = state.issues.find((entry) => issueNodeId(entry) === id);
  if (!issue) die(`Could not resolve to a node with the global id of '${variableText(id)}'`);
  return issue;
}

function labelNameByNodeId(id: string): string {
  const name = /^LA_[\w-]+$/.test(id) ? Buffer.from(id.slice(3), "base64url").toString("utf8") : "";
  if (!name) die(`Could not resolve to a Label node with the global id of '${id}'`);
  return name;
}

function loginByNodeId(id: string): string {
  if (!/^U_./.test(id)) die(`Could not resolve to a User node with the global id of '${id}'`);
  return id.slice(2);
}

// The helper never sends an empty id list (an empty assigneeIds would unassign everyone), so refuse one.
function nodeIds(list: Variable, field: string): Array<string> {
  if (!Array.isArray(list) || list.length === 0) die(`${field} requires a non-empty list of ids`);
  const ids: Array<string> = [];
  for (const id of list) {
    if (typeof id !== "string" || !id) die(`${field} requires a non-empty list of ids`);
    ids.push(id);
  }
  return ids;
}

function labelObject(name: string): GqlObject {
  return { id: labelNodeId(name), name };
}

function labels(names: ReadonlyArray<string>): Array<GqlValue> {
  return names.map(labelObject);
}

function assignees(logins: ReadonlyArray<string> | undefined): Array<GqlValue> {
  return (logins ?? []).map((login) => ({ id: userNodeId(login), login }));
}

function repositoryObject(nameWithOwner: string): GqlObject {
  return { __typename: "Repository", nameWithOwner };
}

function select(
  object: Readonly<Record<string, unknown>>,
  fields: string | undefined,
): Readonly<Record<string, unknown>> {
  if (!fields) return object;
  const selected: Record<string, unknown> = {};
  for (const field of fields.split(",")) selected[field] = object[field];
  return selected;
}

function validateJsonFields(fields: string | undefined, allowed: ReadonlySet<string>): void {
  for (const field of (fields ?? "").split(",").filter(Boolean)) {
    if (!allowed.has(field)) die(`Unknown JSON field: "${field}"`);
  }
}

function isVariable(value: unknown): value is Variable {
  return (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    (Array.isArray(value) ? value.every(isVariable) : isVariableRecord(value))
  );
}

function isVariableRecord(value: unknown): value is VariableRecord {
  return isFieldObject(value) && Object.values(value).every(isVariable);
}

// `gh api graphql` fields as cli/cli pkg/cmd/api/fields.go reads them: gh reads every -f field before any -F
// field. A -f value stays raw. An `@<path>` -F value is the file's bytes. Any other -F value becomes an
// integer, true, false, or null, or else gets its {owner}, {repo}, {branch}, :owner, :repo, and :branch
// placeholders filled from the repository. `key[]=value` fields build an array; a bare `key[]` is empty. With
// `--input <file>` (`-` for stdin), the request body is that file, a JSON object with the query and its variables, and
// `inputs` records its bytes.
function graphqlFields(): VariableRecord {
  const input = flagValue("--input");
  if (input !== undefined) {
    if (values("-f").length > 0 || values("-F").length > 0) die("--input takes no -f or -F field");
    const text = readInputText(input);
    (state.inputs ??= []).push(text);
    const request: unknown = JSON.parse(text);
    if (request === null) throw new TypeError("Cannot read properties of null (reading 'query')");
    const variables = member(request, "variables");
    const requestFields = {
      query: member(request, "query"),
      ...(typeof variables === "string"
        ? Object.fromEntries(Object.entries(variables))
        : typeof variables === "object"
          ? variables
          : undefined),
    };
    if (!isVariableRecord(requestFields)) die("invalid GraphQL input");
    return requestFields;
  }
  const [owner, repo] = state.repo.nameWithOwner.split("/");
  const placeholders: Record<string, string | undefined> = {
    owner,
    repo,
    branch: state.repo.defaultBranchRef?.name ?? "main",
  };
  const magicValue = (raw: string): Variable => {
    if (raw.startsWith("@")) {
      try {
        return readInputText(raw.slice(1));
      } catch (error) {
        die(`open ${raw.slice(1)}: ${String(errorCode(error))}`);
      }
    }
    if (/^[+-]?\d+$/.test(raw)) return Number(raw);
    if (raw === "true" || raw === "false") return raw === "true";
    if (raw === "null") return null;
    return raw.replace(
      /:(owner|repo|branch)\b|\{([a-z]+)\}/g,
      (match, colon: string | undefined, braced: string | undefined) =>
        placeholders[colon ?? braced ?? ""] ?? match,
    );
  };
  const fields: VariableRecord = {};
  for (const [flag, magic] of [
    ["-f", false],
    ["-F", true],
  ] as const) {
    for (const entry of values(flag)) {
      const separator = entry.indexOf("=");
      const key = separator < 0 ? entry : entry.slice(0, separator);
      const name = key.endsWith("[]") ? key.slice(0, -2) : key;
      if (!name || /[[\]]/.test(name)) die(`invalid key: "${entry}"`);
      if (separator < 0 && name === key)
        die(`field "${entry}" requires a value separator '=' character`);
      const raw = separator < 0 ? undefined : entry.slice(separator + 1);
      const fieldValue = magic && raw !== undefined ? magicValue(raw) : raw;
      if (name === key) fields[name] = fieldValue;
      else {
        const list = fields[name];
        const array: Array<Variable> = Array.isArray(list) ? list : [];
        fields[name] = array;
        if (separator >= 0) array.push(fieldValue);
      }
    }
  }
  return fields;
}

function connectionPage(
  nodes: ReadonlyArray<GqlValue>,
  cursor: string | undefined,
  prefix: string,
  first = 100,
): GqlObject {
  let start = 0;
  if (cursor !== undefined) {
    const match = new RegExp(`^${prefix}:(\\d+)$`).exec(cursor);
    if (!match) die(`invalid GraphQL cursor: ${cursor}`);
    start = Number(match[1]);
  }
  const pageNodes = nodes.slice(start, start + first);
  const end = start + pageNodes.length;
  return {
    nodes: pageNodes,
    pageInfo: {
      hasNextPage: end < nodes.length,
      endCursor: pageNodes.length > 0 ? `${prefix}:${end}` : (cursor ?? null),
    },
    totalCount: nodes.length,
  };
}

function graphqlValue(expression: string | undefined, variables: VariableRecord): Variable {
  if (expression === undefined) return undefined;
  if (expression.startsWith("$")) return variables[expression.slice(1)];
  if (expression === "true") return true;
  if (expression === "false") return false;
  if (expression === "null") return null;
  if (/^\d+$/.test(expression)) return Number(expression);
  if (expression.startsWith('"')) {
    const literal: unknown = JSON.parse(expression);
    if (typeof literal === "string") return literal;
  }
  if (expression.startsWith("[")) {
    return splitArguments(expression.slice(1, -1)).map((item) => graphqlValue(item, variables));
  }
  if (expression.startsWith("{")) {
    const entries = [...graphqlArguments(expression.slice(1, -1))];
    return Object.fromEntries(entries.map(([key, item]) => [key, graphqlValue(item, variables)]));
  }
  return expression;
}

// Split arguments, list items, or object fields on the commas outside nested lists, objects, and strings.
function splitArguments(text: string): Array<string> {
  const parts: Array<string> = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === "\\") index += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function graphqlArguments(text: string): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const argument of splitArguments(text)) {
    const separator = argument.indexOf(":");
    if (separator < 0) die(`invalid GraphQL argument: ${argument}`);
    parsed.set(argument.slice(0, separator).trim(), argument.slice(separator + 1).trim());
  }
  return parsed;
}

// Each `<field>(...)` of a query, with its alias and its arguments. The fake gh counts them to refuse queries that it
// does not model and reads the issue number before it answers the query.
function graphqlSelections(query: string, field: string): Array<FieldSelection> {
  const pattern = new RegExp(`(?:(\\w+)\\s*:\\s*)?${field}\\s*\\(([^)]*)\\)`, "g");
  return [...query.matchAll(pattern)].map((match) => ({
    alias: match[1] ?? field,
    args: graphqlArguments(match[2] ?? ""),
  }));
}

// The text of a selection set from `start`, the index after its opening brace, to its matching closing brace.
function selectionSetAt(text: string, start: number): string {
  let depth = 1;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}" && (depth -= 1) === 0) return text.slice(start, index);
  }
  return text.slice(start);
}

// The selection set of the one operation in `query`: the text inside the braces after the optional `query` or
// `mutation` keyword, operation name, and variable definitions.
function operationSelection(query: string): string {
  const header = /^\s*(?:(?:query|mutation)\b\s*\w*\s*(?:\([^)]*\))?\s*)?\{/.exec(query);
  if (!header) die(`fake gh cannot read the GraphQL operation: ${query}`);
  return selectionSetAt(query, header[0].length);
}

type SelectionField = {
  readonly key: string;
  readonly name: string;
  readonly args: Map<string, string>;
  readonly nested: string | null;
};

// The object types of each abstract type that a query names in an inline fragment, as GitHub's schema lists them.
// `Node` lists only the actor types, the only `Node` fragment that the helper reads.
const ABSTRACT_TYPES: Readonly<Record<string, ReadonlyArray<string>>> = {
  Actor: ["Bot", "EnterpriseUserAccount", "Mannequin", "Organization", "User"],
  Node: ["Bot", "EnterpriseUserAccount", "Mannequin", "Organization", "User"],
};

// The fields that a selection set names at its own level, in query order. Each field has its response key (its alias,
// or else its name), its name, its arguments, and the text of its nested selection set (null if it has none). An
// inline fragment `... on <type>{...}` adds its fields only when `typename` is <type> or one of its object types, as
// GitHub applies only the fragments that match the object. Commas are white space in GraphQL. Like
// `graphqlSelections`, this reads arguments up to the first `)`.
function selectionFields(selection: string, typename: string | undefined): Array<SelectionField> {
  const fields: Array<SelectionField> = [];
  let index = 0;
  const skipSpace = (): void => {
    while (index < selection.length && /[\s,]/.test(selection[index] ?? "")) index += 1;
  };
  const readName = (): string => {
    const match = /^[_A-Za-z]\w*/.exec(selection.slice(index));
    if (!match) die(`fake gh cannot read the GraphQL selection at: ${selection.slice(index)}`);
    index += match[0].length;
    skipSpace();
    return match[0];
  };
  const readSet = (): string => {
    const set = selectionSetAt(selection, index + 1);
    index += set.length + 2;
    return set;
  };
  for (skipSpace(); index < selection.length; skipSpace()) {
    if (selection.startsWith("...", index)) {
      index += 3;
      skipSpace();
      const on = readName();
      const type = on === "on" ? readName() : "";
      if (!type || selection[index] !== "{")
        die(`fake gh reads only inline fragments '... on <type>{...}': ${selection}`);
      const set = readSet();
      if (type === typename || (typename !== undefined && ABSTRACT_TYPES[type]?.includes(typename)))
        fields.push(...selectionFields(set, typename));
      continue;
    }
    const key = readName();
    let name = key;
    if (selection[index] === ":") {
      index += 1;
      skipSpace();
      name = readName();
    }
    let fieldArgs = new Map<string, string>();
    if (selection[index] === "(") {
      const end = selection.indexOf(")", index);
      if (end < 0) die(`fake gh cannot read the GraphQL arguments of '${name}': ${selection}`);
      fieldArgs = graphqlArguments(selection.slice(index + 1, end));
      index = end + 1;
      skipSpace();
    }
    fields.push({ key, name, args: fieldArgs, nested: selection[index] === "{" ? readSet() : null });
  }
  return fields;
}

// `object` as GitHub returns it for a selection set: only the fields that the set names at its own level, each under
// its response key, and each object field only with the fields of its nested set, at every level. For
// `{landed: mergedAt}` GitHub returns `landed` with the value of `mergedAt`, and no `mergedAt`. A fixture field that
// the query does not select must not reach the helper, or a test passes for a query that GitHub would answer without
// that field. A stored function gives the value of a field that reads its arguments, such as a connection; it gets the
// response key and arguments. A selected field that the object does not store is a field that the fake gh does not
// model, so the fake gh refuses it.
function selectFields(object: GqlObject, selection: string): GqlObject {
  // GitHub merges the selections of one response key, and refuses a key that names two different fields. The merged
  // field reads the arguments of its first selection; the fake gh does not compare the arguments.
  const keys = new Map<
    string,
    { name: string; args: Map<string, string>; sets: Array<string | null> }
  >();
  const typename = typeof object["__typename"] === "string" ? object["__typename"] : undefined;
  for (const field of selectionFields(selection, typename)) {
    const merged = keys.get(field.key);
    if (merged && merged.name !== field.name)
      die(`Field '${field.key}' has a field conflict: ${merged.name} or ${field.name}?`);
    if (merged) merged.sets.push(field.nested);
    else keys.set(field.key, { name: field.name, args: field.args, sets: [field.nested] });
  }
  const selected: GqlObject = {};
  for (const [key, { name, args: fieldArgs, sets }] of keys) {
    if (!Object.hasOwn(object, name))
      die(`fake gh does not model field '${name}' of ${typename ?? "this object"}`);
    const stored = object[name];
    const resolved = typeof stored === "function" ? stored({ alias: key, args: fieldArgs }) : stored;
    selected[key] = selectValue(resolved, name, sets.filter(Boolean).join(" "));
  }
  return selected;
}

// The value of field `name` as GitHub returns it for `nested`, the merged text of the field's nested selection sets.
// Each object in a list gets the same nested selection set.
function selectValue(stored: GqlValue, name: string, nested: string): GqlValue {
  if (Array.isArray(stored)) return stored.map((item) => selectValue(item, name, nested));
  if (stored === null || typeof stored !== "object") return stored;
  // GitHub refuses a query that selects an object field without its subfields.
  if (!nested.trim())
    die(
      `Field must have selections (field '${name}' has no selections. Did you mean '${name} { ... }'?)`,
    );
  return selectFields(stored, nested);
}

function graphqlPage(
  nodes: ReadonlyArray<GqlValue>,
  selection: FieldSelection,
  variables: VariableRecord,
  allowed: ReadonlyArray<string>,
): GqlObject {
  for (const name of selection.args.keys()) {
    if (!allowed.includes(name)) die(`Unknown GraphQL argument: "${name}"`);
  }
  const first = graphqlValue(selection.args.get("first") ?? "100", variables);
  if (typeof first !== "number" || !Number.isInteger(first) || first < 1 || first > 100)
    die(`invalid GraphQL page size: ${variableText(first)}`);
  const after = graphqlValue(selection.args.get("after") ?? "", variables) || undefined;
  return connectionPage(
    nodes,
    after === undefined ? undefined : variableText(after),
    selection.alias,
    first,
  );
}

function observeIssue(issue: StubIssue): void {
  if (state.remoteChange?.issue !== issue.number) return;
  if (state.remoteChange.viewsBeforeChange > 0) {
    state.remoteChange.viewsBeforeChange -= 1;
  } else {
    issue.body = state.remoteChange.body ?? `${issue.body}\n`;
    touch(issue);
    delete state.remoteChange;
  }
}

// A scheduled change lands once the issue has served `afterReads` GraphQL reads, so the next request that
// reads or writes the issue sees it: a close that GitHub records a while after a merge, or a change that
// someone makes while the helper waits. A `closedEvent` becomes the latest ClosedEvent of the timeline, and
// `otherIssues` maps an issue number to the fields that change on that issue at the same time, such as a child plan
// that reopens.
function applyDueChanges(issue: StubIssue): void {
  const reads = issue.graphqlReads ?? 0;
  const pending = issue.pendingChanges ?? [];
  const due = pending.filter((change) => (change.afterReads ?? 0) <= reads);
  if (due.length === 0) return;
  issue.pendingChanges = pending.filter((change) => !due.includes(change));
  for (const change of due) applyChange(issue, change);
}

function applyChange(issue: StubIssue, change: StubChange): void {
  const { closedEvent, otherIssues, ...fields } = change;
  delete fields.afterReads;
  Object.assign(issue, fields);
  if (closedEvent) {
    issue.timelineItems ??= [];
    issue.timelineItems.push({ __typename: "ClosedEvent", ...closedEvent });
  }
  touch(issue);
  for (const [number, otherFields] of Object.entries(otherIssues ?? {})) {
    const other = issueByNumber(Number(number));
    Object.assign(other, otherFields);
    touch(other);
  }
}

function readIssue(issue: StubIssue): void {
  applyDueChanges(issue);
  issue.graphqlReads = (issue.graphqlReads ?? 0) + 1;
}

function isFieldObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The field `key` of `parent` when `parent` is an object, as `parent?.[key]` reads it. */
function member(parent: unknown, key: string): unknown {
  return isFieldObject(parent) ? parent[key] : undefined;
}

function respondGraphql(data: GqlObject, stage: string): never {
  const response: { data: unknown; errors?: Array<StubGraphqlErrorEntry> } = { data };
  const error = state.graphqlError;
  const errorStage = typeof error === "object" && !Array.isArray(error) ? error.on : undefined;
  if (error && (errorStage === undefined || errorStage === stage)) {
    response.errors = Array.isArray(error)
      ? error
      : typeof error === "string"
        ? [{ message: error }]
        : (error.errors ?? [{ message: variableText(error.message ?? error) }]);
    delete state.graphqlError;
  }
  const missing = state.graphqlMissingData;
  if (missing && (missing.on === undefined || missing.on === stage)) {
    response.data = missing.data ?? null;
    delete state.graphqlMissingData;
  }
  const missingCursor = state.graphqlMissingCursor;
  if (missingCursor && (missingCursor.on === undefined || missingCursor.on === stage)) {
    const connection = member(
      member(member(response.data, "repository"), "issue"),
      missingCursor.field,
    );
    const pageInfo = member(connection, "pageInfo");
    if (!isFieldObject(pageInfo) || pageInfo["hasNextPage"] !== true)
      die(`no next page for ${missingCursor.field}`);
    pageInfo["endCursor"] = null;
    delete state.graphqlMissingCursor;
  }
  emit(JSON.stringify(response));
  save();
  exit(0);
}

// gh prints a GraphQL response that holds errors, reports the messages on stderr, and exits 1.
function failGraphql(data: GqlObject, errors: ReadonlyArray<StubGraphqlErrorEntry>): never {
  emit(JSON.stringify({ data, errors }));
  save();
  emitError(`gh: ${errors.map((error) => error.message).join("\n")}`);
  exit(1);
}

const PAGE_ARGUMENTS = ["first", "after"];

// The repository that a pull request reference names, or else this repository.
function referenceRepo(reference: StubReference): string {
  const { repository } = reference;
  if (typeof repository === "string") return repository;
  return (
    repository?.nameWithOwner ??
    (repository?.owner?.login && repository?.name
      ? `${repository.owner.login}/${repository.name}`
      : state.repo.nameWithOwner)
  );
}

// A pull request, for a closer, an associated pull request, or Repository.pullRequest, with every field that the fake
// gh can return. `selectFields` then keeps the fields that the query selects. The nested repository has its type, so
// that `__typename` and `... on Repository{...}` read it as on GitHub.
function pullRequestObject(reference: StubReference): GqlObject {
  const repo = referenceRepo(reference);
  const pullRequest = (state.prs ?? []).find(
    (entry) => entry.number === reference.number && entry.repository === repo,
  );
  const prState =
    pullRequest?.state ??
    reference.state ??
    (pullRequest?.mergedAt || reference.mergedAt ? "MERGED" : "OPEN");
  return {
    __typename: "PullRequest",
    number: reference.number,
    url: pullRequest?.url ?? reference.url ?? `https://github.com/${repo}/pull/${reference.number}`,
    body: pullRequest?.body ?? reference.body ?? null,
    state: prState,
    merged: prState === "MERGED",
    mergedAt: pullRequest?.mergedAt ?? reference.mergedAt ?? null,
    baseRefName: pullRequest?.baseRefName ?? reference.baseRefName ?? null,
    repository: repositoryObject(repo),
    headRefOid: pullRequest?.headRefOid ?? `head${reference.number}`,
    mergeCommit: pullRequest?.mergeCommit
      ? mergeCommitObject(
          pullRequest.mergeCommit,
          repo,
          pullRequest.headRefOid ?? `head${reference.number}`,
        )
      : null,
  };
}

// The merge commit of a pull request fixture, with its associated pull requests as one page and its parents: the
// object IDs (SHA-1 of the names) of the base `base<head>` and of the head `head`, unless the fixture names them (a
// squash or rebase merge has one parent).
function mergeCommitObject(
  commit: { oid: string; associatedPullRequests?: Array<number>; parents?: Array<string> },
  repo: string,
  head: string,
): GqlObject {
  return {
    __typename: "Commit",
    oid: commit.oid,
    parents: (selection) =>
      graphqlPage(
        (commit.parents ?? [`base${head}`, head].map(objectIdOf)).map((oid) => ({
          __typename: "Commit",
          oid,
        })),
        selection,
        {},
        PAGE_ARGUMENTS,
      ),
    associatedPullRequests: (selection) =>
      graphqlPage(
        (commit.associatedPullRequests ?? []).map((number) =>
          pullRequestObject({ number, repository: repo }),
        ),
        selection,
        {},
        PAGE_ARGUMENTS,
      ),
  };
}

// A deterministic object ID for a fixture name that is no object ID.
function objectIdOf(name: string): string {
  return createHash("sha1").update(name).digest("hex");
}

// A commit, for a closer or Repository.object. Its associatedPullRequests connection pages with the arguments of the
// field that selects it, and `selectFields` gives each page the fields that this field selects.
function commitObject(oid: Variable, variables: VariableRecord): GqlObject {
  return {
    __typename: "Commit",
    oid,
    associatedPullRequests: (selection) => {
      const commit = (state.commits ?? []).find(
        (entry) =>
          entry.oid === oid &&
          (entry.repository ?? state.repo.nameWithOwner) === state.repo.nameWithOwner,
      );
      if (!commit) die(`commit not found: ${state.repo.nameWithOwner}@${variableText(oid)}`);
      return graphqlPage(
        (commit.associatedPullRequests ?? []).map((reference) => pullRequestObject(reference)),
        selection,
        variables,
        PAGE_ARGUMENTS,
      );
    },
  };
}

// Issue.timelineItems for the item types that the helper reads: the labeled events as a connection, and the latest
// close (`last:1`) as at most one ClosedEvent. Each connection reads its nodes with its own selection set, so two
// aliased connections can select different fields of the same close.
function timelineItems(
  issue: StubIssue,
  selection: FieldSelection,
  variables: VariableRecord,
): GqlValue {
  const types = selection.args.get("itemTypes");
  if (types === "[LABELED_EVENT]" || types === "LABELED_EVENT") {
    const events = (issue.events ?? [])
      .filter((event) => event.event === "labeled")
      .map(
        (event): GqlObject => ({
          __typename: "LabeledEvent",
          createdAt: event.createdAt ?? issue.updatedAt,
          label: event.label ? labelObject(event.label.name) : null,
        }),
      );
    return graphqlPage(events, selection, variables, [...PAGE_ARGUMENTS, "itemTypes"]);
  }
  if (types !== "[CLOSED_EVENT]" && types !== "CLOSED_EVENT")
    die(`unsupported timeline item types: ${types ?? "(missing)"}`);
  for (const argument of selection.args.keys()) {
    if (!["last", "itemTypes"].includes(argument)) die(`Unknown GraphQL argument: "${argument}"`);
  }
  const last = graphqlValue(selection.args.get("last") ?? "1", variables);
  if (last !== 1) die("latest closure must request last:1");
  const closedEvents = (issue.timelineItems ?? []).filter(
    (event) => event.__typename === "ClosedEvent" || Object.hasOwn(event, "closer"),
  );
  const latest = closedEvents.at(-1);
  if (!latest) return { nodes: [] };
  const latestId = member(latest, "id");
  const id = typeof latestId === "string" ? latestId : `CE_${issue.number}_${closedEvents.length}`;
  const stored = latest.closer;
  let closer: GqlValue = stored;
  if (stored?.__typename === "PullRequest") closer = pullRequestObject(stored);
  else if (stored?.__typename === "Commit") closer = commitObject(stored.oid, variables);
  // GitHub stamps every close; a fixture close without a time reads as the issue's last update.
  return {
    nodes: [
      { __typename: "ClosedEvent", id, createdAt: latest.createdAt ?? issue.updatedAt, closer },
    ],
  };
}

// Issue.parent: the issue whose sub-issues hold this one, or null. A fixture `foreignParent` ({ number,
// nameWithOwner }) stands for a parent in another repository.
function parentObject(issue: StubIssue): GqlObject | null {
  if (issue.foreignParent) {
    return {
      number: issue.foreignParent.number,
      repository: repositoryObject(issue.foreignParent.nameWithOwner),
    };
  }
  const linked = state.issues.find((entry) => (entry.subIssues ?? []).includes(issue.number));
  return linked
    ? { number: linked.number, repository: repositoryObject(state.repo.nameWithOwner) }
    : null;
}

// An issue with every field that the fake gh can return, as stored now. `selectFields` then keeps the fields that the
// query selects, and each connection pages with the arguments of the field that selects it.
function issueObject(issue: StubIssue, variables: VariableRecord): GqlObject {
  const page =
    (nodes: ReadonlyArray<GqlValue>) =>
    (selection: FieldSelection): GqlValue =>
      graphqlPage(nodes, selection, variables, PAGE_ARGUMENTS);
  const users = (issue.assignees ?? []).map(
    (login): GqlObject => ({ __typename: "User", id: userNodeId(login), login }),
  );
  const bots = (issue.botAssignees ?? []).map(
    (login): GqlObject => ({ __typename: "Bot", id: `BOT_${login}`, login }),
  );
  return {
    __typename: "Issue",
    id: issueNodeId(issue),
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    stateReason: issue.stateReason,
    url: issue.url,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    lastEditedAt: issue.lastEditedAt ?? null,
    labels: page(labels(issue.labels)),
    assignees: page(users),
    // `assignedActorCount` answers a `totalCount` that differs from the listed actors, as an inconsistent response.
    assignedActors: (selection) => {
      const connection = graphqlPage([...users, ...bots], selection, variables, PAGE_ARGUMENTS);
      return issue.assignedActorCount === undefined
        ? connection
        : { ...connection, totalCount: issue.assignedActorCount };
    },
    comments: page((issue.comments ?? []).map((comment) => commentNode(comment, issue))),
    subIssues: (selection) =>
      page((issue.subIssues ?? []).map((number) => issueObject(issueByNumber(number), variables)))(
        selection,
      ),
    parent: () => parentObject(issue),
    timelineItems: (selection) => timelineItems(issue, selection, variables),
  };
}

// A mutation payload, limited to what its field selects. `selectValue` reads every selected field before the next
// mutation field runs, so the payload shows the issue as stored right after its own field ran.
function mutationPayload(field: SelectionField, payload: GqlObject): GqlValue {
  return selectValue({ clientMutationId: null, ...payload }, field.name, field.nested ?? "");
}

function requireInput(
  field: SelectionField,
  input: VariableRecord,
  keys: ReadonlyArray<string>,
): void {
  for (const key of Object.keys(input))
    if (!keys.includes(key)) die(`unsupported ${field.name} input field: ${key}`);
  for (const key of keys)
    if (!Object.hasOwn(input, key)) die(`${field.name} requires input field ${key}`);
}

// GitHub runs the top-level fields of a mutation serially, in document order. updateIssue replaces the body
// and the assignee list that its input names; the label mutations add or remove labels by node id;
// reopenIssue, addComment, and addAssigneesToAssignable reopen, comment as the viewer, and add assignees. A
// field that fails resolves to null with an error, and the later fields still run.
function respondMutation(query: string, variables: VariableRecord): never {
  // The fault flags that faulted `gh issue edit` fault the write request before any field runs.
  if (state.issueEditError) die(state.issueEditError);
  for (const issue of state.issues) applyDueChanges(issue);
  // `beforeMutationOnce` lands a change after the helper's last read and before the write, as a racing writer does.
  if (state.beforeMutationOnce) {
    const { issue: number, ...change } = state.beforeMutationOnce;
    delete state.beforeMutationOnce;
    applyChange(issueByNumber(number), change);
  }
  const mutationNames = [
    "updateIssue",
    "addLabelsToLabelable",
    "removeLabelsFromLabelable",
    "reopenIssue",
    "addComment",
    "addAssigneesToAssignable",
  ];
  const fields = selectionFields(operationSelection(query), undefined);
  if (fields.length === 0 || fields.some((field) => !mutationNames.includes(field.name)))
    die(`unsupported GraphQL mutation: ${query}`);
  if (
    state.labelRemovalErrorOnce &&
    fields.some((field) => field.name === "removeLabelsFromLabelable")
  ) {
    const message = state.labelRemovalErrorOnce;
    delete state.labelRemovalErrorOnce;
    die(message);
  }
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const data: GqlObject = {};
  const errors: Array<StubGraphqlErrorEntry> = [];
  let failedWithNode: StubState["addCommentFailsWithNodeOnce"];
  for (const field of fields) {
    const input = graphqlValue(field.args.get("input") ?? "null", variables);
    if (!input || typeof input !== "object" || Array.isArray(input))
      die(`${field.name} requires an input object`);
    if (field.name === "updateIssue") {
      const issue = issueByNodeId(input["id"]);
      for (const key of Object.keys(input)) {
        if (!["id", "body", "assigneeIds"].includes(key))
          die(`unsupported UpdateIssueInput field: ${key}`);
      }
      if (Object.hasOwn(input, "body")) {
        const newBody = input["body"];
        if (typeof newBody !== "string") die("UpdateIssueInput.body must be a string");
        issue.body = newBody;
      }
      if (Object.hasOwn(input, "assigneeIds")) {
        const logins = nodeIds(input["assigneeIds"], "assigneeIds").map(loginByNodeId);
        if (!state.mutationDropsAssigneesOnce) issue.assignees = [...new Set(logins)];
        delete state.mutationDropsAssigneesOnce;
        issue.assigneeWrites = (issue.assigneeWrites ?? 0) + 1;
      }
      touch(issue);
      data[field.key] = mutationPayload(field, { issue: issueObject(issue, variables) });
      continue;
    }
    if (field.name === "reopenIssue") {
      requireInput(field, input, ["issueId"]);
      const issue = issueByNodeId(input["issueId"]);
      // GitHub refuses every state change of an issue that it left closed with reason REOPENED (#90).
      if (issue.state === "CLOSED" && issue.stateReason === "REOPENED") {
        data[field.key] = null;
        errors.push({ path: [field.key], message: "Could not reopen the issue." });
        continue;
      }
      if (issue.state === "CLOSED") {
        // reopenLeavesClosed reproduces #90: a reopen that races GitHub's close leaves the issue stuck.
        if (!state.reopenLeavesClosed) issue.state = "OPEN";
        issue.stateReason = "REOPENED";
        touch(issue);
      }
      data[field.key] = mutationPayload(field, { issue: issueObject(issue, variables) });
      continue;
    }
    if (field.name === "addComment") {
      requireInput(field, input, ["subjectId", "body"]);
      const issue = issueByNodeId(input["subjectId"]);
      const commentBody = input["body"];
      if (typeof commentBody !== "string" || !commentBody)
        die("AddCommentInput.body must be a non-empty string");
      // `addCommentFailsWithNodeOnce` posts nothing and still answers with the node of the comment that it would post.
      if (state.addCommentFailsWithNodeOnce) {
        failedWithNode = state.addCommentFailsWithNodeOnce;
        delete state.addCommentFailsWithNodeOnce;
        const unposted: StubComment = {
          id: state.nextComment ?? 1,
          body: commentBody,
          author: state.viewerLogin,
          createdAt: issue.updatedAt,
        };
        if (failedWithNode.error !== undefined)
          errors.push({ path: [field.key], message: failedWithNode.error });
        data[field.key] = mutationPayload(field, {
          subject: issueObject(issue, variables),
          commentEdge: { node: commentJson(unposted, issue) },
        });
        continue;
      }
      if (state.addCommentErrorOnce) {
        data[field.key] = null;
        errors.push({ path: [field.key], message: state.addCommentErrorOnce });
        delete state.addCommentErrorOnce;
        continue;
      }
      touch(issue);
      state.nextComment ??= 1;
      const comment: StubComment = {
        id: state.nextComment++,
        body: commentBody,
        author: state.viewerLogin,
        createdAt: issue.updatedAt,
      };
      issue.comments ??= [];
      issue.comments.push(comment);
      // `addCommentErrorAfterPostOnce` posts the comment and then fails the field, as a request that landed but errored.
      if (state.addCommentErrorAfterPostOnce) {
        data[field.key] = null;
        errors.push({ path: [field.key], message: state.addCommentErrorAfterPostOnce });
        delete state.addCommentErrorAfterPostOnce;
        continue;
      }
      // `addCommentEdgeOnce` answers with other fields of the comment node than the posted comment has.
      const node = commentJson(comment, issue);
      const edge = state.addCommentEdgeOnce;
      delete state.addCommentEdgeOnce;
      if (edge?.fullDatabaseId !== undefined) node["fullDatabaseId"] = edge.fullDatabaseId;
      if (edge?.body !== undefined) node["body"] = edge.body;
      if (edge?.author !== undefined) node["author"] = edge.author === null ? null : { login: edge.author };
      data[field.key] = mutationPayload(field, {
        subject: issueObject(issue, variables),
        commentEdge: { node },
      });
      continue;
    }
    if (field.name === "addAssigneesToAssignable") {
      requireInput(field, input, ["assignableId", "assigneeIds"]);
      const issue = issueByNodeId(input["assignableId"]);
      const logins = nodeIds(input["assigneeIds"], "assigneeIds").map(loginByNodeId);
      if (!state.mutationDropsAssigneesOnce)
        issue.assignees = [...new Set([...(issue.assignees ?? []), ...logins])];
      delete state.mutationDropsAssigneesOnce;
      issue.assigneeWrites = (issue.assigneeWrites ?? 0) + 1;
      touch(issue);
      data[field.key] = mutationPayload(field, { assignable: issueObject(issue, variables) });
      continue;
    }
    const issue = issueByNodeId(input["labelableId"]);
    const names = nodeIds(input["labelIds"], "labelIds").map(labelNameByNodeId);
    if (state.mutationKeepsLabelsOnce) {
      // The field answers as it would, but the labels stay as stored.
    } else if (field.name === "addLabelsToLabelable") {
      for (const name of names) {
        const stored = Object.keys(state.labels).find((label) => same(label, name));
        if (!stored) die(`Could not resolve to a Label node with the name '${name}'`);
        if (!issue.labels.some((label) => same(label, stored))) issue.labels.push(stored);
      }
    } else {
      issue.labels = issue.labels.filter((label) => !names.some((name) => same(name, label)));
    }
    touch(issue);
    data[field.key] = mutationPayload(field, { labelable: issueObject(issue, variables) });
  }
  // `afterMutationOnce` holds an issue number and a change, in the form of a scheduled change, that lands right after
  // one write request, such as a label that someone adds before the helper reads the plan again.
  delete state.mutationKeepsLabelsOnce;
  if (state.afterMutationOnce) {
    const { issue: number, ...change } = state.afterMutationOnce;
    delete state.afterMutationOnce;
    applyChange(issueByNumber(number), change);
  }
  if (state.viewerAfterMutationOnce !== undefined) {
    state.viewerLogin = state.viewerAfterMutationOnce;
    delete state.viewerAfterMutationOnce;
  }
  if (state.stallOnce === "post" && fields.some((field) => field.name === "addComment")) {
    delete state.stallOnce;
    stall();
  }
  if (failedWithNode !== undefined) {
    emit(JSON.stringify(errors.length ? { data, errors } : { data }));
    save();
    if (failedWithNode.exit !== 0) emitError("gh: the request failed");
    exit(failedWithNode.exit);
  }
  if (errors.length) failGraphql(data, errors);
  respondGraphql(data, "mutation");
}

function commentLogin(comment: StubComment): string | undefined {
  return typeof comment.author === "string"
    ? comment.author
    : (comment.author?.login ?? comment.user?.login);
}

function commentJson(comment: StubComment, issue: StubIssue): GqlObject {
  const login = commentLogin(comment);
  return {
    id: comment.id,
    // GitHub's IssueComment.fullDatabaseId: the number after `#issuecomment-` in the comment URL, as a string.
    fullDatabaseId: String(comment.id),
    body: comment.body,
    author: login ? { login } : null,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt ?? comment.createdAt,
    url: comment.url ?? `${issue.url}#issuecomment-${comment.id}`,
    lastEditedAt: comment.lastEditedAt ?? null,
  };
}

// GitHub's global node ID of an issue comment, which `node(id:)` resolves.
function commentNodeId(comment: StubComment): string {
  return `IC_${comment.id}`;
}

// An issue comment as a GraphQL `IssueComment` object: its `id` is its global node ID.
function commentNode(comment: StubComment, issue: StubIssue): GqlObject {
  return { ...commentJson(comment, issue), __typename: "IssueComment", id: commentNodeId(comment) };
}

function apiCommentJson(comment: StubComment, issue: StubIssue): GqlObject {
  const rendered = commentJson(comment, issue);
  return {
    id: rendered["id"],
    body: rendered["body"],
    user: rendered["author"],
    created_at: rendered["createdAt"],
    updated_at: rendered["updatedAt"],
    html_url: rendered["url"],
  };
}

// `gh issue view --json` prints each comment with gh's own comment fields (cli/cli api/queries_comments.go), of which
// the fake gh models these; GraphQL-only fields such as `fullDatabaseId` stay out.
function issueJson(issue: StubIssue): Record<string, unknown> & { labels: Array<GqlValue> } {
  return {
    ...issue,
    id: issueNodeId(issue),
    labels: labels(issue.labels),
    assignees: assignees(issue.assignees),
    comments: (issue.comments ?? []).map((comment) =>
      select(commentJson(comment, issue), "id,body,author,createdAt,url"),
    ),
  };
}

function touch(issue: StubIssue): void {
  state.clock = (state.clock ?? 0) + 1;
  issue.updatedAt = new Date(Date.parse("2026-08-20T20:00:00Z") + state.clock * 1000).toISOString();
}

// GitHub's time now: the stub clock, but never before the latest comment, whose time the harness takes from its ID,
// so that what GitHub creates now comes after every comment.
function stubNow(): number {
  return Math.max(clockTime(), latestCommentTime());
}

function clockTime(): number {
  return Date.parse("2026-08-20T20:00:00Z") + (state.clock ?? 0) * 1000;
}

function latestCommentTime(): number {
  const times = state.issues
    .flatMap((issue) => issue.comments ?? [])
    .map((comment) => Date.parse(comment.createdAt ?? ""))
    .filter((time) => !Number.isNaN(time));
  return Math.max(Number.NEGATIVE_INFINITY, ...times);
}

// `gh api --include` prints the status line and the headers, a blank line, and then the body.
function emitIncluded(status: string, headers: Readonly<Record<string, string>>, body: string): void {
  const lines = Object.entries(headers).map(([name, text]) => `${name}: ${text}`);
  emit([`HTTP/2.0 ${status}`, ...lines, "", body].join("\n"));
}

// The trust read of the filing check (`TIMELINE_TRUST_QUERY`): the comments, the deleted-comment and assignment events
// in time order, 100 to a page, each page as its own JSON document, as `gh api graphql --paginate` prints them.
function respondTrustRead(variables: VariableRecord): never {
  const requested = `${variableText(variables["owner"])}/${variableText(variables["repo"])}`;
  if (requested.toLowerCase() !== state.repo.nameWithOwner.toLowerCase())
    die(`repository not found: ${requested}`);
  const issue = issueByNumber(Number(variables["n"]));
  if (issue.readError) die(issue.readError);
  readIssue(issue);
  const comments = (issue.comments ?? []).map((comment) => {
    const login = commentLogin(comment);
    return {
      __typename: "IssueComment",
      fullDatabaseId: String(comment.id),
      author: login ? { login } : null,
      createdAt: comment.createdAt ?? issue.createdAt,
      lastEditedAt: comment.lastEditedAt ?? null,
      body: comment.id === state.trustReadOmitsBodyOf ? undefined : comment.body,
    };
  });
  const nodes = [...comments, ...(issue.trustEvents ?? [])].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  const actors = [...(issue.assignees ?? []), ...(issue.botAssignees ?? [])].map(
    (login): GqlObject => ({ login }),
  );
  const pages: Array<string> = [];
  for (let start = 0; start === 0 || start < nodes.length; start += 100) {
    const end = Math.min(start + 100, nodes.length);
    pages.push(
      JSON.stringify({
        data: {
          repository: {
            issue: {
              url: issue.url,
              assignedActors: { totalCount: issue.assignedActorCount ?? actors.length, nodes: actors },
              timelineItems: {
                pageInfo: { hasNextPage: end < nodes.length, endCursor: `trust:${end}` },
                nodes: nodes.slice(start, end),
              },
            },
          },
        },
      }),
    );
  }
  emit(pages.join("\n"));
  save();
  exit(0);
}

/** Each page of `items`, 100 items to a page, as `--paginate --slurp` prints them. */
function slurpPages<T>(items: ReadonlyArray<T>): Array<Array<T>> {
  const pages: Array<Array<T>> = [];
  for (let index = 0; index < items.length; index += 100) pages.push(items.slice(index, index + 100));
  if (pages.length === 0) pages.push([]);
  return pages;
}

const [group, command] = args;
const ISSUE_JSON_FIELDS = new Set([
  "id",
  "number",
  "title",
  "body",
  "state",
  "stateReason",
  "labels",
  "assignees",
  "url",
  "createdAt",
  "updatedAt",
  "comments",
]);
const PR_JSON_FIELDS = new Set([
  "number",
  "title",
  "body",
  "state",
  "url",
  "mergedAt",
  "mergedBy",
  "mergeStateStatus",
  "baseRefName",
  "headRefName",
]);

const commentsEndpoint = /^repos\/([^/]+)\/([^/]+)\/issues\/([1-9]\d*)\/comments$/.exec(
  command ?? "",
);
if (group === "api" && commentsEndpoint) {
  if (!args.includes("--paginate") || !args.includes("--slurp"))
    die("issue comments api requires --paginate and --slurp");
  const repo = `${commentsEndpoint[1]}/${commentsEndpoint[2]}`;
  if (repo !== state.repo.nameWithOwner) die(`repository not found: ${repo}`);
  const issue = issueByNumber(Number(commentsEndpoint[3]));
  const comments = (issue.comments ?? []).map((comment) => apiCommentJson(comment, issue));
  emit(JSON.stringify(slurpPages(comments)));
  save();
  exit(0);
}

const eventsEndpoint = /^repos\/([^/]+)\/([^/]+)\/issues\/([1-9]\d*)\/events$/.exec(
  command ?? "",
);
if (group === "api" && eventsEndpoint) {
  if (!args.includes("--paginate") || !args.includes("--slurp"))
    die("issue events api requires --paginate and --slurp");
  const repo = `${eventsEndpoint[1]}/${eventsEndpoint[2]}`;
  if (repo !== state.repo.nameWithOwner) die(`repository not found: ${repo}`);
  const issue = issueByNumber(Number(eventsEndpoint[3]));
  emit(JSON.stringify(slurpPages(issue.events ?? [])));
  save();
  exit(0);
}

// The REST reactions of an issue comment: a POST adds the reaction of the viewer once and answers 201, or 200 with the
// stored reaction when the viewer added that content already; a DELETE removes one reaction. `reactionErrorOnce`
// fails one POST before it adds anything, and `reactionDeleteErrorOnce` fails one DELETE before it removes anything.
const reactionsEndpoint =
  /^repos\/([^/]+)\/([^/]+)\/issues\/comments\/([1-9]\d*)\/reactions(?:\/([1-9]\d*))?$/.exec(
    invocation().key,
  );
if (group === "api" && reactionsEndpoint) {
  const repo = `${reactionsEndpoint[1]}/${reactionsEndpoint[2]}`;
  if (repo.toLowerCase() !== state.repo.nameWithOwner.toLowerCase())
    die(`repository not found: ${repo}`);
  const id = Number(reactionsEndpoint[3]);
  const comment = state.issues
    .flatMap((issue) => issue.comments ?? [])
    .find((entry) => entry.id === id);
  if (!comment) die("gh: Not Found (HTTP 404)");
  const method = (flagValue("--method") ?? flagValue("-X") ?? "GET").toUpperCase();
  if (method === "DELETE" && reactionsEndpoint[4] !== undefined) {
    if (state.reactionDeleteErrorOnce) {
      const message = state.reactionDeleteErrorOnce;
      delete state.reactionDeleteErrorOnce;
      die(message);
    }
    comment.reactions = (comment.reactions ?? []).filter(
      (reaction) => reaction.id !== Number(reactionsEndpoint[4]),
    );
    save();
    exit(0);
  }
  if (method !== "POST" || reactionsEndpoint[4] !== undefined)
    die(`unsupported reaction api method: ${method}`);
  if (!args.includes("--include")) die("the reaction POST requires --include");
  if (state.reactionErrorOnce) {
    const message = state.reactionErrorOnce;
    delete state.reactionErrorOnce;
    die(message);
  }
  const content = values("-f")
    .find((entry) => entry.startsWith("content="))
    ?.slice("content=".length);
  if (!content) die("the reaction POST requires -f content=<content>");
  const login = state.viewerLogin ?? "";
  comment.reactions ??= [];
  const stored = comment.reactions.find(
    (reaction) => reaction.login === login && reaction.content === content,
  );
  const reaction = stored ?? {
    id: (state.nextReaction = (state.nextReaction ?? 0) + 1),
    login,
    content,
    created_at: new Date(stubNow()).toISOString(),
  };
  if (!stored) comment.reactions.push(reaction);
  const answered = state.reactionBodyOnce ?? {};
  delete state.reactionBodyOnce;
  emitIncluded(
    answered.status ?? (stored ? "200 OK" : "201 Created"),
    { "Content-Type": "application/json; charset=utf-8" },
    JSON.stringify({
      id: reaction.id,
      content: answered.content ?? reaction.content,
      created_at: answered.createdAt ?? reaction.created_at,
      user: answered.login === null ? null : { login: answered.login ?? reaction.login },
    }),
  );
  save();
  exit(0);
}

// The REST issue list with `creator` and `since`: the issues of that creator last updated strictly after `since`, as
// GitHub documents it, 100 to a page with `--paginate --slurp`. `issueListErrorOnce` fails one list.
const issueListEndpoint = /^repos\/([^/]+)\/([^/]+)\/issues\?(.*)$/.exec(invocation().key);
if (group === "api" && issueListEndpoint) {
  const repo = `${issueListEndpoint[1]}/${issueListEndpoint[2]}`;
  if (repo.toLowerCase() !== state.repo.nameWithOwner.toLowerCase())
    die(`repository not found: ${repo}`);
  if (!args.includes("--paginate") || !args.includes("--slurp"))
    die("the issue list api requires --paginate and --slurp");
  if (state.issueListErrorOnce) {
    const message = state.issueListErrorOnce;
    delete state.issueListErrorOnce;
    die(message);
  }
  const query = new URLSearchParams(issueListEndpoint[3]);
  if (query.get("state") !== "all" || query.get("per_page") !== "100")
    die(`unsupported issue list query: ${issueListEndpoint[3] ?? ""}`);
  const creator = query.get("creator");
  const since = Date.parse(query.get("since") ?? "");
  if (!creator || Number.isNaN(since))
    die(`the issue list needs creator and since: ${issueListEndpoint[3] ?? ""}`);
  const listed = state.issues
    .filter((issue) => (issue.author ?? state.viewerLogin) === creator)
    .filter((issue) => Date.parse(issue.updatedAt) > since)
    .map((issue) => ({
      number: issue.number,
      title: issue.title,
      body: issue.body,
      html_url: issue.url,
      created_at: issue.createdAt,
      updated_at: issue.updatedAt,
      user: { login: issue.author ?? state.viewerLogin },
      ...(issue.pullRequest === true ? { pull_request: { html_url: issue.url } } : {}),
    }));
  const printed = state.issueListPrintsOnce;
  delete state.issueListPrintsOnce;
  emit(printed ?? JSON.stringify(slurpPages(listed)));
  save();
  exit(0);
}

// `gh api --include zen`: GitHub's time now in the `Date` header. `issueBeforeTimeReadOnce` first adds an issue of the
// viewer, created now.
if (group === "api" && invocation().key === "zen") {
  if (!args.includes("--include")) die("the zen read requires --include");
  if (state.issueBeforeTimeReadOnce) {
    const at = new Date(stubNow()).toISOString();
    const number = state.nextIssue++;
    state.issues.push({
      number,
      ...state.issueBeforeTimeReadOnce,
      state: "OPEN",
      stateReason: null,
      labels: [],
      url: `https://github.com/${state.repo.nameWithOwner}/issues/${number}`,
      createdAt: at,
      updatedAt: at,
      author: state.viewerLogin ?? undefined,
    });
    delete state.issueBeforeTimeReadOnce;
  }
  const omitsDate = state.timeReadOmitsDateOnce === true;
  delete state.timeReadOmitsDateOnce;
  emitIncluded(
    "200 OK",
    {
      ...(omitsDate ? {} : { Date: new Date(stubNow()).toUTCString() }),
      "Content-Type": "text/plain;charset=utf-8",
    },
    "Keep it logically awesome.",
  );
  save();
  exit(0);
}

// The REST issue read and the REST sub-issue add, the path that the helper takes when gh lacks `issue create --parent`.
// `subIssueErrorOnce` fails one sub-issue add before it writes anything.
const issueEndpoint = /^repos\/([^/]+)\/([^/]+)\/issues\/([1-9]\d*)(\/sub_issues)?$/.exec(
  command ?? "",
);
if (group === "api" && issueEndpoint) {
  const repo = `${issueEndpoint[1]}/${issueEndpoint[2]}`;
  if (repo !== state.repo.nameWithOwner) die(`repository not found: ${repo}`);
  const issue = issueByNumber(Number(issueEndpoint[3]));
  const method = (
    flagValue("--method") ??
    flagValue("-X") ??
    (values("-F").length || values("-f").length ? "POST" : "GET")
  ).toUpperCase();
  if (!issueEndpoint[4]) {
    if (method !== "GET") die(`unsupported issue api method: ${method}`);
    emit(
      JSON.stringify({
        id: issueDatabaseId(issue),
        node_id: issueNodeId(issue),
        number: issue.number,
      }),
    );
    save();
    exit(0);
  }
  if (method !== "POST") die(`unsupported sub-issues api method: ${method}`);
  if (state.subIssueErrorOnce) {
    const message = state.subIssueErrorOnce;
    delete state.subIssueErrorOnce;
    die(message);
  }
  const { sub_issue_id: id } = graphqlFields();
  const subIssue = state.issues.find((entry) => issueDatabaseId(entry) === id);
  if (!Number.isInteger(id) || !subIssue) die("HTTP 422: Validation Failed (sub_issue_id)");
  addSubIssue(issue, subIssue);
  emit(JSON.stringify({ id, number: subIssue.number }));
  save();
  exit(0);
}

/** A list argument of a GraphQL field, such as `labels` or `states`. */
function listArgument(argument: Variable, name: string): Array<Variable> {
  if (!Array.isArray(argument)) die(`GraphQL argument ${name} is not a list`);
  return argument;
}

// `gh auth token --hostname <host>` prints the stored token of the host.
if (group === "auth" && command === "token") {
  if (state.authTokenError) die(state.authTokenError);
  emit(state.authToken ?? "gho_stub_token");
  save();
  exit(0);
}

if (group === "api" && command === "graphql") {
  // The fake gh serves only github.com, so a read pinned to another host fails as gh does for an unknown host.
  const hostname = flagValue("--hostname");
  if (hostname !== undefined && hostname !== "github.com") die(`unknown host: ${hostname}`);
  const { query, ...variables } = graphqlFields();
  if (typeof query !== "string" || !query) die("graphql requires -f query=<query>");
  // A mutation addresses nodes by id, so it names no repository.
  if (/^\s*mutation\b/.test(query)) respondMutation(query, variables);
  if (query.includes("timelineItems(itemTypes: [ISSUE_COMMENT,")) {
    if (!args.includes("--paginate")) die("the trust read requires --paginate");
    respondTrustRead(variables);
  }
  const requested = `${variableText(variables["owner"])}/${variableText(variables["name"])}`;
  // GitHub resolves names without case, and an earlier name of a renamed repository to the repository under its
  // current name.
  const known = [state.repo.nameWithOwner, ...(state.repo.formerNames ?? [])];
  if (!known.some((name) => name.toLowerCase() === requested.toLowerCase()))
    die(`repository not found: ${requested}`);
  if (state.repoError) die(state.repoError);
  if (query.includes("viewer") && state.viewerError) die(state.viewerError);
  const stage = query.includes("viewer")
    ? "snapshot"
    : /\bissues\s*\(/.test(query)
      ? "list"
      : "page";
  const issueSelection = graphqlSelections(query, "issue");
  const issuesSelection = graphqlSelections(query, "issues");
  const objectSelection = graphqlSelections(query, "object");
  if (issueSelection.length > 1 || issuesSelection.length > 1 || objectSelection.length > 1)
    die("graphql selects multiple issues or objects");
  const [selectedIssue] = issueSelection;
  if (selectedIssue) {
    const issue = issueByNumber(Number(graphqlValue(selectedIssue.args.get("number"), variables)));
    // `readError` fails every GraphQL read that selects the issue, as a read that GitHub refuses.
    if (issue.readError) die(issue.readError);
    if (stage === "snapshot") observeIssue(issue);
    readIssue(issue);
    const onRead = state.commandOnReadOnce;
    if (onRead !== undefined) {
      delete state.commandOnReadOnce;
      const [program = "", ...rest] = onRead;
      const ran = spawnSync(program, rest, {
        encoding: "utf8",
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env,
      });
      if (ran.status !== 0) die(`commandOnReadOnce failed: ${ran.stderr || String(ran.error)}`);
    }
    if (state.stallOnce === "read") {
      delete state.stallOnce;
      stall();
    }
  } else if (
    objectSelection.length === 0 &&
    issuesSelection.length === 0 &&
    graphqlSelections(query, "label").length === 0 &&
    graphqlSelections(query, "repository").length !== 1
  ) {
    die("graphql query selects no repository");
  }
  const errors: Array<StubGraphqlErrorEntry> = [];
  const defaultBranch =
    state.repositoryDefaults?.[state.repo.nameWithOwner] ?? state.repo.defaultBranchRef?.name;
  // The repository with every field that the fake gh can return. `selectFields` then keeps the fields that the query
  // selects, at every level, and each field that reads arguments resolves with the arguments of the field that
  // selects it.
  const repository: GqlObject = {
    __typename: "Repository",
    nameWithOwner: state.repo.nameWithOwner,
    url: `https://github.com/${state.repo.nameWithOwner}`,
    visibility: state.repo.visibility,
    hasIssuesEnabled: state.repo.hasIssuesEnabled ?? true,
    defaultBranchRef: defaultBranch ? { name: defaultBranch } : null,
    issue: (selection) =>
      issueObject(
        issueByNumber(Number(graphqlValue(selection.args.get("number"), variables))),
        variables,
      ),
    object: (selection) =>
      commitObject(graphqlValue(selection.args.get("expression"), variables), variables),
    // Repository.issues: `labels` keeps issues that carry any named label; `states` and `orderBy` as on GitHub.
    issues: (selection) => {
      const argument = (name: string, fallback: string): Variable =>
        graphqlValue(selection.args.get(name) ?? fallback, variables);
      const wanted = listArgument(argument("labels", "[]"), "labels").map((name) =>
        variableText(name).toLowerCase(),
      );
      const states = listArgument(argument("states", "[OPEN,CLOSED]"), "states");
      const order = argument("orderBy", "{field:CREATED_AT,direction:ASC}");
      const orderField = member(order, "field");
      if (orderField !== "CREATED_AT") die(`unsupported issue order: ${String(orderField)}`);
      const direction = member(order, "direction") === "DESC" ? -1 : 1;
      const matched = state.issues
        .filter(
          (issue) =>
            wanted.length === 0 ||
            issue.labels.some((label) => wanted.includes(label.toLowerCase())),
        )
        .filter((issue) => states.includes(issue.state.toUpperCase()))
        .sort(
          (a, b) =>
            direction *
            (Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number),
        )
        .map((issue) => issueObject(issue, variables));
      return graphqlPage(matched, selection, variables, [
        ...PAGE_ARGUMENTS,
        "labels",
        "states",
        "orderBy",
      ]);
    },
    label: (selection) => {
      for (const argument of selection.args.keys()) {
        if (argument !== "name") die(`Unknown GraphQL argument: "${argument}"`);
      }
      const name = graphqlValue(selection.args.get("name"), variables);
      const stored = Object.keys(state.labels).find(
        (label) => label.toLowerCase() === (typeof name === "string" ? name.toLowerCase() : name),
      );
      if (!stored) return null;
      return state.nodeIdsMissing ? { name: stored, id: null } : labelObject(stored);
    },
    // Repository.pullRequest: a merged pull request still lists the issues that it closes (checked on #95).
    pullRequest: (selection) => {
      for (const argument of selection.args.keys()) {
        if (argument !== "number") die(`Unknown GraphQL argument: "${argument}"`);
      }
      const number = graphqlValue(selection.args.get("number"), variables);
      const pullRequest = (state.prs ?? []).find(
        (entry) => entry.number === number && entry.repository === state.repo.nameWithOwner,
      );
      if (!pullRequest) {
        errors.push({
          type: "NOT_FOUND",
          path: ["repository", selection.alias],
          message: `Could not resolve to a PullRequest with the number of ${variableText(number)}.`,
        });
        return null;
      }
      const references = (pullRequest.closingIssuesReferences ?? []).map(
        (closedNumber): GqlObject => ({
          __typename: "Issue",
          number: closedNumber,
          repository: repositoryObject(state.repo.nameWithOwner),
        }),
      );
      return {
        ...pullRequestObject({ number: pullRequest.number }),
        closingIssuesReferences: (page) =>
          graphqlPage(references, page, variables, PAGE_ARGUMENTS),
      };
    },
  };
  const root: GqlObject = {
    viewer: {
      __typename: "User",
      login: state.viewerLogin ?? "",
      // `nodeIdsMissing` answers the viewer and the repository labels without node ids, as a response that lacks them.
      id: state.viewerLogin && !state.nodeIdsMissing ? userNodeId(state.viewerLogin) : null,
    },
    repository: () => repository,
    // A node by its global ID; the fake gh resolves issue comments only, as `IssueComment` nodes.
    node: (selection) => {
      const id = graphqlValue(selection.args.get("id"), variables);
      for (const issue of state.issues)
        for (const comment of issue.comments ?? [])
          if (commentNodeId(comment) === id) return commentNode(comment, issue);
      return null;
    },
  };
  const data = selectFields(root, operationSelection(query));
  if (errors.length) failGraphql(data, errors);
  respondGraphql(data, stage);
}

if (group === "api" && command === "user") {
  if (state.viewerError) die(state.viewerError);
  if (flagValue("--jq") !== ".login") die("api user requires --jq .login");
  emit(state.viewerLogin ?? "");
  save();
  exit(0);
}

if (group === "repo" && command === "view") {
  if (state.repoError) die(state.repoError);
  const repo = flagValue("--repo") ?? state.repo.nameWithOwner;
  const defaultBranch = state.repositoryDefaults?.[repo] ?? state.repo.defaultBranchRef?.name;
  const details =
    repo === state.repo.nameWithOwner
      ? state.repo
      : {
          nameWithOwner: repo,
          visibility: "PUBLIC",
          defaultBranchRef: defaultBranch ? { name: defaultBranch } : null,
        };
  emit(JSON.stringify(select(details, flagValue("--json"))));
  save();
  exit(0);
}

if (group === "label" && command === "create") {
  const name = args[2];
  if (!name) die("label create requires a name");
  const existing = Object.keys(state.labels).find(
    (label) => label.toLowerCase() === name.toLowerCase(),
  );
  if (existing && !args.includes("--force")) die(`label already exists: ${name}`);
  const description = flagValue("--description");
  state.labels[existing ?? name] = {
    ...(existing === undefined ? {} : state.labels[existing]),
    color: flagValue("--color") ?? "ededed",
    ...(description !== undefined && { description }),
  };
  // `afterLabelCreateOnce` lands a change right after the label exists, such as a body edit during label setup.
  if (state.afterLabelCreateOnce) {
    const { issue: number, ...change } = state.afterLabelCreateOnce;
    delete state.afterLabelCreateOnce;
    applyChange(issueByNumber(number), change);
  }
  save();
  exit(0);
}

if (group === "label" && command === "list") {
  const entries = Object.keys(state.labels)
    .sort()
    .map((name) => ({ name }));
  emit(JSON.stringify(entries.map((entry) => select(entry, flagValue("--json")))));
  save();
  exit(0);
}

function createAssignees(): Array<string> {
  const logins: Array<string> = [];
  if (!state.dropCreateAssignee) {
    for (const name of values("--assignee")) {
      const login = name === "@me" ? state.viewerLogin : name;
      // An `@me` with no viewer login is stored as null, as JSON writes a missing login.
      if (login === undefined) logins.length += 1;
      else logins.push(login);
    }
  }
  return logins;
}

if (group === "issue" && command === "create") {
  const title = flagValue("--title");
  const bodyFile = flagValue("--body-file");
  if (!title || !bodyFile) die("issue create requires --title and --body-file");
  // `ghLacksParentFlag` models a gh release before `issue create --parent`: flag parsing fails before any request.
  if (args.includes("--parent") && state.ghLacksParentFlag)
    die("unknown flag: --parent\n\nUsage:  gh issue create [flags]");
  if (state.issueCreateErrorOnce) {
    const message = state.issueCreateErrorOnce;
    delete state.issueCreateErrorOnce;
    die(message);
  }
  const parentFlag = flagValue("--parent");
  const parent = parentFlag === undefined ? undefined : issueByNumber(Number(parentFlag));
  const number = state.nextIssue++;
  // A created issue comes after every comment, as on GitHub; the harness dates comments from their IDs.
  const now = new Date(Math.max(clockTime(), latestCommentTime() + 1000)).toISOString();
  const issue: StubIssue = {
    number,
    title,
    // `--body-file -` reads the body from stdin, as gh does.
    body: readInputText(bodyFile),
    author: state.viewerLogin ?? undefined,
    state: "OPEN",
    stateReason: null,
    labels: values("--label"),
    assignees: createAssignees(),
    url: `https://github.com/${state.repo.nameWithOwner}/issues/${number}`,
    createdAt: now,
    updatedAt: now,
    comments: [],
    events: [],
  };
  state.issues.push(issue);
  if (parent) addSubIssue(parent, issue);
  if (state.issueCreateLostOnce) {
    const message = state.issueCreateLostOnce;
    delete state.issueCreateLostOnce;
    die(message);
  }
  const printed = state.issueCreatePrintsOnce ?? issue.url;
  delete state.issueCreatePrintsOnce;
  emit(printed);
  save();
  exit(0);
}

if (group === "issue" && command === "view") {
  const number = issueNumber();
  const issue = issueByNumber(number);
  validateJsonFields(flagValue("--json"), ISSUE_JSON_FIELDS);
  observeIssue(issue);
  // `issue view` is not a GraphQL read, so it lands due changes without counting toward `afterReads`.
  applyDueChanges(issue);
  // Real gh reads `labels(first:100)` for `issue view` (cli/cli api/query_builder.go), so it never
  // returns a label past the first 100.
  const view = issueJson(issue);
  const selected = select({ ...view, labels: view.labels.slice(0, 100) }, flagValue("--json"));
  // `issueViewOmitsViewerLoginOnce` shows the viewer assignee of one view with its node id alone, as an actor reply
  // whose login is missing.
  const viewer = state.viewerLogin;
  const omitsLogin =
    state.issueViewOmitsViewerLoginOnce === number &&
    Object.hasOwn(selected, "assignees") &&
    viewer !== undefined &&
    (issue.assignees ?? []).includes(viewer);
  if (omitsLogin) delete state.issueViewOmitsViewerLoginOnce;
  const shown = omitsLogin
    ? {
        ...selected,
        assignees: (issue.assignees ?? []).map((login) =>
          login === viewer ? { id: userNodeId(login) } : { id: userNodeId(login), login },
        ),
      }
    : selected;
  emit(JSON.stringify(shown));
  // `afterIssueViewOnce` lands its change right after the view, such as a change between a pre-write read and a later
  // GraphQL read.
  const viewChange = state.afterIssueViewOnce;
  if (viewChange?.issue === number && (issue.graphqlReads ?? 0) >= (viewChange.afterReads ?? 0)) {
    const { issue: target, ...change } = viewChange;
    delete state.afterIssueViewOnce;
    applyChange(issueByNumber(target), change);
  }
  save();
  exit(0);
}

// gh follows closeRun (cli/cli pkg/cmd/issue/close/close.go): it reads the issue, leaves a closed issue as it is, posts
// the --comment as the viewer, and then closes the issue in a second request. The close names no closer, as a close by
// hand does. Like `issue view`, the read lands due changes without counting toward `afterReads`.
// `issueCloseErrorBeforeWriteOnce` fails one close before gh writes anything, and `issueCloseErrorAfterCommentOnce`
// posts the comment and then fails the close request. `afterCloseOnce` is a change, in the form of a scheduled change,
// that lands on the issue right after one close, such as a child plan that reopens before the helper reads again. Its
// `graphqlError` field becomes `state.graphqlError`, so the next GraphQL request after the close fails.
if (group === "issue" && command === "close") {
  const issue = issueByNumber(issueNumber());
  const reason = flagValue("--reason");
  if (reason !== "completed" && reason !== "not planned")
    die("issue close requires a supported --reason");
  if (state.issueCloseErrorBeforeWriteOnce) {
    const message = state.issueCloseErrorBeforeWriteOnce;
    delete state.issueCloseErrorBeforeWriteOnce;
    die(message);
  }
  applyDueChanges(issue);
  if (variableText(issue.state).toUpperCase() === "CLOSED") {
    const repo = flagValue("--repo") ?? state.repo.nameWithOwner;
    save();
    emitError(`! Issue ${repo}#${issue.number} (${issue.title}) is already closed`);
    exit(0);
  }
  const comment = flagValue("--comment");
  if (comment !== undefined) {
    touch(issue);
    state.nextComment ??= 1;
    issue.comments ??= [];
    issue.comments.push({
      id: state.nextComment++,
      body: comment,
      author: state.viewerLogin,
      createdAt: issue.updatedAt,
    });
  }
  if (state.issueCloseErrorAfterCommentOnce) {
    const message = state.issueCloseErrorAfterCommentOnce;
    delete state.issueCloseErrorAfterCommentOnce;
    die(message);
  }
  touch(issue);
  issue.state = "CLOSED";
  issue.stateReason = reason === "completed" ? "COMPLETED" : "NOT_PLANNED";
  issue.timelineItems ??= [];
  issue.timelineItems.push({ __typename: "ClosedEvent", closer: null, createdAt: issue.updatedAt });
  if (state.afterCloseOnce) {
    const { graphqlError, ...change } = state.afterCloseOnce;
    if (graphqlError) state.graphqlError = graphqlError;
    applyChange(issue, change);
    delete state.afterCloseOnce;
  }
  save();
  exit(0);
}

if (group === "pr" && command === "view") {
  const number = Number(args[2]);
  const repo = flagValue("--repo") ?? state.repo.nameWithOwner;
  validateJsonFields(flagValue("--json"), PR_JSON_FIELDS);
  const pullRequest = state.prs.find((entry) => entry.number === number && entry.repository === repo);
  if (!pullRequest) die(`pull request not found: ${repo}#${number}`);
  emit(JSON.stringify(select(pullRequest, flagValue("--json"))));
  save();
  exit(0);
}

return die(`unsupported gh command: ${args.join(" ")}`);
  } catch (error) {
    if (error instanceof StubExit) {
      return {
        exitCode: error.code,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
      };
    }
    emitError(error instanceof Error ? error.message : String(error));
    return {
      exitCode: 1,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    };
  }
}

function invokedAsGhShim(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(path.join(import.meta.dirname, "gh"));
  } catch {
    return false;
  }
}

if (import.meta.main || invokedAsGhShim()) {
  const result = invokeGhStub(process.argv.slice(2), process.env, { readHostStdin: true });
  if (result.stdout) writeAll(1, result.stdout);
  if (result.stderr) writeAll(2, result.stderr);
  process.exit(result.exitCode);
}
