/**
 * File replacement through a temporary sibling and a rename, so a reader never
 * sees a partial write. Kit writers that replace a user file through this
 * helper get these properties:
 * - A symlinked target stays a symlink; the file it points to is replaced.
 * - The replaced file keeps its permission bits unless the caller sets them.
 * - Each write uses its own temporary name, so two writers never write into
 *   the same temporary file.
 * - A write that fails tries to remove its temporary file. A failed removal,
 *   or a process that is killed during a write, can leave one. The temporary
 *   name holds the PID of its writer, so the next write of the same target
 *   removes such a file when its writer exited (`removeStaleTemporaries`).
 * - The write, the chmod, the rename, and the cleanup run as one mutation
 *   region (`signalGuard.ts mutationRegion`), so an interrupt leaves the old
 *   or the new content and no temporary file.
 *
 * Every file operation goes through the Effect `FileSystem`; a failed
 * operation fails with its `PlatformError`, whose cause is the Node error.
 */
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { Cause, Effect, Exit, FileSystem } from "effect";

import { nodeError, pathExists, readTextKeepingBom } from "./fileText";
import { processExited } from "./processes";
import { mutationRegion } from "./signalGuard";

/** The longest file name that common filesystems accept, in UTF-8 bytes. */
const MAX_NAME_BYTES = 255;

/**
 * A temporary name, parsed from the right: `<target>.<pid>.<16 hex>.tmp`. The
 * PID has no leading zero, so it is 1 or more.
 */
const TEMPORARY_NAME = /^(.+)\.([1-9][0-9]*)\.[0-9a-f]{16}\.tmp$/;
/** The `<target>` part of a short temporary name: `.<tag>`. */
const SHORT_TARGET = /^\.([0-9a-f]{16})$/;

export interface ReplaceFileOptions {
  /**
   * Permission bits for the written file. Without it, an existing file keeps
   * its bits and a new file gets the process umask default.
   */
  readonly mode?: number;
}

/** The file a write must replace: the link target for a symlink, else the path itself. */
const writeTarget = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const isLink = yield* fs.lstat(target).pipe(
    Effect.map((info) => info.type === "SymbolicLink"),
    Effect.orElseSucceed(() => false),
  );
  if (!isLink) return target;
  return yield* fs.realPath(target).pipe(
    // A dangling link: create the file it names, and keep the link.
    Effect.catch(() => Effect.map(fs.readLink(target), (link) => resolve(dirname(target), link))),
  );
});

const permissionBits = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(file).pipe(
    Effect.map((info): number | undefined => info.mode & 0o777),
    Effect.orElseSucceed(() => undefined),
  );
});

/** The tag of a short temporary name: the first 16 hex of sha256(`name`). */
function nameTag(name: string): string {
  return createHash("sha256").update(name).digest("hex").slice(0, 16);
}

/**
 * A temporary sibling name unique to this write: `<file>.<pid>.<16 hex>.tmp`.
 * When that name is longer than the filesystem accepts, use the short
 * `.<tag>.<pid>.<16 hex>.tmp` in the same directory, where `tag` is
 * `nameTag(basename(file))`.
 */
function temporaryPath(file: string): string {
  const unique = randomBytes(8).toString("hex");
  const long = `${file}.${process.pid}.${unique}.tmp`;
  if (Buffer.byteLength(basename(long)) <= MAX_NAME_BYTES) return long;
  return join(dirname(file), `.${nameTag(basename(file))}.${process.pid}.${unique}.tmp`);
}

/**
 * The target that a temporary name records: the base name of the target, or,
 * for a short name, the tag of that base name.
 */
export type TemporaryTarget =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "tag"; readonly tag: string };

interface TemporaryName {
  readonly target: TemporaryTarget;
  readonly pid: number;
}

function parseTemporaryName(entry: string): TemporaryName | undefined {
  const match = TEMPORARY_NAME.exec(entry);
  if (match === null) return undefined;
  const [, target = "", digits = ""] = match;
  const pid = Number(digits);
  if (!Number.isSafeInteger(pid)) return undefined;
  const short = SHORT_TARGET.exec(target);
  return {
    target: short === null ? { kind: "name", name: target } : { kind: "tag", tag: short[1] ?? "" },
    pid,
  };
}

/**
 * Remove each temporary file in `dir` that a killed write left. An entry is
 * removed only when all of these are true:
 * - Its name parses from the right as `<target>.<pid>.<16 hex>.tmp`, or as the
 *   short `.<tag>.<pid>.<16 hex>.tmp`, with a PID of 1 or more.
 * - `owns` accepts its target, so the caller writes that target.
 * - It is a regular file (not a directory or a symlink).
 * - Its PID is not this process, and `processExited` is true for it.
 * This cleanup is best effort: it ignores every error, so it never makes a
 * write fail.
 */
export const removeStaleTemporaries = Effect.fnUntraced(function* (
  dir: string,
  owns: (target: TemporaryTarget) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  for (const entry of entries) {
    const parsed = parseTemporaryName(entry);
    if (parsed === undefined || parsed.pid === process.pid || !owns(parsed.target)) continue;
    const path = join(dir, entry);
    const regular = yield* fs.lstat(path).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
    if (!regular || !(yield* processExited(parsed.pid))) continue;
    // A failed removal is ignored: the next write of the target tries again.
    yield* fs.remove(path).pipe(Effect.ignore);
  }
});

/** Remove the temporary files that killed writes of `file` left. */
const removeStaleTemporariesOf = (file: string) => {
  const name = basename(file);
  const tag = nameTag(name);
  return removeStaleTemporaries(dirname(file), (target) =>
    target.kind === "name" ? target.name === name : target.tag === tag,
  );
};

function errorSyscall(error: unknown): unknown {
  return typeof error === "object" && error !== null && "syscall" in error
    ? error.syscall
    : undefined;
}

/**
 * Replace `target` with `content`. A failed operation fails with its
 * `PlatformError`; the removal of the temporary file after a failure cannot
 * replace that error.
 */
export const replaceFile = (
  target: string,
  content: string | Uint8Array,
  options: ReplaceFileOptions = {},
) =>
  mutationRegion(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* writeTarget(target);
      const mode = options.mode ?? (yield* permissionBits(file));
      const temporary = temporaryPath(file);
      const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const written = yield* Effect.exit(
        Effect.gen(function* () {
          // Flag `wx` creates the file or fails, so this write never uses a file of another writer.
          yield* fs.writeFile(
            temporary,
            data,
            mode === undefined ? { flag: "wx" } : { flag: "wx", mode },
          );
          // The write applies `mode` only when it creates the file, and through the umask.
          if (mode !== undefined) yield* fs.chmod(temporary, mode);
          yield* fs.rename(temporary, file);
        }),
      );
      if (Exit.isFailure(written)) {
        // A failed `open` is the exclusive create. This writer does not own the
        // path, so it touches nothing. The error of the failed write tells the
        // user what went wrong, so a failed removal is ignored.
        const failure = written.cause.reasons.find(Cause.isFailReason);
        const openFailed =
          failure !== undefined && errorSyscall(nodeError(failure.error)) === "open";
        if (!openFailed) yield* fs.remove(temporary).pipe(Effect.ignore);
        return yield* written;
      }
      yield* removeStaleTemporariesOf(file);
    }),
  );

/**
 * Replace `path` through `replaceFile` only when its content differs. Gives
 * false when the file already holds `content`, else true. When it holds
 * `content`, it still removes the temporary files that killed writes of
 * `path` left, because no `replaceFile` call does it.
 */
export const replaceTextIfChanged = Effect.fnUntraced(function* (path: string, content: string) {
  if ((yield* pathExists(path)) && (yield* readTextKeepingBom(path)) === content) {
    yield* removeStaleTemporariesOf(yield* writeTarget(path));
    return false;
  }
  yield* replaceFile(path, content);
  return true;
});
