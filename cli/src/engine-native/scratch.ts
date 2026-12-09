/**
 * Agent temporary directories. `createScratchDir` makes a private directory
 * under the kit scratch root. `removeTemporaryPath` removes a path only when it
 * is strictly inside an allowed root and no other user can change a directory
 * on its path, so a deny-listed `rm -r` is never needed for cleanup and the
 * home directory and `/` can never be the target.
 *
 * The checks and the folder writes go through the Effect `FileSystem`. The
 * real path and the removal keep `node:fs` `realpathSync` and `rmSync`:
 * `FileSystem.realPath` uses the native real path on Windows, and
 * `FileSystem.remove` of Bun 1.4.5 reports `EPERM` as `EFAULT`.
 */
import { realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { Effect, FileSystem, Option, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errorMessage } from "./errorText";
import { p } from "./exec";
import { nodeError } from "./fileText";

export const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A scratch label that does not match `LABEL_PATTERN`; `message` names the pattern. */
export class ScratchLabelInvalid extends Schema.TaggedError<
  ScratchLabelInvalid,
  { readonly brand: unique symbol }
>()("ScratchLabelInvalid", { message: Schema.String }) {}

/** A `node:fs` call of this module failed; `message` is the message of the Node error, which `cause` keeps. */
export class ScratchOperationFailed extends Schema.TaggedError<
  ScratchOperationFailed,
  { readonly brand: unique symbol }
>()("ScratchOperationFailed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Run the `node:fs` call `run`; a throw fails with `ScratchOperationFailed`. */
const nodeFs = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new ScratchOperationFailed({ message: errorMessage(cause), cause }),
  });

/** The message of a failure of this module: the message of its Node error. */
const failureMessage = (error: PlatformError | ScratchOperationFailed): string =>
  error._tag === "PlatformError" ? errorMessage(nodeError(error)) : error.message;

export function kitCacheDir(home: string): string {
  return p(home, ".cache", "docks-kit");
}

/** The `kitLock.ts` lock that `docks-kit tidy --apply` holds while it plans and applies. */
export function tidyApplyLockPath(home: string): string {
  return join(kitCacheDir(home), "tidy-lock.db");
}

/** The `kitLock.ts` lock that `docks-kit sync` and `docks-kit model` hold while they write. */
export function syncLockPath(home: string): string {
  return join(kitCacheDir(home), "sync-lock.db");
}

/**
 * The `kitLock.ts` lock inside an omp folder that a sync
 * writes. Syncs of different homes that share the folder all take it.
 */
export function folderSyncLockPath(folder: string): string {
  return join(folder, ".docks-kit-sync-lock.db");
}

export function scratchRoot(home: string): string {
  return p(kitCacheDir(home), "scratch");
}

/** Make a private folder `<root>/<label>-<random>` with mode 0700 and give its real path. */
export const createScratchDir = Effect.fnUntraced(function* (root: string, label: string) {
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
  return yield* nodeFs(() => realpathSync(directory));
});

/** True when `child` is `parent` itself or lies below it. */
export function isSameOrInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/** True when `child` lies strictly below `parent`. */
export function isStrictlyInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

const realpathOrUndefined = (path: string) =>
  nodeFs((): string | undefined => realpathSync(path)).pipe(Effect.orElseSucceed(() => undefined));

const STICKY = 0o1000;
const GROUP_OR_OTHER_WRITE = 0o022;

/** The user and root may own a directory on a trusted path. */
function isTrustedOwner(uid: Option.Option<number>, user: number): boolean {
  return Option.isSome(uid) && (uid.value === user || uid.value === 0);
}

/**
 * The first directory from the filesystem root down to the parent of `path`
 * that another user can change, or `undefined`. The user or root must own each
 * directory, and group and others must not write it, except a sticky directory
 * whose next entry on the path the user or root owns: POSIX lets only that
 * entry's owner, the directory owner, or root rename such an entry.
 */
const untrustedParent = Effect.fnUntraced(function* (path: string, user: number) {
  const fs = yield* FileSystem.FileSystem;
  const chain = [path];
  for (let parent = dirname(path); parent !== chain[0]; parent = dirname(parent)) {
    chain.unshift(parent);
  }
  for (let index = 0; index < chain.length - 1; index++) {
    const directory = yield* fs.lstat(chain[index] ?? "");
    if (directory.type !== "Directory" || !isTrustedOwner(directory.uid, user)) {
      return chain[index];
    }
    if ((directory.mode & GROUP_OR_OTHER_WRITE) === 0) continue;
    const sticky = (directory.mode & STICKY) !== 0;
    if (!sticky || !isTrustedOwner((yield* fs.lstat(chain[index + 1] ?? "")).uid, user)) {
      return chain[index];
    }
  }
  return undefined;
});

/**
 * True when no other user can replace or change `root`: its path is trusted,
 * the user or root owns it, and others cannot write it unless it is sticky.
 * Windows has no POSIX owner bits, so every root passes there.
 */
const isTrustedRoot = Effect.fnUntraced(function* (root: string) {
  if (process.getuid === undefined) return true;
  const user = process.getuid();
  const fs = yield* FileSystem.FileSystem;
  const stats = yield* fs.lstat(root);
  if (!isTrustedOwner(stats.uid, user)) return false;
  if ((stats.mode & GROUP_OR_OTHER_WRITE) !== 0 && (stats.mode & STICKY) === 0) return false;
  return (yield* untrustedParent(root, user)) === undefined;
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

/**
 * The root from which `removeTemporaryPath` removes `target`: undefined when `roots` holds `target` itself, else the
 * first root of `roots` that strictly holds it, or undefined when none does.
 */
export function removalRootOf(target: string, roots: ReadonlyArray<string>): string | undefined {
  return roots.includes(target)
    ? undefined
    : roots.find((candidate) => isStrictlyInside(candidate, target));
}

export type RemovalOutcome =
  | { readonly kind: "removed"; readonly path: string }
  | { readonly kind: "refused"; readonly path: string; readonly reason: string };

/**
 * Remove `operand` when every check passes, in this order: it exists, it is
 * not a symbolic link (also with trailing separators), its real path is
 * strictly inside one root and is no root itself, it does not contain the home
 * directory, the current user owns it, no other user can change a directory on
 * its path, and it is on the same filesystem as its root. The first failed
 * check refuses and deletes nothing; a failed operation refuses with the
 * message of its Node error. The removal is one step that an interrupt does
 * not split.
 */
export const removeTemporaryPath = Effect.fnUntraced(function* (
  operand: string,
  roots: ReadonlyArray<string>,
  home: string,
) {
  const refuse = (reason: string): RemovalOutcome => ({ kind: "refused", path: operand, reason });
  const fs = yield* FileSystem.FileSystem;
  // `lstat` of `link/` follows the link, so check the entry without trailing separators.
  const trailing = process.platform === "win32" ? /[\\/]+$/ : /\/+$/;
  const entry = operand.replace(trailing, "") || operand;
  const linked = yield* fs.lstat(entry).pipe(
    Effect.map((info) => info.type === "SymbolicLink"),
    Effect.result,
  );
  if (linked._tag === "Failure") {
    const cause = nodeError(linked.failure);
    return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT"
      ? refuse("does not exist")
      : refuse(errorMessage(cause));
  }
  if (linked.success) return refuse("is a symbolic link");
  return yield* Effect.gen(function* () {
    const target = yield* nodeFs(() => realpathSync(entry));
    const root = removalRootOf(target, roots);
    if (root === undefined) {
      return refuse("is outside the scratch root, the system temporary directory, and /var/tmp");
    }
    if (isSameOrInside(target, (yield* realpathOrUndefined(home)) ?? home)) {
      return refuse("contains the home directory");
    }
    const stats = yield* fs.stat(target);
    if (process.getuid !== undefined) {
      const user = process.getuid();
      if (Option.getOrUndefined(stats.uid) !== user) return refuse("is owned by another user");
      const parent = yield* untrustedParent(target, user);
      if (parent !== undefined) {
        return refuse(`has a parent directory that another user can change: ${parent}`);
      }
    }
    if (stats.dev !== (yield* fs.stat(root)).dev) return refuse("is on another filesystem");
    yield* nodeFs(() => rmSync(target, { recursive: true, force: false }));
    const removed: RemovalOutcome = { kind: "removed", path: target };
    return removed;
  }).pipe(Effect.catch((error) => Effect.succeed(refuse(failureMessage(error)))));
});
