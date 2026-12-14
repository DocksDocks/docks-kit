import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { extractFrontmatter } from "../../src/skills/frontmatter.ts";
import { findSkillFiles, pluginDir, skillsDir } from "./pluginTree.ts";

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

const FENCE = /^\s*(`{3,}|~{3,})/;
const CODE_SPAN = /(`+)[^`].*?\1/g;
const LINK_TARGET = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const NOT_RELATIVE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/|#)/;

function relativeLinkTargets(content: string): Set<string> {
  const extracted = extractFrontmatter(content);
  const targets = new Set<string>();
  let fence = "";
  for (const line of (extracted.ok ? extracted.body : content).split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === "") fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
      continue;
    }
    if (fence !== "") continue;
    for (const match of line.replace(CODE_SPAN, "").matchAll(LINK_TARGET)) {
      const target = match[1]!.split("#", 1)[0]!;
      if (target !== "" && !NOT_RELATIVE.test(target)) targets.add(target);
    }
  }
  return targets;
}

export function checkReferences(repoRoot: string): Array<string> {
  const failures: Array<string> = [];
  for (const file of markdownFiles(pluginDir(repoRoot), new Set()).sort()) {
    for (const target of relativeLinkTargets(readFileSync(file, "utf8"))) {
      if (!existsSync(resolve(dirname(file), decodeURI(target)))) {
        failures.push(`${shown(repoRoot, file)}: broken local link -> ${target}`);
      }
    }
  }
  for (const file of findSkillFiles(skillsDir(repoRoot))) {
    const dir = dirname(file);
    const name = shown(repoRoot, file);
    const content = readFileSync(file, "utf8");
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

/** The state of one skill root walk. */
interface SkillRootWalk {
  readonly root: string;
  /** True for the kit plugin skill root, false for the project skill root. */
  readonly kit: boolean;
  readonly links: Array<string>;
  /** The files that the anchor check reads; undefined for the link-only walk. */
  readonly scan: Array<string> | undefined;
}

/**
 * Walk each entry below `dir`, `level` folders below the skill root, with no
 * folder exclusion. A symbolic link is a finding and is not followed. When the
 * walk has a `scan` list, it collects each file in the anchor scope: each
 * `AGENTS.md`, each file below `<skill>/references/`, each `.md` file of the
 * kit skill root, and each project `<skill>/SKILL.md`.
 */
function skillRootFiles(
  walk: SkillRootWalk,
  dir: string,
  level: number,
  inReferences: boolean,
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      walk.links.push(linkFinding(walk.root, full));
    } else if (entry.isDirectory()) {
      const references = inReferences || (level === 1 && entry.name === "references");
      skillRootFiles(walk, full, level + 1, references);
    } else if (
      walk.scan !== undefined &&
      entry.isFile() &&
      (entry.name === "AGENTS.md" ||
        inReferences ||
        (walk.kit ? entry.name.endsWith(".md") : level === 1 && entry.name === "SKILL.md"))
    ) {
      walk.scan.push(full);
    }
  }
}

/**
 * Enter each skill root from `root` one component at a time with `lstat`. A
 * component that is a symbolic link is a finding, and that root is not
 * entered; a missing component ends that root. Below an entered root,
 * `skillRootFiles` reports each link and fills `scan` when it is given.
 * Returns the link findings.
 */
function walkSkillRoots(root: string, scan?: Array<string>): Array<string> {
  const links: Array<string> = [];
  const kitSkills = skillsDir(root);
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
    if (entered) {
      skillRootFiles({ root, kit: skillRoot === kitSkills, links, scan }, skillRoot, 0, false);
    }
  }
  return links;
}

/** The sorted symbolic link findings at, below, or in the path to either skill root. */
export function skillRootLinks(repoRoot: string): Array<string> {
  return walkSkillRoots(resolve(repoRoot)).sort();
}

const LINE_NUMBER = /:\d+/g;
const PATH_CHAR = /[A-Za-z0-9_./-]/;

/** An anchor of a line: its `path:line` text and the index where it starts. */
interface LineAnchor {
  readonly start: number;
  readonly text: string;
}

/**
 * Each `path:line` anchor of `line`, as `/[A-Za-z0-9_./-]+:\d+/g` matches
 * them, in linear time: find each `:<digits>` once, then scan back over the
 * path characters before it, down to the end of the previous anchor.
 */
function lineAnchors(line: string): Array<LineAnchor> {
  const anchors: Array<LineAnchor> = [];
  let floor = 0;
  for (const match of line.matchAll(LINE_NUMBER)) {
    let start = match.index;
    while (start > floor && PATH_CHAR.test(line.charAt(start - 1))) start -= 1;
    if (start === match.index) continue;
    floor = match.index + match[0].length;
    anchors.push({ start, text: line.slice(start, floor) });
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

/** A URL host: `//` and a host with no `/`, so the line number is its port. */
const URL_HOST = /^\/\/[^/]+$/;
const ASCII_LETTER = /[A-Za-z]/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;

/**
 * The scheme right before the anchor that starts at `start`: two or more
 * letters that start a word and end with the `:` right before it, so `C:`
 * never counts. It walks back from the anchor over the letters only, so a line
 * with many anchors costs no rescan of its prefix.
 */
function schemeBefore(line: string, start: number): string | undefined {
  const colon = start - 1;
  if (line.charAt(colon) !== ":") return undefined;
  let begin = colon;
  while (begin > 0 && ASCII_LETTER.test(line.charAt(begin - 1))) begin -= 1;
  if (colon - begin < 2) return undefined;
  if (begin > 0 && ASCII_ALPHANUMERIC.test(line.charAt(begin - 1))) return undefined;
  return line.slice(begin, colon);
}

/**
 * How the gate reads an anchor path. By kit policy any path that starts with
 * `/` is absolute, a machine path whatever it names, whatever the number of
 * leading slashes; the one exception is a URL host whose scheme, right before
 * it, is not `file`, which no other check reads.
 */
type AnchorKind = "url-host" | "absolute" | "lookup";

function anchorKind(line: string, anchor: LineAnchor, path: string): AnchorKind {
  if (!path.startsWith("/")) return "lookup";
  if (!URL_HOST.test(path)) return "absolute";
  const scheme = schemeBefore(line, anchor.start);
  return scheme === undefined || scheme.toLowerCase() === "file" ? "absolute" : "url-host";
}

/** True when an anchor is live: an absolute path, or a lookup path that `isLiveByLookup` finds; never a URL host. */
function isLiveAnchor(root: string, folder: string, line: string, anchor: LineAnchor): boolean {
  const path = anchor.text.slice(0, anchor.text.lastIndexOf(":"));
  switch (anchorKind(line, anchor, path)) {
    case "url-host":
      return false;
    case "absolute":
      return true;
    case "lookup":
      return isLiveByLookup(root, folder, path);
  }
}

/** True when a path that is not absolute has a `.` or `..` part, or names a file from the root or from `folder`. */
function isLiveByLookup(root: string, folder: string, path: string): boolean {
  return (
    path.split("/").some((part) => part === "." || part === "..") ||
    isFile(`${root}/${path}`) ||
    isFile(`${folder}/${path}`)
  );
}

/**
 * Long-lived text carries no live `path:line` anchor; it goes stale on the
 * next edit above that line. Scope: kit plugin markdown, each `AGENTS.md`,
 * each project skill `SKILL.md`, and each file of a skill's `references/`.
 * The walk enters each skill root through non-link components and reports
 * each link below it unread. A URL host never counts; an absolute path and
 * any other path with a `.` or `..` part always count; another path counts
 * when it names a file from the repository root or from the folder of the
 * file.
 */
export function checkDurableAnchors(repoRoot: string): Array<string> {
  const root = resolve(repoRoot);
  const plugin = pluginDir(root);
  const roots = skillRoots(root);
  const inside: Array<string> = [];
  const links = walkSkillRoots(root, inside);
  const outside = markdownFiles(root, new Set(roots)).filter((file) => {
    if (basename(file) === "AGENTS.md") return true;
    const path = relative(plugin, file);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  });
  const failures: Array<string> = [];
  for (const file of [...outside, ...inside].sort()) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      for (const anchor of lineAnchors(line)) {
        if (isLiveAnchor(root, dirname(file), line, anchor)) {
          failures.push(`${shown(root, file)}:${index + 1}: live line anchor \`${anchor.text}\``);
        }
      }
    }
  }
  return [...links.sort(), ...failures];
}
