// omp extension: the context-tree nudge. After a file edit that did not fail, it adds a
// message that names each context-tree node that holds an edited file. The node rules live in
// `context-tree-core.ts`; this file only takes the edited paths from the omp event and turns
// the answer of the core into an omp result.
//
// The edited paths come from the `details` of the tool result:
//   edit   `perFileResults[].path` and `.sourcePath` (each mode, also apply_patch), else `path`.
//   write  `resolvedPath`, but no URL target. A write to `xd://resolve` that applies an
//          ast_edit gives the files of the ast_edit, relative to the session folder.
// An ast_edit itself only previews, so it gets no nudge.
//
// The handler catches each error and adds nothing, because a nudge must not stop the work of
// the agent.
//
// At run time the module imports only `node:` modules and its core. The host types come only
// through `import type` from the omp SDK, which Bun erases, so omp loads the module without a
// package install.
import path from "node:path";
import type { ExtensionAPI, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { createRootCache, nudgeText } from "./context-tree-core.ts";

// A tool path with a scheme, such as `local://notes.md` or `xd://bash`, names no file in a repository.
const URL_TARGET = /^[a-z][a-z0-9+.-]*:\/\//iu;

// The fields of an event value; undefined and null give no fields.
const record = (value: unknown): Record<string, unknown> => Object(value);

// The strings of one value or of a list of values.
const strings = (values: unknown): string[] =>
  (Array.isArray(values) ? values : [values]).filter(
    (value): value is string => typeof value === "string" && value !== "",
  );

// The paths of an edit result: each file of a multi-file result, with the source of a move.
function editPaths(details: Record<string, unknown>): string[] {
  const perFile = details.perFileResults;
  if (Array.isArray(perFile))
    return strings(perFile.flatMap((result) => [record(result).path, record(result).sourcePath]));
  return strings(details.path);
}

// The paths of a write result. A write to a URL target names no file, but the result of a write to `xd://resolve`
// that applies an ast_edit names the files of the ast_edit.
function writePaths(input: Record<string, unknown>, details: Record<string, unknown>): string[] {
  if (!URL_TARGET.test(String(input.path))) return strings(details.resolvedPath);
  const inner = record(record(details.xdev).inner);
  if (inner.sourceToolName !== "ast_edit" || inner.action !== "apply") return [];
  return strings(record(inner.sourceResultDetails).files);
}

function editedPaths(event: ToolResultEvent): string[] {
  // The SDK declares no `details` for a write result, but the write tool sends `resolvedPath`, so
  // the payload is read as unknown data before the tool name narrows the event.
  const payload: unknown = event.details;
  const details = record(payload);
  if (event.toolName === "edit") return editPaths(details);
  if (event.toolName === "write") return writePaths(record(event.input), details);
  return [];
}

export default function contextTreeNudge(pi: ExtensionAPI): void {
  const rootCache = createRootCache();
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) {
      return undefined;
    }
    try {
      const paths = editedPaths(event);
      if (paths.length === 0) return undefined;
      const files = paths.map((file) => path.resolve(ctx.cwd, file));
      const text = await nudgeText(files, ctx.cwd, rootCache);
      return text === null ? undefined : { additionalContext: text };
    } catch {
      return undefined;
    }
  });
}
