import { Effect } from "effect";

import { VERSION_PROBE_LIMIT_MS } from "../engine-native/deps";
import { refuse } from "./output";
import { PlanProcess } from "./services";
import { PlanRefusal } from "./types";

const PATHSPEC_ENV = [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
];

export const GIT_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries({
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
  }).filter(([name]) => !PATHSPEC_ENV.includes(name)),
);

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

const DISPOSITIONS_REFUSED = "dispositions: refused: ";

export const gateReason = (message: string): string =>
  message.startsWith(DISPOSITIONS_REFUSED) ? message.slice(DISPOSITIONS_REFUSED.length) : message;

export const refusal = (reason: string, prefix = DISPOSITIONS_REFUSED): PlanRefusal =>
  refuse(`${prefix}${escapeControls(reason)}`);
export const refused = (reason: string): never => {
  throw refusal(reason);
};

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const NO_PROGRAMS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
];

export interface GitCallOptions {
  readonly prefix?: string;
  readonly input?: Uint8Array;
  readonly timeoutMs?: number;
}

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
    timeoutMs: options.timeoutMs,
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

export const requireGit = Effect.fn("plan.gateGit.requireGit")(function* (
  minor: number,
  what: string,
  prefix?: string,
) {
  const result = yield* gitResult(["--version"], "utf8", [0], GIT_ENV, {
    prefix,
    timeoutMs: VERSION_PROBE_LIMIT_MS,
  });
  const version = result.stdout.trim();
  const found = /^git version (\d+)\.(\d+)/.exec(version);
  if (found === null || Number(found[1]) * 1000 + Number(found[2]) < 2000 + minor)
    return yield* refusal(
      `${what} needs Git 2.${minor} or later, and git reports ${version === "" ? "no version" : version}`,
      prefix,
    );
  return undefined;
});
