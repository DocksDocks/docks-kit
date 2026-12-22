import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errnoCode, errorMessage } from "./errorText";
import { p } from "./exec";
import { nodeError } from "./fileText";
import { rawPlatform } from "./os";
import { mutationRegion } from "./signalGuard";

const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REMOVE_CONCURRENCY = 8;

function pathSplit(): RegExp | string {
  return rawPlatform() === "win32" ? /[\\/]/ : "/";
}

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

const nodeRealPath = (path: string) =>
  Effect.try({
    try: () => realpathSync(path),
    catch: (cause) => new ScratchOperationFailed({ message: errorMessage(cause), cause }),
  });

const resolveRealPath = Effect.fnUntraced(function* (path: string) {
  if (rawPlatform() === "win32") return yield* nodeRealPath(path);
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(path);
});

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
  return yield* resolveRealPath(directory);
});

function escapesParent(rel: string): boolean {
  return rel.split(pathSplit())[0] === ".." || isAbsolute(rel);
}

export function isSameOrInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || !escapesParent(path);
}

function isStrictlyInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && !escapesParent(path);
}

const realpathOrUndefined = Effect.fnUntraced(function* (path: string) {
  return yield* resolveRealPath(path).pipe(Effect.orElseSucceed(() => undefined));
});

const STICKY = 0o1000;
const GROUP_OR_OTHER_WRITE = 0o022;

interface PathStat {
  readonly type: string;
  readonly uid: Option.Option<number>;
  readonly mode: number;
  readonly dev: bigint;
  readonly ino: Option.Option<bigint>;
}

function sameFileIdentity(a: PathStat, b: PathStat): boolean {
  return a.dev === b.dev && Option.getOrUndefined(a.ino) === Option.getOrUndefined(b.ino);
}

function isTrustedOwner(uid: Option.Option<number>, user: number): boolean {
  return Option.isSome(uid) && (uid.value === user || uid.value === 0);
}

const untrustedParent = Effect.fnUntraced(function* (
  path: string,
  pathInfo: PathStat,
  user: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const chain = [path];
  for (let parent = dirname(path); parent !== chain[0]; parent = dirname(parent)) {
    chain.unshift(parent);
  }
  const lastIndex = chain.length - 1;
  let current: PathStat | undefined;
  for (let index = 0; index < lastIndex; index += 1) {
    const directory = current ?? (yield* fs.lstat(chain[index]));
    current = undefined;
    if (directory.type !== "Directory" || !isTrustedOwner(directory.uid, user)) {
      return chain[index];
    }
    if ((directory.mode & GROUP_OR_OTHER_WRITE) === 0) continue;
    const sticky = (directory.mode & STICKY) !== 0;
    if (!sticky) return chain[index];
    const next = index + 1 === lastIndex ? pathInfo : yield* fs.lstat(chain[index + 1]);
    if (!isTrustedOwner(next.uid, user)) return chain[index];
    current = next;
  }
  return undefined;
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

export const removeTemporaryPath = Effect.fnUntraced(function* (
  operand: string,
  roots: ReadonlyArray<string>,
  home: string,
  onOutcome?: (outcome: RemovalOutcome) => void,
): Effect.fn.Return<RemovalOutcome, never, FileSystem.FileSystem> {
  const record = (outcome: RemovalOutcome): RemovalOutcome => {
    onOutcome?.(outcome);
    return outcome;
  };
  const refuse = (reason: string): RemovalOutcome =>
    record({ kind: "refused", path: operand, reason });
  const fs = yield* FileSystem.FileSystem;

  const trailing = rawPlatform() === "win32" ? /[\\/]+$/ : /\/+$/;
  const entry = operand.replace(trailing, "") || operand;
  const initial = yield* fs.lstat(entry).pipe(Effect.result);
  if (Result.isFailure(initial)) {
    const cause = nodeError(initial.failure);
    return errnoCode(cause) === "ENOENT" ? refuse("does not exist") : refuse(errorMessage(cause));
  }
  if (initial.success.type === "SymbolicLink") return refuse("is a symbolic link");
  return yield* Effect.gen(function* () {
    const target = yield* resolveRealPath(entry);
    const rechecked = yield* fs.lstat(entry);
    if (rechecked.type === "SymbolicLink") return refuse("is a symbolic link");
    if (!sameFileIdentity(initial.success, rechecked)) return refuse("changed during check");
    const root = removalRootOf(target, roots);
    if (root === undefined) {
      return refuse("is outside the scratch root, the system temporary directory, and /var/tmp");
    }
    const canonicalHome = (yield* realpathOrUndefined(home)) ?? home;
    if (isSameOrInside(target, canonicalHome)) {
      return refuse("contains the home directory");
    }
    const stats = entry === target ? rechecked : yield* fs.lstat(target);
    if (stats.type === "SymbolicLink") return refuse("is a symbolic link");
    if (!sameFileIdentity(initial.success, stats)) return refuse("changed during check");
    if (process.getuid !== undefined) {
      const user = process.getuid();
      if (Option.getOrUndefined(stats.uid) !== user) return refuse("is owned by another user");
      const parent = yield* untrustedParent(target, stats, user);
      if (parent !== undefined) {
        return refuse(`has a parent directory that another user can change: ${parent}`);
      }
    }
    const rootStats = yield* fs.stat(root);
    if (stats.dev !== rootStats.dev) return refuse("is on another filesystem");
    return yield* mutationRegion(
      fs.remove(target, { recursive: true, force: false }).pipe(
        Effect.map((): RemovalOutcome => record({ kind: "removed", path: target })),
        Effect.catch((error) => Effect.succeed(refuse(failureMessage(error)))),
      ),
    );
  }).pipe(Effect.catch((error) => Effect.succeed(refuse(failureMessage(error)))));
});

function comparePathSegments(a: string, b: string): number {
  const split = pathSplit();
  const partsA = a.split(split).filter((part) => part !== "");
  const partsB = b.split(split).filter((part) => part !== "");
  const limit = Math.min(partsA.length, partsB.length);
  for (let index = 0; index < limit; index += 1) {
    if (partsA[index] !== partsB[index]) return partsA[index] < partsB[index] ? -1 : 1;
  }
  return partsA.length - partsB.length;
}

function hasPathOverlap(paths: ReadonlyArray<string>): boolean {
  const sorted = [...paths].sort(comparePathSegments);
  for (let index = 1; index < sorted.length; index += 1) {
    if (isSameOrInside(sorted[index - 1], sorted[index])) return true;
  }
  return false;
}

const hasOverlappingOperands = Effect.fnUntraced(function* (
  operands: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
) {
  if (operands.length <= 1) return false;
  const split = pathSplit();
  if (operands.some((operand) => operand.split(split).includes(".."))) return true;
  const fs = yield* FileSystem.FileSystem;
  const lexical = operands.map((operand) => resolve(operand));
  if (hasPathOverlap(lexical)) return true;
  let unresolved = false;
  const canonical = yield* Effect.forEach(
    operands,
    (operand) =>
      realpathOrUndefined(operand).pipe(
        Effect.map((resolved) => {
          if (resolved === undefined) {
            unresolved = true;
            return resolve(operand);
          }
          return resolved;
        }),
      ),
    { concurrency: REMOVE_CONCURRENCY },
  );
  if (unresolved || hasPathOverlap(canonical)) return true;
  for (let index = 0; index < operands.length; index += 1) {
    if (lexical[index] === canonical[index]) continue;
    const parentDirReal = yield* realpathOrUndefined(dirname(lexical[index]));
    if (
      parentDirReal === undefined ||
      join(parentDirReal, basename(lexical[index])) !== canonical[index]
    ) {
      return true;
    }
    let previous = lexical[index];
    for (let ancestor = dirname(previous); ancestor !== previous; ancestor = dirname(ancestor)) {
      previous = ancestor;
      const ancestorReal = yield* realpathOrUndefined(ancestor);
      if (ancestorReal === undefined) return true;
      if (ancestor === ancestorReal) break;
      const stats = yield* fs.lstat(ancestor).pipe(Effect.orElseSucceed(() => undefined));
      if (stats === undefined) return true;
      if (stats.type === "SymbolicLink") {
        const parentReal = yield* realpathOrUndefined(dirname(ancestor));
        if (
          parentReal === undefined ||
          roots.some((allowedRoot) => isSameOrInside(allowedRoot, parentReal))
        ) {
          return true;
        }
        const rawTarget = yield* fs.readLink(ancestor).pipe(Effect.orElseSucceed(() => undefined));
        if (rawTarget === undefined || rawTarget.split(split).includes("..")) return true;
        const hop = resolve(dirname(ancestor), rawTarget);
        const hopStats = yield* fs.lstat(hop).pipe(Effect.orElseSucceed(() => undefined));
        if (hopStats === undefined || hopStats.type !== "Directory") return true;
        const hopReal = yield* realpathOrUndefined(hop);
        if (hopReal !== hop || !roots.some((allowedRoot) => isSameOrInside(hopReal, allowedRoot))) {
          return true;
        }
      }
      if (
        canonical.some(
          (other, otherIndex) => otherIndex !== index && isSameOrInside(other, ancestorReal),
        )
      ) {
        return true;
      }
    }
  }
  return false;
});

export const removeTemporaryPaths = Effect.fnUntraced(function* (
  operands: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
  home: string,
  options?: { readonly onOutcome?: (index: number, outcome: RemovalOutcome) => void },
): Effect.fn.Return<ReadonlyArray<RemovalOutcome>, never, FileSystem.FileSystem> {
  if (operands.length === 0) return [];
  const concurrency = (yield* hasOverlappingOperands(operands, roots)) ? 1 : REMOVE_CONCURRENCY;
  const onOutcome = options?.onOutcome;
  return yield* Effect.forEach(
    operands,
    (operand, index) =>
      removeTemporaryPath(
        operand,
        roots,
        home,
        onOutcome === undefined ? undefined : (outcome) => onOutcome(index, outcome),
      ),
    { concurrency },
  );
});
