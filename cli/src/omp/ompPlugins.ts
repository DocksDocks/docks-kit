import { Effect, FileSystem, Option, Result } from "effect";

import { recordFailure, type Ctx } from "../engine/engineCtx";
import { processFailureSummary } from "../runtime/exec";
import { readTextKeepingBom } from "../runtime/fileText";
import { isObject, parseJson } from "../runtime/jq";
import { spawnOmp } from "./ompChild";
import { KIT_PLUGIN_NAME, kitPluginDir } from "./ompKitPlugin";
import type { OmpPaths } from "./ompPaths";
import { p } from "../runtime/pathJoin";

interface InstalledNpmPlugin {
  readonly version: string | undefined;

  readonly path: string | undefined;
}

type PluginOperation =
  | { readonly kind: "link"; readonly id: string }
  | { readonly kind: "uninstall"; readonly id: string };

const installedPluginsFromCli = Effect.fnUntraced(function* (paths: OmpPaths) {
  const result = yield* spawnOmp(paths, ["plugin", "list", "--json"], ["ignore", "pipe", "ignore"]);
  if (result.error !== undefined || result.exitCode !== 0) return undefined;

  const value = parseJson(result.stdout);
  if (value === undefined || !isObject(value) || !Array.isArray(value["npm"])) {
    return undefined;
  }

  const npm = new Map<string, InstalledNpmPlugin>();
  for (const row of value["npm"]) {
    if (!isObject(row) || typeof row["name"] !== "string") continue;
    const version = typeof row["version"] === "string" ? row["version"] : undefined;
    const path = typeof row["path"] === "string" ? row["path"] : undefined;
    npm.set(row["name"], { version, path });
  }
  return { npm };
});

const PI_INTERCOM = "pi-intercom";

const NOTICE_VERSION = /^[0-9A-Za-z.+-]{1,64}$/;

const TERMINAL_UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

export function piIntercomNotice(store: string, version: string | undefined): string {
  const safeStore = store.replace(TERMINAL_UNSAFE, "");
  const installed =
    version !== undefined && NOTICE_VERSION.test(version)
      ? `version ${version}`
      : "unknown version";
  return `Notice: the omp plugin store ${safeStore} lists ${PI_INTERCOM}, ${installed}. docks-kit no longer installs or updates ${PI_INTERCOM}. The talk tool of the kit plugin replaces it. ${PI_INTERCOM} 0.19.0 from npm does not load on omp 19.2 or later.`;
}

function describeOperation(operation: PluginOperation): string {
  return operation.kind === "link" ? `${operation.id} linked` : `${operation.id} uninstalled`;
}

const runPluginCommand = Effect.fnUntraced(function* (
  ctx: Ctx,
  paths: OmpPaths,
  plugin: string,
  args: ReadonlyArray<string>,
) {
  const { clearProgress, progress } = ctx.services.logger;
  yield* progress(`Updating omp plugin ${plugin}...`);
  const result = yield* spawnOmp(paths, args, ["ignore", "pipe", "pipe"]);
  yield* clearProgress();
  if (result.error === undefined && result.exitCode === 0) return true;

  yield* recordFailure(
    ctx,
    `omp plugin operation failed for ${plugin}: ${processFailureSummary(result)}; run manually: omp ${args.join(" ")}`,
  );
  return false;
});

const realPath = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.realPath(path).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
  );

const kitPluginRecordedByNpm = Effect.fnUntraced(function* (
  paths: OmpPaths,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
  const read = yield* Effect.result(
    readTextKeepingBom(p(paths.dataRoot, "plugins", "package.json")),
  );
  if (Result.isFailure(read)) return false;
  const manifest = parseJson(read.success);
  if (manifest === undefined || !isObject(manifest)) return false;
  const dependencies = manifest["dependencies"];
  return isObject(dependencies) && Object.hasOwn(dependencies, KIT_PLUGIN_NAME);
});

const INVENTORY_UNAVAILABLE =
  "omp plugin inventory unavailable — the pi-intercom check is skipped until the next sync; sync runs omp plugin link for the kit plugin";

const INVENTORY_UNAVAILABLE_NO_GIT =
  "omp plugin inventory unavailable — the pi-intercom check is skipped until the next sync; without git, sync runs no omp plugin change";

export const syncPlugins = Effect.fn("syncPlugins")(function* (ctx: Ctx, paths: OmpPaths) {
  const { change, clearProgress, echo, progress, verbose, warn } = ctx.services.logger;
  const { deps } = ctx.services;

  if ((yield* deps.probe("omp")).state === "missing") {
    yield* deps.warnMissing(
      "omp",
      ctx.services.logger,
      "deployed omp config only — plugin pass skipped; re-run sync after installing",
    );
    return undefined;
  }
  const gitMissing = (yield* deps.probe("git")).state === "missing";
  if (gitMissing) {
    yield* deps.warnMissing(
      "git",
      ctx.services.logger,
      "omp plugin changes skipped; re-run sync after installing",
    );
  }

  if (ctx.dryRun) {
    if (gitMissing) return undefined;
    if (yield* kitPluginRecordedByNpm(paths)) {
      yield* echo(`[dry-run] omp plugin uninstall ${KIT_PLUGIN_NAME}`);
      yield* echo(`[dry-run] omp plugin link ${kitPluginDir(ctx.home)}`);
    } else {
      yield* echo(
        `[dry-run] omp plugin link ${kitPluginDir(ctx.home)} (unless omp lists the kit plugin as linked there)`,
      );
    }
    return undefined;
  }

  yield* progress("Checking installed omp plugins...");
  const installed = yield* installedPluginsFromCli(paths);
  yield* clearProgress();

  if (installed === undefined) {
    yield* warn(gitMissing ? INVENTORY_UNAVAILABLE_NO_GIT : INVENTORY_UNAVAILABLE);
  } else {
    const piIntercom = installed.npm.get(PI_INTERCOM);
    if (piIntercom !== undefined) {
      yield* echo(piIntercomNotice(p(paths.dataRoot, "plugins"), piIntercom.version));
    }
  }

  let pluginsInstalled: number | undefined;
  if (installed !== undefined) pluginsInstalled = installed.npm.has(KIT_PLUGIN_NAME) ? 1 : 0;
  if (gitMissing) return pluginsInstalled;

  const operations: Array<PluginOperation> = [];
  const kitDir = kitPluginDir(ctx.home);
  const kitPluginPath = installed?.npm.get(KIT_PLUGIN_NAME)?.path;
  const [linkedTarget, kitDirReal, recordedByNpm] = yield* Effect.all(
    [
      kitPluginPath === undefined ? Effect.undefined : realPath(kitPluginPath),
      kitPluginPath === undefined ? Effect.undefined : realPath(kitDir),
      kitPluginRecordedByNpm(paths),
    ],
    { concurrency: "unbounded" },
  );
  const linkedHere = linkedTarget !== undefined && linkedTarget === kitDirReal;
  const listedElsewhere = installed?.npm.has(KIT_PLUGIN_NAME) === true && !linkedHere;
  const removeFirst = listedElsewhere || recordedByNpm;
  if (linkedHere && !removeFirst) {
    yield* verbose(`omp kit plugin ${KIT_PLUGIN_NAME} already linked`);
  } else {
    const uninstalled =
      removeFirst &&
      (yield* runPluginCommand(ctx, paths, KIT_PLUGIN_NAME, [
        "plugin",
        "uninstall",
        KIT_PLUGIN_NAME,
      ]));
    if (uninstalled) {
      operations.push({ kind: "uninstall", id: KIT_PLUGIN_NAME });
      pluginsInstalled = 0;
    }
    if (
      (!removeFirst || uninstalled) &&
      (yield* runPluginCommand(ctx, paths, KIT_PLUGIN_NAME, ["plugin", "link", kitDir]))
    ) {
      operations.push({ kind: "link", id: KIT_PLUGIN_NAME });
      pluginsInstalled = 1;
    }
  }

  if (operations.length === 0) {
    yield* verbose("omp plugins already in sync");
    return pluginsInstalled;
  }

  yield* change(`omp plugins synced: ${operations.map(describeOperation).join(", ")}`);
  ctx.nextStepTriggers.ompRestart = true;
  return pluginsInstalled;
});
