import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import config from "./pluginContent/config.json" with { type: "json" };
import {
  type FrontmatterMapping,
  mappingField,
  readFrontmatter,
} from "../src/skills/frontmatter.ts";
import {
  BASE_REF,
  changedFiles,
  commitUtcDate,
  mergeBaseWithMain,
  objectTexts,
  uncommittedPaths,
} from "./baseDiff.ts";

const SKILLS_DIR = `${config.pluginDir}/skills`;
const SKILL_FOLDER_FILE = new RegExp(
  `^${SKILLS_DIR.replaceAll(".", "\\.")}/([^/]+)/(?:SKILL\\.md$|references/|scripts/|assets/)`,
);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CHECK_NAME = "skill date check";
const REPAIR = "run bun run regen";

interface DatedSkill {
  readonly name: string;
  readonly file: string;
  readonly updated: string | undefined;
  readonly baseUpdated: string | undefined;
}

interface UndatedSkill extends DatedSkill {
  readonly problem: string;
}

interface UndatedSkills {
  readonly baseDate: string;
  readonly skills: ReadonlyArray<UndatedSkill>;
}

type FutureLimit = { readonly from: "head" } | { readonly from: "writer"; readonly today: string };

export interface StampResult {
  readonly dated: ReadonlyArray<string>;
  readonly failures: ReadonlyArray<string>;
}

const DAY_MS = 86_400_000;
const utcDate = (millis: number): string => new Date(millis).toISOString().slice(0, 10);
const latestDate = (today: string): string => utcDate(Date.parse(`${today}T00:00:00Z`) + DAY_MS);

function isCalendarDate(value: string): boolean {
  const millis = Date.parse(`${value}T00:00:00Z`);
  return DATE.test(value) && !Number.isNaN(millis) && utcDate(millis) === value;
}

function frontmatterOf(text: string): FrontmatterMapping | undefined {
  const read = readFrontmatter(text);
  return read.ok && read.duplicateKeys.length === 0 ? read.value : undefined;
}

function updatedOf(text: string | undefined): string | undefined {
  const frontmatter = text === undefined ? undefined : frontmatterOf(text);
  const value = frontmatter === undefined ? undefined : mappingField(frontmatter, "metadata");
  const updated = value?.["updated"];
  return typeof updated === "string" && isCalendarDate(updated) ? updated : undefined;
}

function dateProblem(
  updated: string | undefined,
  baseUpdated: string | undefined,
  baseDate: string,
  latest: string | undefined,
): string | undefined {
  if (updated === undefined) return "is missing or not a real YYYY-MM-DD date";
  if (latest !== undefined && updated > latest) {
    return `"${updated}" is in the future, later than ${latest}`;
  }
  if (baseUpdated === undefined || updated > baseUpdated) return undefined;
  if (updated === baseUpdated && updated >= baseDate) return undefined;
  return `"${updated}" is not later than "${baseUpdated}" there`;
}

function skillNameOf(path: string): string | undefined {
  return SKILL_FOLDER_FILE.exec(path)?.[1];
}

function latestDateOf(root: string, limit: FutureLimit): (name: string) => string | undefined {
  if (limit.from === "writer") {
    const latest = latestDate(limit.today);
    return () => latest;
  }
  const latest = latestDate(commitUtcDate(root, "HEAD"));
  const uncommitted = new Set(uncommittedPaths(root, SKILLS_DIR).map(skillNameOf));
  return (name) => (uncommitted.has(name) ? undefined : latest);
}

function undatedSkills(
  root: string,
  limit: FutureLimit,
): { readonly problem: string } | UndatedSkills {
  const mergeBase = mergeBaseWithMain(root, CHECK_NAME);
  if (!mergeBase.ok) return { problem: mergeBase.problem };
  const baseDate = commitUtcDate(root, mergeBase.commit);
  const latestFor = latestDateOf(root, limit);
  const names = new Set<string>();
  const entries = changedFiles(root, mergeBase.commit, {
    untracked: (path) => SKILL_FOLDER_FILE.test(path),
    pathspec: SKILLS_DIR,
  });
  for (const { basePath, path } of entries) {
    for (const changed of [basePath, path]) {
      const name = skillNameOf(changed);
      if (name !== undefined) names.add(name);
    }
  }
  const present = [...names]
    .sort()
    .map((name) => ({ name, file: `${SKILLS_DIR}/${name}/SKILL.md` }))
    .filter(({ file }) => existsSync(join(root, file)));
  const baseTexts = objectTexts(
    root,
    present.map(({ file }) => `${mergeBase.commit}:${file}`),
  );
  const skills = present.flatMap(({ name, file }) => {
    const updated = updatedOf(readFileSync(join(root, file), "utf8"));
    const baseUpdated = updatedOf(baseTexts.get(`${mergeBase.commit}:${file}`));
    const problem = dateProblem(updated, baseUpdated, baseDate, latestFor(name));
    return problem === undefined ? [] : [{ name, file, updated, baseUpdated, problem }];
  });
  return { baseDate, skills };
}

export function skillDateFindings(root: string): ReadonlyArray<string> {
  const undated = undatedSkills(root, { from: "head" });
  if ("problem" in undated) return [undated.problem];
  return undated.skills.map(
    ({ name, file, problem }) =>
      `${file}: the folder of the skill ${name} differs from the merge base with ${BASE_REF} (committed on ${undated.baseDate}), but its metadata.updated ${problem}; ${REPAIR}`,
  );
}

function withoutUpdated(frontmatter: FrontmatterMapping): FrontmatterMapping {
  const { metadata: _metadata, ...rest } = frontmatter;
  const { updated: _updated, ...others } = mappingField(frontmatter, "metadata") ?? {};
  return Object.keys(others).length === 0 ? rest : { ...rest, metadata: others };
}

function withDate(text: string, today: string): string {
  const lines = text.split("\n");
  const close = lines.indexOf("---", 1);
  const entry = `updated: "${today}"`;
  const start = lines.findIndex(
    (line, index) => index > 0 && index < close && /^metadata:[ \t]*$/.test(line),
  );
  if (start === -1) {
    return [...lines.slice(0, close), "metadata:", `  ${entry}`, ...lines.slice(close)].join("\n");
  }
  let end = start + 1;
  while (end < close && /^(?:[ \t]|$)/.test(lines[end] ?? "")) end += 1;
  const children = lines
    .slice(start + 1, end)
    .map((line, offset) => ({ line, index: start + 1 + offset }))
    .filter(({ line }) => line.trim() !== "" && !line.trim().startsWith("#"));
  const indent = /^ +/.exec(children[0]?.line ?? "")?.[0] ?? "  ";
  const existing = children.find(({ line }) => line.startsWith(`${indent}updated:`));
  const out = [...lines];
  if (existing === undefined) out.splice(start + 1, 0, `${indent}${entry}`);
  else out[existing.index] = `${indent}${entry}`;
  return out.join("\n");
}

function stamp(root: string, file: string, today: string): string | undefined {
  const path = join(root, file);
  const original = readFileSync(path, "utf8");
  const before = frontmatterOf(original);
  const refusal = `${file}: cannot set metadata.updated with a line edit; set it to "${today}" by hand`;
  if (before === undefined) return refusal;
  const edited = withDate(original, today);
  const after = frontmatterOf(edited);
  if (
    after === undefined ||
    updatedOf(edited) !== today ||
    !isDeepStrictEqual(withoutUpdated(after), withoutUpdated(before))
  ) {
    return refusal;
  }
  writeFileSync(path, edited);
  return undefined;
}

export function stampSkillDates(root: string, today: string = utcDate(Date.now())): StampResult {
  const latest = latestDate(today);
  const undated = undatedSkills(root, { from: "writer", today });
  if ("problem" in undated) return { dated: [], failures: [undated.problem] };
  const dated: Array<string> = [];
  const failures: Array<string> = [];
  for (const { name, file, baseUpdated } of undated.skills) {
    if (dateProblem(today, baseUpdated, undated.baseDate, latest) !== undefined) {
      failures.push(
        `${file}: metadata.updated is "${String(baseUpdated)}" at the merge base with ${BASE_REF}, so today's date "${today}" cannot pass the skill date check; correct that date on ${BASE_REF} first`,
      );
      continue;
    }
    const refusal = stamp(root, file, today);
    const after = updatedOf(readFileSync(join(root, file), "utf8"));
    const problem = dateProblem(after, baseUpdated, undated.baseDate, latest);
    if (refusal !== undefined) failures.push(refusal);
    else if (problem !== undefined) {
      failures.push(`${file}: after the write, metadata.updated ${problem}; set it by hand`);
    } else dated.push(name);
  }
  return { dated, failures };
}

if (import.meta.main) {
  const USAGE = "usage: bun cli/scripts/skill-dates.ts [--write]";
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--write")) {
    console.error(USAGE);
    process.exit(2);
  }
  const root = resolve(import.meta.dirname, "..", "..");

  if (args.includes("--write")) {
    const { dated, failures } = stampSkillDates(root);
    for (const name of dated) console.log(`dated ${name}`);
    for (const failure of failures) console.error(failure);
    process.exit(failures.length === 0 ? 0 : 1);
  }
  const findings = skillDateFindings(root);
  for (const finding of findings) console.error(finding);
  process.exit(findings.length === 0 ? 0 : 1);
}
