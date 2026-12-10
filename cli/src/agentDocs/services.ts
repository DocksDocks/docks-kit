import { spawnSync } from "node:child_process";
import fs from "node:fs";

import { Context, Effect, Layer, Predicate } from "effect";

import { FileError, SpawnError } from "../plan/types";

const OUTPUT_BUFFER = 256 * 1024 * 1024;

export interface GitResult {
  readonly status: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;

  readonly error: { readonly message: string } | undefined;
}

export type StatKind = "file" | "directory" | "other";

export type EntryKind = "file" | "directory" | "symlink" | "other";

export interface FolderEntry {
  readonly name: string;
  readonly kind: EntryKind;
}

const errorCode = (error: unknown): string | undefined => {
  const code = Predicate.hasProperty(error, "code") ? error.code : undefined;
  return Predicate.isString(code) ? code : undefined;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const errorDetail = (error: FileError): string => error.code ?? error.message;

const fileOperation = <A>(operation: () => A): Effect.Effect<A, FileError> =>
  Effect.try({
    try: operation,
    catch: (error) => new FileError({ message: errorMessage(error), code: errorCode(error) }),
  });

const succeeds = (operation: () => unknown): boolean => {
  try {
    operation();
    return true;
  } catch {
    return false;
  }
};

function statKind(file: string): StatKind | undefined {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (stats.isFile()) return "file";
  return stats.isDirectory() ? "directory" : "other";
}

function entryKind(entry: fs.Dirent): EntryKind {
  if (entry.isSymbolicLink()) return "symlink";
  if (entry.isFile()) return "file";
  return entry.isDirectory() ? "directory" : "other";
}

function runGit(args: ReadonlyArray<string>, cwd: string | undefined): GitResult {
  const result = spawnSync("git", [...args], { cwd, encoding: "utf8", maxBuffer: OUTPUT_BUFFER });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error === undefined ? undefined : { message: result.error.message },
  };
}

export class AgentDocsGit extends Context.Service<
  AgentDocsGit,
  {
    readonly run: (
      args: ReadonlyArray<string>,
      cwd?: string,
    ) => Effect.Effect<GitResult, SpawnError>;
  }
>()("docks-kit/agentDocs/AgentDocsGit") {
  static readonly layer = Layer.succeed(
    AgentDocsGit,
    AgentDocsGit.of({
      run: (args, cwd) =>
        Effect.try({
          try: () => runGit(args, cwd),
          catch: (error) => new SpawnError({ message: errorMessage(error) }),
        }),
    }),
  );
}

export class AgentDocsFiles extends Context.Service<
  AgentDocsFiles,
  {
    readonly stat: (file: string) => Effect.Effect<StatKind | undefined>;

    readonly isSymlink: (file: string) => Effect.Effect<boolean>;

    readonly entryExists: (file: string) => Effect.Effect<boolean>;

    readonly sameEntry: (file: string, other: string) => Effect.Effect<boolean>;

    readonly exists: (file: string) => Effect.Effect<boolean>;

    readonly readFolder: (folder: string) => Effect.Effect<ReadonlyArray<FolderEntry>, FileError>;

    readonly readFile: (
      file: string,
      encoding: "utf8" | "latin1",
    ) => Effect.Effect<string, FileError>;
    readonly readLink: (file: string) => Effect.Effect<string, FileError>;

    readonly realPath: (file: string) => Effect.Effect<string, FileError>;

    readonly realPathNative: (file: string) => Effect.Effect<string, FileError>;

    readonly canSearch: (folder: string) => Effect.Effect<void, FileError>;

    readonly workingFolder: Effect.Effect<string>;
    readonly changeFolder: (folder: string) => Effect.Effect<void, FileError>;

    readonly home: Effect.Effect<string | undefined>;
  }
>()("docks-kit/agentDocs/AgentDocsFiles") {
  static readonly layer = Layer.effect(
    AgentDocsFiles,
    Effect.sync(() =>
      AgentDocsFiles.of({
        stat: (file) => Effect.sync(() => statKind(file)),
        isSymlink: (file) =>
          Effect.sync(() => {
            try {
              return fs.lstatSync(file).isSymbolicLink();
            } catch {
              return false;
            }
          }),
        entryExists: (file) => Effect.sync(() => succeeds(() => fs.lstatSync(file))),
        sameEntry: (file, other) =>
          Effect.sync(() => {
            try {
              const options = { bigint: true, throwIfNoEntry: false } as const;
              const one = fs.lstatSync(file, options);
              const two = fs.lstatSync(other, options);
              return (
                one !== undefined && two !== undefined && one.dev === two.dev && one.ino === two.ino
              );
            } catch {
              return false;
            }
          }),
        exists: (file) => Effect.sync(() => fs.existsSync(file)),
        readFolder: (folder) =>
          fileOperation(() =>
            fs
              .readdirSync(folder, { withFileTypes: true })
              .map((entry): FolderEntry => ({ name: entry.name, kind: entryKind(entry) })),
          ),

        readFile: (file, encoding) => fileOperation(() => fs.readFileSync(file).toString(encoding)),
        readLink: (file) => fileOperation(() => fs.readlinkSync(file)),
        realPath: (file) => fileOperation(() => fs.realpathSync(file)),
        realPathNative: (file) => fileOperation(() => fs.realpathSync.native(file)),
        canSearch: (folder) => fileOperation(() => fs.accessSync(folder, fs.constants.X_OK)),
        workingFolder: Effect.sync(() => process.cwd()),
        changeFolder: (folder) => fileOperation(() => process.chdir(folder)),
        home: Effect.sync(() => process.env["HOME"]),
      }),
    ),
  );
}

export const AgentDocsServicesLive = Layer.mergeAll(AgentDocsGit.layer, AgentDocsFiles.layer);

export const writeStdout = (text: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(text);
  });

export const writeStderr = (text: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(text);
  });

export const printLines = (lines: ReadonlyArray<string>): Effect.Effect<void> =>
  lines.length > 0 ? writeStdout(`${lines.join("\n")}\n`) : Effect.void;
