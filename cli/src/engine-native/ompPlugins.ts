import { Effect, FileSystem, Option, Result } from "effect";

import { errorMessage } from "./errorText";
import { p, processFailureSummary } from "./exec";
import { recordFailure } from "./failures";
import { nodeError, pathExists, pathMissing, readTextKeepingBom } from "./fileText";
import type { Ctx } from "./index";
import { isObject, parseJson } from "./jq";
import { spawnOmp } from "./ompChild";
import { KIT_PLUGIN_NAME, kitPluginDir } from "./ompKitPlugin";
import type { OmpPaths } from "./ompPaths";
import { kitCacheDir } from "./scratch";
import { mutationRegion } from "./signalGuard";

const RETIRED_PLUGIN_IDS = ["docks@docks", "plan-lifecycle@docks"] as const;

const RETIRED_MARKETPLACE = "docks";

const RETIRED_MARKETPLACE_LABEL = `${RETIRED_MARKETPLACE} marketplace`;

interface InstalledNpmPlugin {
  readonly version: string | undefined;

  readonly path: string | undefined;
}

type MarketplaceScope = "user" | "project";

interface InstalledMarketplacePlugin {
  readonly id: string;
  readonly scope: MarketplaceScope;
}

interface InstalledPlugins {
  readonly marketplace: ReadonlyArray<InstalledMarketplacePlugin>;
  readonly npm: Map<string, InstalledNpmPlugin>;
}

type PluginOperation =
  | { readonly kind: "link"; readonly id: string }
  | { readonly kind: "uninstall"; readonly id: string }
  | { readonly kind: "marketplaceRemove" };

const installedPluginsFromCli = Effect.fnUntraced(function* (paths: OmpPaths) {
  const result = yield* spawnOmp(paths, ["plugin", "list", "--json"], ["ignore", "pipe", "ignore"]);
  if (result.error !== undefined || result.exitCode !== 0) return undefined;

  const value = parseJson(result.stdout);
  if (
    value === undefined ||
    !isObject(value) ||
    !Array.isArray(value["marketplace"]) ||
    !Array.isArray(value["npm"])
  ) {
    return undefined;
  }

  const marketplace: Array<InstalledMarketplacePlugin> = [];
  for (const row of value["marketplace"]) {
    if (!isObject(row) || typeof row["id"] !== "string") continue;
    const scope = row["scope"];
    if (scope !== "user" && scope !== "project") continue;
    marketplace.push({ id: row["id"], scope });
  }

  const npm = new Map<string, InstalledNpmPlugin>();
  for (const row of value["npm"]) {
    if (!isObject(row) || typeof row["name"] !== "string") continue;
    const version = typeof row["version"] === "string" ? row["version"] : undefined;
    const path = typeof row["path"] === "string" ? row["path"] : undefined;
    npm.set(row["name"], { version, path });
  }
  return { marketplace, npm };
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
  switch (operation.kind) {
    case "link":
      return `${operation.id} linked`;
    case "uninstall":
      return `${operation.id} uninstalled`;
    case "marketplaceRemove":
      return `${RETIRED_MARKETPLACE_LABEL} removed`;
  }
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

type RegistryState =
  | { readonly kind: "listed" | "absent" }
  | { readonly kind: "unreadable"; readonly file: string };

type RegistryFile = RegistryState | { readonly kind: "missing" };

const registryState = Effect.fnUntraced(function* (
  registryFile: string,
): Effect.fn.Return<RegistryFile, never, FileSystem.FileSystem> {
  const read = yield* Effect.result(readTextKeepingBom(registryFile));
  if (Result.isFailure(read)) {
    return pathMissing(read.failure)
      ? { kind: "missing" }
      : { kind: "unreadable", file: registryFile };
  }
  const registry = parseJson(read.success);
  if (registry === undefined) return { kind: "unreadable", file: registryFile };
  if (isObject(registry) && Object.hasOwn(registry, RETIRED_MARKETPLACE)) return { kind: "listed" };

  const entries = Array.isArray(registry)
    ? registry
    : isObject(registry) && Array.isArray(registry["marketplaces"])
      ? registry["marketplaces"]
      : [];
  return entries.some((entry) => isObject(entry) && entry["name"] === RETIRED_MARKETPLACE)
    ? { kind: "listed" }
    : { kind: "absent" };
});

const docksRegistryState = Effect.fnUntraced(function* (
  paths: OmpPaths,
): Effect.fn.Return<RegistryState, never, FileSystem.FileSystem> {
  const active = yield* registryState(p(paths.dataRoot, "marketplaces.json"));
  if (active.kind !== "missing") return active;
  if (paths.dataRoot === paths.configRoot) return { kind: "absent" };
  const legacy = yield* registryState(p(paths.configRoot, "marketplaces.json"));
  return legacy.kind === "missing" ? { kind: "absent" } : legacy;
});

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

function unreadableRegistryWarning(file: string): string {
  return `omp marketplace registry ${file} cannot be read or parsed — the docks marketplace is not removed; repair the file, then run docks-kit sync again`;
}

const removeUpgradeLog = Effect.fnUntraced(function* (ctx: Ctx) {
  const { verbose, warn } = ctx.services.logger;
  const fs = yield* FileSystem.FileSystem;
  const dir = p(kitCacheDir(ctx.home), "omp-plugin-upgrades");
  if (!(yield* pathExists(dir))) return;
  const removed = yield* Effect.result(
    Effect.andThen(
      mutationRegion(fs.remove(dir, { recursive: true, force: true })),
      verbose(`removed the retired omp plugin upgrade log ${dir}`),
    ),
  );
  if (Result.isFailure(removed)) {
    const { failure } = removed;

    const detail =
      failure._tag === "PlatformError" ? errorMessage(nodeError(failure)) : failure.message;
    yield* warn(`retired omp plugin upgrade log not removed: ${detail}`);
  }
});

const retireMarketplacePlugins = Effect.fnUntraced(function* (
  ctx: Ctx,
  paths: OmpPaths,
  installed: InstalledPlugins,
) {
  const { warn } = ctx.services.logger;
  const operations: Array<PluginOperation> = [];
  let uninstallFailed = false;

  for (const pluginId of RETIRED_PLUGIN_IDS) {
    const rows = installed.marketplace.filter((row) => row.id === pluginId);
    if (rows.some((row) => row.scope === "project")) {
      yield* warn(
        `omp plugin ${pluginId} is installed at project scope and docks-kit no longer ships it; run from that project: omp plugin uninstall --scope project ${pluginId}`,
      );
    }
    if (!rows.some((row) => row.scope === "user")) continue;

    const args = ["plugin", "uninstall", "--scope", "user", pluginId];
    if (yield* runPluginCommand(ctx, paths, pluginId, args)) {
      operations.push({ kind: "uninstall", id: pluginId });
    } else {
      uninstallFailed = true;
    }
  }

  if (uninstallFailed) return operations;
  const registry = yield* docksRegistryState(paths);
  if (registry.kind === "unreadable") {
    yield* warn(unreadableRegistryWarning(registry.file));
  } else if (registry.kind === "listed") {
    const args = ["plugin", "marketplace", "remove", RETIRED_MARKETPLACE];
    if (yield* runPluginCommand(ctx, paths, RETIRED_MARKETPLACE_LABEL, args)) {
      operations.push({ kind: "marketplaceRemove" });
    }
  }
  return operations;
});

const INVENTORY_UNAVAILABLE =
  "omp plugin inventory unavailable — the pi-intercom check and the retirement of the docks marketplace plugins are skipped until the next sync; sync runs omp plugin link for the kit plugin";

const INVENTORY_UNAVAILABLE_NO_GIT =
  "omp plugin inventory unavailable — the pi-intercom check is skipped until the next sync; without git, sync runs no omp plugin change";

export const syncPlugins = Effect.fn("syncPlugins")(function* (ctx: Ctx, paths: OmpPaths) {
  const { change, clearProgress, echo, progress, verbose, warn } = ctx.services.logger;
  const { deps } = ctx.services;

  if (!ctx.dryRun) yield* removeUpgradeLog(ctx);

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

    for (const pluginId of RETIRED_PLUGIN_IDS) {
      yield* echo(
        `[dry-run] omp plugin uninstall --scope user ${pluginId} (only if omp lists it in the user scope)`,
      );
    }
    const registry = yield* docksRegistryState(paths);
    if (registry.kind === "unreadable") {
      yield* warn(unreadableRegistryWarning(registry.file));
    } else if (registry.kind === "listed") {
      yield* echo(`[dry-run] omp plugin marketplace remove ${RETIRED_MARKETPLACE}`);
    }
    yield* echo(
      `[dry-run] omp plugin link ${kitPluginDir(ctx.home)} (unless omp lists the kit plugin as linked there)`,
    );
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
  if (installed !== undefined) {
    operations.push(...(yield* retireMarketplacePlugins(ctx, paths, installed)));
  }

  const kitDir = kitPluginDir(ctx.home);
  const kitPluginPath = installed?.npm.get(KIT_PLUGIN_NAME)?.path;
  const linkedTarget = kitPluginPath === undefined ? undefined : yield* realPath(kitPluginPath);
  const linkedHere = linkedTarget !== undefined && linkedTarget === (yield* realPath(kitDir));
  const listedElsewhere = installed?.npm.has(KIT_PLUGIN_NAME) === true && !linkedHere;
  const removeFirst = listedElsewhere || (yield* kitPluginRecordedByNpm(paths));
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

  if (operations.some((operation) => operation.kind !== "marketplaceRemove")) {
    ctx.nextStepTriggers.ompRestart = true;
  }
  return pluginsInstalled;
});
