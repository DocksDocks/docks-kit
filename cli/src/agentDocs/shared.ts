import { type Context, Effect, Schema } from "effect";

import type { FileError } from "../fileOperation";
import type { SpawnError } from "../plan/types";
import { AgentDocsFiles, errorDetail, type FolderEntry, writeStderr } from "./services";

export const SPACE = " \\t\\n\\v\\f\\r";
export const ROOT_AGENTS = "AGENTS.md";
export const LISTING_FAILED = "file listing failed (see the message above)";

const MISSING_CODES: ReadonlySet<string | undefined> = new Set(["ENOENT", "ENOTDIR"]);
const FENCE = new RegExp(`^[${SPACE}]*\`\`\``, "u");
export const CODE_SPAN = /`[^`]*`/gu;

export const asciiLower = (text: string): string =>
  text.replace(/[A-Z]+/gu, (letters) => letters.toLowerCase());

export class CheckError extends Schema.TaggedError<CheckError, { readonly brand: unique symbol }>()(
  "CheckError",
  {
    message: Schema.String,
  },
) {}

export class UsageError extends Schema.TaggedError<UsageError, { readonly brand: unique symbol }>()(
  "UsageError",
  {
    usage: Schema.String,
  },
) {}

type CheckLines<R> = Effect.Effect<ReadonlyArray<string>, CheckError | SpawnError, R>;

export const guarded = <R>(
  label: string,
  lines: CheckLines<R>,
): Effect.Effect<ReadonlyArray<string>, SpawnError, R> =>
  Effect.catchTag(lines, "CheckError", (error) =>
    Effect.succeed([`ERROR ${label} ${error.message}`]),
  );

export const eachGuarded = <A, R>(
  check: string,
  items: ReadonlyArray<A>,
  lines: (item: A) => CheckLines<R>,
): Effect.Effect<ReadonlyArray<string>, SpawnError, R> =>
  Effect.map(
    Effect.forEach(items, (item) => guarded(check, lines(item))),
    (all) => all.flat(),
  );

export const listingError = Effect.fn("agentDocs.listingError")(function* (
  target: string,
  error: FileError,
  kind: "folder" | "link" = "folder",
) {
  const detail = errorDetail(error);
  const shown = recordField(target);
  const message =
    kind === "folder"
      ? `cannot list the folder ${shown} (${detail}); make it readable`
      : `cannot read the legacy link ${shown} (${detail}); check search permission on its parent folders`;
  yield* writeStderr(`agent-docs: ${message} and run the check again\n`);
  return yield* new CheckError({ message: LISTING_FAILED });
});

export type DocsFiles = Context.Service.Shape<typeof AgentDocsFiles>;

const SURROGATE = /[\uD800-\uDFFF]/;

export function byteOrder(a: string, b: string): number {
  if (a === b) return 0;
  if (!SURROGATE.test(a) && !SURROGATE.test(b)) return a < b ? -1 : 1;
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

const isFileWith = (files: DocsFiles, file: string): Effect.Effect<boolean> =>
  Effect.map(files.stat(file), (kind) => kind === "file");

export const isFile = Effect.fnUntraced(function* (file: string) {
  const files = yield* AgentDocsFiles;
  return yield* isFileWith(files, file);
});

export const isFolder = Effect.fnUntraced(function* (file: string) {
  const files = yield* AgentDocsFiles;
  return (yield* files.stat(file)) === "directory";
});

const readFolderWith = (
  files: DocsFiles,
  folder: string,
): Effect.Effect<ReadonlyArray<FolderEntry>, CheckError> =>
  files
    .readFolder(folder)
    .pipe(
      Effect.catchTag("FileError", (error) =>
        MISSING_CODES.has(error.code)
          ? Effect.succeed<ReadonlyArray<FolderEntry>>([])
          : listingError(folder, error),
      ),
    );

export const readFolder = Effect.fnUntraced(function* (folder: string) {
  const files = yield* AgentDocsFiles;
  return yield* readFolderWith(files, folder);
});

export const findEntries = Effect.fnUntraced(function* (folder: string) {
  const files = yield* AgentDocsFiles;
  if (yield* files.isSymlink(folder)) return [];
  return [...(yield* readFolderWith(files, folder))].sort((a, b) => byteOrder(a.name, b.name));
});

export const readTextWith = (
  files: DocsFiles,
  file: string,
  encoding: "utf8" | "latin1" = "utf8",
): Effect.Effect<string | null, CheckError> =>
  files.readFile(file, encoding).pipe(
    Effect.catchTag("FileError", (error) => {
      if (MISSING_CODES.has(error.code)) return Effect.succeed(null);
      const shown = recordField(file);
      return writeStderr(
        `agent-docs: cannot read ${shown} (${errorDetail(error)}); make it readable and run the check again\n`,
      ).pipe(Effect.andThen(new CheckError({ message: `cannot read ${shown}` })));
    }),
  );

export const readText = Effect.fnUntraced(function* (
  file: string,
  encoding: "utf8" | "latin1" = "utf8",
) {
  const files = yield* AgentDocsFiles;
  return yield* readTextWith(files, file, encoding);
});

export function textLines(text: string): Array<string> {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function proseLines(text: string): Array<readonly [number, string]> {
  const prose: Array<readonly [number, string]> = [];
  let inFence = false;
  textLines(text).forEach((line, index) => {
    if (FENCE.test(line)) inFence = !inFence;
    else if (!inFence) prose.push([index + 1, line]);
  });
  return prose;
}

export function recordField(field: string): string {
  if (field.includes(" -> ")) return JSON.stringify(field);
  for (const char of field) {
    if (char === '"' || char === "\\" || char.charCodeAt(0) < 0x20) return JSON.stringify(field);
  }
  return field;
}
