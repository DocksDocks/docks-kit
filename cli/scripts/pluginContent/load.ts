import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { extractFrontmatter } from "../../src/skills/frontmatter.ts";
import { type MarkdownScan, markdownScans } from "./markdownScan.ts";
import { pluginDir, skillsDir } from "./pluginTree.ts";

const SKIPPED_NAMES: ReadonlyArray<string> = [
  ".git",
  "node_modules",
  "target",
  ".claude",
  ".codex",
];
const SKIPPED_PATHS: ReadonlyArray<string> = ["cli/dist", "cli/dist-test"];

interface ReferenceEntry {
  readonly name: string;
  readonly path: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
}

export interface PluginContent {
  readonly repoRoot: string;
  readonly pluginDir: string;
  readonly skillsDir: string;
  readonly markdownFiles: ReadonlyArray<string>;
  readonly markdownIndex: ReadonlyMap<string, number>;
  readonly skillFiles: ReadonlyArray<string>;
  readonly skillNames: ReadonlyArray<string>;
  readonly skillByName: ReadonlyMap<string, string>;
  readonly bytes: (file: string) => Buffer;
  readonly text: (file: string) => string;
  readonly body: (file: string) => string;
  readonly rawScans: () => ReadonlyArray<MarkdownScan>;
  readonly bodyScans: () => ReadonlyArray<MarkdownScan>;
  readonly referencesEntries: (skillDir: string) => ReadonlyArray<ReferenceEntry>;
  readonly hasNestedReferences: (skillDir: string) => boolean;
}

const shown = (root: string, file: string): string =>
  relative(root, file).split(sep).join("/") || file;

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function loadPluginContent(repoRoot: string): PluginContent {
  const plugin = pluginDir(repoRoot);
  const skills = skillsDir(repoRoot);
  const markdownFiles: Array<string> = [];
  const skillFiles: Array<string> = [];
  const referencesBySkillDir = new Map<string, Array<ReferenceEntry>>();

  const walk = (dir: string, inMarkdown: boolean, inSkills: boolean): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (inSkills && entry.name === "SKILL.md") skillFiles.push(full);
        continue;
      }
      if (entry.isDirectory()) {
        const nextMarkdown =
          inMarkdown &&
          !SKIPPED_NAMES.includes(entry.name) &&
          !SKIPPED_PATHS.includes(shown(plugin, full));
        const nextSkills =
          (inSkills && entry.name !== "node_modules") || (!inSkills && full === skills);
        if (inSkills && entry.name === "references") {
          const entries: Array<ReferenceEntry> = [];
          for (const child of readdirSync(full, { withFileTypes: true })) {
            const childPath = join(full, child.name);
            entries.push({
              name: child.name,
              path: childPath,
              isFile: child.isFile() || (child.isSymbolicLink() && isRegularFile(childPath)),
              isDirectory: child.isDirectory(),
            });
          }
          referencesBySkillDir.set(dir, entries);
        }
        if (nextMarkdown || nextSkills) walk(full, nextMarkdown, nextSkills);
      } else {
        if (inMarkdown && entry.name.endsWith(".md")) markdownFiles.push(full);
        if (inSkills && entry.name === "SKILL.md") skillFiles.push(full);
      }
    }
  };

  if (existsSync(plugin)) walk(plugin, true, false);
  markdownFiles.sort();
  skillFiles.sort();

  const markdownIndex = new Map<string, number>(markdownFiles.map((file, index) => [file, index]));
  const skillNames = skillFiles.map((file) => basename(dirname(file)));
  const skillByName = new Map<string, string>();
  for (const file of skillFiles) {
    const name = basename(dirname(file));
    if (!skillByName.has(name)) skillByName.set(name, file);
  }

  const bytesCache = new Map<string, Buffer>();
  const textCache = new Map<string, string>();
  const bodyCache = new Map<string, string>();
  let rawScansCache: ReadonlyArray<MarkdownScan> | undefined;
  let bodyScansCache: ReadonlyArray<MarkdownScan> | undefined;

  const bytes = (file: string): Buffer => {
    let cached = bytesCache.get(file);
    if (cached === undefined) {
      cached = readFileSync(file);
      bytesCache.set(file, cached);
    }
    return cached;
  };

  const text = (file: string): string => {
    let cached = textCache.get(file);
    if (cached === undefined) {
      cached = bytes(file).toString("utf8");
      textCache.set(file, cached);
    }
    return cached;
  };

  const body = (file: string): string => {
    let cached = bodyCache.get(file);
    if (cached === undefined) {
      const source = text(file);
      const extracted = extractFrontmatter(source);
      cached = extracted.ok ? extracted.body : source;
      bodyCache.set(file, cached);
    }
    return cached;
  };

  const rawScans = (): ReadonlyArray<MarkdownScan> => {
    rawScansCache ??= markdownScans(markdownFiles.map(text));
    return rawScansCache;
  };

  const bodyScans = (): ReadonlyArray<MarkdownScan> => {
    bodyScansCache ??= markdownScans(markdownFiles.map(body));
    return bodyScansCache;
  };

  const referencesEntries = (skillDir: string): ReadonlyArray<ReferenceEntry> =>
    referencesBySkillDir.get(skillDir) ?? [];

  const hasNestedReferences = (skillDir: string): boolean =>
    referencesEntries(skillDir).some((entry) => entry.isDirectory);

  return {
    repoRoot,
    pluginDir: plugin,
    skillsDir: skills,
    markdownFiles,
    markdownIndex,
    skillFiles,
    skillNames,
    skillByName,
    bytes,
    text,
    body,
    rawScans,
    bodyScans,
    referencesEntries,
    hasNestedReferences,
  };
}
