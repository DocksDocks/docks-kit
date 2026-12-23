import { Effect, Schema } from "effect";

import { errorMessage } from "../runtime/errorText";
import { AgentDocsFiles, errorDetail, writeStderr, writeStdout } from "./services";
import { asciiLower } from "./shared";

const FRONTMATTER_FENCE = "---";
const INDENTED = /^[ \t]/u;
const AGENT_FIELD = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/u;
const CONTINUATION = /^([ \t]|-[ \t]|$)/u;

const EMPTY_VALUES: ReadonlySet<string> = new Set(["", "~", "null", "Null", "NULL"]);

const NON_STRING_PLAIN =
  /^(true|True|TRUE|false|False|FALSE|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?|[-+]?\.(inf|Inf|INF)|\.(nan|NaN|NAN))$/u;

const NON_STRING_START = /^([[\]{},*%@`]|[-?]([ \t]|$))/u;

const ANCHOR_OR_TAG_START = /^[&!]/u;

const QUOTED_START = /^["']/u;

const BLOCK_SCALAR_START = /^[|>]/u;
const BLOCK_SCALAR_HEADER = /^[|>]([1-9][-+]?|[-+][1-9]?)?$/u;

const RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set(["main", "sub"]);

const SAFE_AGENT_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/u;

const KEPT_AGENT_FIELDS: ReadonlyArray<string> = ["name", "description", "tools"];
const DROPPED_AGENT_FIELDS: ReadonlyArray<string> = ["model", "color", "effort"];

const OMP_TOOL_NAMES: ReadonlyMap<string, string> = new Map([
  ["Read", "read"],
  ["Grep", "grep"],
  ["Glob", "glob"],
  ["Bash", "bash"],
  ["Edit", "edit"],
  ["Write", "write"],
  ["WebSearch", "web_search"],
]);

class Refusal extends Error {}

export class AgentRefusal extends Schema.TaggedError<
  AgentRefusal,
  { readonly brand: unique symbol }
>()("AgentRefusal", {
  file: Schema.String,
  reason: Schema.String,
}) {}

export class AgentUnreadable extends Schema.TaggedError<
  AgentUnreadable,
  { readonly brand: unique symbol }
>()("AgentUnreadable", {
  file: Schema.String,
  detail: Schema.String,
}) {}

interface AgentParts {
  readonly fields: Map<string, Array<string>>;
  readonly body: string;
}

function agentParts(text: string): AgentParts {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const close = lines.indexOf(FRONTMATTER_FENCE, 1);
  if (lines[0] !== FRONTMATTER_FENCE || close === -1) throw new Refusal("no frontmatter");
  const fields = new Map<string, Array<string>>();
  let current: Array<string> | null = null;
  for (const line of lines.slice(1, close)) {
    const field = AGENT_FIELD.exec(line);
    if (field !== null) {
      const name = field[1] ?? "";
      if (fields.has(name)) throw new Refusal(`field ${name} appears twice`);
      current = [line];
      fields.set(name, current);
    } else if (current !== null && CONTINUATION.test(line)) current.push(line);
    else if (!line.startsWith("#")) throw new Refusal(`frontmatter line "${line}" is no field`);
  }

  for (const fieldLines of fields.values())
    while (fieldLines.at(-1)?.trim() === "") fieldLines.pop();
  return { fields, body: lines.slice(close + 1).join("\n") };
}

function splitTools(text: string): Array<string> {
  const tools = [""];
  let depth = 0;
  for (const char of text) {
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    if (char === "," && depth === 0) tools.push("");
    else tools[tools.length - 1] += char;
  }
  return tools;
}

function closingQuote(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    if (quote === '"' && text[i] === "\\") i += 1;
    else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") i += 1;
      else return i;
    }
  }
  return -1;
}

const isValueStart = (line: string, i: number): boolean =>
  i === 0 || /[ \t[,]/u.test(line[i - 1] ?? "");

function withoutComment(line: string): string {
  for (let i = 0; i < line.length; i += 1) {
    if (isValueStart(line, i) && (line[i] === '"' || line[i] === "'")) {
      const end = closingQuote(line, i);
      if (end === -1) break;
      i = end;
    } else if (line[i] === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function unquoted(text: string): string {
  const trimmed = text.trim();
  const opensQuote = trimmed.startsWith('"') || trimmed.startsWith("'");
  return opensQuote && closingQuote(trimmed, 0) === trimmed.length - 1
    ? trimmed.slice(1, -1)
    : trimmed;
}

function lineParts(fieldLines: ReadonlyArray<string>): Array<string> {
  return [(fieldLines[0] ?? "").replace(AGENT_FIELD, "$2"), ...fieldLines.slice(1)].map((line) =>
    withoutComment(line).trim(),
  );
}

function fieldValue(fieldLines: ReadonlyArray<string>): string {
  return unquoted(
    lineParts(fieldLines)
      .filter((part) => part !== "")
      .join(" "),
  );
}

function isPlainString(text: string): boolean {
  return !NON_STRING_PLAIN.test(text) && !NON_STRING_START.test(text);
}

function hasMappingKey(part: string): boolean {
  for (let i = 0; i < part.length; i += 1) {
    if (isValueStart(part, i) && (part[i] === '"' || part[i] === "'")) {
      const end = closingQuote(part, i);
      if (end === -1) return false;
      i = end;
    } else if (
      part[i] === ":" &&
      (i === part.length - 1 || part[i + 1] === " " || part[i + 1] === "\t")
    ) {
      return true;
    }
  }
  return false;
}

function checkStringField(field: string, fieldLines: ReadonlyArray<string>): void {
  const parts = lineParts(fieldLines);
  const start = parts.findIndex((part) => part !== "");
  const first = parts[start] ?? "";
  if (BLOCK_SCALAR_START.test(first)) {
    if (!BLOCK_SCALAR_HEADER.test(first)) throw new Refusal(`${field} is no YAML string`);
    const content = fieldLines.slice(start + 1);
    if (content.some((line) => line.trim() !== "" && !INDENTED.test(line)))
      throw new Refusal(`${field} is no YAML string`);
    if (content.every((line) => line.trim() === "")) throw new Refusal(`no ${field} field`);
    if (field === "name") throw new Refusal("name uses a YAML block scalar");
    return;
  }
  const value = parts.filter((part) => part !== "").join(" ");
  if (EMPTY_VALUES.has(unquoted(value))) throw new Refusal(`no ${field} field`);
  if (ANCHOR_OR_TAG_START.test(value)) throw new Refusal(`${field} uses a YAML anchor or tag`);
  if (QUOTED_START.test(value) && closingQuote(value, 0) === value.length - 1) return;
  if (parts.slice(1).some(hasMappingKey)) throw new Refusal(`${field} is no YAML string`);
  if (!QUOTED_START.test(value) && !isPlainString(value))
    throw new Refusal(`${field} is no YAML string`);
}

function toolNames(fieldLines: ReadonlyArray<string>): Array<string> {
  const value = withoutComment((fieldLines[0] ?? "").replace(AGENT_FIELD, "$2")).trim();
  const rest = fieldLines
    .slice(1)
    .map((line) => withoutComment(line).trim())
    .filter((line) => line !== "");
  let tools: Array<string>;
  if (value === "") tools = rest.map((line) => line.replace(/^-[ \t]*/u, ""));
  else {
    const list = unquoted([value, ...rest].join(" "));
    tools = splitTools(list.startsWith("[") && list.endsWith("]") ? list.slice(1, -1) : list);
  }
  return tools.map(unquoted).filter((tool) => tool !== "");
}

function ompToolName(tool: string): string {
  if (tool.includes("(")) throw new Refusal(`tool ${tool} has a pattern`);
  const name = OMP_TOOL_NAMES.get(tool);
  if (name === undefined) throw new Refusal(`tool ${tool} has no omp name`);
  return name;
}

interface OmpAgent {
  readonly agent: string;
  readonly dropped: ReadonlyArray<string>;
}

function ompAgent(text: string): OmpAgent {
  const { fields, body } = agentParts(text);
  if (fields.has("disallowedTools")) throw new Refusal("disallowedTools has no omp form");
  for (const name of fields.keys()) {
    if (!KEPT_AGENT_FIELDS.includes(name) && !DROPPED_AGENT_FIELDS.includes(name)) {
      throw new Refusal(`field ${name} has no omp form`);
    }
  }
  for (const field of ["name", "description"]) {
    const fieldLines = fields.get(field);
    if (fieldLines === undefined) throw new Refusal(`no ${field} field`);
    checkStringField(field, fieldLines);
  }
  const name = fieldValue(fields.get("name") ?? []);
  if (RESERVED_AGENT_NAMES.has(asciiLower(name)))
    throw new Refusal(`name ${name} is reserved in omp`);
  if (!SAFE_AGENT_NAME.test(name)) throw new Refusal(`name ${name} is not a safe file name`);
  const toolLines = fields.get("tools");
  const tools = toolLines === undefined ? [] : toolNames(toolLines);
  if (tools.length === 0) throw new Refusal("no tools list");
  const header = [
    FRONTMATTER_FENCE,
    `name: ${isPlainString(name) ? name : JSON.stringify(name)}`,
    ...(fields.get("description") ?? []),
    `tools: ${tools.map(ompToolName).join(", ")}`,
    FRONTMATTER_FENCE,
  ];
  return {
    agent: `${header.join("\n")}\n${body}`,
    dropped: DROPPED_AGENT_FIELDS.filter((field) => fields.has(field)),
  };
}

export const convertAgent = Effect.fn("agentFirst.convertAgent")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  const text = yield* files
    .readFile(file, "utf8")
    .pipe(
      Effect.catchTag("FileError", (error) =>
        Effect.fail(new AgentUnreadable({ file, detail: errorDetail(error) })),
      ),
    );
  const result = yield* Effect.try({
    try: () => ompAgent(text),
    catch: (error) => new AgentRefusal({ file, reason: errorMessage(error) }),
  });
  if (result.dropped.length > 0) {
    yield* writeStderr(
      `convert-agent: dropped ${result.dropped.join(", ")} of ${file}; omp does not read these Claude values (a Claude model alias fails in omp)\n`,
    );
  }
  yield* writeStdout(result.agent);
  return 0;
});
