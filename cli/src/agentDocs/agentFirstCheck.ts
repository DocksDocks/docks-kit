import path from "node:path";

import { type Context, Effect, Schema } from "effect";

import type { SpawnError } from "../plan/types";
import { prTemplateLines } from "./prTemplate";
import {
  AgentDocsFiles,
  type AgentDocsGit,
  errorDetail,
  printLines,
  type StatKind,
  writeStderr,
  writeStdout,
} from "./services";
import {
  AGENT_FIRST_PRUNE,
  agentsDocs,
  asciiLower,
  byteOrder,
  CODE_SPAN,
  type CheckError,
  type ClaudeLink,
  durableDocScan,
  eachGuarded,
  type FileListing,
  findEntries,
  fromRoot,
  guarded,
  inNodeModules,
  isAgentsLink,
  isAgentsMd,
  isFile,
  isFolder,
  legacyClaudeEntries,
  legacyClaudeLines,
  type LegacyContext,
  legacyContext,
  type Listing,
  listFiles,
  nestedNodes,
  proseLines,
  readFolder,
  readText,
  recordField,
  repositoryRoot,
  type RoutingGaps,
  routingGaps,
  SPACE,
  textLines,
  UsageError,
} from "./shared";
import { verifySkillLines } from "./verifySkill";

const USAGE = "usage: docks-kit agent-docs agent-first detect | check | convert-agent <path>";
const ROOT_AGENTS = "AGENTS.md";

const CLAUDE_FILE = "CLAUDE.md";
const CLAUDE_FOLDER_FILE = ".claude/CLAUDE.md";
const CLAUDE_SKILLS = ".claude/skills";
const VERIFY_SKILL = ".agents/skills/verify/SKILL.md";
const PR_NONE_LINE = "pull-request template: none";
const PR_UNUSABLE_PREFIX = "pull-request template: unusable ";
const PR_ERROR_LINE = "ERROR pull-request template check failed (see the message above)";
const VERIFY_UNVERIFIED_PREFIX = "verify unverified: ";
const NODE_LINE_LIMIT = 500;
const DESCRIPTION_BLOCK = new RegExp(`^description:[${SPACE}]*[>|][-+]?[${SPACE}]*$`, "u");
const DESCRIPTION_VALUE = new RegExp(`^description:[${SPACE}]*["']?`, "u");

const AWK_FIELD = /[^ \t\n]/u;
const LEADING_SPACE = new RegExp(`^[${SPACE}]+`, "u");
const EAGER_IMPORT = new RegExp(
  `(^|[${SPACE}(\\[])@[A-Za-z0-9._~/-]*[A-Za-z0-9_-]\\.[A-Za-z0-9]+`,
  "u",
);

const ASCII_ESCAPE = /[\\`<]/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FILE_EXTENSION = /\.(md|txt|json|ya?ml|tsx?|jsx?)$/u;
const COMMAND_START = /^[a-z0-9_.]/u;
const GATE_COMMAND = /[^`\s][ \t]+(check|verify)([ \t]|$)/u;

const anyLine = (text: string, pattern: RegExp): boolean =>
  textLines(text).some((line) => pattern.test(line));

function isClosingFence(line: string, fenceChar: string, minLength: number): boolean {
  let index = 0;
  while (index < 3 && line[index] === " ") index += 1;
  let count = 0;
  while (line[index + count] === fenceChar) count += 1;
  if (count < minLength) return false;
  for (let rest = index + count; rest < line.length; rest += 1) {
    if (line[rest] !== " " && line[rest] !== "\t") return false;
  }
  return true;
}

interface MarkdownScan {
  readonly visible: string;
  readonly codeSpans: ReadonlyArray<string>;
}

function scanMarkdown(text: string): MarkdownScan {
  const normalized = text.replace(/\r\n?/gu, "\n");
  const codeSpans: Array<string> = [];
  const visibleParts: Array<string> = [];
  let chunkStart = 0;
  let i = 0;

  while (i < normalized.length) {
    if (i === 0 || normalized[i - 1] === "\n") {
      const lineEnd = normalized.indexOf("\n", i);
      const end = lineEnd === -1 ? normalized.length : lineEnd;
      const fence = FENCE_OPEN.exec(normalized.slice(i, end));
      const marker = fence?.[1];
      const info = fence?.[2] ?? "";
      const fenceChar = marker?.[0];
      if (
        marker !== undefined &&
        fenceChar !== undefined &&
        (fenceChar === "~" || !info.includes("`"))
      ) {
        let cursor = lineEnd === -1 ? normalized.length : lineEnd + 1;
        while (cursor < normalized.length) {
          const nextEnd = normalized.indexOf("\n", cursor);
          const nextLineEnd = nextEnd === -1 ? normalized.length : nextEnd;
          const nextLine = normalized.slice(cursor, nextLineEnd);
          cursor = nextEnd === -1 ? normalized.length : nextEnd + 1;
          if (isClosingFence(nextLine, fenceChar, marker.length)) break;
        }
        i = cursor;
        continue;
      }
    }

    const ch = normalized[i];
    if (ch === "\\" && i + 1 < normalized.length && ASCII_ESCAPE.test(normalized[i + 1] ?? "")) {
      i += 2;
      continue;
    }

    if (ch === "`") {
      let runEnd = i;
      while (runEnd < normalized.length && normalized[runEnd] === "`") runEnd += 1;
      const runLen = runEnd - i;
      let close = -1;
      let j = runEnd;
      while (j < normalized.length) {
        if (normalized[j] === "`") {
          let k = j;
          while (k < normalized.length && normalized[k] === "`") k += 1;
          if (k - j === runLen) {
            close = j;
            break;
          }
          j = k;
          continue;
        }
        if (normalized[j] === "\n") {
          let k = j + 1;
          while (k < normalized.length && (normalized[k] === " " || normalized[k] === "\t")) k += 1;
          if (k < normalized.length && normalized[k] === "\n") break;
        }
        j += 1;
      }
      if (close !== -1) {
        codeSpans.push(normalized.slice(runEnd, close));
        i = close + runLen;
      } else {
        i = runEnd;
      }
      continue;
    }

    if (ch === "<" && normalized.startsWith("<!--", i)) {
      visibleParts.push(normalized.slice(chunkStart, i));
      const end = normalized.indexOf("-->", i + 2);
      if (end === -1) {
        chunkStart = normalized.length;
        break;
      }
      i = end + 3;
      chunkStart = i;
      continue;
    }

    i += 1;
  }

  const visible =
    visibleParts.length === 0
      ? normalized
      : `${visibleParts.join("")}${normalized.slice(chunkStart)}`;
  return { visible, codeSpans };
}

function isGateCommand(rawSpan: string): boolean {
  const span = rawSpan.replace(/\n/gu, " ").trim();
  if (span === "" || FILE_EXTENSION.test(span)) return false;
  const space = span.search(/[ \t]/u);
  if (space === -1) return false;
  const first = span.slice(0, space);
  if (!COMMAND_START.test(first)) return false;
  if (first.includes("/") && !first.startsWith("./") && !first.startsWith("../")) return false;
  return GATE_COMMAND.test(span);
}

type DocsFiles = Context.Service.Shape<typeof AgentDocsFiles>;

function countNewlines(text: string): number {
  let count = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return count;
}

const lineCount = Effect.fnUntraced(function* (file: string) {
  const text = yield* readText(file, "latin1");
  return text === null ? null : countNewlines(text);
});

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

interface Repository {
  readonly root: string;
  readonly inGit: boolean;
}

interface Listings {
  readonly durableDocs: FileListing;
  readonly skillDocs: FileListing;
  readonly agentsDocs: FileListing;
  readonly nodes: FileListing;
  readonly routingGaps: Effect.Effect<
    RoutingGaps,
    CheckError | SpawnError,
    AgentDocsFiles | AgentDocsGit
  >;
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
  const docs = agentsDocs(repo.root, allTracked);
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

const SCAN_FAILED =
  "ERROR legacy scan: file listing failed (see the message above); no other check ran";
const LINKS_BLOCK =
  "ERROR the other checks did not run: each legacy link above blocks them until the user resolves it";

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

const rootCommandLines = Effect.fnUntraced(function* () {
  if (!(yield* isFile(ROOT_AGENTS))) return ["FAIL C1 root AGENTS.md missing"];
  const { visible, codeSpans } = scanMarkdown(asciiLower((yield* readText(ROOT_AGENTS)) ?? ""));
  if (codeSpans.some(isGateCommand)) return [];
  const names = (kind: string): boolean =>
    anyLine(visible, new RegExp(`(^|[^a-z0-9_])${kind}([^a-z0-9_]|$)`, "u"));
  return ["build", "test", "lint"]
    .filter((kind) => !names(kind))
    .map(
      (kind) =>
        `FINDING C1 root AGENTS.md names no ${kind} command (add it, or accept: the repo has none or one gate covers it)`,
    );
});

const routingLines = Effect.fn("agentFirst.routingLines")(function* (list: Listings) {
  const { unroutedNodes, deadRoutes } = yield* list.routingGaps;
  return [
    ...unroutedNodes.map((node) => `FAIL C2 node not routed from root: ${recordField(node)}`),
    ...deadRoutes.map((route) => `FAIL C2 dead route in root table: ${recordField(route)}`),
  ];
});

const REVIEW = "ask the user to review the migration proposal of agent-first-setup";

const loadedText = Effect.fn("agentFirst.loadedText")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  return yield* files
    .readFile(file, "latin1")
    .pipe(Effect.catchTag("FileError", () => Effect.succeed(null)));
});

const claudeFileLine = Effect.fn("agentFirst.claudeFileLine")(function* (file: string) {
  const folder = path.posix.dirname(file);
  const shown = recordField(file);
  if (asciiLower(path.posix.basename(file)) === "claude.local.md") {
    return `FINDING C3 CLAUDE.local.md that omp does not load (personal file; the user decides: list it in contextFiles.extra, move it to ~/.omp/agent/AGENTS.md, or keep it): ${shown}`;
  }
  if (yield* isAgentsLink(file)) {
    return `FAIL C3 CLAUDE.md link to AGENTS.md (it holds no text of its own; ${REVIEW}): ${shown}`;
  }
  const inClaudeFolder = asciiLower(path.posix.basename(folder)) === ".claude";
  const name = inClaudeFolder ? CLAUDE_FOLDER_FILE : CLAUDE_FILE;
  const exact = path.posix.join(inClaudeFolder ? path.posix.dirname(folder) : folder, name);
  const files = yield* AgentDocsFiles;

  if (file !== exact && !(yield* files.sameEntry(exact, file))) {
    return `FINDING C3 ${name} in another letter case (omp opens only the exact name ${name}, so it does not load this file; ${REVIEW}): ${shown}`;
  }
  if (!(yield* isFile(exact))) {
    return `FINDING C3 ${name} that omp's exact lookup cannot open as a file (a dangling link, a link loop, a folder, or an entry in a folder that cannot be searched; omp does not load it; ${REVIEW}): ${shown}`;
  }
  const agents = folder === "." ? ROOT_AGENTS : `${folder}/${ROOT_AGENTS}`;
  if (!inClaudeFolder && !(yield* isFile(agents))) {
    return `FINDING C3 CLAUDE.md without an AGENTS.md next to it (use AGENTS.md; ${REVIEW}): ${shown}`;
  }
  if ((yield* loadedText(exact)) === null) {
    return `FAIL C3 ${name} that omp cannot read (omp skips a file that it cannot read; ${REVIEW}): ${shown}`;
  }
  if (inClaudeFolder) {
    return `FAIL C3 .claude/CLAUDE.md (can replace AGENTS.md when a session starts in that folder; ${REVIEW}): ${shown}`;
  }
  const agentsText = yield* loadedText(agents);
  if (agentsText === null || agentsText === "") {
    return `FAIL C3 CLAUDE.md next to an AGENTS.md that omp cannot load (the AGENTS.md cannot be read or is empty; ${REVIEW}): ${shown}`;
  }
  return `FAIL C3 CLAUDE.md next to an AGENTS.md (AGENTS.md takes precedence; ${REVIEW}): ${shown}`;
});

const claudeFileLines = ({ sources, personal }: LegacyContext) =>
  eachGuarded("C3", [...sources, ...personal].sort(byteOrder), (file) =>
    Effect.map(claudeFileLine(file), (line) => [line]),
  );

function legacyLinkLines(links: ReadonlyArray<ClaudeLink>): Array<string> {
  const isClaudeFolder = (link: ClaudeLink): boolean =>
    asciiLower(path.posix.basename(link.path)) === ".claude";
  return [
    ...links
      .filter(isClaudeFolder)
      .map(
        (link) =>
          `FINDING C3 legacy .claude link (target ${recordField(link.target)}; never followed, so a .claude/CLAUDE.md through it is unverified; ${REVIEW}): ${recordField(link.path)}`,
      ),
    ...links
      .filter((link) => !isClaudeFolder(link))
      .map(
        (link) =>
          `FINDING C4 legacy .claude link (target ${recordField(link.target)}; never follow, move, or remove it; the user decides): ${recordField(link.path)}`,
      ),
    LINKS_BLOCK,
  ];
}

const skillGlobNames = Effect.fn("agentFirst.skillGlobNames")(function* () {
  return (yield* readFolder(CLAUDE_SKILLS))
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith("."))
    .sort(byteOrder);
});

const legacyEntryLines = Effect.fn("agentFirst.legacyEntryLines")(function* () {
  const { skills, agents, settings, others } = yield* legacyClaudeEntries();
  const skillEntries =
    skills === null ? [] : (yield* skillGlobNames()).map((name) => `${CLAUDE_SKILLS}/${name}`);
  return [
    ...[...skillEntries, ...agents, ...settings].map(
      (entry) =>
        `FINDING C4 legacy .claude entry (agent-first-setup proposes its cleanup; only the user applies it): ${recordField(entry)}`,
    ),
    ...others.map(
      (entry) =>
        `FINDING C4 legacy .claude entry (report only; the user decides): ${recordField(entry)}`,
    ),
  ];
});

const durableDocLines = Effect.fnUntraced(function* (list: Listings) {
  const docs = yield* list.durableDocs;
  return yield* durableDocScan(docs, { findingLabel: "FINDING C5", errorLabel: "C5" });
});

function descriptionStart(text: string): string | null {
  let inBlock = false;
  for (const line of textLines(text)) {
    if (DESCRIPTION_BLOCK.test(line)) inBlock = true;
    else if (inBlock && AWK_FIELD.test(line)) return line.replace(LEADING_SPACE, "");
    else if (line.startsWith("description:")) return line.replace(DESCRIPTION_VALUE, "");
  }
  return null;
}

const descriptionLines = Effect.fnUntraced(function* (list: Listings) {
  return yield* eachGuarded("C6", yield* list.skillDocs, (skill) =>
    Effect.map(readText(skill), (text) =>
      text === null || descriptionStart(text)?.startsWith("Use when")
        ? []
        : [`FAIL C6 description does not start with 'Use when': ${recordField(skill)}`],
    ),
  );
});

function eagerImports(line: string): Array<string> {
  if (!line.includes("@")) return [];
  const imports: Array<string> = [];
  let rest = line.replace(CODE_SPAN, "");
  for (let match = EAGER_IMPORT.exec(rest); match !== null; match = EAGER_IMPORT.exec(rest)) {
    imports.push(match[0].replace(/^[^@]*@/u, ""));
    rest = rest.slice(match.index + match[0].length);
  }
  return imports;
}

const importTarget = Effect.fnUntraced(function* (
  files: DocsFiles,
  importPath: string,
  folder: string,
) {
  if (importPath.startsWith("/")) return importPath;
  if (importPath.startsWith("~/")) return `${(yield* files.home) ?? ""}/${importPath.slice(2)}`;
  return `${folder}/${importPath}`;
});

const eagerImportLine = Effect.fnUntraced(function* (
  files: DocsFiles,
  shownFile: string,
  folder: string,
  number: number,
  importPath: string,
) {
  const target = yield* importTarget(files, importPath, folder);
  const at = `FINDING C7 eager import ${shownFile}:${number}: @${importPath}`;
  if ((yield* files.stat(target)) !== "file") return `${at} (no file at ${recordField(target)})`;
  return `${at} (${recordField(target)}, ${(yield* lineCount(target)) ?? ""} lines, omp expands it when this file loads)`;
});

const eagerImportLines = Effect.fnUntraced(function* (list: Listings) {
  const files = yield* AgentDocsFiles;
  return yield* eachGuarded("C7", yield* list.agentsDocs, (file) =>
    Effect.gen(function* () {
      const text = yield* readText(file);
      if (text === null) return [];
      const shownFile = recordField(file);
      const folder = path.posix.dirname(file);
      const lines: Array<string> = [];
      for (const [number, line] of proseLines(text)) {
        const imports = eagerImports(line);
        if (imports.length === 0) continue;
        for (const importPath of imports) {
          lines.push(
            ...(yield* guarded(
              "C7",
              Effect.map(eagerImportLine(files, shownFile, folder, number, importPath), (found) => [
                found,
              ]),
            )),
          );
        }
      }
      return lines;
    }),
  );
});

const nodeSizeLines = Effect.fnUntraced(function* (list: Listings) {
  return yield* eachGuarded("C8", yield* list.agentsDocs, (file) =>
    Effect.map(lineCount(file), (lines) =>
      lines === null || lines <= NODE_LINE_LIMIT
        ? []
        : [
            `FINDING C8 over the ${NODE_LINE_LIMIT}-line kit policy: ${recordField(file)} (${lines} lines)`,
          ],
    ),
  );
});

const verifySkillCheckLines = Effect.fn("agentFirst.verifySkillCheckLines")(function* () {
  const detect = yield* verifySkillLines();
  if (detect.lines.includes("verify skill: missing")) {
    return [
      "FINDING C9 no .agents/skills/verify/SKILL.md (add it in Step 2b, or accept: the repo has no runnable surface)",
    ];
  }
  const lines: Array<string> = [];
  for (const line of detect.lines.filter((l) => l.startsWith(VERIFY_UNVERIFIED_PREFIX))) {
    const mark = line.slice(VERIFY_UNVERIFIED_PREFIX.length);
    lines.push(
      `FAIL C9 unverified command (rerun every command in Step 2b): ${VERIFY_SKILL}:${mark}`,
    );
  }
  if (!detect.ok) lines.push(`ERROR C9 cannot read ${VERIFY_SKILL}`);
  return lines;
});

const prTemplateCheckLines = Effect.fn("agentFirst.prTemplateCheckLines")(function* (
  repo: Repository,
) {
  const pr = yield* prTemplateLines(repo.inGit ? repo.root : null);
  if (!pr.ok) return ["ERROR C10 pull-request template check failed (see the message above)"];
  const lines = pr.lines
    .filter((line) => line.startsWith(PR_UNUSABLE_PREFIX))
    .map(
      (line) =>
        `FINDING C10 unusable pull-request template: ${line.slice(PR_UNUSABLE_PREFIX.length)}`,
    );
  if (pr.lines.some((line) => line.includes(PR_NONE_LINE))) {
    lines.push(
      "FINDING C10 no usable pull-request template (add it in Step 2c, or accept: the repository wants none)",
    );
  }
  return lines;
});

const checkLines = (repo: Repository) =>
  withReadCache(
    repo.root,
    Effect.gen(function* () {
      const context = yield* scannedContext(repo);
      if (context === null) return [SCAN_FAILED];
      if (context.links.length > 0) return legacyLinkLines(context.links);
      const list = repositoryListings(repo);
      return [
        ...(yield* guarded("C1", rootCommandLines())),
        ...(yield* guarded("C2", routingLines(list))),
        ...(yield* claudeFileLines(context)),
        ...(yield* guarded("C4", legacyEntryLines())),
        ...(yield* guarded("C5", durableDocLines(list))),
        ...(yield* guarded("C6", descriptionLines(list))),
        ...(yield* guarded("C7", eagerImportLines(list))),
        ...(yield* guarded("C8", nodeSizeLines(list))),
        ...(yield* verifySkillCheckLines()),
        ...(yield* prTemplateCheckLines(repo)),
      ];
    }),
  );

const FRONTMATTER_FENCE = "---";
const AGENT_FIELD = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/u;
const CONTINUATION = /^([ \t]|-[ \t]|$)/u;

const EMPTY_VALUES: ReadonlySet<string> = new Set(["", "~", "null", "Null", "NULL"]);

const NON_STRING_PLAIN =
  /^(true|True|TRUE|false|False|FALSE|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?|[-+]?\.(inf|Inf|INF)|\.(nan|NaN|NAN))$/u;

const NON_STRING_START = /^([[\]{},*%@`]|[-?]([ \t]|$))/u;

const ANCHOR_OR_TAG_START = /^[&!]/u;

const QUOTED_START = /^["']/u;

const BLOCK_SCALAR_START = /^[|>]/u;
const BLOCK_SCALAR_HEADER = /^[|>]([1-9][-+]?|[-+][1-9]?)?$/u;

const RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set(["main", "sub"]);

const SAFE_AGENT_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/u;

const KEPT_AGENT_FIELDS: ReadonlyArray<string> = ["name", "description", "tools"];
const DROPPED_AGENT_FIELDS: ReadonlyArray<string> = ["model", "color", "effort"];

const OMP_TOOL_NAMES: ReadonlyMap<string, string> = new Map([
  ["Read", "read"],
  ["Grep", "grep"],
  ["Glob", "glob"],
  ["Bash", "bash"],
  ["Edit", "edit"],
  ["Write", "write"],
  ["WebSearch", "web_search"],
]);

class Refusal extends Error {}

export class AgentRefusal extends Schema.TaggedError<
  AgentRefusal,
  { readonly brand: unique symbol }
>()("AgentRefusal", {
  file: Schema.String,
  reason: Schema.String,
}) {}

export class AgentUnreadable extends Schema.TaggedError<
  AgentUnreadable,
  { readonly brand: unique symbol }
>()("AgentUnreadable", {
  file: Schema.String,
  detail: Schema.String,
}) {}

interface AgentParts {
  readonly fields: Map<string, Array<string>>;
  readonly body: string;
}

function agentParts(text: string): AgentParts {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const close = lines.indexOf(FRONTMATTER_FENCE, 1);
  if (lines[0] !== FRONTMATTER_FENCE || close === -1) throw new Refusal("no frontmatter");
  const fields = new Map<string, Array<string>>();
  let current: Array<string> | null = null;
  for (const line of lines.slice(1, close)) {
    const field = AGENT_FIELD.exec(line);
    if (field !== null) {
      const name = field[1] ?? "";
      if (fields.has(name)) throw new Refusal(`field ${name} appears twice`);
      current = [line];
      fields.set(name, current);
    } else if (current !== null && CONTINUATION.test(line)) current.push(line);
    else if (!line.startsWith("#")) throw new Refusal(`frontmatter line "${line}" is no field`);
  }

  for (const fieldLines of fields.values())
    while (fieldLines.at(-1)?.trim() === "") fieldLines.pop();
  return { fields, body: lines.slice(close + 1).join("\n") };
}

function splitTools(text: string): Array<string> {
  const tools = [""];
  let depth = 0;
  for (const char of text) {
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    if (char === "," && depth === 0) tools.push("");
    else tools[tools.length - 1] += char;
  }
  return tools;
}

function closingQuote(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    if (quote === '"' && text[i] === "\\") i += 1;
    else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") i += 1;
      else return i;
    }
  }
  return -1;
}

const isValueStart = (line: string, i: number): boolean =>
  i === 0 || /[ \t[,]/u.test(line[i - 1] ?? "");

function withoutComment(line: string): string {
  for (let i = 0; i < line.length; i += 1) {
    if (isValueStart(line, i) && (line[i] === '"' || line[i] === "'")) {
      const end = closingQuote(line, i);
      if (end === -1) break;
      i = end;
    } else if (line[i] === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function unquoted(text: string): string {
  const trimmed = text.trim();
  const opensQuote = trimmed.startsWith('"') || trimmed.startsWith("'");
  return opensQuote && closingQuote(trimmed, 0) === trimmed.length - 1
    ? trimmed.slice(1, -1)
    : trimmed;
}

function lineParts(fieldLines: ReadonlyArray<string>): Array<string> {
  return [(fieldLines[0] ?? "").replace(AGENT_FIELD, "$2"), ...fieldLines.slice(1)].map((line) =>
    withoutComment(line).trim(),
  );
}

function fieldValue(fieldLines: ReadonlyArray<string>): string {
  return unquoted(
    lineParts(fieldLines)
      .filter((part) => part !== "")
      .join(" "),
  );
}

function isPlainString(text: string): boolean {
  return !NON_STRING_PLAIN.test(text) && !NON_STRING_START.test(text);
}

function hasMappingKey(part: string): boolean {
  for (let i = 0; i < part.length; i += 1) {
    if (isValueStart(part, i) && (part[i] === '"' || part[i] === "'")) {
      const end = closingQuote(part, i);
      if (end === -1) return false;
      i = end;
    } else if (
      part[i] === ":" &&
      (i === part.length - 1 || part[i + 1] === " " || part[i + 1] === "\t")
    ) {
      return true;
    }
  }
  return false;
}

function checkStringField(field: string, fieldLines: ReadonlyArray<string>): void {
  const parts = lineParts(fieldLines);
  const start = parts.findIndex((part) => part !== "");
  const first = parts[start] ?? "";
  if (BLOCK_SCALAR_START.test(first)) {
    if (!BLOCK_SCALAR_HEADER.test(first)) throw new Refusal(`${field} is no YAML string`);
    if (fieldLines.slice(start + 1).every((line) => line.trim() === ""))
      throw new Refusal(`no ${field} field`);
    return;
  }
  const value = parts.filter((part) => part !== "").join(" ");
  if (EMPTY_VALUES.has(unquoted(value))) throw new Refusal(`no ${field} field`);
  if (ANCHOR_OR_TAG_START.test(value)) throw new Refusal(`${field} uses a YAML anchor or tag`);
  if (QUOTED_START.test(value) && closingQuote(value, 0) === value.length - 1) return;
  if (parts.slice(1).some(hasMappingKey)) throw new Refusal(`${field} is no YAML string`);
  if (!QUOTED_START.test(value) && !isPlainString(value))
    throw new Refusal(`${field} is no YAML string`);
}

function toolNames(fieldLines: ReadonlyArray<string>): Array<string> {
  const value = withoutComment((fieldLines[0] ?? "").replace(AGENT_FIELD, "$2")).trim();
  const rest = fieldLines
    .slice(1)
    .map((line) => withoutComment(line).trim())
    .filter((line) => line !== "");
  let tools: Array<string>;
  if (value === "") tools = rest.map((line) => line.replace(/^-[ \t]*/u, ""));
  else {
    const list = unquoted([value, ...rest].join(" "));
    tools = splitTools(list.startsWith("[") && list.endsWith("]") ? list.slice(1, -1) : list);
  }
  return tools.map(unquoted).filter((tool) => tool !== "");
}

function ompToolName(tool: string): string {
  if (tool.includes("(")) throw new Refusal(`tool ${tool} has a pattern`);
  const name = OMP_TOOL_NAMES.get(tool);
  if (name === undefined) throw new Refusal(`tool ${tool} has no omp name`);
  return name;
}

interface OmpAgent {
  readonly agent: string;
  readonly dropped: ReadonlyArray<string>;
}

function ompAgent(text: string): OmpAgent {
  const { fields, body } = agentParts(text);
  if (fields.has("disallowedTools")) throw new Refusal("disallowedTools has no omp form");
  for (const name of fields.keys()) {
    if (!KEPT_AGENT_FIELDS.includes(name) && !DROPPED_AGENT_FIELDS.includes(name)) {
      throw new Refusal(`field ${name} has no omp form`);
    }
  }
  for (const field of ["name", "description"]) {
    const fieldLines = fields.get(field);
    if (fieldLines === undefined) throw new Refusal(`no ${field} field`);
    checkStringField(field, fieldLines);
  }
  const name = fieldValue(fields.get("name") ?? []);
  if (RESERVED_AGENT_NAMES.has(asciiLower(name)))
    throw new Refusal(`name ${name} is reserved in omp`);
  if (!SAFE_AGENT_NAME.test(name)) throw new Refusal(`name ${name} is not a safe file name`);
  const toolLines = fields.get("tools");
  const tools = toolLines === undefined ? [] : toolNames(toolLines);
  if (tools.length === 0) throw new Refusal("no tools list");
  const header = [
    FRONTMATTER_FENCE,

    `name: ${isPlainString(name) ? name : JSON.stringify(name)}`,
    ...(fields.get("description") ?? []),
    `tools: ${tools.map(ompToolName).join(", ")}`,
    FRONTMATTER_FENCE,
  ];
  return {
    agent: `${header.join("\n")}\n${body}`,
    dropped: DROPPED_AGENT_FIELDS.filter((field) => fields.has(field)),
  };
}

const convertAgent = Effect.fn("agentFirst.convertAgent")(function* (file: string) {
  const files = yield* AgentDocsFiles;
  const text = yield* files
    .readFile(file, "utf8")
    .pipe(
      Effect.catchTag("FileError", (error) =>
        Effect.fail(new AgentUnreadable({ file, detail: errorDetail(error) })),
      ),
    );
  const result = yield* Effect.try({
    try: () => ompAgent(text),
    catch: (error) =>
      new AgentRefusal({ file, reason: error instanceof Error ? error.message : String(error) }),
  });
  if (result.dropped.length > 0) {
    yield* writeStderr(
      `convert-agent: dropped ${result.dropped.join(", ")} of ${file}; omp does not read these Claude values (a Claude model alias fails in omp)\n`,
    );
  }
  yield* writeStdout(result.agent);
  return 0;
});

export const runAgentFirst = Effect.fn("agentFirst.run")(function* (args: ReadonlyArray<string>) {
  const [command, ...rest] = args;
  const [agentFile] = rest;
  if (command === "convert-agent" && rest.length === 1 && agentFile !== undefined)
    return yield* convertAgent(agentFile);
  if ((command !== "detect" && command !== "check") || rest.length > 0)
    return yield* new UsageError({ usage: USAGE });
  const files = yield* AgentDocsFiles;
  const gitRoot = yield* repositoryRoot();
  const repo: Repository = {
    root: gitRoot ?? (yield* files.workingFolder),
    inGit: gitRoot !== null,
  };

  yield* files.changeFolder(repo.root);
  const lines =
    command === "detect"
      ? [recordField(repo.root), ...(yield* detectLines(repo))]
      : yield* checkLines(repo);
  yield* printLines(lines);
  return lines.some((line) => line.startsWith("ERROR")) ? 2 : 0;
});
