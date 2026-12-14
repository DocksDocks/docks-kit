import fs from "node:fs";

import { Context, Effect, Layer } from "effect";

import { type FileError, fileOperation } from "../fileOperation";

export type TestEntryType = "file" | "folder" | "link" | "other" | "missing";

export interface TestFolderEntry {
  readonly name: string;
  readonly type: Exclude<TestEntryType, "missing">;
}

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
