import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import config from "./config.json" with { type: "json" };
import { loadPluginContent, type PluginContent } from "./load.ts";
import { type MarkdownScan, markdownScans } from "./markdownScan.ts";
import { pluginDir, skillsDir } from "./pluginTree.ts";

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

const TOC_LINES = 30;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

const insideFolder = (folder: string, path: string): boolean => {
  const rest = relative(folder, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
};

const ENCODED_PATH_SEPARATOR = /%2f|%5c/i;

function linkFailure(
  plugin: string,
  file: string,
  href: string,
  anchors: ReadonlyMap<string, Set<string>>,
): string | undefined {
  const [beforeFragment = "", fragment] = href.split("#", 2);
  const target = beforeFragment.split("?", 1)[0];
  if (URL_SCHEME.test(target)) return undefined;
  if (target === "") {
    const problem = sectionFailure(anchors, file, fragment);
    return problem === undefined ? undefined : `local link -> ${href} ${problem}`;
  }
  if (ENCODED_PATH_SEPARATOR.test(target)) {
    return `local link with an encoded path separator -> ${href}; write the separator as /`;
  }
  let decoded: string;
  try {
    decoded = target
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    return `undecodable local link -> ${href}`;
  }
  const path = resolve(dirname(file), decoded);
  if (target.startsWith("/") || !insideFolder(plugin, path)) {
    return `local link outside the plugin folder -> ${href}; the deployed plugin holds only its own files`;
  }
  if (!existsSync(path)) return `broken local link -> ${href}`;
  if (!insideFolder(skillFolderOrOwnFolder(plugin, file), path)) {
    return `local link out of its folder -> ${href}; omp reads a skill file through skill://, so write ${openableReferenceForm(plugin, path, fragment)}`;
  }
  const problem = sectionFailure(anchors, path, fragment);
  return problem === undefined ? undefined : `local link -> ${href} ${problem}`;
}

function htmlTargetFailure(target: string): string | undefined {
  return target === "" || target.startsWith("#") || URL_SCHEME.test(target)
    ? undefined
    : `raw HTML link -> ${target}; write it as a Markdown link, which the link check reads`;
}

export function checkReferences(repoRoot: string, content?: PluginContent): Array<string> {
  const loaded = content ?? loadPluginContent(repoRoot);
  loaded.assertPluginDir();
  const failures: Array<string> = [];
  const plugin = loaded.pluginDir;
  const files = loaded.markdownFiles;
  const linkScans = loaded.bodyScans();
  const anchors = anchorIndex(files, linkScans);
  linkScans.forEach((scan, index) => {
    const file = files[index];
    const problems = new Set([
      ...scan.links.map((href) => linkFailure(plugin, file, href, anchors)),
      ...scan.htmlTargets.map(htmlTargetFailure),
    ]);
    for (const problem of problems) {
      if (problem !== undefined) failures.push(`${shown(repoRoot, file)}: ${problem}`);
    }
  });
  const longReferences: Array<{
    readonly file: string;
    readonly text: string;
    readonly reusedScan: MarkdownScan | undefined;
  }> = [];
  for (const file of loaded.skillFiles) {
    const dir = dirname(file);
    const name = shown(repoRoot, file);
    const skillText = loaded.text(file);
    for (const entry of loaded.referencesEntries(dir)) {
      if (!entry.isFile && !(entry.isSymbolicLink && statSync(entry.path).isFile())) continue;
      if (!skillText.includes(entry.name)) {
        failures.push(
          `${name}: orphan reference references/${entry.name} (never mentioned in SKILL.md)`,
        );
      }
      if (!entry.name.endsWith(".md")) continue;
      const text = loaded.text(entry.path);
      const lines = text.split(/\r?\n/);
      if ((text.endsWith("\n") ? lines.length - 1 : lines.length) > TOC_LINE_THRESHOLD) {
        const mdIndex = loaded.markdownIndex.get(entry.path);
        const reusedScan =
          mdIndex !== undefined && loaded.body(entry.path) === text
            ? linkScans[mdIndex]
            : undefined;
        longReferences.push({ file: entry.path, text, reusedScan });
      }
    }
  }
  const scanInputs: Array<string> = [];
  const scanIndices = longReferences.map(({ text, reusedScan }) => {
    const fullIndex = reusedScan === undefined ? scanInputs.push(text) - 1 : -1;
    const headIndex = scanInputs.push(text.split(/\r?\n/).slice(0, TOC_LINES).join("\n")) - 1;
    return { fullIndex, headIndex };
  });
  const scans = scanInputs.length === 0 ? [] : markdownScans(scanInputs);
  longReferences.forEach(({ file, text, reusedScan }, index) => {
    const { fullIndex, headIndex } = scanIndices[index];
    const fullScan = reusedScan ?? scans[fullIndex];
    const headings = fullScan.headings.filter(({ level }) => level === 2 || level === 3);
    const hasToc = scans[headIndex].headings.some(
      ({ level, text: title }) => level === 2 && /^(?:Contents|Table of contents)\b/i.test(title),
    );
    if (headings.length >= TOC_HEADING_MIN && !hasToc) {
      const lineCount = text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
      failures.push(
        `${shown(repoRoot, file)}: ${lineCount} lines, ${headings.length} headings, no "## Contents" TOC (rule: TOC for reference files > 100 lines)`,
      );
    }
  });
  return failures;
}

const SKILL_MENTION = /`([a-z0-9][a-z0-9-]*)` skill\b/g;

export function checkSkillNames(
  repoRoot: string,
  external: ReadonlyArray<string> = config.externalSkills,
  content?: PluginContent,
): Array<string> {
  const loaded = content ?? loadPluginContent(repoRoot);
  loaded.assertPluginDir();
  const known = new Set([...external, ...loaded.skillNames]);
  const failures: Array<string> = [];
  const files = loaded.markdownFiles;
  loaded.rawScans().forEach(({ prose }, index) => {
    const unknown = new Set(
      [...prose.matchAll(SKILL_MENTION)]
        .map((match) => match[1])
        .filter((name) => !known.has(name)),
    );
    for (const name of unknown) {
      failures.push(
        `${shown(repoRoot, files[index])}: names the \`${name}\` skill, which is no kit skill; name an existing skill, or add a third-party skill to externalSkills of config.json`,
      );
    }
  });
  return failures;
}

const SKILL_URL =
  /skill:\/\/([a-z0-9][a-z0-9-]*)((?:\/[A-Za-z0-9_.-]+)*)(?:#([^\s`()<>[\]"']*[^\s`()<>[\]"'.,;:!?]))?/g;
const SKILL_LINK = /^skill:\/\/([a-z0-9][a-z0-9-]*)((?:\/[A-Za-z0-9_.-]+)*)\/?(?:#(.*))?$/;
const RULE_URL = /rule:\/\/([a-z0-9][a-z0-9-]*)/g;
const CODE_SPAN = /`([^`\s]+)`/g;
const RELATIVE_PARENT_PATH = /^(?:\.\.?\/)*\.\.\//;
const LINE_SELECTOR = /:\d+(?:-\d+)?$/;

function githubHeadingAnchors(scan: MarkdownScan): Set<string> {
  const occurrences = new Map<string, number>();
  for (const { text } of scan.headings) {
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, "")
      .replace(/\s/g, "-");
    let anchor = base;
    while (occurrences.has(anchor)) {
      const count = occurrences.get(base)! + 1;
      occurrences.set(base, count);
      anchor = `${base}-${count}`;
    }
    occurrences.set(anchor, 0);
  }
  return new Set(occurrences.keys());
}

const anchorIndex = (
  files: ReadonlyArray<string>,
  scans: ReadonlyArray<MarkdownScan>,
): ReadonlyMap<string, Set<string>> =>
  new Map(files.map((file, index) => [file, githubHeadingAnchors(scans[index])]));

function sectionFailure(
  anchors: ReadonlyMap<string, Set<string>>,
  target: string,
  fragment: string | undefined,
): string | undefined {
  const known = anchors.get(target);
  if (fragment === undefined || known === undefined) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(fragment);
  } catch {
    return `has an undecodable fragment #${fragment}`;
  }
  return known.has(decoded) ? undefined : `names no heading #${fragment} of its file`;
}

function skillFolderOrOwnFolder(plugin: string, file: string): string {
  const [top, name, ...rest] = relative(plugin, file).split(sep);
  return top === "skills" && rest.length > 0 ? join(plugin, top, name) : dirname(file);
}

function openableReferenceForm(plugin: string, path: string, fragment: string | undefined): string {
  const [top, ...rest] = relative(plugin, path).split(sep);
  if (top === "rules" && rest.length === 1) return `rule://${basename(path, ".md")}`;
  const section = fragment === undefined ? "" : `#${fragment}`;
  return top === "skills" && rest.length > 0
    ? `skill://${rest.join("/")}${section}`
    : "a path inside its own folder";
}

function skillUrlProblem(
  skills: string,
  names: ReadonlySet<string>,
  anchors: ReadonlyMap<string, Set<string>>,
  [name, path, fragment]: readonly [string, string, string | undefined],
): string | undefined {
  if (!names.has(name)) return "names no kit skill";
  if (path.split("/").includes("..")) {
    return "leaves its skill folder; omp refuses `..` in a skill:// path";
  }
  const target = join(skills, name, path);
  if (path !== "" && !existsSync(target)) return "names no file of that skill";
  return sectionFailure(anchors, path === "" ? join(target, "SKILL.md") : target, fragment);
}

function codeSpanPointerProblem(plugin: string, file: string, span: string): string | undefined {
  if (!RELATIVE_PARENT_PATH.test(span)) return undefined;
  const [pathWithSelector = "", fragment] = span.split("#");
  const path = resolve(dirname(file), pathWithSelector.replace(LINE_SELECTOR, ""));
  const isSampleForAnotherRepository = !insideFolder(plugin, path) || !existsSync(path);
  return isSampleForAnotherRepository || insideFolder(skillFolderOrOwnFolder(plugin, file), path)
    ? undefined
    : `\`${span}\` leaves its folder; write ${openableReferenceForm(plugin, path, fragment)}`;
}

export function checkPointers(repoRoot: string, content?: PluginContent): Array<string> {
  const loaded = content ?? loadPluginContent(repoRoot);
  loaded.assertPluginDir();
  const plugin = loaded.pluginDir;
  const skills = loaded.skillsDir;
  const names = new Set(loaded.skillNames);
  const files = loaded.markdownFiles;
  const scans = loaded.rawScans();
  const anchors = anchorIndex(files, scans);
  const failures: Array<string> = [];
  files.forEach((file, index) => {
    const source = loaded.text(file);
    const problems = new Set<string>();
    const report = (problem: string): void => {
      if (problems.has(problem)) return;
      problems.add(problem);
      failures.push(`${shown(repoRoot, file)}: ${problem}`);
    };
    for (const [, name, rawPath, fragment] of source.matchAll(SKILL_URL)) {
      const path = rawPath.replace(/\.+$/, "");
      const problem = skillUrlProblem(skills, names, anchors, [name, path, fragment]);
      if (problem !== undefined) report(`skill://${name}${path} ${problem}`);
    }
    for (const href of scans[index].links) {
      if (!href.startsWith("skill://")) continue;
      const [, name, path = "", fragment] = SKILL_LINK.exec(href) ?? [];
      const problem =
        name === undefined
          ? `the link ${href} is no skill://<name>/<path> reference`
          : skillUrlProblem(skills, names, anchors, [name, path, fragment]);
      if (problem !== undefined)
        report(name === undefined ? problem : `skill://${name}${path} ${problem}`);
    }
    for (const [, name] of source.matchAll(RULE_URL)) {
      if (!existsSync(join(plugin, "rules", `${name}.md`))) {
        report(`rule://${name} names no rule file under rules/`);
      }
    }
    for (const [, span] of scans[index].prose.matchAll(CODE_SPAN)) {
      const problem = codeSpanPointerProblem(plugin, file, span);
      if (problem !== undefined) report(problem);
    }
  });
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
export function markdownFiles(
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
  const kind = anchorKind(line, anchor, path);
  return kind === "absolute" || (kind === "lookup" && isLiveByLookup(root, folder, path));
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
