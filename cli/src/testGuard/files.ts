/**
 * The file service of `docks-kit tests guard`. It never follows a symbolic link: `entryType` reads `lstat`, and a
 * folder listing reports a link as a link. A failed call carries the Node error message and its code. The command
 * entry provides `TestFiles.layer`.
 */
import fs from "node:fs";

import { Context, Effect, Layer, Predicate } from "effect";

import { FileError } from "../plan/types";

/** What a path is, without following a link; `missing` is ENOENT. */
export type TestEntryType = "file" | "folder" | "link" | "other" | "missing";

/** One folder entry, as `readdirSync(..., { withFileTypes: true })` sees it. */
export interface TestFolderEntry {
  readonly name: string;
  readonly type: Exclude<TestEntryType, "missing">;
}

const errorCode = (error: unknown): string | undefined => {
  const code = Predicate.hasProperty(error, "code") ? error.code : undefined;
  return Predicate.isString(code) ? code : undefined;
};

const fileOperation = <A>(operation: () => A): Effect.Effect<A, FileError> =>
  Effect.try({
    try: operation,
    catch: (error) =>
      new FileError({
        message: error instanceof Error ? error.message : String(error),
        code: errorCode(error),
      }),
  });

/** The entry type of a `Stats` or a `Dirent`. */
const typeOf = (entry: fs.Stats | fs.Dirent): TestFolderEntry["type"] => {
  if (entry.isSymbolicLink()) return "link";
  if (entry.isDirectory()) return "folder";
  return entry.isFile() ? "file" : "other";
};

export class TestFiles extends Context.Service<
  TestFiles,
  {
    /** The type of `path` from `lstat`; a failure other than ENOENT is a `FileError`. */
    readonly entryType: (path: string) => Effect.Effect<TestEntryType, FileError>;
    /** The entries of a folder, in the order of the system. */
    readonly readFolder: (
      folder: string,
    ) => Effect.Effect<ReadonlyArray<TestFolderEntry>, FileError>;
    /** The UTF-8 text of a file. */
    readonly readFile: (path: string) => Effect.Effect<string, FileError>;
  }
>()("docks-kit/testGuard/TestFiles") {
  static readonly layer = Layer.succeed(
    TestFiles,
    TestFiles.of({
      entryType: (path) =>
        fileOperation(() => typeOf(fs.lstatSync(path))).pipe(
          Effect.catchIf(
            (error) => error.code === "ENOENT",
            () => Effect.succeed<TestEntryType>("missing"),
          ),
        ),
      readFolder: (folder) =>
        fileOperation(() =>
          fs
            .readdirSync(folder, { withFileTypes: true })
            .map((entry): TestFolderEntry => ({ name: entry.name, type: typeOf(entry) })),
        ),
      readFile: (path) => fileOperation(() => fs.readFileSync(path, "utf8")),
    }),
  );
}
