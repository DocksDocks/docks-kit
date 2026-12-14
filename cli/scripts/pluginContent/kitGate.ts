import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { Effect } from "effect";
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
import { type MarkdownScan, markdownScans } from "./markdownScan.ts";
import {
  findSkillByName,
  findSkillFiles,
  pluginDir,
  skillCandidateDirs,
  skillsDir,
} from "./pluginTree.ts";
import { markdownFiles } from "./references.ts";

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
  finding.rule === "duplicate-key" ||
  (finding.rule === "use-when" && !vendored);

function docksErrors(frontmatter: FrontmatterMapping, vendored: boolean): Array<string> {
  const errors: Array<string> = [];
  const metadata = mappingField(frontmatter, "metadata");
  const name = frontmatter["name"];
  if (typeof name !== "string" || name.trim() === "") {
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
  let scans: Array<MarkdownScan>;
  try {
    scans = markdownScans(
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

interface SharedText {
  readonly name: string;
  readonly text: string;
  readonly variant: string;
  readonly files: ReadonlyArray<string>;
  readonly templates: ReadonlyArray<string>;
}

const CONTAINER_MARKERS = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?/gm;
const WHITESPACE_RUN = /\s+/g;

const spaced = (text: string): string => text.replace(WHITESPACE_RUN, " ");

const flowText = (text: string): string => spaced(text.replace(CONTAINER_MARKERS, ""));

export function checkSharedTexts(
  repoRoot: string,
  texts: ReadonlyArray<SharedText> = config.sharedTexts,
): Array<string> {
  const failures: Array<string> = [];
  const skills = skillsDir(repoRoot);
  const paths = markdownFiles(pluginDir(repoRoot), new Set()).sort();
  const sources = paths.map((file) => readFileSync(file, "utf8"));
  const scans = markdownScans([...sources, ...texts.map((entry) => entry.text)]);
  const shared = texts.map((entry, index) => ({
    name: entry.name,
    canonical: flowText(entry.text),
    rendered: spaced(scans[paths.length + index]!.prose).trim(),
    variant: new RegExp(entry.variant, "i"),
    files: new Set(entry.files.map((file) => join(skills, file))),
    templates: new Set(entry.templates.map((file) => join(skills, file))),
  }));
  paths.forEach((file, index) => {
    const text = flowText(sources[index]!);
    const prose = spaced(scans[index]!.prose);
    for (const { name, canonical, rendered, variant, files, templates } of shared) {
      if (files.has(file) && !prose.includes(rendered) && !prose.includes(canonical)) {
        failures.push(
          `${shown(repoRoot, file)}: lacks the ${name} outside a code block; write the ${name} text of config.json sharedTexts verbatim`,
        );
      }
      if (templates.has(file) && !text.includes(canonical)) {
        failures.push(
          `${shown(repoRoot, file)}: lacks the ${name} in its template; write the ${name} text of config.json sharedTexts verbatim`,
        );
      }
      if (variant.test(text.split(canonical).join(" "))) {
        failures.push(
          `${shown(repoRoot, file)}: states the ${name} in its own words; write the ${name} text of config.json sharedTexts verbatim`,
        );
      }
    }
  });
  for (const { name, files, templates } of shared) {
    for (const file of [...files, ...templates]) {
      if (!existsSync(file)) {
        failures.push(
          `config.json sharedTexts: the ${name} names ${shown(repoRoot, file)}, which does not exist`,
        );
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
    const extracted = extractFrontmatter(readFileSync(file, "utf8"));
    const body = extracted.ok ? extracted.body : "";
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
