import { Effect } from "effect";

import {
  legacyLinkLines,
  type Listings,
  type Repository,
  runAgentFirstChecks,
} from "./agentFirstChecks";
import { convertAgent } from "./convertAgent";
import { routingGaps } from "./durableDocs";
import {
  AGENT_FIRST_PRUNE,
  agentsDocs,
  type FileListing,
  fromRoot,
  inNodeModules,
  isAgentsMd,
  type Listing,
  listFiles,
  nestedNodes,
  repositoryRoot,
} from "./fileWalk";
import { CLAUDE_SKILLS, legacyClaudeLines, legacyContext } from "./legacyClaude";
import { prTemplateLines } from "./prTemplate";
import { AgentDocsFiles, printLines, type StatKind } from "./services";
import {
  type DocsFiles,
  findEntries,
  guarded,
  isFile,
  isFolder,
  recordField,
  ROOT_AGENTS,
  UsageError,
} from "./shared";
import { verifySkillLines } from "./verifySkill";

const USAGE = "usage: docks-kit agent-docs agent-first detect | check | convert-agent <path>";
const PR_ERROR_LINE = "ERROR pull-request template check failed (see the message above)";
const SCAN_FAILED =
  "ERROR legacy scan: file listing failed (see the message above); no other check ran";

const isSkillMd = (file: string): boolean => file === "SKILL.md" || file.endsWith("/SKILL.md");

const cacheKey = (root: string, file: string): string => (file === "" ? "" : fromRoot(root, file));

function withReadCache<A, E, R>(
  root: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | AgentDocsFiles> {
  return Effect.gen(function* () {
    const files = yield* AgentDocsFiles;
    const readCache = new Map<string, string>();
    const statCache = new Map<string, StatKind | undefined>();
    const existsCache = new Map<string, boolean>();
    const cached: DocsFiles = {
      ...files,
      readFile: (file, encoding) => {
        const key = `${encoding}\0${cacheKey(root, file)}`;
        const hit = readCache.get(key);
        if (hit !== undefined) return Effect.succeed(hit);
        return files.readFile(file, encoding).pipe(
          Effect.tap((content) =>
            Effect.sync(() => {
              readCache.set(key, content);
            }),
          ),
        );
      },
      stat: (file) => {
        const key = cacheKey(root, file);
        if (statCache.has(key)) return Effect.succeed(statCache.get(key));
        return files.stat(file).pipe(
          Effect.tap((kind) =>
            Effect.sync(() => {
              statCache.set(key, kind);
            }),
          ),
        );
      },
      exists: (file) => {
        const key = cacheKey(root, file);
        const hit = existsCache.get(key);
        if (hit !== undefined) return Effect.succeed(hit);
        return files.exists(file).pipe(
          Effect.tap((present) =>
            Effect.sync(() => {
              existsCache.set(key, present);
            }),
          ),
        );
      },
    };
    return yield* Effect.provideService(effect, AgentDocsFiles, cached);
  });
}

export function repositoryListings(repo: Repository): Listings {
  const listing: Listing = { root: repo.root, prune: AGENT_FIRST_PRUNE, inGit: repo.inGit };
  const allTracked = listFiles({
    ...listing,
    pathspecs: [
      `:(glob)**/${ROOT_AGENTS}`,
      ":(glob)**/SKILL.md",
      ":(glob)**/skills/**/references/*.md",
    ],
    excludeStandard: true,
  });
  let cachedInput: ReadonlyArray<string> | undefined;
  let cachedDocs: ReadonlyArray<string> | undefined;
  const docs: FileListing = Effect.gen(function* () {
    const tracked = yield* allTracked;
    if (cachedDocs !== undefined && cachedInput === tracked) return cachedDocs;
    const resolved = yield* agentsDocs(repo.root, Effect.succeed(tracked));
    cachedInput = tracked;
    cachedDocs = resolved;
    return resolved;
  });
  const nodes = nestedNodes(docs);
  return {
    durableDocs: Effect.map(allTracked, (files) =>
      files.filter((file) => !(inNodeModules(file) && isAgentsMd(file))),
    ),
    skillDocs: Effect.map(allTracked, (files) => files.filter(isSkillMd)),
    agentsDocs: docs,
    nodes,
    routingGaps: routingGaps(repo.root, nodes),
  };
}

const scannedContext = (repo: Repository) =>
  legacyContext(repo.root).pipe(Effect.catchTag("CheckError", () => Effect.succeed(null)));

const presence = (label: string, present: boolean): string =>
  `${label}: ${present ? "present" : "missing"}`;

const detectLines = (repo: Repository) =>
  withReadCache(
    repo.root,
    Effect.gen(function* () {
      const context = yield* scannedContext(repo);
      if (context === null) return [SCAN_FAILED];
      const { sources, links, personal } = context;
      const legacy = [
        ...sources.map((file) => `legacy: ${recordField(file)}`),
        ...links.map(
          (link) => `legacy link: ${recordField(link.path)} -> ${recordField(link.target)}`,
        ),
        ...personal.map((file) => `personal: ${recordField(file)}`),
      ];

      if (links.length > 0) return legacy;
      const list = repositoryListings(repo);
      const pr = yield* prTemplateLines(repo.inGit ? repo.root : null);
      return [
        presence("root AGENTS.md", yield* isFile(ROOT_AGENTS)),
        presence(".agents/skills", yield* isFolder(".agents/skills")),
        ...(yield* guarded("legacy entries:", legacyClaudeLines())),
        ...legacy,
        ...(yield* guarded(
          "node:",
          Effect.map(list.nodes, (nodes) => nodes.map((node) => `node: ${recordField(node)}`)),
        )),
        ...(yield* guarded(
          "not-a-symlink:",
          Effect.map(findEntries(CLAUDE_SKILLS), (entries) =>
            entries
              .filter((entry) => entry.kind !== "symlink")
              .map((entry) => `not-a-symlink: ${recordField(`${CLAUDE_SKILLS}/${entry.name}`)}`),
          ),
        )),
        ...(pr.ok ? pr.lines : [PR_ERROR_LINE]),
        ...(yield* verifySkillLines()).lines,
      ];
    }),
  );

const checkLines = (repo: Repository) =>
  withReadCache(
    repo.root,
    Effect.gen(function* () {
      const context = yield* scannedContext(repo);
      if (context === null) return [SCAN_FAILED];
      if (context.links.length > 0) return legacyLinkLines(context.links);
      const list = repositoryListings(repo);
      return yield* runAgentFirstChecks(repo, context, list);
    }),
  );

export const runAgentFirst = Effect.fn("agentFirst.run")(function* (args: ReadonlyArray<string>) {
  const [command, ...rest] = args;
  const [agentFile] = rest;
  if (command === "convert-agent" && rest.length === 1 && agentFile !== undefined)
    return yield* convertAgent(agentFile);
  if ((command !== "detect" && command !== "check") || rest.length > 0)
    return yield* new UsageError({ usage: USAGE });
  const files = yield* AgentDocsFiles;
  const originalFolder = yield* files.workingFolder;
  const gitRoot = yield* repositoryRoot();
  const repo: Repository = {
    root: gitRoot ?? originalFolder,
    inGit: gitRoot !== null,
  };

  yield* files.changeFolder(repo.root);
  return yield* Effect.gen(function* () {
    const lines =
      command === "detect"
        ? [recordField(repo.root), ...(yield* detectLines(repo))]
        : yield* checkLines(repo);
    yield* printLines(lines);
    return lines.some((line) => line.startsWith("ERROR")) ? 2 : 0;
  }).pipe(
    Effect.ensuring(
      files.changeFolder(originalFolder).pipe(Effect.catchTag("FileError", () => Effect.void)),
    ),
  );
});
