import { isAbsolute, join, relative, resolve } from "node:path";

import { Effect, FileSystem, Option } from "effect";

import { kitCacheDir } from "../engine-native/cachePaths";
import { errnoCode } from "../engine-native/errorText";
import { nodeError } from "../engine-native/fileText";
import { isSameOrInside } from "../engine-native/scratch";
import {
  checkFailed,
  CWD_READ_CONCURRENCY,
  IN_USE,
  PROCESS_LIST_UNAVAILABLE,
  TidyCheckFailed,
  type AgentRoots,
  type TidyCache,
  type TidyInputs,
} from "./types";

export function agentWorktreeRoot(home: string, env: NodeJS.ProcessEnv): string {
  const xdg = env["XDG_DATA_HOME"];
  const dataHome =
    xdg !== undefined && xdg !== "" && isAbsolute(xdg) ? xdg : join(home, ".local", "share");
  return join(dataHome, "agent-worktrees");
}

export function tidyLogPath(home: string): string {
  return join(kitCacheDir(home), "tidy.log");
}

export const normalizePath = Effect.fnUntraced(function* (path: string, cache?: TidyCache) {
  const resolved = resolve(path);
  const compute = () =>
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
    );
  if (cache === undefined) return yield* compute();
  return yield* cache.realPath.getOrCompute(resolved, compute);
});

export const normalizeUniquePaths = Effect.fnUntraced(function* (
  paths: ReadonlyArray<string>,
  cache?: TidyCache,
) {
  const unique = [...new Set(paths)];
  const normalized = yield* Effect.forEach(unique, (path) => normalizePath(path, cache), {
    concurrency: CWD_READ_CONCURRENCY,
  });
  return [...new Set(normalized)];
});

export const agentRoots = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  cache?: TidyCache,
): Effect.fn.Return<AgentRoots, never, FileSystem.FileSystem> {
  const home = yield* normalizePath(inputs.home, cache);
  const notes: Array<string> = [];
  const guard = Effect.fnUntraced(function* (root: string) {
    const path = yield* normalizePath(root, cache);
    if (!isSameOrInside(path, home)) return path;
    notes.push(`refusing root ${path}: it contains the home directory`);
    return undefined;
  });
  return {
    worktreeRoot: yield* guard(inputs.worktreeRoot),
    scratchRoot: yield* guard(inputs.scratchRoot),
    home,
    notes,
  };
});

export const lstatOrUndefined = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(Effect.orElseSucceed(() => undefined));
});

export const sortedEntries = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readDirectory(directory).pipe(
    Effect.map((names) => names.sort()),
    Effect.orElseSucceed((): Array<string> => []),
  );
});

export const lstatIfPresent = Effect.fnUntraced(function* (
  path: string,
  absent: ReadonlyArray<string> = ["ENOENT", "ENOTDIR"],
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.catchTag("PlatformError", (error) => {
      const code = errnoCode(nodeError(error));
      return code !== undefined && absent.includes(code)
        ? Effect.undefined
        : Effect.fail(checkFailed(path, error));
    }),
  );
});

export function mtimeOf(
  path: string,
  info: { readonly mtime: Option.Option<Date> },
): Effect.Effect<number, TidyCheckFailed> {
  return Option.match(info.mtime, {
    onNone: () =>
      Effect.fail(new TidyCheckFailed({ message: `cannot check ${path}: no modification time` })),
    onSome: (mtime) => Effect.succeed(mtime.getTime()),
  });
}

export const latestMtime = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
  let latest: number | undefined;
  for (const path of paths) {
    const stats = yield* lstatIfPresent(path);
    if (stats === undefined) continue;
    const mtime = yield* mtimeOf(path, stats);
    if (latest === undefined || mtime > latest) latest = mtime;
  }
  return latest;
});

export const entryActivity = Effect.fnUntraced(function* (path: string) {
  const stats = yield* lstatIfPresent(path, ["ENOENT"]);
  if (stats === undefined) return undefined;
  const entryMtime = yield* mtimeOf(path, stats);
  if (stats.type !== "Directory") return entryMtime;
  const fs = yield* FileSystem.FileSystem;
  const children = yield* fs
    .readDirectory(path)
    .pipe(Effect.mapError((error) => checkFailed(path, error)));
  const latest = yield* latestMtime(children.map((entry) => join(path, entry)));
  const again = yield* lstatIfPresent(path);
  if (
    again === undefined ||
    (yield* mtimeOf(path, again)) !== entryMtime ||
    Option.getOrUndefined(again.ino) !== Option.getOrUndefined(stats.ino)
  ) {
    return yield* new TidyCheckFailed({
      message: `cannot check ${path}: changed during the check`,
    });
  }
  return latest === undefined || latest < entryMtime ? entryMtime : latest;
});

export function scratchEntryOf(scratchRoot: string | undefined, path: string): string | undefined {
  if (scratchRoot === undefined || !isSameOrInside(scratchRoot, path)) return undefined;
  const [first] = relative(scratchRoot, path).split(/[\\/]/);
  return first === undefined || first === "" ? undefined : join(scratchRoot, first);
}

export const scratchEntryActivity = Effect.fnUntraced(function* (path: string) {
  if ((yield* lstatIfPresent(path))?.type === "SymbolicLink") return "symbolic link" as const;
  return yield* entryActivity(path);
});

export function inUseReason(
  path: string,
  inUse: ReadonlyArray<string> | undefined,
): string | undefined {
  if (inUse === undefined) return PROCESS_LIST_UNAVAILABLE;
  return inUse.some((cwd) => isSameOrInside(path, cwd)) ? IN_USE : undefined;
}
