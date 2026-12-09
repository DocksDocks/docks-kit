import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractFrontmatter,
  mappingField,
  parseFrontmatter,
  skillDirs,
  skillsDir,
} from "../../src/skills/frontmatter.ts";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");

/**
 * Guards `metadata.source_files` of each project skill (`.agents/skills/`) and
 * kit plugin skill: a list of repository-relative paths that exist, with no
 * line range. A line range goes stale on each edit above it, and the path
 * already routes the reader.
 */

/** The words that name the kind of an entry that is not a path string. */
function entryKind(entry: unknown): string {
  if (entry === null) return "null";
  if (Array.isArray(entry)) return "a list";
  if (typeof entry === "object") return `a mapping with the keys ${Object.keys(entry).join(", ")}`;
  return `a ${typeof entry}`;
}

/**
 * True when a path is relative, uses `/` only, holds no NUL byte, and has no
 * empty, `.`, or `..` part. A NUL byte makes a file system lookup throw, so
 * this check runs before the lookup.
 */
const isNormalized = (path: string): boolean =>
  !path.startsWith("/") &&
  !path.includes("\\") &&
  !path.includes("\0") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** The problems of one `metadata.source_files` value of `skill`. */
function sourceFileProblems(
  skill: string,
  value: unknown,
  exists: (path: string) => boolean,
): Array<string> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return [`${skill}: metadata.source_files must be a list of paths`];
  const problems: Array<string> = [];
  for (const [index, entry] of value.entries()) {
    const field = `${skill}: metadata.source_files[${index}]`;
    if (typeof entry !== "string") {
      problems.push(
        `${field} must be a path string, not ${entryKind(entry)}; cite the path with no line range`,
      );
    } else if (!isNormalized(entry)) {
      problems.push(
        `${field} ${JSON.stringify(entry)} is not a normalized repository-relative path`,
      );
    } else {
      // A lookup can throw, such as ENAMETOOLONG for a 256-byte component; the
      // finding names the entry, and the later entries are still checked.
      let found: boolean;
      try {
        found = exists(entry);
      } catch (error) {
        const reason =
          error instanceof Error && "code" in error ? String(error.code) : String(error);
        problems.push(`${field} names ${entry}, which the file system cannot look up (${reason})`);
        continue;
      }
      if (!found) problems.push(`${field} names ${entry}, which does not exist`);
    }
  }
  return problems;
}

/** The problems of each project skill and kit plugin skill below `repoRoot`. */
function sourceFileFindings(repoRoot: string): { findings: Array<string>; checked: number } {
  const exists = (path: string): boolean =>
    statSync(join(repoRoot, path), { throwIfNoEntry: false }) !== undefined;
  const findings: Array<string> = [];
  let checked = 0;
  for (const { file } of [
    ...skillDirs(join(repoRoot, ".agents", "skills")),
    ...skillDirs(skillsDir(repoRoot)),
  ]) {
    const skill = relative(repoRoot, file).split(sep).join("/");
    const extracted = extractFrontmatter(readFileSync(file, "utf8"));
    const parsed = extracted.ok ? parseFrontmatter(extracted.text) : extracted;
    if (!parsed.ok) {
      findings.push(`${skill}: ${parsed.error}`);
      continue;
    }
    const value = mappingField(parsed.value, "metadata")?.["source_files"];
    if (Array.isArray(value)) checked += value.length;
    findings.push(...sourceFileProblems(skill, value, exists));
  }
  return { findings, checked };
}

const SKILL = "demo/SKILL.md";
const exists = (path: string): boolean => path === "a.ts" || path === "dir";
/** One path component of 256 bytes, one byte over the common 255-byte limit. */
const LONG = "x".repeat(256);

const fixtures: Array<string> = [];

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temporary repository root that holds only the planted files. */
function plantRoot(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "skill-source-files-"));
  fixtures.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const MAPPING_FINDING =
  "metadata.source_files[0] must be a path string, not a mapping with the keys path, lines; cite the path with no line range";

describe("skill source files", () => {
  it("cites each source file of a project or kit plugin skill by an existing path only", () => {
    const { findings, checked } = sourceFileFindings(REPO_DIR);
    expect(findings, `skill source files:\n${findings.join("\n")}`).toEqual([]);
    // The reader must see an entry whenever a skill declares one in its frontmatter.
    const declared = [".agents/skills", "SoT/.omp/plugin/skills"]
      .flatMap((dir) =>
        readdirSync(join(REPO_DIR, dir), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(REPO_DIR, dir, entry.name, "SKILL.md")),
      )
      .filter((file) => existsSync(file))
      .filter((file) =>
        /^\s+source_files:/m.test(
          /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, "utf8"))?.[1] ?? "",
        ),
      );
    expect(checked > 0, "a skill declares source_files, but no entry was checked").toBe(
      declared.length > 0,
    );
  });

  it.each([
    [
      "an entry with a line range",
      [{ path: "a.ts", lines: "1-2" }],
      `${SKILL}: ${MAPPING_FINDING}`,
    ],
    [
      "a mapping entry without a line range",
      [{ path: "a.ts" }],
      `${SKILL}: metadata.source_files[0] must be a path string, not a mapping with the keys path; cite the path with no line range`,
    ],
    [
      "a value that is not a list",
      "a.ts",
      `${SKILL}: metadata.source_files must be a list of paths`,
    ],
    [
      "an absolute path",
      ["/a.ts"],
      `${SKILL}: metadata.source_files[0] "/a.ts" is not a normalized repository-relative path`,
    ],
    [
      "a path with a dot part",
      ["dir/../a.ts"],
      `${SKILL}: metadata.source_files[0] "dir/../a.ts" is not a normalized repository-relative path`,
    ],
    [
      "a path that does not exist",
      ["gone.ts"],
      `${SKILL}: metadata.source_files[0] names gone.ts, which does not exist`,
    ],
  ])("refuses %s", (_name, value, message) => {
    expect(sourceFileProblems(SKILL, value, exists)).toEqual([message]);
  });

  it("accepts a list of existing paths and a skill without source_files", () => {
    expect(sourceFileProblems(SKILL, ["a.ts", "dir"], exists)).toEqual([]);
    expect(sourceFileProblems(SKILL, undefined, exists)).toEqual([]);
  });

  it("names a project skill whose source file has a line range on disk", () => {
    const root = plantRoot({
      "a.ts": "export {};\n",
      ".agents/skills/demo/SKILL.md": `---\nname: demo\ndescription: Demo.\nmetadata:\n  source_files:\n    - path: a.ts\n      lines: '1-2'\n    - ${LONG}\n    - "a\\0.ts"\n---\n\n# Demo\n`,
    });
    const { findings } = sourceFileFindings(root);
    expect(findings).toHaveLength(3);
    expect(findings[0]).toBe(`.agents/skills/demo/SKILL.md: ${MAPPING_FINDING}`);
    // The overlong entry gives a finding (a lookup error on a file system with a
    // 255-byte component limit) instead of ending the check.
    expect(
      findings[1]?.startsWith(
        `.agents/skills/demo/SKILL.md: metadata.source_files[1] names ${LONG}, which `,
      ),
    ).toBe(true);
    expect(findings[2]).toBe(
      '.agents/skills/demo/SKILL.md: metadata.source_files[2] "a\\u0000.ts" is not a normalized repository-relative path',
    );
    // A lookup that throws gives the reason code, not "does not exist", and the
    // next entry is still checked.
    const loop = (path: string): boolean => {
      if (path === "loop.ts") throw Object.assign(new Error("loop"), { code: "ELOOP" });
      return exists(path);
    };
    expect(sourceFileProblems(SKILL, ["loop.ts", "gone.ts"], loop)).toEqual([
      `${SKILL}: metadata.source_files[0] names loop.ts, which the file system cannot look up (ELOOP)`,
      `${SKILL}: metadata.source_files[1] names gone.ts, which does not exist`,
    ]);
  });

  it("names a kit plugin skill whose source file has a line range on disk", () => {
    const root = plantRoot({
      "a.ts": "export {};\n",
      "SoT/.omp/plugin/skills/demo/SKILL.md":
        "---\nname: demo\ndescription: Demo.\nmetadata:\n  source_files:\n    - path: a.ts\n      lines: 1-2\n---\n\n# Demo\n",
    });
    expect(sourceFileFindings(root).findings).toEqual([
      `SoT/.omp/plugin/skills/demo/SKILL.md: ${MAPPING_FINDING}`,
    ]);
  });

  it("names a skill whose frontmatter does not parse", () => {
    const root = plantRoot({
      ".agents/skills/demo/SKILL.md": "---\nname: demo\ndescription: a: b\n---\n\n# Demo\n",
    });
    const { findings } = sourceFileFindings(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.startsWith(".agents/skills/demo/SKILL.md: ")).toBe(true);
  });
});
