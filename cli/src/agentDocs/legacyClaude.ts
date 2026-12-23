import path from "node:path";

import { Effect } from "effect";

import { type WalkedEntry, walkEntriesWith } from "./fileWalk";
import { AgentDocsFiles } from "./services";
import {
  asciiLower,
  byteOrder,
  isFile,
  isFolder,
  listingError,
  readFolder,
  recordField,
  ROOT_AGENTS,
} from "./shared";

const CLAUDE_FOLDER = ".claude";
export const CLAUDE_SKILLS = ".claude/skills";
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
