import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findSkillFiles, pluginDir, skillsDir } from "../../src/skills/frontmatter.ts";

/**
 * The reference checks of the DocksDocks/docks gate, ported to the kit plugin:
 * `scripts/skills/refs-guard.mjs` (broken local links, orphan references, and
 * a contents section in a long reference) and `scripts/skills/durable-anchors.mjs`
 * (no live `path:line` anchor in shipped text).
 */

const TOC_LINE_THRESHOLD = 100;
const TOC_HEADING_MIN = 3;

const shown = (repoRoot: string, file: string): string =>
  relative(repoRoot, file).split(sep).join("/") || file;

interface ReferenceShape {
  readonly lineCount: number;
  readonly headings: number;
  readonly hasToc: boolean;
}

/**
 * Count the `##` and `###` headings outside code fences, and find a contents
 * heading in the first 30 lines. A fence closes only on a marker at least as
 * long as its opener. The line count is the `wc -l` count.
 */
function analyzeReference(content: string): ReferenceShape {
  const lines = content.split(/\r?\n/);
  let fenceLength = 0;
  let headings = 0;
  let hasToc = false;
  for (const [index, line] of lines.entries()) {
    const fence = /^(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      const length = fence[1]!.length;
      if (fenceLength === 0) fenceLength = length;
      else if (length >= fenceLength) fenceLength = 0;
      continue;
    }
    if (fenceLength > 0) continue;
    if (index < 30 && /^##\s+(Contents|Table of contents)\b/i.test(line)) hasToc = true;
    if (/^#{2,3}\s+\S/.test(line)) headings += 1;
  }
  const lineCount = content.endsWith("\n") ? lines.length - 1 : lines.length;
  return { lineCount, headings, hasToc };
}

/** The `references/` and `assets/` link targets of a markdown text, relative to its skill. */
function localLinkTargets(content: string): Set<string> {
  const pattern = /\]\(\s*(?:\.\/)?((?:references|assets)\/[^)\s#]+)(?:#[^)]*)?\s*\)/g;
  return new Set([...content.matchAll(pattern)].map((match) => match[1]!));
}

/**
 * For each skill: each local link resolves, each reference file is named in
 * SKILL.md, and each reference over 100 lines with 3 or more headings has a
 * `## Contents` section. A mention of another skill's path is not a local link.
 */
export function checkReferences(repoRoot: string): Array<string> {
  const failures: Array<string> = [];
  for (const file of findSkillFiles(skillsDir(repoRoot))) {
    const dir = dirname(file);
    const name = shown(repoRoot, file);
    const content = readFileSync(file, "utf8");
    for (const target of localLinkTargets(content)) {
      if (!existsSync(join(dir, target))) failures.push(`${name}: broken local link -> ${target}`);
    }
    const referencesDir = join(dir, "references");
    if (!existsSync(referencesDir) || !statSync(referencesDir).isDirectory()) continue;
    for (const entry of readdirSync(referencesDir)) {
      const reference = join(referencesDir, entry);
      if (!statSync(reference).isFile()) continue;
      if (!content.includes(entry)) {
        failures.push(
          `${name}: orphan reference references/${entry} (never mentioned in SKILL.md)`,
        );
      }
      if (entry.endsWith(".md")) {
        const shape = analyzeReference(readFileSync(reference, "utf8"));
        if (
          shape.lineCount > TOC_LINE_THRESHOLD &&
          shape.headings >= TOC_HEADING_MIN &&
          !shape.hasToc
        ) {
          failures.push(
            `${shown(repoRoot, reference)}: ${shape.lineCount} lines, ${shape.headings} headings, no "## Contents" TOC (rule: TOC for reference files > 100 lines)`,
          );
        }
      }
    }
  }
  return failures;
}

/** Folder names that the docks anchor guard skipped, and the kit build output folders. */
const SKIPPED_NAMES: ReadonlyArray<string> = [
  ".git",
  "node_modules",
  "target",
  ".claude",
  ".codex",
];
const SKIPPED_PATHS: ReadonlyArray<string> = ["cli/dist", "cli/dist-test"];

/**
 * Each markdown file below `root` outside the folders in `skip`. The walk
 * skips symbolic links and the skipped folders.
 */
function markdownFiles(
  root: string,
  skip: ReadonlySet<string>,
  dir: string = root,
  out: Array<string> = [],
): Array<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const skipped =
        SKIPPED_NAMES.includes(entry.name) ||
        SKIPPED_PATHS.includes(shown(root, full)) ||
        skip.has(full);
      if (!skipped) markdownFiles(root, skip, full, out);
    } else if (entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

/** The kit plugin skill root and the project skill root below `root`. */
const skillRoots = (root: string): ReadonlyArray<string> => [
  skillsDir(root),
  join(root, ".agents", "skills"),
];

const linkFinding = (root: string, path: string): string =>
  `${shown(root, path)} is a symbolic link; skill folders hold regular files only`;

/** A file below a skill root, with the root whose walk collected it. */
interface SkillRootFile {
  readonly skillRoot: string;
  readonly file: string;
}

/**
 * Collect each regular file below `dir` into `files`, with no folder
 * exclusion. A symbolic link is a finding in `links` and is not followed.
 */
function skillRootFiles(
  root: string,
  skillRoot: string,
  dir: string,
  files: Array<SkillRootFile>,
  links: Array<string>,
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) links.push(linkFinding(root, full));
    else if (entry.isDirectory()) skillRootFiles(root, skillRoot, full, files, links);
    else if (entry.isFile()) files.push({ skillRoot, file: full });
  }
}

/**
 * Enter each skill root from `root` one component at a time with `lstat`. A
 * component that is a symbolic link is a finding, and that root is not
 * entered; a missing component ends that root. Below an entered root,
 * `skillRootFiles` collects the files and the link findings.
 */
function walkSkillRoots(root: string): {
  files: Array<SkillRootFile>;
  links: Array<string>;
} {
  const files: Array<SkillRootFile> = [];
  const links: Array<string> = [];
  for (const skillRoot of skillRoots(root)) {
    let path = root;
    let entered = true;
    for (const part of relative(root, skillRoot).split(sep)) {
      path = join(path, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink() === true) links.push(linkFinding(root, path));
      if (stat === undefined || !stat.isDirectory()) {
        entered = false;
        break;
      }
    }
    if (entered) skillRootFiles(root, skillRoot, skillRoot, files, links);
  }
  return { files, links };
}

/** The sorted symbolic link findings at, below, or in the path to either skill root. */
export function skillRootLinks(repoRoot: string): Array<string> {
  return walkSkillRoots(resolve(repoRoot)).links.sort();
}

const LINE_NUMBER = /:\d+/g;
const PATH_CHAR = /[A-Za-z0-9_./-]/;

/**
 * Each `path:line` anchor of `line`, as `/[A-Za-z0-9_./-]+:\d+/g` matches
 * them, in linear time: find each `:<digits>` once, then scan back over the
 * path characters before it, down to the end of the previous anchor.
 */
function lineAnchors(line: string): Array<string> {
  const anchors: Array<string> = [];
  let floor = 0;
  for (const match of line.matchAll(LINE_NUMBER)) {
    let start = match.index;
    while (start > floor && PATH_CHAR.test(line.charAt(start - 1))) start -= 1;
    if (start === match.index) continue;
    floor = match.index + match[0].length;
    anchors.push(line.slice(start, floor));
  }
  return anchors;
}

/** True when `target` names a regular file; any lookup error is no file. */
function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * Long-lived text carries no live `path:line` anchor; it goes stale on the
 * next edit above that line. Scope: kit plugin markdown, each `AGENTS.md`,
 * each project skill `SKILL.md`, and each file of a skill's `references/`.
 * The walk enters each skill root through non-link components and reports
 * each link below it unread. A path with a `.` or `..` part always counts;
 * another path counts when it names a file from the repository root or from
 * the folder of the file.
 */
export function checkDurableAnchors(repoRoot: string): Array<string> {
  const root = resolve(repoRoot);
  const plugin = pluginDir(root);
  const kitSkills = skillsDir(root);
  const roots = skillRoots(root);
  const { files, links } = walkSkillRoots(root);
  const outside = markdownFiles(root, new Set(roots)).filter((file) => {
    if (basename(file) === "AGENTS.md") return true;
    const path = relative(plugin, file);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  });
  const inside = files.flatMap(({ skillRoot, file }) => {
    const parts = relative(skillRoot, file).split(sep);
    const read =
      basename(file) === "AGENTS.md" ||
      (parts.length >= 3 && parts[1] === "references") ||
      (skillRoot === kitSkills
        ? file.endsWith(".md")
        : parts.length === 2 && parts[1] === "SKILL.md");
    return read ? [file] : [];
  });
  const failures: Array<string> = [];
  for (const file of [...outside, ...inside].sort()) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      for (const hit of lineAnchors(line)) {
        const path = hit.slice(0, hit.lastIndexOf(":"));
        const live =
          path.split("/").some((part) => part === "." || part === "..") ||
          isFile(`${root}/${path}`) ||
          isFile(`${dirname(file)}/${path}`);
        if (live) failures.push(`${shown(root, file)}:${index + 1}: live line anchor \`${hit}\``);
      }
    }
  }
  return [...links.sort(), ...failures];
}
