import { Effect, FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errnoCode } from "./errorText";

const UTF8_KEEPING_BOM = new TextDecoder("utf-8", { ignoreBOM: true });

export function decodeUtf8KeepingBom(bytes: Uint8Array): string {
  return UTF8_KEEPING_BOM.decode(bytes);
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

export function nodeError(error: PlatformError): unknown {
  return error.cause ?? error;
}

export function pathMissing(error: PlatformError): boolean {
  if (error.reason._tag === "NotFound") return true;
  return error.reason._tag === "BadResource" && errnoCode(nodeError(error)) === "ENOTDIR";
}
