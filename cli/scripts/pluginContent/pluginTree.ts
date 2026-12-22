import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { SkillFiles } from "../../src/skills/files.ts";
import { walkSkillFiles } from "../../src/skills/guard.ts";
import config from "./config.json" with { type: "json" };

export const SKIPPED_PATHS: ReadonlyArray<string> = ["cli/dist", "cli/dist-test"];

export const pluginDir = (repoRoot: string): string => join(repoRoot, config.pluginDir);

export const skillsDir = (repoRoot: string): string => join(pluginDir(repoRoot), "skills");

export const agentsDir = (repoRoot: string): string => join(pluginDir(repoRoot), "agents");

export const findSkillFiles = (root: string): Array<string> =>
  Effect.runSync(walkSkillFiles(root).pipe(Effect.provide(SkillFiles.layer)));

export interface SkillDir {
  readonly name: string;
  readonly dir: string;
  readonly file: string;
}

export function skillCandidateDirs(root: string): Array<SkillDir> {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .map((name) => ({ name, dir: join(root, name), file: join(root, name, "SKILL.md") }))
    .filter(({ dir }) => statSync(dir).isDirectory());
}

export const findSkillByName = (root: string, name: string): string | null =>
  findSkillFiles(root).find((file) => basename(dirname(file)) === name) ?? null;
