import { spawnSync } from "node:child_process";
import { devNull } from "node:os";

const GIT_ISOLATION: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  LC_ALL: "C",
};

export const isGitVariable = (key: string): boolean => key.startsWith("GIT_");

export function gitEnv(
  overrides: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries({ ...base, ...GIT_ISOLATION, ...overrides })) {
    const inherited = !(key in GIT_ISOLATION) && !(key in overrides);
    if (value !== undefined && !(inherited && isGitVariable(key))) env[key] = value;
  }
  return env;
}

export function git(
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = gitEnv(),
): string {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
  }
  return result.stdout;
}
