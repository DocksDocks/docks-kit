/**
 * EngineNative omp kit plugin: writes the embedded `SoT/.omp/plugin/` package
 * into the kit-owned directory `~/.docks-kit/omp-plugin`, which
 * `ompPlugins.ts syncPlugins` links into omp. The kit owns the directory, so
 * a sync replaces changed files without `.bak` copies and removes files that
 * the payload no longer lists. Split from ompSync.ts; the orchestration still
 * lives there.
 */
import { rmdirSync, unlinkSync } from "node:fs";
import { Effect, FileSystem, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { GENERATED_PACKAGE_VERSION } from "../generated/sotPayload";
import { payloadBytes, payloadPaths } from "../payload";
import { replaceFile } from "./atomicWrite";
import { bridgeSync, failureText } from "./bridge";
import { p } from "./exec";
import { pathExists, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import { isObject, parseJson } from "./jq";
import { ensureDirectory } from "./ompFileDeploy";
import { mutationRegion } from "./signalGuard";

export const KIT_PLUGIN_NAME = "docks-kit-omp";

const SOURCE_PREFIX = "SoT/.omp/plugin/";

/**
 * The prune could not remove an empty folder of the kit plugin; `message` is
 * the message of the Node error, which `cause` keeps.
 */
export class PluginFolderRemoveFailed extends Schema.TaggedError<
  PluginFolderRemoveFailed,
  { readonly brand: unique symbol }
>()("PluginFolderRemoveFailed", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * The prune could not remove a stale file of the kit plugin; `message` is the
 * message of the Node error, which `cause` keeps, with its errno code.
 */
export class PluginFileRemoveFailed extends Schema.TaggedError<
  PluginFileRemoveFailed,
  { readonly brand: unique symbol }
>()("PluginFileRemoveFailed", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export function kitPluginDir(home: string): string {
  return p(home, ".docks-kit", "omp-plugin");
}

/**
 * Removes every entry under `directory` that is not a target, then empty
 * directories. Each removal is one started mutation. `FileSystem` has no
 * removal of an empty folder alone, so that removal stays `rmdirSync`. A file
 * removal stays `unlinkSync`, because the `FileSystem.remove` adapter of Bun
 * 1.4.5 reports `EPERM` as `EFAULT`.
 */
const pruneStale = (
  directory: string,
  targets: ReadonlySet<string>,
): Effect.Effect<
  boolean,
  PlatformError | PluginFolderRemoveFailed | PluginFileRemoveFailed,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let changed = false;
    for (const name of yield* fs.readDirectory(directory)) {
      const entry = p(directory, name);
      const info = yield* fs.lstat(entry);
      if (info.type === "Directory") {
        changed = (yield* pruneStale(entry, targets)) || changed;
        if ((yield* fs.readDirectory(entry)).length === 0) {
          yield* mutationRegion(
            Effect.try({
              try: () => rmdirSync(entry),
              catch: (cause) =>
                new PluginFolderRemoveFailed({ path: entry, message: failureText(cause), cause }),
            }),
          );
          changed = true;
        }
      } else if (!targets.has(entry)) {
        yield* mutationRegion(
          Effect.try({
            try: () => unlinkSync(entry),
            catch: (cause) =>
              new PluginFileRemoveFailed({ path: entry, message: failureText(cause), cause }),
          }),
        );
        changed = true;
      }
    }
    return changed;
  });

/** The `version` of the deployed manifest, or undefined when it is absent or does not parse. */
const deployedVersion = Effect.fnUntraced(function* (manifestPath: string) {
  if (!(yield* pathExists(manifestPath))) return undefined;
  const manifest = parseJson(yield* readTextKeepingBom(manifestPath));
  if (manifest === undefined || !isObject(manifest)) return undefined;
  return typeof manifest["version"] === "string" ? manifest["version"] : undefined;
});

export const syncKitPlugin = Effect.fn("syncKitPlugin")(function* (ctx: Ctx) {
  const { change, echo, verbose } = ctx.services.logger;
  const fs = yield* FileSystem.FileSystem;
  const pluginDir = kitPluginDir(ctx.home);
  const files = payloadPaths(SOURCE_PREFIX).map((source) => ({
    source,
    target: p(pluginDir, source.slice(SOURCE_PREFIX.length)),
  }));

  if (ctx.dryRun) {
    // One line for the folder: a line per file would grow with each plugin file.
    yield* bridgeSync("logger", () =>
      echo(`[dry-run] sync embedded:${SOURCE_PREFIX} -> ${pluginDir}`),
    );
    return;
  }

  const before = yield* deployedVersion(p(pluginDir, "package.json"));
  let changed = false;
  for (const { source, target } of files) {
    let content = payloadBytes(source);
    if (source === `${SOURCE_PREFIX}package.json`) {
      // The SoT manifest carries a placeholder version; the kit version replaces it.
      const manifest = JSON.parse(content.toString("utf8")) as Record<string, unknown>;
      manifest["version"] = GENERATED_PACKAGE_VERSION;
      content = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    }
    yield* ensureDirectory(target.slice(0, target.lastIndexOf("/")));
    if ((yield* pathExists(target)) && content.equals(yield* fs.readFile(target))) continue;
    // A rename, so a session that reads the file during a sync sees the old or the new file.
    yield* mutationRegion(
      bridgeSync("replaceFile", () => replaceFile(target, content, { mode: 0o600 })),
    );
    changed = true;
  }
  if (yield* pathExists(pluginDir)) {
    changed = (yield* pruneStale(pluginDir, new Set(files.map(({ target }) => target)))) || changed;
  }

  if (changed) {
    yield* bridgeSync("logger", () =>
      change(
        before === undefined || before === GENERATED_PACKAGE_VERSION
          ? "omp kit plugin files synced"
          : `omp kit plugin files synced (${KIT_PLUGIN_NAME} ${before} -> ${GENERATED_PACKAGE_VERSION})`,
      ),
    );
    ctx.nextStepTriggers.ompRestart = true;
  } else {
    yield* bridgeSync("logger", () => verbose("omp kit plugin files already in sync"));
  }
});
