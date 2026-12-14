import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { which } from "../../src/engine-native/exec.ts";
import { SkillFiles } from "../../src/skills/files.ts";
import {
  extractFrontmatter,
  type FrontmatterMapping,
  mappingField,
  readFrontmatter,
} from "../../src/skills/frontmatter.ts";
import {
  type Finding,
  frontFindings,
  NESTED_REFERENCES,
  scoreFolder,
  type ScoreRow,
} from "../../src/skills/guard.ts";
import { metadataUpstream } from "../../src/skills/rubric.ts";
import config from "./config.json" with { type: "json" };
import { type HeadingScan, scanHeadings } from "./markdownHeadings.ts";
import { findSkillByName, findSkillFiles, skillCandidateDirs, skillsDir } from "./pluginTree.ts";

export interface ScoreResult {
  readonly rows: ReadonlyArray<ScoreRow>;
  readonly failures: ReadonlyArray<string>;
}

const MAX_BODY_BYTES = 30_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const OMP_FRONTMATTER_KEYS = ["name", "description", "disable-model-invocation", "hide", "enabled"];
const FRONTMATTER_KEYS = [...OMP_FRONTMATTER_KEYS, "metadata"];
const METADATA_KEYS = ["updated", "upstream"];

const shown = (repoRoot: string, file: string): string =>
  relative(repoRoot, file).split(sep).join("/") || file;

export function checkSkillLayout(repoRoot: string): Array<string> {
  const root = skillsDir(repoRoot);
  return findSkillFiles(root)
    .filter((file) => relative(root, file).split(sep).length !== 2)
    .map((file) => `${shown(repoRoot, file)} is not at skills/<name>/SKILL.md`);
}

const kitFails = (finding: Finding, vendored: boolean): boolean =>
  finding.level === "fail" ||
  finding.rule === "description-length" ||
  (finding.rule === "use-when" && !vendored);

function docksErrors(frontmatter: FrontmatterMapping, vendored: boolean): Array<string> {
  const errors: Array<string> = [];
  const metadata = mappingField(frontmatter, "metadata");
  if (typeof frontmatter["name"] !== "string") {
    errors.push("frontmatter `name` must be set to the folder name");
  }
  for (const key of Object.keys(frontmatter)) {
    if (FRONTMATTER_KEYS.includes(key)) continue;
    errors.push(
      `frontmatter key \`${key}\` is not allowed; the allowed keys are the omp fields ${OMP_FRONTMATTER_KEYS.join(", ")}, and metadata`,
    );
  }
  for (const key of Object.keys(metadata ?? {})) {
    if (METADATA_KEYS.includes(key)) continue;
    errors.push(
      `metadata key \`${key}\` is not allowed; the allowed metadata keys are ${METADATA_KEYS.join(", ")}`,
    );
  }
  if (!vendored) {
    const updated = metadata?.["updated"];
    if (typeof updated !== "string" || !DATE_PATTERN.test(updated)) {
      errors.push("metadata.updated must be present in YYYY-MM-DD format");
    }
  }
  return errors;
}

function bodyBudgetErrors(body: string): Array<string> {
  const bytes = Buffer.byteLength(body);
  return bytes > MAX_BODY_BYTES
    ? [
        `body is ${bytes} bytes (cap: ${MAX_BODY_BYTES}, about 7500 tokens); move detail into references/`,
      ]
    : [];
}

function hasNestedReferences(skillDir: string): boolean {
  const referencesDir = join(skillDir, "references");
  try {
    if (!statSync(referencesDir).isDirectory()) return false;
  } catch {
    return false;
  }
  return readdirSync(referencesDir, { withFileTypes: true }).some((entry) => entry.isDirectory());
}

export function checkSkillFrontmatter(repoRoot: string): Array<string> {
  const root = skillsDir(repoRoot);
  const files = findSkillFiles(root);
  if (files.length === 0) return [`${shown(repoRoot, root)}: no SKILL.md files found`];
  const failures: Array<string> = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const front = readFrontmatter(content);
    const vendored = front.ok && metadataUpstream(front.value) !== undefined;
    const errors = frontFindings(dirname(file), content, Date.now())
      .filter((finding) => kitFails(finding, vendored))
      .map((finding) => finding.message);
    if (front.ok)
      errors.push(...docksErrors(front.value, vendored), ...bodyBudgetErrors(front.body));
    if (hasNestedReferences(dirname(file))) errors.push(NESTED_REFERENCES.message);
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
    const body = markdownBody(readFileSync(file, "utf8"));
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
  const root = skillsDir(repoRoot);
  const rows: Array<ScoreRow> = [];
  Effect.runSync(
    scoreFolder(root, nowMillis, (row) =>
      Effect.sync(() => {
        rows.push(row);
      }),
    ).pipe(Effect.provide(SkillFiles.layer)),
  );
  const candidates = skillCandidateDirs(root);
  const exempt = new Set(
    rows
      .filter(({ name }) => {
        const front = readFrontmatter(readFileSync(join(root, name, "SKILL.md"), "utf8"));
        return front.ok && metadataUpstream(front.value) !== undefined;
      })
      .map(({ name }) => name),
  );
  const failures = scoreFloorFailures({
    kind: "skill",
    rows,
    onDisk: candidates.map(({ name }) => name),
    floor,
    exempt,
  });
  return { rows, failures };
}
