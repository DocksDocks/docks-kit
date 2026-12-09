import os from "node:os";
import path from "node:path";

import { Effect } from "effect";

import { workingFolderBytes } from "./bytes";
import { PlanFiles, PlanProcess } from "./services";
import { GitError, PlanRefusal } from "./types";

type ReviewPath =
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "empty" }
  | { readonly kind: "lost"; readonly cause: string };

export const reviewPath = Effect.fn("plan.reviewPath")(function* (printed: string) {
  const gitPath = printed.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "");
  if (!gitPath) {
    const empty: ReviewPath = { kind: "empty" };
    return empty;
  }
  if (path.isAbsolute(gitPath)) {
    const absolute: ReviewPath = { kind: "path", path: path.resolve(gitPath) };
    return absolute;
  }
  const working = yield* workingFolderBytes();
  const resolved: ReviewPath = working.ok
    ? { kind: "path", path: path.resolve(working.value, gitPath) }
    : { kind: "lost", cause: working.cause };
  return resolved;
});

const gitFolder = Effect.fn("plan.gitFolder")(function* (args: ReadonlyArray<string>) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", ["rev-parse", ...args], { encoding: "latin1" });
  if (result.error?.code === "ENOENT")
    return yield* new GitError({ message: "git is not installed or not on PATH" });
  if (result.error)
    return yield* new GitError({ message: `git rev-parse failed: ${result.error.message}` });
  if (result.status !== 0) {
    const detail = Buffer.from(result.stderr, "latin1").toString("utf8").trim();
    return yield* new GitError({
      message: `git rev-parse failed: ${detail || `exit ${result.status}`}`,
    });
  }
  const resolved = yield* reviewPath(result.stdout);
  switch (resolved.kind) {
    case "path":
      return resolved.path;
    case "empty":
      return yield* new GitError({ message: "git rev-parse failed: empty git path" });
    case "lost":
      return yield* new PlanRefusal({ message: resolved.cause });
  }
});

export const reviewDirectory = Effect.fn("plan.reviewDirectory")(function* () {
  return yield* gitFolder(["--git-path", "docks-review"]);
});

export const landingDirectory = Effect.fn("plan.landingDirectory")(function* () {
  const common = yield* gitFolder(["--path-format=absolute", "--git-common-dir"]);
  return path.join(common, "docks-review");
});

export const stateDirectory = Effect.fn("plan.stateDirectory")(function* () {
  const files = yield* PlanFiles;
  const base =
    process.env["XDG_STATE_HOME"] ||
    path.join(process.env["HOME"] || os.homedir(), ".local", "state");
  const directory = path.join(base, "docks", "plan");
  yield* files.ensurePrivateDirectory(directory);
  return directory;
});
