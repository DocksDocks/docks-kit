import path from "node:path";

import { type Context, Effect, Schema } from "effect";

import type { FileError } from "../fileOperation";
import type { SpawnError } from "../plan/types";
import {
  AgentDocsFiles,
  AgentDocsGit,
  type EntryKind,
  errorDetail,
  type FolderEntry,
  writeStderr,
} from "./services";
import { contextTreeTable } from "./routingTable";

export const AGENT_FIRST_PRUNE: ReadonlyArray<string> = [".git", "node_modules", "vendor"];

export const SPACE = " \\t\\n\\v\\f\\r";
const ROOT_AGENTS = "AGENTS.md";

const LISTING_FAILED = "file listing failed (see the message above)";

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

export type CheckLines<R> = Effect.Effect<ReadonlyArray<string>, CheckError | SpawnError, R>;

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

const listingError = Effect.fn("agentDocs.listingError")(function* (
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

type DocsFiles = Context.Service.Shape<typeof AgentDocsFiles>;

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

const CLAUDE_FOLDER = ".claude";
const CLAUDE_SKILLS = ".claude/skills";
const CLAUDE_AGENTS = ".claude/agents";
const CLAUDE_SETTINGS: ReadonlyArray<string> = [
  ".claude/settings.json",
  ".claude/settings.local.json",
];

const CLAUDE_OWN_LINES: ReadonlySet<string> = new Set([
  "CLAUDE.md",
  "skills",
  "agents",
  "settings.json",
  "settings.local.json",
]);

export interface ClaudeLink {
  readonly path: string;
  readonly target: string;
}

interface LegacyClaudeEntries {
  readonly skills: string | null;
  readonly agents: ReadonlyArray<string>;
  readonly settings: ReadonlyArray<string>;
  readonly others: ReadonlyArray<string>;
}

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

const MAX_LINK_HOPS = 40;

const canonical = Effect.fn("agentDocs.canonical")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  return yield* files.realPath(path.dirname(path.resolve(file))).pipe(
    Effect.map((folder) => path.join(folder, path.basename(file))),
    Effect.catchTag("FileError", () => Effect.succeed(null)),
  );
});

const linkTarget = Effect.fn("agentDocs.linkTarget")(function* (link: string) {
  const files = yield* AgentDocsFiles;
  const target = yield* files.readLink(link);
  const joined = path.isAbsolute(target) ? target : `${path.dirname(link)}/${target}`;
  const cut = joined.lastIndexOf("/");
  return path.join(yield* files.realPathNative(joined.slice(0, cut) || "/"), joined.slice(cut + 1));
});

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

export const isAgentsLink = Effect.fn("agentDocs.isAgentsLink")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  if (!(yield* files.isSymlink(file))) return false;
  let folder = path.posix.dirname(file);
  if (asciiLower(path.posix.basename(folder)) === CLAUDE_FOLDER)
    folder = path.posix.dirname(folder);
  const agents = yield* canonical(path.resolve(folder, ROOT_AGENTS));
  return agents !== null && (yield* isFile(agents)) && (yield* linkChain(file)).includes(agents);
});

const readTextWith = (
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

interface WalkedEntry {
  readonly path: string;
  readonly kind: EntryKind;
}

const walkEntriesWith: (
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

export interface ListFilesOptions extends Listing {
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

const CONTEXT_PRUNE: ReadonlyArray<string> = [".git", "node_modules"];

const CONTEXT_NAME = "claude.md";
const PERSONAL_NAME = "claude.local.md";

export interface LegacyContext {
  readonly sources: ReadonlyArray<string>;

  readonly links: ReadonlyArray<ClaudeLink>;

  readonly personal: ReadonlyArray<string>;
}

const CLAUDE_LINK_FOLDERS: ReadonlyArray<string> = ["skills", "agents"];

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

export const legacyContext = Effect.fn("agentDocs.legacyContext")(function* (root: string) {
  const files = yield* AgentDocsFiles;
  const sources: Array<string> = [];
  const links: Array<ClaudeLink> = [];
  const personal: Array<string> = [];

  const found: Array<WalkedEntry> = [];
  const keep = (entry: WalkedEntry): boolean => legacyPlace(entry) !== null;
  yield* walkEntriesWith(
    files,
    root,
    "",
    { prune: CONTEXT_PRUNE, caseVariants: true },
    keep,
    found,
  );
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

export function recordField(field: string): string {
  if (field.includes(" -> ")) return JSON.stringify(field);
  for (const char of field) {
    if (char === '"' || char === "\\" || char.charCodeAt(0) < 0x20) return JSON.stringify(field);
  }
  return field;
}

const ROUTE_CELL = /^\0@?[^\0` ]*AGENTS\.md\0$/u;

const ROUTE_PURPOSE_HEADERS: ReadonlySet<string> = new Set(["Governs", "Scope"]);

function routingRows(agentsMdText: string): Array<string> {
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

export interface RoutingGaps {
  readonly unroutedNodes: ReadonlyArray<string>;
  readonly deadRoutes: ReadonlyArray<string>;
}

export const routingGaps = Effect.fn("agentDocs.routingGaps")(function* (
  root: string,
  nodes: FileListing,
) {
  const rootText = yield* readText(fromRoot(root, ROOT_AGENTS));
  const routes = rootText === null ? [] : routingRows(rootText);
  const gaps: RoutingGaps = {
    unroutedNodes: (yield* nodes).filter((node) => !routes.includes(node)),
    deadRoutes: yield* Effect.filter(routes, (route) =>
      Effect.map(isFile(fromRoot(root, route)), (file) => !file),
    ),
  };
  return gaps;
});

const latin1 = (text: string): string => Buffer.from(text, "utf8").toString("latin1");
const URL_TEXT = /https?:\/\/[^ )>]*/gu;
const CURLY_OPEN = latin1("\u201C");
const CURLY_CLOSE = latin1("\u201D");
const STEP_NUMBER = /(phase|step|tier)[ -]?[0-9]+/gu;
const LINE_ANCHOR_GLOBAL = /[A-Za-z0-9_./-]+\.[A-Za-z]+:[0-9]+/gu;
const TIME_RELATIVE = /(^|[^a-z])(currently|as of|now has|recently)([^a-z]|$)/u;
const BARE_COUNT =
  /(^|[^0-9.])[0-9]+ (skills|nodes|files|tests|tables|tabs|commands|agents|plugins|rules)([^a-z]|$)/u;

function stripQuoted(line: string): string {
  let noMoreAscii = false;
  let noMoreCurly = false;
  let nextAscii = line.indexOf('"');
  let nextCurly = line.indexOf(CURLY_OPEN);
  if (nextAscii === -1 && nextCurly === -1) return line;

  const parts: Array<string> = [];
  let cursor = 0;

  while (nextAscii !== -1 || nextCurly !== -1) {
    if (nextAscii !== -1 && (nextCurly === -1 || nextAscii < nextCurly)) {
      const close = line.indexOf('"', nextAscii + 1);
      if (close === -1) {
        noMoreAscii = true;
        nextAscii = -1;
      } else {
        parts.push(line.slice(cursor, nextAscii), " ");
        cursor = close + 1;
        nextAscii = line.indexOf('"', cursor);
        if (nextCurly !== -1 && nextCurly < cursor) {
          nextCurly = noMoreCurly ? -1 : line.indexOf(CURLY_OPEN, cursor);
        }
      }
    } else {
      const close = line.indexOf(CURLY_CLOSE, nextCurly + CURLY_OPEN.length);
      if (close === -1) {
        noMoreCurly = true;
        nextCurly = -1;
      } else {
        parts.push(line.slice(cursor, nextCurly), " ");
        cursor = close + CURLY_CLOSE.length;
        nextCurly = line.indexOf(CURLY_OPEN, cursor);
        if (nextAscii !== -1 && nextAscii < cursor) {
          nextAscii = noMoreAscii ? -1 : line.indexOf('"', cursor);
        }
      }
    }
  }

  if (cursor === 0) return line;
  parts.push(line.slice(cursor));
  return parts.join("");
}

function lineAnchors(text: string): Array<string> {
  if (!text.includes(":")) return [];
  const anchors: Array<string> = [];
  LINE_ANCHOR_GLOBAL.lastIndex = 0;
  for (
    let match = LINE_ANCHOR_GLOBAL.exec(text);
    match !== null;
    match = LINE_ANCHOR_GLOBAL.exec(text)
  ) {
    const token = match[0];
    anchors.push(token.slice(0, token.lastIndexOf(":")));
  }
  return anchors;
}

const anchorExistsWith = Effect.fnUntraced(function* (
  files: DocsFiles,
  anchor: string,
  folder: string,
) {
  return (yield* files.exists(anchor)) || (yield* files.exists(`${folder}/${anchor}`));
});

export const durableDocScan = Effect.fnUntraced(function* (
  docFiles: ReadonlyArray<string>,
  labels: { readonly findingLabel: string; readonly errorLabel: string },
) {
  const files = yield* AgentDocsFiles;
  return yield* eachGuarded(labels.errorLabel, docFiles, (file) =>
    Effect.gen(function* () {
      const text = yield* readTextWith(files, file, "latin1");
      if (text === null) return [];
      const shown = recordField(file);
      const folder = path.posix.dirname(file);
      const lines: Array<string> = [];
      for (const [number, line] of proseLines(text)) {
        const withoutUrls = line.replace(URL_TEXT, "");
        for (const anchor of lineAnchors(withoutUrls)) {
          if (yield* anchorExistsWith(files, anchor, folder)) {
            lines.push(`${labels.findingLabel} line-anchor ${shown}:${number} (${anchor} exists)`);
          }
        }
        const prose = asciiLower(stripQuoted(withoutUrls.replace(CODE_SPAN, ""))).replace(
          STEP_NUMBER,
          "",
        );
        if (TIME_RELATIVE.test(prose)) {
          lines.push(`${labels.findingLabel} time-relative ${shown}:${number}`);
        }
        if (!prose.includes("verify:") && BARE_COUNT.test(prose)) {
          lines.push(`${labels.findingLabel} bare-count ${shown}:${number}`);
        }
      }
      return lines;
    }),
  );
});
