/**
 * The git calls and refusals of the disposition gate (contract, Disposition gate): every git call runs with no
 * filesystem monitor and no hook, takes no optional lock, fetches no missing object, and refuses on any stderr byte;
 * a refusal prints `dispositions: refused: <reason>` with control characters escaped.
 */
import { Effect } from "effect";

import { refuse } from "./output";
import { PlanProcess } from "./services";
import { PlanRefusal } from "./types";

// The environment of each git call of the helper: git reads no replacement object, so the reviewed head names the
// tree that the checkout check compares with, and no inherited pathspec mode changes what a listing covers.
const PATHSPEC_ENV = [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
];
// Git takes no optional lock and so writes no index refresh or cache update for a read of the gate, and it fetches no
// missing object of a partial clone: a missing object fails the call.
export const GIT_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries({
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
  }).filter(([name]) => !PATHSPEC_ENV.includes(name)),
);

// A control character of a file name or of a results line, printed as `\xNN` so that it cannot drive the terminal.
export function escapeControls(text: string): string {
  let escaped = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    escaped +=
      code < 0x20 || (code >= 0x7f && code <= 0x9f)
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : char;
  }
  return escaped;
}

/** The start of each refusal of the gate; `land-check` names only the reason after it. */
export const DISPOSITIONS_REFUSED = "dispositions: refused: ";
/** The reason of a refusal `message`: the text after `DISPOSITIONS_REFUSED` when it starts so, else all of it. */
export const gateReason = (message: string): string =>
  message.startsWith(DISPOSITIONS_REFUSED) ? message.slice(DISPOSITIONS_REFUSED.length) : message;
/** A refusal of a command: `prefix`, the gate's by default, and the reason with control characters escaped. */
export const refusal = (reason: string, prefix = DISPOSITIONS_REFUSED): PlanRefusal =>
  refuse(`${prefix}${escapeControls(reason)}`);
export const refused = (reason: string): never => {
  throw refusal(reason);
};

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// The settings of every git call of the gate: no filesystem monitor and no hook runs, so the gate starts no program
// of the repository (D16).
const NO_PROGRAMS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
];

/** The refusal prefix of a git call and the bytes that it gets on stdin. */
export interface GitCallOptions {
  readonly prefix?: string;
  readonly input?: Uint8Array;
}

/**
 * A git call whose exit status is one of `accepted` and whose stderr is empty, or a refusal that names the call and its
 * last error line or its diagnostic, after `options.prefix` (the gate's by default). Every call runs with
 * `NO_PROGRAMS`; `env` is the environment of the child, and the gate never changes its own; `options.input` is the
 * stdin of the child.
 */
export const gitResult = Effect.fn("plan.gateGit.gitResult")(function* (
  args: ReadonlyArray<string>,
  encoding: "utf8" | "latin1",
  accepted: ReadonlyArray<number>,
  env: NodeJS.ProcessEnv = GIT_ENV,
  options: GitCallOptions = {},
) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", [...NO_PROGRAMS, ...args], {
    env,
    encoding,
    input: options.input,
  });
  const stderr = Buffer.from(result.stderr, encoding).toString("utf8");
  if (result.error !== undefined || result.status === null || !accepted.includes(result.status)) {
    const detail =
      result.error?.message ??
      stderr
        .split("\n")
        .filter((line) => line.trim() !== "")
        .at(-1) ??
      `exit ${result.status}`;
    return yield* refusal(`git ${args.join(" ")} failed: ${detail.trim()}`, options.prefix);
  }
  // Any stderr byte, a lone line break included, is a diagnostic, so no warning passes with a result.
  if (stderr.length > 0) {
    const line =
      stderr
        .split("\n")
        .find((entry) => entry.trim() !== "")
        ?.trim() ?? stderr;
    return yield* refusal(`git ${args.join(" ")} reported: ${line}`, options.prefix);
  }
  return result;
});

export const runGit = Effect.fn("plan.gateGit.runGit")(function* (
  args: ReadonlyArray<string>,
  encoding: "utf8" | "latin1" = "utf8",
  prefix?: string,
) {
  return (yield* gitResult(args, encoding, [0], GIT_ENV, { prefix })).stdout;
});

/**
 * Refuse, after `prefix`, a Git older than 2.`minor`, before any other git call: `what` names the command that needs
 * it. Git 2.45 is the first that honors `GIT_NO_LAZY_FETCH`; an older Git could fetch a missing object of a partial
 * clone during a read.
 */
export const requireGit = Effect.fn("plan.gateGit.requireGit")(function* (
  minor: number,
  what: string,
  prefix?: string,
) {
  const version = (yield* runGit(["--version"], "utf8", prefix)).trim();
  const found = /^git version (\d+)\.(\d+)/.exec(version);
  if (found === null || Number(found[1]) * 1000 + Number(found[2]) < 2000 + minor)
    return yield* refusal(
      `${what} needs Git 2.${minor} or later, and git reports ${version === "" ? "no version" : version}`,
      prefix,
    );
});
