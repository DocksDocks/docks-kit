/**
 * Shared parts of the agent-doc checks of agent-first-setup (`agent-first`):
 * the repository root, the file listing, the legacy `.claude/` entries, the routing rows of the root AGENTS.md, the
 * nested AGENTS.md nodes, and the durable-doc scan.
 *
 * Each function ports one part of a shell block that the two skills ran before. A port keeps the semantics of that
 * block: git pathspecs, POSIX `[[:space:]]`, the leftmost-longest matches of awk, and byte order where the block
 * sorted with `sort` or a glob.
 *
 * A listing or a read that cannot finish fails with CheckError after it writes the cause to stderr; `guarded` turns
 * that error into the ERROR line of the caller.
 */
import path from "node:path";

import { Effect, Schema } from "effect";

import type { FileError, SpawnError } from "../plan/types";
import {
  AgentDocsFiles,
  AgentDocsGit,
  type EntryKind,
  errorDetail,
  type FolderEntry,
  writeStderr,
} from "./services";
import { contextTreeTable } from "./routingTable";

// The folder names that the check skips when it walks a folder outside git.
export const AGENT_FIRST_PRUNE: ReadonlyArray<string> = [".git", "node_modules", "vendor"];
// POSIX `[[:space:]]` in the C locale; JS `\s` would also match Unicode spaces.
export const SPACE = " \\t\\n\\v\\f\\r";
const ROOT_AGENTS = "AGENTS.md";
// A package under node_modules is not part of this repository.
const EXCLUDE_NODE_MODULES = ":(exclude,glob)**/node_modules/**";
const LISTING_FAILED = "file listing failed (see the message above)";
// The errno codes that mean "no file is there", as `test -f` sees it. Any other code means that an entry is there,
// but the check cannot read it.
const MISSING_CODES: ReadonlySet<string | undefined> = new Set(["ENOENT", "ENOTDIR"]);
const FENCE = new RegExp(`^[${SPACE}]*\`\`\``, "u");
export const CODE_SPAN = /`[^`]*`/gu;

/**
 * awk's tolower and grep -i in the C locale change only ASCII letters; String#toLowerCase alone would also fold
 * letters such as the Kelvin sign into `k`.
 */
export const asciiLower = (text: string): string =>
  text.replace(/[A-Z]+/gu, (letters) => letters.toLowerCase());

/**
 * A check that cannot finish. Its cause is already on stderr; `message` completes the ERROR line of the caller, for
 * example `cannot read docs/AGENTS.md`.
 */
export class CheckError extends Schema.TaggedError<CheckError, { readonly brand: unique symbol }>()(
  "CheckError",
  {
    message: Schema.String,
  },
) {}

/** Arguments that a helper does not accept. The command edge prints `usage` on stderr and exits 1. */
export class UsageError extends Schema.TaggedError<UsageError, { readonly brand: unique symbol }>()(
  "UsageError",
  {
    usage: Schema.String,
  },
) {}

/** The lines of a check that can fail. A SpawnError, the runtime refusing git's arguments, ends the command. */
export type CheckLines<R> = Effect.Effect<ReadonlyArray<string>, CheckError | SpawnError, R>;

/**
 * The lines of one check, or one `ERROR <label> <message>` line in their place when the check fails with CheckError.
 * A failed check is never a pass, so it must not print a partial result.
 */
export const guarded = <R>(
  label: string,
  lines: CheckLines<R>,
): Effect.Effect<ReadonlyArray<string>, SpawnError, R> =>
  Effect.catchTag(lines, "CheckError", (error) =>
    Effect.succeed([`ERROR ${label} ${error.message}`]),
  );

/** The lines of `check` for each item; an item that cannot be read gives its ERROR line. */
export const eachGuarded = <A, R>(
  check: string,
  items: ReadonlyArray<A>,
  lines: (item: A) => CheckLines<R>,
): Effect.Effect<ReadonlyArray<string>, SpawnError, R> =>
  Effect.map(
    Effect.forEach(items, (item) => guarded(check, lines(item))),
    (all) => all.flat(),
  );

const listingError = Effect.fn("agentDocs.listingError")(function* (
  target: string,
  error: FileError,
  kind: "folder" | "link" = "folder",
) {
  const detail = errorDetail(error);
  const message =
    kind === "folder"
      ? `cannot list the folder ${target} (${detail}); make it readable`
      : `cannot read the legacy link ${target} (${detail}); check search permission on its parent folders`;
  yield* writeStderr(`agent-docs: ${message} and run the check again\n`);
  return yield* new CheckError({ message: LISTING_FAILED });
});

/**
 * `sort` and shell globs in the C locale compare bytes; String#localeCompare and the default sort compare UTF-16 code
 * units, which differ above the Basic Multilingual Plane.
 */
export const byteOrder = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));

// stat follows symlinks, as `test -e`, `test -f`, and `test -d` do.
export const isFile = Effect.fn("agentDocs.isFile")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  return (yield* files.stat(file)) === "file";
});

export const isFolder = Effect.fn("agentDocs.isFolder")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  return (yield* files.stat(file)) === "directory";
});

/**
 * The entries of `folder`, through a symlink too, as a glob sees them; none when no folder is there. A folder that is
 * there but cannot be listed fails with CheckError.
 */
export const readFolder = Effect.fn("agentDocs.readFolder")(function* (folder: string) {
  const files = yield* AgentDocsFiles;
  return yield* files
    .readFolder(folder)
    .pipe(
      Effect.catchTag("FileError", (error) =>
        MISSING_CODES.has(error.code)
          ? Effect.succeed<ReadonlyArray<FolderEntry>>([])
          : listingError(folder, error),
      ),
    );
});

/**
 * The entries of `folder` as `find <folder> -mindepth 1 -maxdepth 1` lists them, dot names included, sorted by byte
 * order of the name. None when `folder` is a symlink, because find does not follow a symlink given as its starting
 * point.
 */
export const findEntries = Effect.fn("agentDocs.findEntries")(function* (folder: string) {
  const files = yield* AgentDocsFiles;
  if (yield* files.isSymlink(folder)) return [];
  return [...(yield* readFolder(folder))].sort((a, b) => byteOrder(a.name, b.name));
});

const CLAUDE_FOLDER = ".claude";
const CLAUDE_SKILLS = ".claude/skills";
const CLAUDE_AGENTS = ".claude/agents";
const CLAUDE_SETTINGS: ReadonlyArray<string> = [
  ".claude/settings.json",
  ".claude/settings.local.json",
];
// The `.claude/` entries that have their own line; each other entry is a `legacy other:` entry.
const CLAUDE_OWN_LINES: ReadonlySet<string> = new Set([
  "CLAUDE.md",
  "skills",
  "agents",
  "settings.json",
  "settings.local.json",
]);

/** A legacy link and its target as read. The checks never follow it: they report it, and the user decides. */
export interface ClaudeLink {
  readonly path: string;
  readonly target: string;
}

export interface LegacyClaudeEntries {
  readonly skills: string | null;
  readonly agents: ReadonlyArray<string>;
  readonly settings: ReadonlyArray<string>;
  readonly others: ReadonlyArray<string>;
}

/**
 * The legacy Claude Code entries of the `.claude/` folder in the current folder (the repository root): the skills
 * folder; each agent file that `.claude/agents/*.md` expands to (no dot names, in byte order); each settings file; and
 * `others`, each other entry of `.claude/` (dot names too, in byte order). Run it only after legacyContext found no
 * link, so no folder that it lists is a legacy link. Fails with CheckError when `.claude` or `.claude/agents` is there
 * but cannot be listed.
 */
export const legacyClaudeEntries = Effect.fn("agentDocs.legacyClaudeEntries")(function* () {
  const others = (yield* readFolder(CLAUDE_FOLDER))
    .map((entry) => entry.name)
    .filter((name) => !CLAUDE_OWN_LINES.has(name))
    .sort(byteOrder)
    .map((name) => `${CLAUDE_FOLDER}/${name}`);
  const agents = yield* Effect.filter(
    (yield* readFolder(CLAUDE_AGENTS))
      .map((entry) => entry.name)
      .filter((name) => !name.startsWith(".") && name.endsWith(".md"))
      .sort(byteOrder)
      .map((name) => `${CLAUDE_AGENTS}/${name}`),
    (file) => isFile(file),
  );
  const entries: LegacyClaudeEntries = {
    skills: (yield* isFolder(CLAUDE_SKILLS)) ? CLAUDE_SKILLS : null,
    agents,
    settings: yield* Effect.filter(CLAUDE_SETTINGS, (file) => isFile(file)),
    others,
  };
  return entries;
});

/**
 * The `legacy skills:`, `legacy agents:`, `legacy settings:`, and `legacy other:` lines of legacyClaudeEntries, each
 * path through recordField.
 */
export const legacyClaudeLines = Effect.fn("agentDocs.legacyClaudeLines")(function* () {
  const { skills, agents, settings, others } = yield* legacyClaudeEntries();
  const lines: ReadonlyArray<string> = [
    ...(skills === null ? [] : [`legacy skills: ${recordField(skills)}`]),
    ...agents.map((agent) => `legacy agents: ${recordField(agent)}`),
    ...settings.map((file) => `legacy settings: ${recordField(file)}`),
    ...others.map((entry) => `legacy other: ${recordField(entry)}`),
  ];
  return lines;
});

// The most symlinks that one chain follows; Linux stops after 40 too, so a longer chain or a loop resolves to no file.
const MAX_LINK_HOPS = 40;

/**
 * `file` as an absolute path with the real path of its folder, so that two paths to one entry through folder
 * symlinks compare equal; the last part stays as is, because it may be a symlink. Null when the folder cannot be
 * resolved.
 */
const canonical = Effect.fn("agentDocs.canonical")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  return yield* files.realPath(path.dirname(path.resolve(file))).pipe(
    Effect.map((folder) => path.join(folder, path.basename(file))),
    Effect.catchTag("FileError", () => Effect.succeed(null)),
  );
});

/**
 * The canonical path that the symlink `link`, itself a canonical path, points to. The kernel walks the target part
 * by part, so a `..` after a folder symlink leaves the target of that symlink: `alias/..` with `alias -> nested/sub`
 * is nested. Thus the target joins the folder of the link as a string, and only its real parent folder gets the base
 * name; path.resolve would drop `alias/..` before any symlink is read. Fails when a part cannot be resolved.
 */
const linkTarget = Effect.fn("agentDocs.linkTarget")(function* (link: string) {
  const files = yield* AgentDocsFiles;
  const target = yield* files.readLink(link);
  const joined = path.isAbsolute(target) ? target : `${path.dirname(link)}/${target}`;
  const cut = joined.lastIndexOf("/");
  return path.join(yield* files.realPathNative(joined.slice(0, cut) || "/"), joined.slice(cut + 1));
});

/**
 * The canonical paths that the symlink chain of `file` reaches, hop by hop, as the kernel resolves them. The chain
 * stops at an entry that is no symlink or cannot be read, or after MAX_LINK_HOPS.
 */
const linkChain = Effect.fn("agentDocs.linkChain")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  const chain: Array<string> = [];
  let current = yield* canonical(file);
  while (current !== null && chain.length < MAX_LINK_HOPS && (yield* files.isSymlink(current))) {
    const next = yield* linkTarget(current).pipe(
      Effect.catchTag("FileError", () => Effect.succeed(null)),
    );
    if (next === null) break;
    current = next;
    chain.push(current);
  }
  return chain;
});

/**
 * True when `file`, a CLAUDE.md or a .claude/CLAUDE.md, is a symlink whose own chain reaches the AGENTS.md path of
 * its folder (for a .claude/CLAUDE.md, of the folder above), and that AGENTS.md is a file. Such a link holds no text
 * of its own, so there is nothing to migrate. A CLAUDE.md that the AGENTS.md links to is no such link: its removal
 * would leave the AGENTS.md dangling. No separate test of the chain of the AGENTS.md is needed for that: each hop
 * follows from its canonical path alone, so a chain from `file` through the AGENTS.md and a chain from the AGENTS.md
 * back to `file` make a loop of symlinks, and then the AGENTS.md resolves to no file.
 */
export const isAgentsLink = Effect.fn("agentDocs.isAgentsLink")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  if (!(yield* files.isSymlink(file))) return false;
  let folder = path.posix.dirname(file);
  if (asciiLower(path.posix.basename(folder)) === CLAUDE_FOLDER)
    folder = path.posix.dirname(folder);
  const agents = yield* canonical(path.resolve(folder, ROOT_AGENTS));
  return agents !== null && (yield* isFile(agents)) && (yield* linkChain(file)).includes(agents);
});

/**
 * The text of a file, or null when no file is there; grep and awk then fail the same way. A file that is there but
 * cannot be read fails with CheckError, because its text is unknown. `latin1` gives one character per byte, as awk
 * and grep read in the C locale.
 */
export const readText = Effect.fn("agentDocs.readText")(function* (
  file: string,
  encoding: "utf8" | "latin1" = "utf8",
) {
  const files = yield* AgentDocsFiles;
  return yield* files.readFile(file, encoding).pipe(
    Effect.catchTag("FileError", (error) => {
      if (MISSING_CODES.has(error.code)) return Effect.succeed(null);
      return writeStderr(
        `agent-docs: cannot read ${file} (${errorDetail(error)}); make it readable and run the check again\n`,
      ).pipe(Effect.andThen(new CheckError({ message: `cannot read ${recordField(file)}` })));
    }),
  );
});

/** The records that awk and grep read: one per `\n`, and a last line without `\n` counts too. */
export function textLines(text: string): Array<string> {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * The lines outside fenced blocks as [lineNumber, line], numbered from 1 as awk's NR. A line that opens or closes a
 * fence is no prose line.
 */
export function proseLines(text: string): Array<readonly [number, string]> {
  const prose: Array<readonly [number, string]> = [];
  let inFence = false;
  textLines(text).forEach((line, index) => {
    if (FENCE.test(line)) inFence = !inFence;
    else if (!inFence) prose.push([index + 1, line]);
  });
  return prose;
}

/**
 * The output of `git rev-parse --show-toplevel`, or null outside git. The skill blocks sent git's message to
 * /dev/null here, because outside git is an expected answer, not an error.
 */
export const repositoryRoot = Effect.fn("agentDocs.repositoryRoot")(function* () {
  const git = yield* AgentDocsGit;
  const result = yield* git.run(["rev-parse", "--show-toplevel"]);
  if (result.error !== undefined || result.status !== 0) return null;
  return result.stdout.replace(/\n+$/u, "");
});

/**
 * `git ls-files -co [--exclude-standard] -- <pathspecs>` in `root`. `-z` ends each path with a NUL and prints it raw;
 * without it, git quotes a path with a byte above ASCII. A failed or cut-off listing fails with CheckError, because
 * an empty listing would read as a pass.
 */
const gitFiles = Effect.fn("agentDocs.gitFiles")(function* (
  root: string,
  pathspecs: ReadonlyArray<string>,
  excludeStandard: boolean,
) {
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
  // The NUL after the last path leaves an empty string at the end, as an empty listing does.
  files.pop();
  return files;
});

/**
 * A git glob pattern as a regular expression over the whole path. Supports `**\/`, `/**\/`, `/**`, `*`, and `?`,
 * which are all the forms the two skills use; any other character matches itself.
 */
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
  return new RegExp(`^${source}$`, "u");
}

interface Pathspec {
  readonly exclude: boolean;
  readonly pattern: RegExp;
}

/** A `:(glob)` or `:(exclude,glob)` pathspec as { exclude, pattern }. */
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
  /** The folder names that the walk skips at any depth. */
  readonly prune: ReadonlyArray<string>;
  /** Also skip another spelling of a pruned name when it is the same directory entry, as on a case-insensitive disk. */
  readonly caseVariants: boolean;
}

/** One entry of the walk: its path relative to the root, and its kind as the folder listing gave it. */
interface WalkedEntry {
  readonly path: string;
  readonly kind: EntryKind;
}

/**
 * True when the walk skips the folder `name` in `parent`: a name in `prune`, or with `caseVariants` a spelling of one
 * that differs only in ASCII letter case and names the same directory entry as the exact name. On a case-sensitive
 * disk, such a folder is another folder, so the walk enters it.
 */
const isPruned = Effect.fn("agentDocs.isPruned")(function* (
  parent: string,
  name: string,
  options: WalkOptions,
) {
  if (options.prune.includes(name)) return true;
  if (!options.caseVariants) return false;
  const exact = options.prune.find((pruned) => asciiLower(pruned) === asciiLower(name));
  if (exact === undefined) return false;
  const files = yield* AgentDocsFiles;
  return yield* files.sameEntry(path.join(parent, name), path.join(parent, exact));
});

/**
 * Each entry below `folder` that is no folder and that `keep` accepts, as a path relative to `root`, with its kind from
 * the folder listing; only the kept entries stay in memory. No entry is read again, so an entry of a folder that may be
 * listed but not searched keeps its kind. A folder that isPruned names is skipped at any depth, as `find ... -prune`
 * does; a symlink to a folder is not followed, as find does not follow it. A folder that cannot be listed fails with
 * CheckError.
 */
const walkEntries: (
  root: string,
  folder: string,
  options: WalkOptions,
  keep: (entry: WalkedEntry) => boolean,
  found: Array<WalkedEntry>,
) => Effect.Effect<void, CheckError, AgentDocsFiles> = Effect.fn("agentDocs.walkEntries")(
  function* (
    root: string,
    folder: string,
    options: WalkOptions,
    keep: (entry: WalkedEntry) => boolean,
    found: Array<WalkedEntry>,
  ) {
    const files = yield* AgentDocsFiles;
    const absolute = path.join(root, folder);
    const entries = yield* files
      .readFolder(absolute)
      .pipe(Effect.catchTag("FileError", (error) => listingError(folder || ".", error)));
    for (const entry of entries) {
      const relative = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.kind !== "directory") {
        const walked: WalkedEntry = { path: relative, kind: entry.kind };
        if (keep(walked)) found.push(walked);
      } else if (!(yield* isPruned(absolute, entry.name, options)))
        yield* walkEntries(root, relative, options, keep, found);
    }
  },
);

/** The walk of `root` filtered by `pathspecs`; with `filesOnly`, only the regular files, as `find -type f` lists them. */
const walkFiles = Effect.fn("agentDocs.walkFiles")(function* (
  root: string,
  pathspecs: ReadonlyArray<string>,
  options: WalkOptions,
  filesOnly: boolean,
) {
  const specs = pathspecs.map(parsePathspec);
  const includes = specs.filter((spec) => !spec.exclude);
  const excludes = specs.filter((spec) => spec.exclude);
  const found: Array<WalkedEntry> = [];
  yield* walkEntries(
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

/** The listing of one repository: its root, the folders the walk skips, and whether git answers for it. */
export interface Listing {
  readonly root: string;
  readonly prune: ReadonlyArray<string>;
  readonly inGit: boolean;
}

export interface ListFilesOptions extends Listing {
  readonly pathspecs: ReadonlyArray<string>;
  readonly excludeStandard?: boolean;
  readonly filesOnly?: boolean;
}

/** The paths of one listing; a listing that cannot finish fails with CheckError. */
export type FileListing = Effect.Effect<
  ReadonlyArray<string>,
  CheckError | SpawnError,
  AgentDocsFiles | AgentDocsGit
>;

/**
 * The files that match git `pathspecs`, as paths relative to `root`. Inside git, the lines of
 * `git ls-files -co [--exclude-standard] -- <pathspecs>` run in `root`; outside git, a walk of `root` that skips each
 * folder named in `prune`, sorted by byte order. `filesOnly` keeps only regular files in the walk. A listing that
 * fails fails with CheckError.
 */
export const listFiles = ({
  root,
  pathspecs,
  excludeStandard = false,
  prune,
  inGit,
  filesOnly = false,
}: ListFilesOptions): FileListing =>
  inGit
    ? gitFiles(root, pathspecs, excludeStandard)
    : walkFiles(root, pathspecs, { prune, caseVariants: false }, filesOnly);

// Join without path.join, which would turn `a/../b` into `b`: the shell resolves each part, so `test -f a/../b`
// fails when `a` is missing.
const fromRoot = (root: string, file: string): string =>
  path.isAbsolute(file) ? file : `${root}/${file}`;

/**
 * The listed root instruction file and live nested nodes. Keep the root entry so its readers can report an
 * unreadable file or a link loop. A deleted nested node disappears before its deletion is staged.
 */
export const agentsDocs = (listing: Listing): FileListing =>
  Effect.flatMap(
    listFiles({
      ...listing,
      pathspecs: [`:(glob)**/${ROOT_AGENTS}`, EXCLUDE_NODE_MODULES],
      excludeStandard: true,
    }),
    (files) =>
      Effect.filter(files, (file) =>
        file === ROOT_AGENTS ? Effect.succeed(true) : isFile(fromRoot(listing.root, file)),
      ),
  );

/** Every AGENTS.md below the root on disk: the nodes that the root table must route. */
export const nestedNodes = (listing: Listing): FileListing =>
  Effect.map(agentsDocs(listing), (files) => files.filter((file) => file !== ROOT_AGENTS));

// The folders that the legacy context scan never enters: each exact name, and a case variant of it only when it is
// the same directory entry. On a case-sensitive disk, `Node_Modules` is another folder, and the scan reads it.
const CONTEXT_PRUNE: ReadonlyArray<string> = [".git", "node_modules"];
// The legacy names in lower case; a name on disk matches in any ASCII letter case, as on a case-insensitive disk.
const CONTEXT_NAME = "claude.md";
const PERSONAL_NAME = "claude.local.md";

/** The legacy context files on disk, each path as spelled on disk, each list in byte order. */
export interface LegacyContext {
  /** Each CLAUDE.md and .claude/CLAUDE.md that is a file or a symlink. */
  readonly sources: ReadonlyArray<string>;
  /**
   * Each legacy folder link, wherever it points: a `.claude` symlink, and a `skills` or `agents` symlink in a
   * `.claude` folder, at any depth. Nothing below it is read.
   */
  readonly links: ReadonlyArray<ClaudeLink>;
  /** Each CLAUDE.local.md that is a file or a symlink. */
  readonly personal: ReadonlyArray<string>;
}

// The names of a `.claude/<name>` folder whose link is a legacy folder link, in lower case.
const CLAUDE_LINK_FOLDERS: ReadonlyArray<string> = ["skills", "agents"];

/**
 * Where one walked entry goes in LegacyContext: `links` for a legacy folder link, `sources` for a CLAUDE.md or
 * .claude/CLAUDE.md, `personal` for a CLAUDE.local.md, null for any other entry. A `.claude`, `skills`, or `agents`
 * entry that is no symlink is no link; a context file must be a file or a symlink, broken or not (`test -f || test -L`).
 */
function legacyPlace({ path: file, kind }: WalkedEntry): keyof LegacyContext | null {
  const name = asciiLower(path.posix.basename(file));
  const folderLink =
    name === CLAUDE_FOLDER ||
    (CLAUDE_LINK_FOLDERS.includes(name) &&
      asciiLower(path.posix.basename(path.posix.dirname(file))) === CLAUDE_FOLDER);
  if (folderLink) return kind === "symlink" ? "links" : null;
  if (kind !== "file" && kind !== "symlink") return null;
  if (name === CONTEXT_NAME) return "sources";
  return name === PERSONAL_NAME ? "personal" : null;
}

/**
 * The legacy context below `root`, the current folder, as it is on disk: the git index plays no part, so an ignored
 * file counts and a deleted one does not. Each CLAUDE.md, CLAUDE.local.md, and `.claude` name matches in any ASCII
 * letter case. The walk skips .git and node_modules (see CONTEXT_PRUNE), follows no folder link, and keeps only the
 * legacy entries; each entry keeps the kind that its folder listing gave, so no second lookup can turn an error into
 * "no entry". Each legacy folder link goes to `links` with its target as read, and no target is opened. Run it before
 * any other reader, so that none reads through a legacy link. A folder or a link that cannot be read fails with
 * CheckError.
 */
export const legacyContext = Effect.fn("agentDocs.legacyContext")(function* (root: string) {
  const files = yield* AgentDocsFiles;
  const sources: Array<string> = [];
  const links: Array<ClaudeLink> = [];
  const personal: Array<string> = [];
  // The walk keeps an entry by its name and kind, not by a glob, so no name is lost to a pattern.
  const found: Array<WalkedEntry> = [];
  const keep = (entry: WalkedEntry): boolean => legacyPlace(entry) !== null;
  yield* walkEntries(root, "", { prune: CONTEXT_PRUNE, caseVariants: true }, keep, found);
  for (const entry of found) {
    const place = legacyPlace(entry);
    if (place === "links") {
      const target = yield* files
        .readLink(entry.path)
        .pipe(Effect.catchTag("FileError", (error) => listingError(entry.path, error, "link")));
      links.push({ path: entry.path, target });
    } else if (place === "sources") sources.push(entry.path);
    else if (place === "personal") personal.push(entry.path);
  }
  const context: LegacyContext = {
    sources: sources.sort(byteOrder),
    links: links.sort((a, b) => byteOrder(a.path, b.path)),
    personal: personal.sort(byteOrder),
  };
  return context;
});

/**
 * One path or link target in a line of `agent-first`, so that one line stays one record: a field that holds a C0
 * control character (U+0000 to U+001F, the newline included), a `"`, a `\`, or ` -> ` (the separator of a link line)
 * is printed as a JSON string literal, which `JSON.parse` decodes; any other field is printed as is. A field printed
 * as is thus never starts with `"`, so a consumer decodes a field exactly when it starts with `"`.
 */
export function recordField(field: string): string {
  const quoted =
    field.includes(" -> ") ||
    [...field].some((char) => char === '"' || char === "\\" || char.charCodeAt(0) < 0x20);
  return quoted ? JSON.stringify(field) : field;
}

// The first cell of a route row: one code span that holds no space, ends with AGENTS.md, and may start with `@`.
const ROUTE_CELL = /^\0@?[^\0` ]*AGENTS\.md\0$/u;
// The second header cell of a routing table: `Governs` in the context-tree template, `Scope` in older tables.
const ROUTE_PURPOSE_HEADERS: ReadonlySet<string> = new Set(["Governs", "Scope"]);

/**
 * The routes of a root AGENTS.md: the first cell of each body row of the rendered `## Context tree` table (see
 * contextTreeTable) whose header starts with `Node` and then `Governs` or `Scope`, when that cell is
 * `<dir>/AGENTS.md` in one code span, with a leading `@` and then a leading `./` stripped. A row in a fenced block, an
 * HTML comment, or any other table routes nothing. Unique, in byte order.
 */
export function routingRows(agentsMdText: string): Array<string> {
  const table = contextTreeTable(agentsMdText);
  if (
    table === null ||
    table.header[0] !== "Node" ||
    !ROUTE_PURPOSE_HEADERS.has(table.header[1] ?? "")
  )
    return [];
  const routes = new Set<string>();
  for (const cell of table.firstCells) {
    if (ROUTE_CELL.test(cell))
      routes.add(cell.slice(1, -1).replace(/^@/u, "").replace(/^\.\//u, ""));
  }
  return [...routes].sort(byteOrder);
}

/**
 * The routing gaps of the repository at `listing.root`: each node on disk that no row of the root AGENTS.md routes,
 * and each route whose file does not exist.
 */
export interface RoutingGaps {
  readonly unroutedNodes: ReadonlyArray<string>;
  readonly deadRoutes: ReadonlyArray<string>;
}

export const routingGaps = Effect.fn("agentDocs.routingGaps")(function* (listing: Listing) {
  const rootText = yield* readText(fromRoot(listing.root, ROOT_AGENTS));
  const routes = rootText === null ? [] : routingRows(rootText);
  const gaps: RoutingGaps = {
    unroutedNodes: (yield* nestedNodes(listing)).filter((node) => !routes.includes(node)),
    deadRoutes: yield* Effect.filter(routes, (route) =>
      Effect.map(isFile(fromRoot(listing.root, route)), (file) => !file),
    ),
  };
  return gaps;
});

// awk reads bytes, so a curly quote is three characters here, and `[^”]` excludes each of the three bytes of `”`,
// as it does in awk.
const latin1 = (text: string): string => Buffer.from(text, "utf8").toString("latin1");
const URL_TEXT = /https?:\/\/[^ )>]*/gu;
const QUOTED = new RegExp(`"[^"]*"|${latin1("“")}[^${latin1("”")}]*${latin1("”")}`, "gu");
const STEP_NUMBER = /(phase|step|tier)[ -]?[0-9]+/gu;
const LINE_ANCHOR = /[A-Za-z0-9_./-]+\.[A-Za-z]+:[0-9]+/u;
const TIME_RELATIVE = /(^|[^a-z])(currently|as of|now has|recently)([^a-z]|$)/u;
const BARE_COUNT =
  /(^|[^0-9.])[0-9]+ (skills|nodes|files|tests|tables|tabs|commands|agents|plugins|rules)([^a-z]|$)/u;

/** The `path:line` anchors of one line, each without its `:line`. */
function lineAnchors(text: string): Array<string> {
  const anchors: Array<string> = [];
  let rest = text;
  for (let match = LINE_ANCHOR.exec(rest); match !== null; match = LINE_ANCHOR.exec(rest)) {
    anchors.push(match[0].replace(/:[0-9]+$/u, ""));
    rest = rest.slice(match.index + match[0].length);
  }
  return anchors;
}

/**
 * A line anchor counts only when its path exists from the repository root (the current folder) or from the folder of
 * the file, so a fictional example path passes.
 */
const anchorExists = Effect.fn("agentDocs.anchorExists")(function* (anchor: string, file: string) {
  const files = yield* AgentDocsFiles;
  return (
    (yield* files.exists(anchor)) || (yield* files.exists(`${path.posix.dirname(file)}/${anchor}`))
  );
});

const scanLine = Effect.fn("agentDocs.scanLine")(function* (
  file: string,
  number: number,
  line: string,
  label: string,
) {
  const withoutUrls = line.replace(URL_TEXT, "");
  const prose = asciiLower(withoutUrls.replace(CODE_SPAN, "").replace(QUOTED, "")).replace(
    STEP_NUMBER,
    "",
  );
  const findings = (yield* Effect.filter(lineAnchors(withoutUrls), (anchor) =>
    anchorExists(anchor, file),
  )).map((anchor) => `${label} line-anchor ${recordField(file)}:${number} (${anchor} exists)`);
  if (TIME_RELATIVE.test(prose))
    findings.push(`${label} time-relative ${recordField(file)}:${number}`);
  if (!prose.includes("verify:") && BARE_COUNT.test(prose))
    findings.push(`${label} bare-count ${recordField(file)}:${number}`);
  return findings;
});

/**
 * The durable-doc scan: time-relative phrases, bare counts, and line anchors whose path exists. Fenced blocks and
 * URLs are skipped everywhere; code spans and quoted text are skipped for the time and count rules only, so a line
 * anchor in backticks still counts. `findingLabel` starts each line, for example `FINDING C5`. A file that cannot be
 * read gives `ERROR <errorLabel> cannot read <file>` in place of its lines; a listed file that is gone gives no line.
 * Paths are relative to the current folder.
 */
export const durableDocScan = (
  files: ReadonlyArray<string>,
  labels: { readonly findingLabel: string; readonly errorLabel: string },
): Effect.Effect<ReadonlyArray<string>, SpawnError, AgentDocsFiles> =>
  eachGuarded(labels.errorLabel, files, (file) =>
    Effect.gen(function* () {
      const text = yield* readText(file, "latin1");
      if (text === null) return [];
      const lines: Array<string> = [];
      for (const [number, line] of proseLines(text))
        lines.push(...(yield* scanLine(file, number, line, labels.findingLabel)));
      return lines;
    }),
  );
