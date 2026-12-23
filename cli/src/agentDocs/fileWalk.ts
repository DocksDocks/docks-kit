import path from "node:path";

import { Effect } from "effect";

import type { SpawnError } from "../plan/types";
import { AgentDocsFiles, AgentDocsGit, type EntryKind, writeStderr } from "./services";
import {
  asciiLower,
  byteOrder,
  CheckError,
  type DocsFiles,
  isFile,
  LISTING_FAILED,
  listingError,
  ROOT_AGENTS,
} from "./shared";

export const AGENT_FIRST_PRUNE: ReadonlyArray<string> = [".git", "node_modules", "vendor"];

export const repositoryRoot = Effect.fn("agentDocs.repositoryRoot")(function* () {
  const git = yield* AgentDocsGit;
  const result = yield* git.run(["rev-parse", "--show-toplevel"]);
  if (result.error !== undefined || result.status !== 0) return null;
  return result.stdout.replace(/\n+$/u, "");
});

function gitFiles(
  root: string,
  pathspecs: ReadonlyArray<string>,
  excludeStandard: boolean,
): FileListing {
  let cached: ReadonlyArray<string> | undefined;
  return Effect.gen(function* () {
    if (cached !== undefined) return cached;
    const git = yield* AgentDocsGit;
    const args = ["-c", "core.quotePath=false", "ls-files", "-z", "-co"];
    if (excludeStandard) args.push("--exclude-standard");
    args.push("--", ...pathspecs);
    const result = yield* git.run(args, root);
    if (result.error !== undefined) {
      yield* writeStderr(
        `agent-docs: git ls-files failed (${result.error.message}); fix the cause and run the check again\n`,
      );
      return yield* new CheckError({ message: LISTING_FAILED });
    }
    yield* writeStderr(result.stderr);
    if (result.status !== 0) {
      const end =
        result.status === null
          ? `the signal ${String(result.signal)}`
          : `the status ${String(result.status)}`;
      yield* writeStderr(
        `agent-docs: git ls-files stopped with ${end}; fix the cause and run the check again\n`,
      );
      return yield* new CheckError({ message: LISTING_FAILED });
    }
    const files = result.stdout.split("\0");
    files.pop();
    if (result.stderr === "") cached = files;
    return files;
  }).pipe(Effect.withSpan("agentDocs.gitFiles"));
}

function globPattern(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    if (glob.startsWith("**/", i) && (i === 0 || glob[i - 1] === "/")) {
      source += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("/**", i) && i + 3 === glob.length) {
      source += "/.*";
      i += 2;
    } else if (glob[i] === "*") source += "[^/]*";
    else if (glob[i] === "?") source += "[^/]";
    else source += (glob[i] ?? "").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "su");
}

interface Pathspec {
  readonly exclude: boolean;
  readonly pattern: RegExp;
}

function parsePathspec(pathspec: string): Pathspec {
  const parts = /^:\(([^)]*)\)(.*)$/u.exec(pathspec);
  const magic = new Set(parts?.[1]?.split(","));
  if (
    !parts ||
    !magic.has("glob") ||
    ![...magic].every((word) => word === "glob" || word === "exclude")
  ) {
    throw new Error(
      `agent-docs: the tree walk supports only :(glob) and :(exclude,glob) pathspecs, not ${pathspec}`,
    );
  }
  return { exclude: magic.has("exclude"), pattern: globPattern(parts[2] ?? "") };
}

interface WalkOptions {
  readonly prune: ReadonlyArray<string>;
  readonly caseVariants: boolean;
}

export interface WalkedEntry {
  readonly path: string;
  readonly kind: EntryKind;
}

export const walkEntriesWith: (
  files: DocsFiles,
  root: string,
  folder: string,
  options: WalkOptions,
  keep: (entry: WalkedEntry) => boolean,
  found: Array<WalkedEntry>,
) => Effect.Effect<void, CheckError> = Effect.fnUntraced(function* (
  files: DocsFiles,
  root: string,
  folder: string,
  options: WalkOptions,
  keep: (entry: WalkedEntry) => boolean,
  found: Array<WalkedEntry>,
) {
  const absolute = path.join(root, folder);
  const entries = yield* files
    .readFolder(absolute)
    .pipe(Effect.catchTag("FileError", (error) => listingError(folder || ".", error)));
  for (const entry of entries) {
    const relative = folder === "" ? entry.name : `${folder}/${entry.name}`;
    if (entry.kind !== "directory") {
      const walked: WalkedEntry = { path: relative, kind: entry.kind };
      if (keep(walked)) found.push(walked);
    } else if (!options.prune.includes(entry.name)) {
      let pruned = false;
      if (options.caseVariants) {
        const lower = asciiLower(entry.name);
        const exact = options.prune.find((name) => asciiLower(name) === lower);
        if (exact !== undefined) {
          pruned = yield* files.sameEntry(
            path.join(absolute, entry.name),
            path.join(absolute, exact),
          );
        }
      }
      if (!pruned) yield* walkEntriesWith(files, root, relative, options, keep, found);
    }
  }
});

const walkFiles = Effect.fnUntraced(function* (
  root: string,
  pathspecs: ReadonlyArray<string>,
  options: WalkOptions,
  filesOnly: boolean,
) {
  const files = yield* AgentDocsFiles;
  const specs = pathspecs.map(parsePathspec);
  const includes = specs.filter((spec) => !spec.exclude);
  const excludes = specs.filter((spec) => spec.exclude);
  const found: Array<WalkedEntry> = [];
  yield* walkEntriesWith(
    files,
    root,
    "",
    options,
    (entry) =>
      (!filesOnly || entry.kind === "file") &&
      includes.some((spec) => spec.pattern.test(entry.path)) &&
      !excludes.some((spec) => spec.pattern.test(entry.path)),
    found,
  );
  return found.map((entry) => entry.path).sort(byteOrder);
});

export interface Listing {
  readonly root: string;
  readonly prune: ReadonlyArray<string>;
  readonly inGit: boolean;
}

interface ListFilesOptions extends Listing {
  readonly pathspecs: ReadonlyArray<string>;
  readonly excludeStandard?: boolean;
  readonly filesOnly?: boolean;
}

export type FileListing = Effect.Effect<
  ReadonlyArray<string>,
  CheckError | SpawnError,
  AgentDocsFiles | AgentDocsGit
>;

export const listFiles = ({
  root,
  pathspecs,
  excludeStandard = false,
  prune,
  inGit,
  filesOnly = false,
}: ListFilesOptions): FileListing => {
  if (inGit) return gitFiles(root, pathspecs, excludeStandard);
  const walk = walkFiles(root, pathspecs, { prune, caseVariants: false }, filesOnly);
  let cached: ReadonlyArray<string> | undefined;
  return Effect.gen(function* () {
    if (cached === undefined) cached = yield* walk;
    return cached;
  });
};

export const fromRoot = (root: string, file: string): string =>
  path.isAbsolute(file) ? file : `${root}/${file}`;

export const isAgentsMd = (file: string): boolean =>
  file === ROOT_AGENTS || file.endsWith("/AGENTS.md");

export const inNodeModules = (file: string): boolean =>
  file.startsWith("node_modules/") || file.includes("/node_modules/");

export const agentsDocs = (root: string, tracked: FileListing): FileListing =>
  Effect.flatMap(tracked, (files) =>
    Effect.filter(
      files.filter((file) => isAgentsMd(file) && !inNodeModules(file)),
      (file) => (file === ROOT_AGENTS ? Effect.succeed(true) : isFile(fromRoot(root, file))),
    ),
  );

export const nestedNodes = (docs: FileListing): FileListing =>
  Effect.map(docs, (files) => files.filter((file) => file !== ROOT_AGENTS));
