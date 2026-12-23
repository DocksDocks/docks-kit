import { rmdirSync, unlinkSync } from "node:fs";
import { Effect, FileSystem, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { KIT_VERSION } from "../kitVersion";
import { payloadBytes, payloadDisplayPath, payloadPaths } from "../payload";
import { PLUGIN_SOURCE_PREFIX } from "../payloadSource";
import {
  isLiveTemporaryFile,
  replaceFileTarget,
  sweepStaleTemporariesForFiles,
} from "../runtime/atomicWrite";
import type { Ctx } from "../engine/engineCtx";
import { errnoCode, failureText } from "../runtime/errorText";
import { pathExists, pathMissing, readBytesIfExists, readTextIfExists } from "../runtime/fileText";
import { isObject, parseJson } from "../runtime/jq";
import { OmpTargetRefused } from "./ompFileDeploy";
import { p } from "../runtime/pathJoin";
import { mutationRegion } from "../runtime/signalGuard";

export const KIT_PLUGIN_NAME = "docks-kit-omp";

const MANIFEST_SOURCE = `${PLUGIN_SOURCE_PREFIX}package.json`;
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

function tryRemoveEmptyDirectory(entry: string): boolean {
  try {
    rmdirSync(entry);
    return true;
  } catch (cause) {
    const code = errnoCode(cause);
    if (code === "ENOTEMPTY" || code === "EEXIST") return false;
    throw cause;
  }
}

const pruneStale = (
  directory: string,
  targets: ReadonlySet<string>,
  exitedPids: Map<number, boolean> = new Map(),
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
        const sub = yield* pruneStale(entry, targets, exitedPids);
        changed = sub.changed || changed;
        if (sub.remaining === 0) {
          const removed = yield* mutationRegion(
            Effect.try({
              try: () => tryRemoveEmptyDirectory(entry),
              catch: (cause) =>
                new PluginFolderRemoveFailed({ path: entry, message: failureText(cause), cause }),
            }),
          );
          if (removed) {
            remaining -= 1;
            changed = true;
          }
        }
      } else if (!targets.has(entry)) {
        if (info.type === "File" && (yield* isLiveTemporaryFile(name, exitedPids))) continue;
        yield* mutationRegion(
          Effect.try({
            try: () => unlinkSync(entry),
            catch: (cause) =>
              new PluginFileRemoveFailed({ path: entry, message: failureText(cause), cause }),
          }),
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

const refuseManagedSymlink = (dir: string) =>
  new OmpTargetRefused({
    message: `${dir} is a symbolic link; sync does not manage plugin directories through symbolic links. Remove the link, then run docks-kit sync again`,
  });

const statManagedDirectory = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(dir).pipe(Effect.catchIf(pathMissing, () => Effect.undefined));
});

const inspectManagedDirectory = Effect.fnUntraced(function* (dir: string) {
  return yield* statManagedDirectory(dir).pipe(
    Effect.map((info) => ({ dir, deferred: false as const, info })),
    Effect.catchIf(
      (error) => error.reason._tag === "PermissionDenied",
      () => Effect.succeed({ dir, deferred: true as const, info: undefined }),
    ),
  );
});

const ensureManagedDirectories = Effect.fnUntraced(function* (
  levels: ReadonlyArray<ReadonlyArray<string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const inspected = yield* Effect.forEach(levels, (level) =>
    Effect.forEach(level, inspectManagedDirectory, { concurrency: PLUGIN_CONCURRENCY }).pipe(
      Effect.tap((entries) =>
        Effect.gen(function* () {
          for (const entry of entries) {
            if (!entry.deferred && entry.info?.type === "SymbolicLink") {
              return yield* refuseManagedSymlink(entry.dir);
            }
          }
          return undefined;
        }),
      ),
    ),
  );
  for (const level of inspected) {
    const resolved = yield* Effect.forEach(
      level,
      (entry) =>
        entry.deferred
          ? Effect.map(statManagedDirectory(entry.dir), (info) => ({ dir: entry.dir, info }))
          : Effect.succeed({ dir: entry.dir, info: entry.info }),
      { concurrency: PLUGIN_CONCURRENCY },
    );
    for (const { dir, info } of resolved) {
      if (info?.type === "SymbolicLink") {
        return yield* refuseManagedSymlink(dir);
      }
    }
    yield* Effect.forEach(
      resolved,
      ({ dir, info }) => {
        if (info !== undefined && info.type === "Directory") {
          return (info.mode & 0o777) === 0o700 ? Effect.void : mutationRegion(fs.chmod(dir, 0o700));
        }
        return mutationRegion(
          Effect.andThen(
            fs.makeDirectory(dir, { recursive: true, mode: 0o700 }),
            fs.chmod(dir, 0o700),
          ),
        );
      },
      { concurrency: PLUGIN_CONCURRENCY, discard: true },
    );
  }
  return undefined;
});

export const syncKitPlugin = Effect.fn("syncKitPlugin")(function* (ctx: Ctx) {
  const { change, echo, verbose } = ctx.services.logger;
  const pluginDir = kitPluginDir(ctx.home);

  if (ctx.dryRun) {
    yield* echo(`[dry-run] sync ${payloadDisplayPath(PLUGIN_SOURCE_PREFIX)} -> ${pluginDir}`);
    return;
  }

  const files = payloadPaths(PLUGIN_SOURCE_PREFIX).map((source) => ({
    source,
    target: p(pluginDir, source.slice(PLUGIN_SOURCE_PREFIX.length)),
  }));

  const before = yield* deployedVersion(p(pluginDir, "package.json"));
  yield* ensureManagedDirectories(directoriesTopDown(pluginDir, files));

  const payloadFiles = files.filter(({ source }) => source !== MANIFEST_SOURCE);
  const manifestFile = files.find(({ source }) => source === MANIFEST_SOURCE);
  const writtenTargets: Array<string> = [];
  const syncPluginFile = ({ source, target }: (typeof files)[number]) =>
    Effect.gen(function* () {
      let content = payloadBytes(source);
      if (source === MANIFEST_SOURCE) {
        const manifest: unknown = JSON.parse(content.toString("utf8"));
        Object.defineProperty(manifest, "version", { value: KIT_VERSION, enumerable: true });
        content = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
      }
      const existing = yield* readBytesIfExists(target);
      if (existing !== undefined && content.equals(existing)) return;

      yield* mutationRegion(
        replaceFileTarget(target, content, {
          mode: 0o600,
          sweepStaleTemporaries: false,
        }).pipe(Effect.tap((resolved) => Effect.sync(() => void writtenTargets.push(resolved)))),
      );
    });

  yield* Effect.gen(function* () {
    yield* Effect.forEach(payloadFiles, syncPluginFile, {
      concurrency: PLUGIN_CONCURRENCY,
      discard: true,
    });
    if (manifestFile !== undefined) yield* syncPluginFile(manifestFile);
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        writtenTargets.length > 0
          ? sweepStaleTemporariesForFiles(writtenTargets, { resolved: true }).pipe(Effect.ignore)
          : Effect.void,
      ),
    ),
  );
  let changed = writtenTargets.length > 0;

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
