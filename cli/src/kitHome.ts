import { dirname, join, resolve } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errorMessage } from "./engine-native/errorText";
import { nodeError, readTextKeepingBom } from "./engine-native/fileText";

/** The kit home was refused, for example an explicit `DOCKS_KIT_HOME` without a manifest. */
export class KitHomeInvalid extends Schema.TaggedError<
  KitHomeInvalid,
  { readonly brand: unique symbol }
>()("KitHomeInvalid", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The parsed manifest `text` of the kit home that `source` names. */
const parseManifest = (text: string, source: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) =>
      new KitHomeInvalid({
        message: `DOCKS_KIT_HOME=${source} package.json contains invalid JSON: ${errorMessage(cause)}`,
        cause,
      }),
  });

const isKitHome = (dir: string) =>
  readTextKeepingBom(join(dir, "package.json")).pipe(
    Effect.flatMap((text) => parseManifest(text, dir)),
    Effect.map(
      (manifest) =>
        Predicate.isObject(manifest) && "name" in manifest && manifest.name === "docks-kit",
    ),
    Effect.orElseSucceed(() => false),
  );

/** The text of an unreadable manifest, with the errno code of its Node error when one exists. */
const unreadableManifest = (source: string, error: PlatformError): KitHomeInvalid => {
  const cause = nodeError(error);
  const code = Predicate.isObject(cause) && "code" in cause ? String(cause.code) : undefined;
  if (code === "ENOENT") {
    return new KitHomeInvalid({
      message: `DOCKS_KIT_HOME=${source} does not contain package.json`,
      cause,
    });
  }
  const category = code === undefined ? "" : ` (${code})`;
  return new KitHomeInvalid({
    message: `DOCKS_KIT_HOME=${source} package.json cannot be read${category}: ${errorMessage(cause)}`,
    cause,
  });
};

const explicitKitHome = Effect.fnUntraced(function* (dir: string, source: string) {
  const text = yield* readTextKeepingBom(join(dir, "package.json")).pipe(
    Effect.mapError((error) => unreadableManifest(source, error)),
  );
  const manifest = yield* parseManifest(text, source);
  if (!Predicate.isObject(manifest) || !("name" in manifest) || manifest.name !== "docks-kit") {
    return yield* new KitHomeInvalid({
      message: `DOCKS_KIT_HOME=${source} is not a docks-kit package root (package.json name must be "docks-kit")`,
      cause: undefined,
    });
  }
  return dir;
});

const findKitHome = Effect.fnUntraced(function* (start: string | undefined) {
  if (start === undefined || start === "") return undefined;
  let dir = resolve(start);
  for (;;) {
    if (yield* isKitHome(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
});

export interface KitHomeSources {
  readonly env: string | undefined;
  /** `import.meta.dir` is a Bun extension, so a non-Bun loader leaves it undefined. */
  readonly moduleDir: string | undefined;
  readonly execPath: string;
  readonly cwd: string;
}

/**
 * Resolve DOCKS_KIT_HOME, then the nearest kit ancestor of the module, then
 * the nearest kit ancestor of the working directory, then the executable
 * directory. The module comes first so an unrelated checkout cannot replace
 * the installation that is executing. The executable directory is the last
 * resort: under Bun it holds no kit, so `update` stops with the error that the
 * home is neither a git checkout nor a global package install. Every manifest
 * read goes through the `FileSystem` service; an explicit home that is not a
 * kit fails with `KitHomeInvalid`.
 */
export const resolveKitHome = Effect.fnUntraced(function* (sources: KitHomeSources) {
  if (sources.env !== undefined && sources.env !== "") {
    return yield* explicitKitHome(resolve(sources.env), sources.env);
  }
  return (
    (yield* findKitHome(sources.moduleDir)) ??
    (yield* findKitHome(sources.cwd)) ??
    dirname(sources.execPath)
  );
});

export const kitHome = () =>
  resolveKitHome({
    env: process.env["DOCKS_KIT_HOME"],
    moduleDir: import.meta.dir,
    execPath: process.execPath,
    cwd: process.cwd(),
  });
