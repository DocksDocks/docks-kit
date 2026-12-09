import fs from "node:fs";

import { Context, Effect, Layer, Predicate } from "effect";

import { FileError } from "../plan/types";

export type TestEntryType = "file" | "folder" | "link" | "other" | "missing";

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

const typeOf = (entry: fs.Stats | fs.Dirent): TestFolderEntry["type"] => {
  if (entry.isSymbolicLink()) return "link";
  if (entry.isDirectory()) return "folder";
  return entry.isFile() ? "file" : "other";
};

export class TestFiles extends Context.Service<
  TestFiles,
  {
    readonly entryType: (path: string) => Effect.Effect<TestEntryType, FileError>;

    readonly readFolder: (
      folder: string,
    ) => Effect.Effect<ReadonlyArray<TestFolderEntry>, FileError>;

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
