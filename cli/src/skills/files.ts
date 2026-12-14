import fs from "node:fs";

import { Context, Effect, Layer, Predicate } from "effect";

import { errnoCode } from "../engine-native/errorText";
import { FileError } from "../fileOperation";

export interface SkillFolderEntry {
  readonly name: string;
  readonly isDirectory: boolean;
}

function errorMessage(error: unknown, file: string): string {
  if (!(error instanceof Error)) return String(error);
  return Predicate.hasProperty(error, "path") && Predicate.isString(error.path)
    ? error.message
    : `${error.message} '${file}'`;
}

const fileOperation = <A>(file: string, operation: () => A): Effect.Effect<A, FileError> =>
  Effect.try({
    try: operation,
    catch: (error) => new FileError({ message: errorMessage(error, file), code: errnoCode(error) }),
  });

export class SkillFiles extends Context.Service<
  SkillFiles,
  {
    readonly exists: (file: string) => Effect.Effect<boolean>;

    readonly isDirectory: (file: string) => Effect.Effect<boolean, FileError>;

    readonly readFolder: (
      folder: string,
    ) => Effect.Effect<ReadonlyArray<SkillFolderEntry>, FileError>;

    readonly readFile: (file: string) => Effect.Effect<string, FileError>;

    readonly workingFolder: Effect.Effect<string>;
  }
>()("docks-kit/skills/SkillFiles") {
  static readonly layer = Layer.succeed(
    SkillFiles,
    SkillFiles.of({
      exists: (file) => Effect.sync(() => fs.existsSync(file)),
      isDirectory: (file) => fileOperation(file, () => fs.statSync(file).isDirectory()),
      readFolder: (folder) =>
        fileOperation(folder, () =>
          fs.readdirSync(folder, { withFileTypes: true }).map((entry): SkillFolderEntry => ({
            name: entry.name,
            isDirectory: entry.isDirectory(),
          })),
        ),

      readFile: (file) => fileOperation(file, () => fs.readFileSync(file).toString("utf8")),
      workingFolder: Effect.sync(() => process.cwd()),
    }),
  );
}
