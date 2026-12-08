/**
 * Local folders of `docks-kit plan`: the `docks-review` folder of the git repository that holds the working directory,
 * and the private state folder for the temporary body files of gh writes.
 */
import os from "node:os";
import path from "node:path";

import { Effect } from "effect";

import { workingFolderBytes } from "./bytes";
import { PlanFiles, PlanProcess } from "./services";
import { GitError, PlanRefusal } from "./types";

/** The review folder that `git rev-parse --git-path docks-review` names, or why it names none. */
export type ReviewPath =
  | { readonly kind: "path"; readonly path: string }
  | { readonly kind: "empty" }
  | { readonly kind: "lost"; readonly cause: string };

/**
 * The review folder from the output of `git rev-parse --git-path docks-review`, as a byte string (one character per
 * byte): git prints the path as bytes, and the working folder is read as bytes, so a path that is not UTF-8 and a
 * path with a literal U+FFFD both keep their bytes. An absolute path does not need the working folder; a relative one
 * resolves from it. Each caller runs git its own way and words the refusals of `empty` and `lost`.
 */
export const reviewPath = Effect.fn("plan.reviewPath")(function* (printed: string) {
  // ASCII white space only: a trim of all white space would also cut the byte 0xa0 that ends a UTF-8 character.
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

/** The folder that `git rev-parse <args>` prints, resolved as `reviewPath` does, with the refusals of its callers. */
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

/** `git rev-parse --git-path docks-review`: the review folder of the worktree that holds the working directory. */
export const reviewDirectory = Effect.fn("plan.reviewDirectory")(function* () {
  return yield* gitFolder(["--git-path", "docks-review"]);
});

/**
 * The landing folder: `docks-review` in the common git folder, which every worktree of the repository shares, so that
 * the landing files of `land-check` and `land-confirm` outlive a removed worktree and read the same from any checkout.
 * In the main checkout it is the review folder.
 */
export const landingDirectory = Effect.fn("plan.landingDirectory")(function* () {
  const common = yield* gitFolder(["--path-format=absolute", "--git-common-dir"]);
  return path.join(common, "docks-review");
});

/** `$XDG_STATE_HOME/docks/plan` (default `~/.local/state/docks/plan`), created with mode 0700. */
export const stateDirectory = Effect.fn("plan.stateDirectory")(function* () {
  const files = yield* PlanFiles;
  const base =
    process.env["XDG_STATE_HOME"] ||
    path.join(process.env["HOME"] || os.homedir(), ".local", "state");
  const directory = path.join(base, "docks", "plan");
  yield* files.ensurePrivateDirectory(directory);
  return directory;
});
