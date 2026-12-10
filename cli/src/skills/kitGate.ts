import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { which } from "../engine-native/exec";
import config from "./config.json" with { type: "json" };
import {
  extractFrontmatter,
  findSkillByName,
  findSkillFiles,
  frontmatterBlock,
  frontmatterName,
  type FrontmatterMapping,
  mappingField,
  parseFrontmatter,
  skillCandidateDirs,
  skillsDir,
} from "./frontmatter";
import { type HeadingScan, scanHeadings } from "./markdownHeadings";
import { bodyAfterFrontmatter, scoreSkill, splitLines } from "./rubric";

interface ScoreRow {
  readonly name: string;
  readonly score: number;
}

export interface ScoreResult {
  readonly rows: ReadonlyArray<ScoreRow>;
  readonly failures: ReadonlyArray<string>;
}

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_BODY_LINES = 500;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const NAME_PATTERN = /^[a-z0-9-]+$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

const shown = (repoRoot: string, file: string): string =>
  relative(repoRoot, file).split(sep).join("/") || file;

export function checkSkillLayout(repoRoot: string): Array<string> {
  const root = skillsDir(repoRoot);
  const failures: Array<string> = [];
  for (const file of findSkillFiles(root)) {
    const [folder, ...rest] = relative(root, file).split(sep);
    if (rest.length !== 1) {
      failures.push(`${shown(repoRoot, file)} is not at skills/<name>/SKILL.md`);
      continue;
    }
    const name = frontmatterName(frontmatterBlock(readFileSync(file, "utf8")) ?? "");
    if (name !== folder) {
      failures.push(
        `${shown(repoRoot, file)} has the name '${String(name)}', not its folder name '${folder}'`,
      );
    }
  }
  return failures;
}

function hasPlainCommentHazard(frontmatterText: string): boolean {
  const line = frontmatterText.split(/\r?\n/).find((entry) => /^description:/.test(entry)) ?? "";
  if (line === "") return false;
  const raw = line.replace(/^description:\s*/, "");
  if (raw === "" || /^["'|>]/.test(raw)) return false;
  return /(^|[ \t])#/.test(raw);
}

function bodyLineCount(body: string): number {
  if (body === "") return 0;
  const trimmed = body.endsWith("\n") ? body.slice(0, -1) : body;
  return trimmed === "" ? 0 : trimmed.split(/\r?\n/).length;
}

function commonErrors(
  file: string,
  frontmatterText: string,
  frontmatter: FrontmatterMapping,
): Array<string> {
  const errors: Array<string> = [];
  const { name, description } = frontmatter;
  if (typeof name !== "string" || name.trim() === "") {
    errors.push("frontmatter `name` must be a non-empty string");
  } else {
    if (!NAME_PATTERN.test(name)) {
      errors.push(`name ${JSON.stringify(name)} must be lowercase hyphen-case`);
    }
    if (name.startsWith("-") || name.endsWith("-") || name.includes("--")) {
      errors.push(
        `name ${JSON.stringify(name)} cannot start/end with hyphen or contain consecutive hyphens`,
      );
    }
    if (name.length > MAX_NAME_LENGTH) {
      errors.push(`name exceeds maximum length of ${MAX_NAME_LENGTH} characters (${name.length})`);
    }
    const folder = basename(dirname(file));
    if (name !== folder) {
      errors.push(`name ${JSON.stringify(name)} must match directory ${JSON.stringify(folder)}`);
    }
  }
  if (typeof description !== "string" || description.trim() === "") {
    errors.push("frontmatter `description` must be a non-empty string");
  } else {
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      errors.push(
        `description exceeds maximum length of ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`,
      );
    }
    if (hasPlainCommentHazard(frontmatterText)) {
      errors.push(
        "plain YAML description contains `#`; YAML reads ` #` as the start of a comment, so quote it",
      );
    }
  }
  return errors;
}

function structureErrors(file: string, body: string): Array<string> {
  const errors: Array<string> = [];
  const lines = bodyLineCount(body);
  if (lines > MAX_BODY_LINES) {
    errors.push(`body is ${lines} lines (cap: ${MAX_BODY_LINES}); extract detail into references/`);
  }
  const referencesDir = join(dirname(file), "references");
  if (existsSync(referencesDir) && statSync(referencesDir).isDirectory()) {
    for (const entry of readdirSync(referencesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        errors.push(
          `references/ must stay one level deep; nested directory ${JSON.stringify(entry.name)} is not allowed (agentskills.io: avoid deep reference chains)`,
        );
      }
    }
  }
  return errors;
}

function docksErrors(frontmatter: FrontmatterMapping): Array<string> {
  const errors: Array<string> = [];
  const upstream = Boolean(frontmatter["upstream"]);
  const description = frontmatter["description"];
  const metadata = mappingField(frontmatter, "metadata");
  if (!upstream && typeof description === "string" && !/^use when/i.test(description)) {
    errors.push("description must start with `Use when` unless the skill has an `upstream:` block");
  }
  if (!upstream && typeof frontmatter["user-invocable"] !== "boolean") {
    errors.push("frontmatter `user-invocable` must be present and boolean");
  }
  if (!upstream) {
    const updated = metadata?.["updated"];
    if (typeof updated !== "string" || !DATE_PATTERN.test(updated)) {
      errors.push("metadata.updated must be present in YYYY-MM-DD format");
    }
  }
  const contentHash = metadata?.["content_hash"];
  if (
    contentHash !== undefined &&
    (typeof contentHash !== "string" || !HASH_PATTERN.test(contentHash))
  ) {
    errors.push("metadata.content_hash must be a 64-character lowercase hex string when present");
  }
  return errors;
}

export function checkSkillFrontmatter(repoRoot: string): Array<string> {
  const root = skillsDir(repoRoot);
  const files = findSkillFiles(root);
  if (files.length === 0) return [`${shown(repoRoot, root)}: no SKILL.md files found`];
  const failures: Array<string> = [];
  for (const file of files) {
    const extracted = extractFrontmatter(readFileSync(file, "utf8"));
    const errors: Array<string> = [];
    if (!extracted.ok) {
      errors.push(extracted.error);
    } else {
      const parsed = parseFrontmatter(extracted.text);
      if (!parsed.ok) {
        errors.push(`invalid YAML frontmatter: ${parsed.error}`);
      } else {
        errors.push(
          ...commonErrors(file, extracted.text, parsed.value),
          ...structureErrors(file, extracted.body),
          ...docksErrors(parsed.value),
        );
      }
    }
    for (const error of errors) failures.push(`${shown(repoRoot, file)}: ${error}`);
  }
  return failures;
}

function isHeadingScan(value: unknown): value is HeadingScan {
  if (typeof value !== "object" || value === null) return false;
  const { count, htmlHeadings } = value as { count?: unknown; htmlHeadings?: unknown };
  return (
    Number.isInteger(count) &&
    (count as number) >= 0 &&
    Array.isArray(htmlHeadings) &&
    htmlHeadings.every((position) => Number.isInteger(position) && position >= 1)
  );
}

function headingScans(texts: ReadonlyArray<string>, title: string): Array<HeadingScan> {
  if (process.versions["bun"] !== undefined) return scanHeadings(texts, title);
  const bun = which("bun");
  if (bun === "") throw new Error("the bun executable is not on PATH");
  const script = fileURLToPath(new URL("./markdownHeadings.ts", import.meta.url));
  const child = spawnSync(bun, [script], {
    input: JSON.stringify({ texts, title }),
    encoding: "utf8",
  });
  if (child.error !== undefined) throw child.error;
  if (child.status !== 0) {
    throw new Error(
      `${bun} ${script} ended with ${String(child.status ?? child.signal)}: ${child.stderr.trim()}`,
    );
  }
  const scans: unknown = JSON.parse(child.stdout);
  if (!Array.isArray(scans) || scans.length !== texts.length || !scans.every(isHeadingScan)) {
    throw new Error(
      `${bun} ${script} did not write one valid heading scan per text: ${child.stdout}`,
    );
  }
  return scans;
}

function markdownBody(text: string): string {
  const extracted = extractFrontmatter(text);
  return extracted.ok ? extracted.body : text;
}

export function checkReportSection(
  repoRoot: string,
  section: string = config.reportSection,
): Array<string> {
  const canonical = Buffer.from(section, "utf8");
  const heading = section.split("\n", 1)[0] ?? "";
  if (!heading.startsWith("## ")) {
    return ["config.json reportSection: the first line must be the `## ` heading of the section"];
  }
  const failures: Array<string> = [];
  const ended: Array<{ readonly file: string; readonly text: string; readonly before: string }> =
    [];
  for (const file of findSkillFiles(skillsDir(repoRoot))) {
    const bytes = readFileSync(file);
    const start = bytes.length - canonical.length;
    if (
      start >= 0 &&
      (start === 0 || bytes[start - 1] === 0x0a) &&
      bytes.subarray(start).equals(canonical)
    ) {
      ended.push({
        file,
        text: markdownBody(bytes.toString("utf8")),
        before: markdownBody(bytes.subarray(0, start).toString("utf8")),
      });
    } else {
      failures.push(
        `${shown(repoRoot, file)}: does not end with the canonical Report section; end the file with the reportSection text of config.json`,
      );
    }
  }
  let scans: Array<HeadingScan>;
  try {
    scans = headingScans(
      ended.flatMap(({ text, before }) => [text, before]),
      heading.slice("## ".length),
    );
  } catch (error) {
    return [
      ...failures,
      `cannot count the Report headings with Bun's Markdown parser: ${String(error)}`,
    ];
  }
  ended.forEach(({ file }, index) => {
    const body = scans[2 * index];
    const whole = body?.count ?? 0;
    const before = scans[2 * index + 1]?.count ?? 0;
    const htmlHeadings = body?.htmlHeadings ?? [];
    if (htmlHeadings.length > 0) {
      for (const position of htmlHeadings) {
        failures.push(
          `${shown(repoRoot, file)}: heading ${position} holds inline HTML; write skill headings as plain Markdown`,
        );
      }
      return;
    }
    if (whole === 1 && before === 0) return;
    if (before > 0 || whole > 1) {
      failures.push(
        `${shown(repoRoot, file)}: has ${Math.max(whole, before + 1)} Report sections; keep one, at the end of the file`,
      );
    } else {
      failures.push(
        `${shown(repoRoot, file)}: the Report section at the end is not a heading: a block before it hides it`,
      );
    }
  });
  return failures;
}

export interface SharedFileGroup {
  readonly canonical: string;
  readonly copies: ReadonlyArray<string>;
}

export function checkSharedCopies(
  repoRoot: string,
  groups: ReadonlyArray<SharedFileGroup> = config.sharedFiles,
): Array<string> {
  const failures: Array<string> = [];
  const isPath = (value: string): boolean => value !== "" && !isAbsolute(value);
  if (
    !groups.every(
      (group) => isPath(group.canonical) && group.copies.length > 0 && group.copies.every(isPath),
    )
  ) {
    return [
      'config.json sharedFiles: must be a list of { "canonical": "<path>", "copies": ["<path>", ...] }, with relative paths',
    ];
  }
  const read = (path: string): Buffer | undefined => {
    try {
      return readFileSync(join(repoRoot, path));
    } catch (error) {
      failures.push(`${path}: cannot read the shared file (${String(error)})`);
      return undefined;
    }
  };
  for (const { canonical, copies } of groups) {
    const canonicalBytes = read(canonical);
    for (const copy of copies) {
      const copyBytes = read(copy);
      if (
        canonicalBytes !== undefined &&
        copyBytes !== undefined &&
        !copyBytes.equals(canonicalBytes)
      ) {
        failures.push(`${copy}: differs from ${canonical}; copy that file over it`);
      }
    }
  }
  return failures;
}

const PRESERVATION_PATTERN =
  /content loss|no content|preserv|verbatim|net.?shrink|byte.?delta|section presence|drop a section|relocate.{0,12}verbatim/i;

const VERIFY_HEADING_PATTERN = /^#{2,3}[^\n]*\bverif(y|ication)\b/im;

export function checkTransformGuard(
  repoRoot: string,
  names: ReadonlyArray<string> = config.transformingSkills,
): Array<string> {
  const root = skillsDir(repoRoot);
  const failures: Array<string> = [];
  for (const name of names) {
    const file = findSkillByName(root, name);
    if (file === null) {
      failures.push(
        `listed transforming skill '${name}' has no SKILL.md under ${shown(repoRoot, root)}`,
      );
      continue;
    }
    const body = bodyAfterFrontmatter(splitLines(readFileSync(file, "utf8"))).join("\n");
    let missing = "";
    if (!PRESERVATION_PATTERN.test(body)) missing += "preservation <constraint>; ";
    if (!VERIFY_HEADING_PATTERN.test(body)) missing += "## Verification block; ";
    if (missing !== "") {
      failures.push(
        `${shown(repoRoot, file)}: ${name} lacks: ${missing}(was hardened — regression?)`,
      );
    }
  }
  return failures;
}

export interface ScoreFloorInput {
  readonly kind: string;
  readonly rows: ReadonlyArray<ScoreRow>;

  readonly onDisk: ReadonlyArray<string>;
  readonly floor: number;

  readonly exempt?: ReadonlySet<string>;
}

export function scoreFloorFailures(input: ScoreFloorInput): Array<string> {
  const { kind, rows, onDisk, floor } = input;
  if (onDisk.length === 0) return [`no ${kind} on disk, so no ${kind} score set to check`];
  const nonFinite = rows.filter((row) => !Number.isFinite(row.score));
  if (nonFinite.length > 0) {
    return [
      `the ${kind} scorer gave non-finite scores: ${nonFinite.map((row) => row.name).join(", ")}`,
    ];
  }
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  const disk = new Set(onDisk);
  const unscored = onDisk.filter((name) => !counts.has(name));
  const notOnDisk = [...counts.keys()].filter((name) => !disk.has(name));
  const duplicates = [...counts].filter(([, count]) => count > 1).map(([name]) => name);
  if (rows.length !== onDisk.length || unscored.length + notOnDisk.length + duplicates.length > 0) {
    const details = [
      unscored.length > 0 ? `unscored on disk: ${unscored.join(", ")}` : null,
      notOnDisk.length > 0 ? `not on disk: ${notOnDisk.join(", ")}` : null,
      duplicates.length > 0 ? `duplicate score rows: ${duplicates.join(", ")}` : null,
    ].filter((detail) => detail !== null);
    return [
      `the ${kind} score set does not cover the tree: expected ${onDisk.length} on disk, parsed ${rows.length} score rows` +
        (details.length > 0 ? ` — ${details.join(" — ")}` : ""),
    ];
  }
  const failures: Array<string> = [];
  const total = rows.reduce((sum, row) => sum + row.score, 0);
  if (total < rows.length * floor) {
    failures.push(
      `${kind} score total ${total} below floor ${rows.length * floor} (${rows.length} × ${floor})`,
    );
  }
  for (const row of rows) {
    if (input.exempt?.has(row.name) !== true && row.score < floor) {
      failures.push(`${kind} ${row.name} score ${row.score} below per-file floor ${floor}`);
    }
  }
  return failures;
}

export function scoreSkills(
  repoRoot: string,
  floor: number = config.floors.skills,
  nowMillis: number = Date.now(),
): ScoreResult {
  const candidates = skillCandidateDirs(skillsDir(repoRoot));
  const rows: Array<ScoreRow> = [];
  const exempt = new Set<string>();
  for (const { name, file } of candidates) {
    if (!existsSync(file)) continue;

    const content = readFileSync(file).toString("utf8");
    rows.push({ name, score: scoreSkill(content, nowMillis) });
    if (/^upstream:/m.test(content)) exempt.add(name);
  }
  const failures = scoreFloorFailures({
    kind: "skill",
    rows,
    onDisk: candidates.map(({ name }) => name),
    floor,
    exempt,
  });
  return { rows, failures };
}
