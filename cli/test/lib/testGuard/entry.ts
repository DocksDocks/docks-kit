/**
 * The entry that the test-guard suites spawn: `docks-kit tests <words>` through the CLI test entry, as the skill suites
 * spawn `docks-kit skill`.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { outputText } from "../agentDocs/entry";
import { BUN_RUNTIME, cliEntry } from "../cliEntry";

/** The usage line, without its newline, of a malformed `docks-kit tests` command (exit 2). */
export const TESTS_USAGE = "usage: docks-kit tests guard <path>...";

export type TestsResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** Run `docks-kit tests <words>` in `options.cwd`. */
export function runTestsCli(
  words: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): TestsResult {
  // An entry that the environment names relative to the checkout must not resolve in the child's folder.
  const result = spawnSync(BUN_RUNTIME, [resolve(cliEntry()), "tests", ...words], {
    cwd: options.cwd,
    env: options.env,
  });
  if (result.error !== undefined) throw result.error;
  return {
    status: result.status,
    stdout: outputText(result.stdout),
    stderr: outputText(result.stderr),
  };
}
