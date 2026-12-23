import path from "node:path";

import { Effect } from "effect";

import type { SpawnError } from "../plan/types";
import { durableDocScan, type RoutingGaps } from "./durableDocs";
import type { FileListing } from "./fileWalk";
import {
  CLAUDE_SKILLS,
  type ClaudeLink,
  isAgentsLink,
  legacyClaudeEntries,
  type LegacyContext,
} from "./legacyClaude";
import { prTemplateLines } from "./prTemplate";
import { AgentDocsFiles, type AgentDocsGit } from "./services";
import {
  asciiLower,
  byteOrder,
  CODE_SPAN,
  type CheckError,
  type DocsFiles,
  eachGuarded,
  guarded,
  isFile,
  proseLines,
  readFolder,
  readText,
  recordField,
  ROOT_AGENTS,
  SPACE,
  textLines,
} from "./shared";
import { verifySkillLines } from "./verifySkill";

const CLAUDE_FILE = "CLAUDE.md";
const CLAUDE_FOLDER_FILE = ".claude/CLAUDE.md";
const VERIFY_SKILL = ".agents/skills/verify/SKILL.md";
const PR_NONE_LINE = "pull-request template: none";
const PR_UNUSABLE_PREFIX = "pull-request template: unusable ";
const VERIFY_UNVERIFIED_PREFIX = "verify unverified: ";
const FRONTMATTER_FENCE = "---";
const NODE_LINE_LIMIT = 500;
const DESCRIPTION_BLOCK = /^description:[ \t]*[>|](?:[1-9][-+]?|[-+][1-9]?)?(?:[ \t]+#.*)?[ \t]*$/u;
const DESCRIPTION_VALUE = new RegExp(`^description:[${SPACE}]*["']?`, "u");
const INDENTED = /^[ \t]/u;
const AWK_FIELD = /[^ \t\n]/u;
const LEADING_SPACE = new RegExp(`^[${SPACE}]+`, "u");
const EAGER_IMPORT = new RegExp(
  `(^|[${SPACE}(\\[])@[A-Za-z0-9._~/-]*[A-Za-z0-9_-]\\.[A-Za-z0-9]+`,
  "u",
);
const LINKS_BLOCK =
  "ERROR the other checks did not run: each legacy link above blocks them until the user resolves it";
const REVIEW = "ask the user to review the migration proposal of agent-first-setup";

export interface Repository {
  readonly root: string;
  readonly inGit: boolean;
}

export interface Listings {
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

const anyLine = (text: string, pattern: RegExp): boolean =>
  textLines(text).some((line) => pattern.test(line));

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

const rootCommandLines = Effect.fn("agentFirst.rootCommandLines")(function* () {
  if (!(yield* isFile(ROOT_AGENTS))) return ["FAIL C1 root AGENTS.md missing"];
  const text = asciiLower((yield* readText(ROOT_AGENTS)) ?? "");
  const names = (kind: string): boolean =>
    anyLine(text, new RegExp(`(^|[^a-z0-9_])${kind}([^a-z0-9_]|$)`, "u"));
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

export function legacyLinkLines(links: ReadonlyArray<ClaudeLink>): Array<string> {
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
  const lines = textLines(text.replace(/\r\n/gu, "\n"));
  if (lines[0] !== FRONTMATTER_FENCE) return null;
  const close = lines.indexOf(FRONTMATTER_FENCE, 1);
  if (close === -1) return null;
  let inBlock = false;
  for (const line of lines.slice(1, close)) {
    if (DESCRIPTION_BLOCK.test(line)) inBlock = true;
    else if (inBlock) {
      if (!AWK_FIELD.test(line)) continue;
      return INDENTED.test(line) ? line.replace(LEADING_SPACE, "") : null;
    } else if (line.startsWith("description:")) return line.replace(DESCRIPTION_VALUE, "");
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
  if (importPath.startsWith("~/")) {
    const home = yield* files.home;
    if (home === undefined || home === "") return null;
    return `${home}/${importPath.slice(2)}`;
  }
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
  if (target === null) return `${at} (no file at ${recordField(importPath)})`;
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

export const runAgentFirstChecks = (repo: Repository, context: LegacyContext, list: Listings) =>
  Effect.gen(function* () {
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
  });
