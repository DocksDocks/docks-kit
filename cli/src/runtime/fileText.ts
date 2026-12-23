import { Effect, FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errnoCode } from "./errorText";
import { mutationRegion } from "./signalGuard";

const UTF8_KEEPING_BOM = new TextDecoder("utf-8", { ignoreBOM: true });

export function decodeUtf8KeepingBom(bytes: Uint8Array): string {
  return UTF8_KEEPING_BOM.decode(bytes);
}

export function sameBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.byteLength !== right.byteLength) return false;
  return Buffer.from(left.buffer, left.byteOffset, left.byteLength).equals(
    Buffer.from(right.buffer, right.byteOffset, right.byteLength),
  );
}

export const readTextKeepingBom = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return decodeUtf8KeepingBom(yield* fs.readFile(path));
});

export const readBytesIfExists = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFile(path).pipe(Effect.catchIf(pathMissing, () => Effect.undefined));
});

export const readTextIfExists = Effect.fnUntraced(function* (path: string) {
  const bytes = yield* readBytesIfExists(path);
  return bytes === undefined ? undefined : decodeUtf8KeepingBom(bytes);
});

export const pathExists = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(path).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

export const ensureDirectory = Effect.fn("ensureDirectory")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(directory).pipe(Effect.catchIf(pathMissing, () => Effect.undefined));
  if (info !== undefined && info.type === "Directory") {
    if ((info.mode & 0o777) !== 0o700) {
      yield* mutationRegion(fs.chmod(directory, 0o700));
    }
    return;
  }
  if (info !== undefined && info.type === "SymbolicLink") {
    const target = yield* fs
      .stat(directory)
      .pipe(Effect.catchIf(pathMissing, () => Effect.undefined));
    if (target !== undefined && target.type === "Directory") return;
  }
  yield* mutationRegion(
    Effect.andThen(
      fs.makeDirectory(directory, { recursive: true, mode: 0o700 }),
      fs.chmod(directory, 0o700),
    ),
  );
});

export function nodeError(error: PlatformError): unknown {
  return error.cause ?? error;
}

export function pathMissing(error: PlatformError): boolean {
  if (error.reason._tag === "NotFound") return true;
  return error.reason._tag === "BadResource" && errnoCode(nodeError(error)) === "ENOTDIR";
}
