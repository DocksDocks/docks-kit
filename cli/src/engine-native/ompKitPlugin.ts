import { Effect, FileSystem, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { KIT_VERSION } from "../kitVersion";
import { payloadBytes, payloadDisplayPath, payloadPaths } from "../payload";
import { replaceFileTarget, sweepStaleTemporariesForFiles } from "./atomicWrite";
import { failureText } from "./errorText";
import { p } from "./exec";
import { nodeError, pathExists, readBytesIfExists, readTextIfExists } from "./fileText";
import type { Ctx } from "./index";
import { isObject, parseJson } from "./jq";
import { ensureDirectory } from "./ompFileDeploy";
import { mutationRegion } from "./signalGuard";

export const KIT_PLUGIN_NAME = "docks-kit-omp";

const SOURCE_PREFIX = "SoT/.omp/plugin/";
const PLUGIN_CONCURRENCY = 16;

export class PluginFolderRemoveFailed extends Schema.TaggedError<
  PluginFolderRemoveFailed,
  { readonly brand: unique symbol }
>()("PluginFolderRemoveFailed", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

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

const pruneStale = (
  directory: string,
  targets: ReadonlySet<string>,
): Effect.Effect<
  { readonly changed: boolean; readonly remaining: number },
  PlatformError | PluginFolderRemoveFailed | PluginFileRemoveFailed,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(directory);
    let changed = false;
    let remaining = entries.length;
    for (const name of entries) {
      const entry = p(directory, name);
      const info = yield* fs.lstat(entry);
      if (info.type === "Directory") {
        const sub = yield* pruneStale(entry, targets);
        changed = sub.changed || changed;
        if (sub.remaining === 0) {
          yield* mutationRegion(
            fs.remove(entry).pipe(
              Effect.mapError(
                (cause) =>
                  new PluginFolderRemoveFailed({
                    path: entry,
                    message: failureText(nodeError(cause)),
                    cause,
                  }),
              ),
            ),
          );
          remaining -= 1;
          changed = true;
        }
      } else if (!targets.has(entry)) {
        yield* mutationRegion(
          fs.remove(entry).pipe(
            Effect.mapError(
              (cause) =>
                new PluginFileRemoveFailed({
                  path: entry,
                  message: failureText(nodeError(cause)),
                  cause,
                }),
            ),
          ),
        );
        remaining -= 1;
        changed = true;
      }
    }
    return { changed, remaining };
  });

const deployedVersion = Effect.fnUntraced(function* (manifestPath: string) {
  const text = yield* readTextIfExists(manifestPath);
  if (text === undefined) return undefined;
  const manifest = parseJson(text);
  if (manifest === undefined || !isObject(manifest)) return undefined;
  return typeof manifest["version"] === "string" ? manifest["version"] : undefined;
});

function directoriesTopDown(
  pluginDir: string,
  files: ReadonlyArray<{ readonly target: string }>,
): Array<Array<string>> {
  const byDepth = new Map<number, Set<string>>();
  for (const { target } of files) {
    let dir = target.slice(0, target.lastIndexOf("/"));
    while (dir.length >= pluginDir.length) {
      const depth = dir.split("/").length;
      let level = byDepth.get(depth);
      if (level === undefined) {
        level = new Set();
        byDepth.set(depth, level);
      }
      if (level.has(dir)) break;
      level.add(dir);
      if (dir === pluginDir) break;
      dir = dir.slice(0, dir.lastIndexOf("/"));
    }
  }
  return [...byDepth.keys()].sort((a, b) => a - b).map((depth) => [...(byDepth.get(depth) ?? [])]);
}

export const syncKitPlugin = Effect.fn("syncKitPlugin")(function* (ctx: Ctx) {
  const { change, echo, verbose } = ctx.services.logger;
  const pluginDir = kitPluginDir(ctx.home);

  if (ctx.dryRun) {
    yield* echo(`[dry-run] sync ${payloadDisplayPath(SOURCE_PREFIX)} -> ${pluginDir}`);
    return;
  }

  const files = payloadPaths(SOURCE_PREFIX).map((source) => ({
    source,
    target: p(pluginDir, source.slice(SOURCE_PREFIX.length)),
  }));

  const before = yield* deployedVersion(p(pluginDir, "package.json"));
  for (const level of directoriesTopDown(pluginDir, files)) {
    yield* Effect.forEach(level, ensureDirectory, {
      concurrency: PLUGIN_CONCURRENCY,
      discard: true,
    });
  }

  const written = yield* Effect.forEach(
    files,
    ({ source, target }) =>
      Effect.gen(function* () {
        let content = payloadBytes(source);
        if (source === `${SOURCE_PREFIX}package.json`) {
          const manifest: unknown = JSON.parse(content.toString("utf8"));
          Object.defineProperty(manifest, "version", { value: KIT_VERSION, enumerable: true });
          content = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
        }
        const existing = yield* readBytesIfExists(target);
        if (existing !== undefined && content.equals(existing)) return undefined;

        return yield* replaceFileTarget(target, content, {
          mode: 0o600,
          sweepStaleTemporaries: false,
        });
      }),
    { concurrency: PLUGIN_CONCURRENCY },
  );
  const writtenTargets = written.filter((target): target is string => target !== undefined);
  let changed = writtenTargets.length > 0;
  if (changed) yield* sweepStaleTemporariesForFiles(writtenTargets, { resolved: true });

  if (files.length > 0 || (yield* pathExists(pluginDir))) {
    const pruned = yield* pruneStale(pluginDir, new Set(files.map(({ target }) => target)));
    changed = pruned.changed || changed;
  }

  if (changed) {
    yield* change(
      before === undefined || before === KIT_VERSION
        ? "omp kit plugin files synced"
        : `omp kit plugin files synced (${KIT_PLUGIN_NAME} ${before} -> ${KIT_VERSION})`,
    );
    ctx.nextStepTriggers.ompRestart = true;
  } else {
    yield* verbose("omp kit plugin files already in sync");
  }
});
