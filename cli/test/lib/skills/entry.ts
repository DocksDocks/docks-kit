import { spawnSync } from "node:child_process";

import { BUN_RUNTIME, type CliRunOptions, outputText } from "../cliEntry";

/** The command of `docks-kit skill <command>`. */
export type SkillCommand = "guard" | "score";

/** The usage line, without its newline, of `guard` without a skill folder (exit 2). */
export const GUARD_USAGE = "usage: docks-kit skill guard [--strict] <skill-dir|skills-root> ...";

/** The usage line, without its newline, of a run without a command or with an unknown one (exit 2). */
export const SKILL_USAGE =
  "usage: docks-kit skill guard [--strict] <dir>... | score [--per-file] [root]";

/**
 * The stderr that the runtime writes in `options.cwd` on its own, at a point that its event loop picks: what `bun -e 0`
 * writes there, such as Bun's parse error for an invalid `package.json` in that folder or a parent folder. It is empty
 * when the runtime writes no text of its own.
 */
export function runtimeStderr(options: CliRunOptions): string {
  const result = spawnSync(BUN_RUNTIME, ["-e", "0"], { cwd: options.cwd, env: options.env });
  if (result.error !== undefined) throw result.error;
  return outputText(result.stderr);
}
