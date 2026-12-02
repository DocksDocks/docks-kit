/**
 * File reads, existence probes, and errno rules of the engine code on the
 * Effect `FileSystem`, with the outcomes of the synchronous `node:fs` calls
 * that they replace: a leading byte order mark stays in a read text, a probe
 * counts every failure as absent, and a failed operation keeps the Node error
 * as the cause of its `PlatformError`.
 */
import { Effect, FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

const UTF8_KEEPING_BOM = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The UTF-8 text of `path`. A leading byte order mark stays in the text, as
 * the synchronous `node:fs` UTF-8 read kept it, so a comparison sees each byte of the
 * file and a parser that expects a prefix rejects such a file, as before;
 * `FileSystem.readFileString` drops the mark. A failed read fails with its
 * `PlatformError`.
 */
export const readTextKeepingBom = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return UTF8_KEEPING_BOM.decode(yield* fs.readFile(path));
});

/**
 * Whether `path` exists, as `existsSync` answers: the probe follows a
 * symlink, so a link to a missing target is absent, and every failure of the
 * probe, such as a folder of the path that is a file, counts as absent.
 * `FileSystem.stat` follows the link on every platform. Do not use
 * `FileSystem.exists`: it fails on an error other than a missing path, and on
 * Windows its access call sees the link and not the target.
 */
export const pathExists = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(path).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

/**
 * The Node error of a failed file operation: the cause that the
 * `PlatformError` keeps, else the `PlatformError`. Its errno code and its
 * message are the ones that the synchronous `node:fs` call threw.
 */
export function nodeError(error: PlatformError): unknown {
  return error.cause ?? error;
}

/**
 * True when a failed file operation found no file at its path: the path is
 * missing (`ENOENT`), or a folder of it is not a folder (`ENOTDIR`, which the
 * Effect file system reports as `BadResource`).
 */
export function pathMissing(error: PlatformError): boolean {
  if (error.reason._tag === "NotFound") return true;
  const cause = nodeError(error);
  return (
    error.reason._tag === "BadResource" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENOTDIR"
  );
}
