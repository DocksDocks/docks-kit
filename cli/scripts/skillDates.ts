import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import config from "../src/skills/config.json" with { type: "json" };
import {
  extractFrontmatter,
  type FrontmatterMapping,
  mappingField,
  parseFrontmatter,
} from "../src/skills/frontmatter.ts";
import {
  BASE_REF,
  changedFiles,
  commitUtcDate,
  mergeBaseWithMain,
  objectTexts,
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

interface UndatedSkills {
  readonly baseDate: string;
  readonly skills: ReadonlyArray<DatedSkill>;
}

export interface StampResult {
  readonly dated: ReadonlyArray<string>;
  readonly failures: ReadonlyArray<string>;
}

function frontmatterOf(text: string): FrontmatterMapping | undefined {
  const extracted = extractFrontmatter(text);
  if (!extracted.ok) return undefined;
  const parsed = parseFrontmatter(extracted.text);
  return parsed.ok ? parsed.value : undefined;
}

function updatedOf(text: string | undefined): string | undefined {
  const frontmatter = text === undefined ? undefined : frontmatterOf(text);
  const value = frontmatter === undefined ? undefined : mappingField(frontmatter, "metadata");
  const updated = value?.["updated"];
  return typeof updated === "string" && DATE.test(updated) ? updated : undefined;
}

function isDated({ updated, baseUpdated }: DatedSkill, baseDate: string): boolean {
  if (updated === undefined) return false;
  if (baseUpdated === undefined || updated > baseUpdated) return true;
  return updated === baseUpdated && updated >= baseDate;
}

function undatedSkills(root: string): { readonly problem: string } | UndatedSkills {
  const mergeBase = mergeBaseWithMain(root, CHECK_NAME);
  if (!mergeBase.ok) return { problem: mergeBase.problem };
  const baseDate = commitUtcDate(root, mergeBase.commit);
  const names = new Set<string>();
  const entries = changedFiles(root, mergeBase.commit, {
    untracked: (path) => SKILL_FOLDER_FILE.test(path),
    pathspec: SKILLS_DIR,
  });
  for (const { basePath, path } of entries) {
    for (const changed of [basePath, path]) {
      const name = SKILL_FOLDER_FILE.exec(changed)?.[1];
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
  const skills = present
    .map(({ name, file }) => ({
      name,
      file,
      updated: updatedOf(readFileSync(join(root, file), "utf8")),
      baseUpdated: updatedOf(baseTexts.get(`${mergeBase.commit}:${file}`)),
    }))
    .filter((skill) => !isDated(skill, baseDate));
  return { baseDate, skills };
}

export function skillDateFindings(root: string): ReadonlyArray<string> {
  const undated = undatedSkills(root);
  if ("problem" in undated) return [undated.problem];
  return undated.skills.map(
    ({ name, file, updated, baseUpdated }) =>
      `${file}: the folder of the skill ${name} differs from the merge base with ${BASE_REF} (committed on ${undated.baseDate}), but its metadata.updated ${updated === undefined ? "is missing or not a YYYY-MM-DD date" : `"${updated}" is not later than "${baseUpdated}" there`}; ${REPAIR}`,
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

export function stampSkillDates(
  root: string,
  today: string = new Date().toISOString().slice(0, 10),
): StampResult {
  const undated = undatedSkills(root);
  if ("problem" in undated) return { dated: [], failures: [undated.problem] };
  const dated: Array<string> = [];
  const failures: Array<string> = [];
  for (const { name, file } of undated.skills) {
    const failure = stamp(root, file, today);
    if (failure === undefined) dated.push(name);
    else failures.push(failure);
  }
  return { dated, failures };
}
