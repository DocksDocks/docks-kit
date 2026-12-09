import { Effect, FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

const UTF8_KEEPING_BOM = new TextDecoder("utf-8", { ignoreBOM: true });

export const readTextKeepingBom = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return UTF8_KEEPING_BOM.decode(yield* fs.readFile(path));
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
  const cause = nodeError(error);
  return (
    error.reason._tag === "BadResource" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENOTDIR"
  );
}
