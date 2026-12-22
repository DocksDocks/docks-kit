import { Effect } from "effect";

import { VERSION_PROBE_LIMIT_MS } from "../engine-native/deps";
import { refuse } from "./output";
import { PlanProcess, type ProcessOptions } from "./services";
import { GitError, type PlanRefusal } from "./types";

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

export const CHECKOUT_GIT_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(GIT_ENV).filter(([name]) => name !== "GIT_NO_LAZY_FETCH"),
);

const NO_PROGRAMS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
];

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

export const refusal = (reason: string, prefix: string): PlanRefusal =>
  refuse(`${prefix}${escapeControls(reason)}`);

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface GitSpawnOptions extends ProcessOptions {
  readonly noPrograms?: boolean;
}

export const gitSpawn = Effect.fn("plan.git.spawn")(function* (
  args: ReadonlyArray<string>,
  options: GitSpawnOptions = {},
) {
  const { noPrograms, ...processOptions } = options;
  const processes = yield* PlanProcess;
  return yield* processes.run(
    "git",
    noPrograms === true ? [...NO_PROGRAMS, ...args] : args,
    processOptions,
  );
});

export interface GitCommandOptions extends GitSpawnOptions {
  readonly allowNonZero?: boolean;
  readonly mapEnoent?: boolean;
}

export const gitCommand = Effect.fn("plan.git.command")(function* (
  args: ReadonlyArray<string>,
  label: string,
  options: GitCommandOptions = {},
) {
  const { allowNonZero, mapEnoent, ...spawnOptions } = options;
  const result = yield* gitSpawn(args, spawnOptions);
  if (mapEnoent !== false && result.error?.code === "ENOENT")
    return yield* new GitError({ message: "git is not installed or not on PATH" });
  if (result.error !== undefined)
    return yield* new GitError({ message: `git ${label} failed: ${result.error.message}` });
  if (allowNonZero !== true && result.status !== 0) {
    const encoding = spawnOptions.encoding ?? "utf8";
    const detail = (
      encoding === "latin1" ? Buffer.from(result.stderr, "latin1").toString("utf8") : result.stderr
    ).trim();
    return yield* new GitError({
      message: `git ${label} failed: ${detail || `exit ${result.status}`}`,
    });
  }
  return result;
});

export interface GitCallOptions {
  readonly prefix: string;
  readonly encoding?: "utf8" | "latin1";
  readonly accepted?: ReadonlyArray<number>;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: Uint8Array;
  readonly timeoutMs?: number;
}

export const gitResult = Effect.fn("plan.git.result")(function* (
  args: ReadonlyArray<string>,
  options: GitCallOptions,
) {
  const encoding = options.encoding ?? "utf8";
  const accepted = options.accepted ?? [0];
  const env = options.env ?? GIT_ENV;
  const result = yield* gitSpawn(args, {
    noPrograms: true,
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

export const runGit = Effect.fn("plan.git.run")(function* (
  args: ReadonlyArray<string>,
  options: GitCallOptions,
) {
  return (yield* gitResult(args, options)).stdout;
});

export const requireGit = Effect.fn("plan.git.require")(function* (
  minor: number,
  what: string,
  prefix: string,
) {
  const result = yield* gitResult(["--version"], {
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

export const gitBatchCheck = Effect.fn("plan.git.batchCheck")(function* (
  format: string,
  specs: ReadonlyArray<string>,
  options: GitCallOptions,
) {
  const input = Buffer.from(specs.map((spec) => `${spec}\n`).join(""), options.encoding ?? "utf8");
  const result = yield* gitResult(["cat-file", `--batch-check=${format}`], {
    ...options,
    input,
  });
  return result.stdout.split("\n");
});

export function parseCatFileBatchBlobs(output: string): Map<string, string> {
  const blobs = new Map<string, string>();
  let offset = 0;
  while (offset < output.length) {
    const newline = output.indexOf("\n", offset);
    if (newline < 0) break;
    const header = output.slice(offset, newline);
    offset = newline + 1;
    const parts = header.split(" ");
    if (parts.length !== 3) continue;
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) break;
    if (parts[1] === "blob") blobs.set(parts[0], output.slice(offset, offset + size));
    offset += size + 1;
  }
  return blobs;
}
