import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errnoCode, errorMessage } from "./errorText";
import { p } from "./exec";
import { nodeError } from "./fileText";
import { rawPlatform } from "./os";

const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REMOVE_CONCURRENCY = 8;

class ScratchLabelInvalid extends Schema.TaggedError<
  ScratchLabelInvalid,
  { readonly brand: unique symbol }
>()("ScratchLabelInvalid", { message: Schema.String }) {}

class ScratchOperationFailed extends Schema.TaggedError<
  ScratchOperationFailed,
  { readonly brand: unique symbol }
>()("ScratchOperationFailed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const failureMessage = (error: PlatformError | ScratchOperationFailed): string =>
  error._tag === "PlatformError" ? errorMessage(nodeError(error)) : error.message;

export function kitCacheDir(home: string): string {
  return p(home, ".cache", "docks-kit");
}

export function tidyApplyLockPath(home: string): string {
  return join(kitCacheDir(home), "tidy-lock.db");
}

export function syncLockPath(home: string): string {
  return join(kitCacheDir(home), "sync-lock.db");
}

export function folderSyncLockPath(folder: string): string {
  return join(folder, ".docks-kit-sync-lock.db");
}

export function scratchRoot(home: string): string {
  return p(kitCacheDir(home), "scratch");
}

export const createScratchDir = Effect.fnUntraced(function* (
  root: string,
  label: string,
): Effect.fn.Return<
  string,
  ScratchLabelInvalid | PlatformError | ScratchOperationFailed,
  FileSystem.FileSystem
> {
  if (!LABEL_PATTERN.test(label)) {
    return yield* new ScratchLabelInvalid({
      message: "label must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  yield* fs.chmod(root, 0o700);
  const directory = yield* fs.makeTempDirectory({ directory: root, prefix: `${label}-` });
  yield* fs.chmod(directory, 0o700);
  return yield* fs.realPath(directory);
});

export function isSameOrInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function isStrictlyInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

const realpathOrUndefined = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => undefined));
});

const STICKY = 0o1000;
const GROUP_OR_OTHER_WRITE = 0o022;

interface PathStat {
  readonly type: string;
  readonly uid: Option.Option<number>;
  readonly mode: number;
  readonly dev: bigint;
}

function isTrustedOwner(uid: Option.Option<number>, user: number): boolean {
  return Option.isSome(uid) && (uid.value === user || uid.value === 0);
}

const untrustedParentInChain = Effect.fnUntraced(function* (
  chain: ReadonlyArray<string>,
  user: number,
  firstInfo: PathStat | undefined,
  lastInfo: PathStat,
) {
  const fs = yield* FileSystem.FileSystem;
  const lastIndex = chain.length - 1;
  let current = firstInfo;
  for (let index = 0; index < lastIndex; index += 1) {
    const directory = current ?? (yield* fs.lstat(chain[index]));
    current = undefined;
    if (directory.type !== "Directory" || !isTrustedOwner(directory.uid, user)) {
      return chain[index];
    }
    if ((directory.mode & GROUP_OR_OTHER_WRITE) === 0) continue;
    const sticky = (directory.mode & STICKY) !== 0;
    if (!sticky) return chain[index];
    const next = index + 1 === lastIndex ? lastInfo : yield* fs.lstat(chain[index + 1]);
    if (!isTrustedOwner(next.uid, user)) return chain[index];
    current = next;
  }
  return undefined;
});

const untrustedParent = Effect.fnUntraced(function* (
  path: string,
  pathInfo: PathStat,
  user: number,
) {
  const chain = [path];
  for (let parent = dirname(path); parent !== chain[0]; parent = dirname(parent)) {
    chain.unshift(parent);
  }
  return yield* untrustedParentInChain(chain, user, undefined, pathInfo);
});

const untrustedParentBetween = Effect.fnUntraced(function* (
  root: string,
  rootInfo: PathStat,
  target: string,
  targetInfo: PathStat,
  user: number,
) {
  const chain = [target];
  for (
    let parent = dirname(target);
    parent !== root && parent !== chain[0];
    parent = dirname(parent)
  ) {
    chain.unshift(parent);
  }
  chain.unshift(root);
  return yield* untrustedParentInChain(chain, user, rootInfo, targetInfo);
});

const isTrustedRoot = Effect.fnUntraced(function* (root: string) {
  if (process.getuid === undefined) return true;
  const user = process.getuid();
  const fs = yield* FileSystem.FileSystem;
  const stats = yield* fs.lstat(root);
  if (!isTrustedOwner(stats.uid, user)) return false;
  if ((stats.mode & GROUP_OR_OTHER_WRITE) !== 0 && (stats.mode & STICKY) === 0) return false;
  return (yield* untrustedParent(root, stats, user)) === undefined;
});

export const allowedRemovalRoots = Effect.fnUntraced(function* (input: {
  readonly home: string;
  readonly scratch: string;
  readonly tmp: string;
  readonly platform: NodeJS.Platform;
}) {
  const candidates = [input.scratch, input.tmp];
  if (input.platform !== "win32") candidates.push("/tmp", "/var/tmp");
  const home = (yield* realpathOrUndefined(input.home)) ?? input.home;
  const roots: Array<string> = [];
  for (const candidate of candidates) {
    const root = yield* realpathOrUndefined(candidate);
    if (root === undefined || roots.includes(root)) continue;
    if (dirname(root) === root || isSameOrInside(root, home)) continue;
    if (!(yield* isTrustedRoot(root))) continue;
    roots.push(root);
  }
  const allowed: ReadonlyArray<string> = roots;
  return allowed;
});

export function removalRootOf(target: string, roots: ReadonlyArray<string>): string | undefined {
  return roots.includes(target)
    ? undefined
    : roots.find((candidate) => isStrictlyInside(candidate, target));
}

export type RemovalOutcome =
  | { readonly kind: "removed"; readonly path: string }
  | { readonly kind: "refused"; readonly path: string; readonly reason: string };

interface PreparedRoot {
  readonly info: Result.Result<PathStat, PlatformError>;
  readonly symlink: boolean;
  readonly untrustedAncestor: Result.Result<string | undefined, PlatformError>;
}

export interface RemovalContext {
  readonly home: string;
  readonly roots: ReadonlyArray<string>;
  readonly preparedRoots: ReadonlyMap<string, PreparedRoot>;
}

export const prepareRemovalContext = Effect.fnUntraced(function* (
  roots: ReadonlyArray<string>,
  home: string,
): Effect.fn.Return<RemovalContext, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const canonicalHome = (yield* realpathOrUndefined(home)) ?? home;
  const user = process.getuid?.();
  const entries = yield* Effect.forEach(
    roots,
    (root): Effect.Effect<readonly [string, PreparedRoot], never, FileSystem.FileSystem> =>
      Effect.gen(function* () {
        const lstatResult = yield* Effect.result(fs.lstat(root));
        if (Result.isFailure(lstatResult)) {
          return [
            root,
            {
              info: lstatResult,
              symlink: false,
              untrustedAncestor: Result.succeed<string | undefined>(undefined),
            },
          ];
        }
        if (lstatResult.success.type === "SymbolicLink") {
          const statResult = yield* Effect.result(fs.stat(root));
          return [
            root,
            {
              info: statResult,
              symlink: true,
              untrustedAncestor: Result.succeed<string | undefined>(undefined),
            },
          ];
        }
        const untrustedAncestor =
          user === undefined
            ? Result.succeed<string | undefined>(undefined)
            : yield* Effect.result(untrustedParent(root, lstatResult.success, user));
        return [root, { info: lstatResult, symlink: false, untrustedAncestor }];
      }),
    { concurrency: REMOVE_CONCURRENCY },
  );
  return {
    home: canonicalHome,
    roots,
    preparedRoots: new Map(entries),
  };
});

export const removeTemporaryPathWithContext = Effect.fnUntraced(function* (
  operand: string,
  context: RemovalContext,
): Effect.fn.Return<RemovalOutcome, never, FileSystem.FileSystem> {
  const refuse = (reason: string): RemovalOutcome => ({ kind: "refused", path: operand, reason });
  const fs = yield* FileSystem.FileSystem;

  const trailing = rawPlatform() === "win32" ? /[\\/]+$/ : /\/+$/;
  const entry = operand.replace(trailing, "") || operand;
  const linked = yield* fs.lstat(entry).pipe(
    Effect.map((info) => info.type === "SymbolicLink"),
    Effect.result,
  );
  if (linked._tag === "Failure") {
    const cause = nodeError(linked.failure);
    return errnoCode(cause) === "ENOENT" ? refuse("does not exist") : refuse(errorMessage(cause));
  }
  if (linked.success) return refuse("is a symbolic link");
  return yield* Effect.gen(function* () {
    const target = yield* fs.realPath(entry);
    const root = removalRootOf(target, context.roots);
    if (root === undefined) {
      return refuse("is outside the scratch root, the system temporary directory, and /var/tmp");
    }
    if (isSameOrInside(target, context.home)) {
      return refuse("contains the home directory");
    }
    const stats = yield* fs.lstat(target);
    if (stats.type === "SymbolicLink") return refuse("is a symbolic link");
    const prepared = context.preparedRoots.get(root);
    if (process.getuid !== undefined) {
      const user = process.getuid();
      if (Option.getOrUndefined(stats.uid) !== user) return refuse("is owned by another user");
      let parent: string | undefined;
      if (prepared === undefined || prepared.symlink) {
        parent = yield* untrustedParent(target, stats, user);
      } else {
        const rootStats = yield* Effect.fromResult(prepared.info);
        parent =
          (yield* Effect.fromResult(prepared.untrustedAncestor)) ??
          (yield* untrustedParentBetween(root, rootStats, target, stats, user));
      }
      if (parent !== undefined) {
        return refuse(`has a parent directory that another user can change: ${parent}`);
      }
    }
    const rootStats =
      prepared !== undefined ? yield* Effect.fromResult(prepared.info) : yield* fs.stat(root);
    if (stats.dev !== rootStats.dev) return refuse("is on another filesystem");
    yield* fs.remove(target, { recursive: true, force: false });
    const removed: RemovalOutcome = { kind: "removed", path: target };
    return removed;
  }).pipe(Effect.catch((error) => Effect.succeed(refuse(failureMessage(error)))));
});

export const removeTemporaryPath = Effect.fnUntraced(function* (
  operand: string,
  roots: ReadonlyArray<string>,
  home: string,
) {
  const context = yield* prepareRemovalContext(roots, home);
  return yield* removeTemporaryPathWithContext(operand, context);
});

function comparePathSegments(a: string, b: string): number {
  const partsA = a.split(/[\\/]/);
  const partsB = b.split(/[\\/]/);
  const limit = Math.min(partsA.length, partsB.length);
  for (let index = 0; index < limit; index += 1) {
    if (partsA[index] !== partsB[index]) return partsA[index] < partsB[index] ? -1 : 1;
  }
  return partsA.length - partsB.length;
}

function hasOverlappingOperands(operands: ReadonlyArray<string>): boolean {
  if (operands.length <= 1) return false;
  const sorted = operands.map((operand) => resolve(operand)).sort(comparePathSegments);
  for (let index = 1; index < sorted.length; index += 1) {
    if (isSameOrInside(sorted[index - 1], sorted[index])) return true;
  }
  return false;
}

export const removeTemporaryPaths = Effect.fnUntraced(function* (
  operands: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
  home: string,
): Effect.fn.Return<ReadonlyArray<RemovalOutcome>, never, FileSystem.FileSystem> {
  if (operands.length === 0) return [];
  const context = yield* prepareRemovalContext(roots, home);
  const concurrency = hasOverlappingOperands(operands) ? 1 : REMOVE_CONCURRENCY;
  return yield* Effect.forEach(
    operands,
    (operand) => removeTemporaryPathWithContext(operand, context),
    { concurrency },
  );
});
