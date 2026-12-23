import { basename, dirname, join, resolve } from "node:path";

import { Cause, Effect, type FileSystem, Option } from "effect";

import type { ProcessStopFailed } from "../engine-native/exec";
import { readTextKeepingBom } from "../engine-native/fileText";
import { isSameOrInside } from "../engine-native/scratch";
import {
  agentRoots,
  inUseReason,
  latestMtime,
  lstatIfPresent,
  lstatOrUndefined,
  mtimeOf,
  normalizePath,
  sortedEntries,
} from "./fs";
import {
  causeMessage,
  CWD_READ_CONCURRENCY,
  firstLine,
  hours,
  WORKTREE_IDLE_MS,
  type AgentRoots,
  type GitLocation,
  type TidyCache,
  type TidyFailure,
  type TidyHost,
  type TidyInputs,
  type TidyKept,
  type WorktreeCandidate,
  type WorktreeEntry,
  type WorktreeListing,
} from "./types";

const adminDirectory = Effect.fnUntraced(function* (worktree: string, cache?: TidyCache) {
  const text = yield* readTextKeepingBom(join(worktree, ".git")).pipe(Effect.option);
  if (Option.isNone(text) || !text.value.startsWith("gitdir: ")) return undefined;
  return yield* normalizePath(resolve(worktree, text.value.slice("gitdir: ".length).trim()), cache);
});

const scanWorktreeRoot = Effect.fnUntraced(function* (root: string, cache?: TidyCache) {
  const candidates: Array<WorktreeCandidate> = [];
  const kept: Array<TidyKept> = [];
  const visit = (
    directory: string,
    depth: number,
  ): Effect.Effect<void, never, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      for (const entry of yield* sortedEntries(directory)) {
        const path = join(directory, entry);
        if ((yield* lstatOrUndefined(path))?.type !== "Directory") continue;
        const marker = yield* lstatOrUndefined(join(path, ".git"));
        if (marker === undefined) {
          if (depth === 0) yield* visit(path, 1);
          continue;
        }
        const admin = marker.type === "File" ? yield* adminDirectory(path, cache) : undefined;
        if (admin === undefined)
          kept.push({ subject: `directory ${path}`, reason: "not a linked worktree" });
        else candidates.push({ path, admin });
      }
    });
  yield* visit(root, 0);
  return { candidates, kept };
});

function parseWorktreeList(
  stdout: string,
  cache?: TidyCache,
): Effect.Effect<Array<WorktreeEntry>, never, FileSystem.FileSystem> {
  const blocks = stdout
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter((line) => line !== ""))
    .filter((lines) => lines.length > 0 && lines[0].startsWith("worktree "));
  return Effect.forEach(
    blocks,
    (lines) =>
      normalizePath(lines[0].slice("worktree ".length), cache).pipe(
        Effect.map((path) => ({
          path,
          prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
          branch: lines.find((line) => line.startsWith("branch "))?.slice("branch ".length),
        })),
      ),
    { concurrency: CWD_READ_CONCURRENCY },
  );
}

export const repositoryWorktrees = Effect.fnUntraced(function* (
  repo: string,
  host: TidyHost,
  cache?: TidyCache,
) {
  const compute = () =>
    Effect.gen(function* () {
      const result = yield* host.git(["-C", repo, "worktree", "list", "--porcelain"]);
      return result.code === 0 ? yield* parseWorktreeList(result.stdout, cache) : undefined;
    });
  if (cache === undefined) return yield* compute();
  const key = yield* normalizePath(repo, cache);
  return yield* cache.worktreeList.getOrCompute(key, compute);
});

export const listWorktreeCandidates = Effect.fnUntraced(function* (
  inputs: TidyInputs,
  host: TidyHost,
  cache?: TidyCache,
  resolvedRoots?: AgentRoots,
): Effect.fn.Return<WorktreeListing, ProcessStopFailed, FileSystem.FileSystem> {
  const compute = () =>
    Effect.gen(function* () {
      if (inputs.repo !== undefined) {
        const entries = yield* repositoryWorktrees(inputs.repo, host, cache);
        if (entries === undefined) {
          return {
            candidates: [],
            kept: [],
            notes: [`git worktree list failed in ${inputs.repo}`],
          };
        }
        const candidates = yield* Effect.forEach(
          entries.slice(1).filter((entry) => !entry.prunable),
          (entry) =>
            adminDirectory(entry.path, cache).pipe(
              Effect.map((admin) => ({ path: entry.path, admin })),
            ),
          { concurrency: CWD_READ_CONCURRENCY },
        );
        return { candidates, kept: [], notes: [] };
      }
      const root = (resolvedRoots ?? (yield* agentRoots(inputs, cache))).worktreeRoot;
      if (root === undefined) return { candidates: [], kept: [], notes: [] };
      if ((yield* lstatOrUndefined(root))?.type !== "Directory") {
        return { candidates: [], kept: [], notes: [`worktree root ${root} does not exist`] };
      }
      return { ...(yield* scanWorktreeRoot(root, cache)), notes: [] };
    });
  if (cache === undefined) return yield* compute();
  const key =
    inputs.repo !== undefined
      ? `repo:${yield* normalizePath(inputs.repo, cache)}`
      : `root:${yield* normalizePath(inputs.worktreeRoot, cache)}`;
  return yield* cache.worktreeListing.getOrCompute(key, compute);
});

export const defaultBranchRef = Effect.fnUntraced(function* (
  directory: string,
  host: TidyHost,
  cache?: TidyCache,
  cacheKey?: string,
): Effect.fn.Return<string | undefined, ProcessStopFailed, FileSystem.FileSystem> {
  const compute = () =>
    Effect.gen(function* () {
      const symbolic = yield* host.git([
        "-C",
        directory,
        "symbolic-ref",
        "--quiet",
        "refs/remotes/origin/HEAD",
      ]);
      const refs = ["refs/remotes/origin/main", "refs/remotes/origin/master"];
      if (symbolic.code === 0 && symbolic.stdout.trim() !== "")
        refs.unshift(symbolic.stdout.trim());
      for (const ref of refs) {
        const verify = yield* host.git([
          "-C",
          directory,
          "rev-parse",
          "--verify",
          "--quiet",
          `${ref}^{commit}`,
        ]);
        if (verify.code === 0) return ref;
      }
      return undefined;
    });
  if (cache === undefined) return yield* compute();
  const key = cacheKey ?? (yield* normalizePath(directory, cache));
  return yield* cache.defaultBranch.getOrCompute(key, compute);
});

export function shortRef(ref: string): string {
  return ref.replace(/^refs\/(remotes|heads)\//, "");
}

const gitLocation = Effect.fnUntraced(function* (
  directory: string,
  host: TidyHost,
  cache?: TidyCache,
): Effect.fn.Return<GitLocation | undefined, ProcessStopFailed, FileSystem.FileSystem> {
  const compute = () =>
    Effect.gen(function* () {
      const result = yield* host.git([
        "-C",
        directory,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      if (result.code !== 0 || result.stdout.trim() === "") return undefined;
      const common = yield* normalizePath(result.stdout.trim(), cache);
      return { common, repo: basename(common) === ".git" ? dirname(common) : common };
    });
  if (cache === undefined) return yield* compute();
  const key = yield* normalizePath(directory, cache);
  return yield* cache.gitLocation.getOrCompute(key, compute);
});

export const mainRepository = Effect.fn("mainRepository")(function* (
  directory: string,
  host: TidyHost,
  cache?: TidyCache,
) {
  return (yield* gitLocation(directory, host, cache))?.repo;
});

export const worktreeRepository = Effect.fnUntraced(function* (
  worktree: string,
  admin: string,
  host: TidyHost,
  cache?: TidyCache,
) {
  const adminParent = yield* normalizePath(dirname(admin), cache);
  const location = yield* gitLocation(worktree, host, cache);
  if (location === undefined) return undefined;
  const expected = yield* normalizePath(join(location.common, "worktrees"), cache);
  if (adminParent !== expected) return undefined;
  if (cache !== undefined && basename(adminParent) === "worktrees") {
    cache.defaultBranch.alias(adminParent, location.repo);
    cache.defaultBranch.alias(location.repo, adminParent);
  }
  return location.repo;
});

function changedPaths(worktree: string, stdout: string): Array<string> {
  const fields = stdout.split("\0");
  const paths: Array<string> = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (entry.length < 4) continue;
    paths.push(resolve(worktree, entry.slice(3)));
    if (/[RC]/.test(entry.slice(0, 2))) index += 1;
  }
  return paths;
}

interface InspectedWorktree {
  readonly path: string;
  readonly repo: string | undefined;
  readonly stackActivity: number | undefined;
  readonly verdict: { readonly remove: boolean; readonly reason: string };
}

export interface PlanContext {
  readonly home: string;
  readonly now: number;
  readonly inUse: Effect.Effect<ReadonlyArray<string> | undefined>;
  readonly host: TidyHost;
  readonly cache: TidyCache;
}

export function inspectWorktree(
  candidate: WorktreeCandidate,
  context: PlanContext,
): Effect.Effect<InspectedWorktree, never, FileSystem.FileSystem> {
  return checkWorktree(candidate, context).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({
            path: candidate.path,
            repo: undefined,
            stackActivity: undefined,
            verdict: { remove: false, reason: causeMessage(cause) },
          }),
    ),
  );
}

const checkWorktree = Effect.fnUntraced(function* (
  candidate: WorktreeCandidate,
  context: PlanContext,
): Effect.fn.Return<InspectedWorktree, TidyFailure, FileSystem.FileSystem> {
  const { path, admin } = candidate;
  const { host, now } = context;
  const keep = (reason: string, stackActivity?: number): InspectedWorktree => ({
    path,
    repo: undefined,
    stackActivity,
    verdict: { remove: false, reason },
  });
  if (isSameOrInside(path, context.home)) return keep("contains the home directory");
  if (admin === undefined || (yield* lstatIfPresent(admin)) === undefined) {
    return keep("main repository is missing");
  }
  const adminFiles = [join(admin, "HEAD"), join(admin, "index"), join(admin, "logs", "HEAD")];
  let activity = yield* latestMtime(adminFiles);
  if (activity === undefined) {
    const stats = yield* lstatIfPresent(path);
    if (stats !== undefined) activity = yield* mtimeOf(path, stats);
  }
  const status = yield* host.git([
    "-C",
    path,
    "--no-optional-locks",
    "status",
    "--porcelain",
    "-z",
  ]);
  const changed = status.code === 0 ? changedPaths(path, status.stdout) : [];
  const latest = (yield* latestMtime([...adminFiles, ...changed])) ?? activity;
  if ((yield* lstatIfPresent(join(admin, "locked"))) !== undefined) return keep("locked", latest);
  if (status.code !== 0) return keep(`git status failed: ${firstLine(status)}`, latest);
  if (changed.length > 0) return keep("has changes", latest);
  const adminParent = yield* normalizePath(dirname(admin), context.cache);
  const sharedBranchKey =
    basename(adminParent) === "worktrees" &&
    (yield* lstatIfPresent(join(admin, "commondir"))) !== undefined;
  const branchKey = sharedBranchKey ? adminParent : yield* normalizePath(path, context.cache);
  const ref = yield* defaultBranchRef(path, host, context.cache, branchKey);
  if (ref === undefined) return keep("no remote default branch", latest);
  const merged = yield* host.git(["-C", path, "merge-base", "--is-ancestor", "HEAD", ref]);
  if (merged.code !== 0) return keep(`not merged into ${shortRef(ref)}`, latest);

  const newest =
    activity === undefined || (latest !== undefined && latest > activity) ? latest : activity;
  const idle = newest === undefined ? 0 : now - newest;
  if (idle < WORKTREE_IDLE_MS) return keep(`active ${hours(idle)} h ago`, latest);
  const blocked = inUseReason(path, yield* context.inUse);
  if (blocked !== undefined) return keep(blocked, latest);
  const repo = yield* worktreeRepository(path, admin, host, context.cache);
  if (repo === undefined) return keep("not a linked worktree", latest);
  return {
    path,
    repo,
    stackActivity: latest,
    verdict: { remove: true, reason: `merged into ${shortRef(ref)}, idle ${hours(idle)} h` },
  };
});
