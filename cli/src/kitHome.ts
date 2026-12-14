import { dirname, join, resolve } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { errnoCode, errorMessage } from "./engine-native/errorText";
import { nodeError, pathExists, readTextKeepingBom } from "./engine-native/fileText";

export class KitHomeInvalid extends Schema.TaggedError<
  KitHomeInvalid,
  { readonly brand: unique symbol }
>()("KitHomeInvalid", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const parseManifest = (text: string, source: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) =>
      new KitHomeInvalid({
        message: `DOCKS_KIT_HOME=${source} package.json contains invalid JSON: ${errorMessage(cause)}`,
        cause,
      }),
  });

const isKitManifest = (manifest: unknown): boolean =>
  Predicate.isObject(manifest) && "name" in manifest && manifest.name === "docks-kit";

const isKitHome = (dir: string) =>
  readTextKeepingBom(join(dir, "package.json")).pipe(
    Effect.flatMap((text) => parseManifest(text, dir)),
    Effect.map(isKitManifest),
    Effect.orElseSucceed(() => false),
  );

const unreadableManifest = (source: string, error: PlatformError): KitHomeInvalid => {
  const cause = nodeError(error);
  const code = errnoCode(cause);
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
  if (!isKitManifest(manifest)) {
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

  readonly moduleDir: string | undefined;
  readonly execPath: string;
  readonly cwd: string;
}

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

export const isKitCheckout = (home: string) => pathExists(join(home, ".git"));

export const kitHome = () =>
  resolveKitHome({
    env: process.env["DOCKS_KIT_HOME"],
    moduleDir: import.meta.dir,
    execPath: process.execPath,
    cwd: process.cwd(),
  });
