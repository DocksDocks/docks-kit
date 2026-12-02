/**
 * EngineNative omp plugin pass: the retirement of the docks marketplace
 * plugins, the link of the kit plugin that `ompKitPlugin.ts syncKitPlugin`
 * writes, and the pi-intercom notice. Split from ompSync.ts; the
 * orchestration still lives there.
 *
 * The kit plugin now ships the content of the retired `docks@docks` and
 * `plan-lifecycle@docks` marketplace plugins. Each real sync uninstalls their
 * user-scope installs, warns about their project-scope installs, and then
 * removes the `docks` marketplace. A second sync after a successful
 * retirement runs no omp mutation for it.
 *
 * Sync no longer installs, updates, or configures pi-intercom; the `talk`
 * tool of the kit plugin replaces it. While the inventory of the store lists
 * pi-intercom, each real sync prints one notice and changes nothing for it.
 */
import { Effect, FileSystem, Option, Result } from "effect";

import { bridgeSync } from "./bridge";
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

/** The marketplace plugins whose content the kit plugin now ships. */
const RETIRED_PLUGIN_IDS = ["docks@docks", "plan-lifecycle@docks"] as const;
/** The marketplace of the retired plugins. */
const RETIRED_MARKETPLACE = "docks";
/** The label of the marketplace in progress, failure, and summary texts. */
const RETIRED_MARKETPLACE_LABEL = `${RETIRED_MARKETPLACE} marketplace`;

// -------------------------------------------------------------- plugins ----

interface InstalledNpmPlugin {
  /** The `version` string of the row; omp lists a local link without one. */
  readonly version: string | undefined;
  /** The `node_modules` entry of the plugin, a symbolic link for a linked plugin. */
  readonly path: string | undefined;
}

/** The install scopes of omp marketplace plugins. */
type MarketplaceScope = "user" | "project";

interface InstalledMarketplacePlugin {
  /** The composite id `<plugin>@<marketplace>`. */
  readonly id: string;
  readonly scope: MarketplaceScope;
}

interface InstalledPlugins {
  /** One row for each scope that holds a marketplace plugin. */
  readonly marketplace: ReadonlyArray<InstalledMarketplacePlugin>;
  readonly npm: Map<string, InstalledNpmPlugin>;
}

/** One successful plugin operation, named in the sync summary line. */
type PluginOperation =
  | { readonly kind: "link"; readonly id: string }
  | { readonly kind: "uninstall"; readonly id: string }
  | { readonly kind: "marketplaceRemove" };

/** The inventory of `omp plugin list --json`, or undefined when omp gives none that parses. */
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

  // `omp plugin list --json` reports marketplace rows as
  // `{ id: "<plugin>@<marketplace>", scope, entries: [...] }`. The composite
  // id is the token that `omp plugin uninstall` takes. omp emits one row for
  // each scope that holds the plugin.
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

/** The npm package that sync installed and configured before the `talk` tool replaced it. */
const PI_INTERCOM = "pi-intercom";
/** A version that the notice prints as it is: 1 to 64 characters, none of them a control or a space. */
const NOTICE_VERSION = /^[0-9A-Za-z.+-]{1,64}$/;
/** Control characters and line breaks, which a one-line terminal text must not hold. */
const TERMINAL_UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

/**
 * The notice for a store whose inventory lists pi-intercom. `store` is the
 * plugin store folder; `version` is the `version` of the inventory row. The
 * store path loses its control characters and line breaks, and a version
 * outside `NOTICE_VERSION` reads as `unknown version`, so the notice stays one
 * line of terminal-safe text. The notice gives no removal command: omp
 * resolves a name at removal time, and no record shows who installed the
 * package.
 */
export function piIntercomNotice(store: string, version: string | undefined): string {
  const safeStore = store.replace(TERMINAL_UNSAFE, "");
  const installed =
    version !== undefined && NOTICE_VERSION.test(version)
      ? `version ${version}`
      : "unknown version";
  return `Notice: the omp plugin store ${safeStore} lists ${PI_INTERCOM}, ${installed}. docks-kit no longer installs or updates ${PI_INTERCOM}. The talk tool of the kit plugin replaces it. ${PI_INTERCOM} 0.19.0 from npm does not load on omp 19.2 or later.`;
}

/** Names one operation. */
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

/**
 * Run the omp plugin command `args` for `plugin`. Succeeds with true when it
 * exits 0; a failed command goes to the failure ledger with the manual
 * command, and the result is false.
 */
const runPluginCommand = Effect.fnUntraced(function* (
  ctx: Ctx,
  paths: OmpPaths,
  plugin: string,
  args: ReadonlyArray<string>,
) {
  const { clearProgress, progress } = ctx.services.logger;
  yield* bridgeSync("logger", () => progress(`Updating omp plugin ${plugin}...`));
  const result = yield* spawnOmp(paths, args, ["ignore", "pipe", "pipe"]);
  yield* bridgeSync("logger", () => clearProgress());
  if (result.error === undefined && result.exitCode === 0) return true;

  yield* bridgeSync("recordFailure", () =>
    recordFailure(
      ctx,
      `omp plugin operation failed for ${plugin}: ${processFailureSummary(result)}; run manually: omp ${args.join(" ")}`,
    ),
  );
  return false;
});

/** The real path of `path`, or undefined when it cannot be resolved. */
const realPath = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.realPath(path).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
  );

// ----------------------------------------------------------- retirement ----

/**
 * What a registry file says about the `docks` marketplace. `unreadable` names a
 * file that exists but cannot be read or parsed: it can still hold the entry.
 */
type RegistryState =
  | { readonly kind: "listed" | "absent" }
  | { readonly kind: "unreadable"; readonly file: string };

/** A registry state, or `missing` when no registry file exists at the path. */
type RegistryFile = RegistryState | { readonly kind: "missing" };

const registryState = Effect.fnUntraced(function* (
  registryFile: string,
): Effect.fn.Return<RegistryFile, never, FileSystem.FileSystem> {
  const read = yield* Effect.result(readTextKeepingBom(registryFile));
  if (Result.isFailure(read)) {
    // Only a missing path is no registry; a denied or failed read can hide the entry.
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

/**
 * Whether omp knows the `docks` marketplace. omp reads the active registry
 * `<data root>/marketplaces.json`. Upstream `getMarketplacesRegistryPath`
 * copies a legacy `<config root>/marketplaces.json` forward only when it
 * resolves an XDG data root that has no active registry yet. So a legacy
 * entry counts only when no active registry exists; beside an active
 * registry it is stale.
 */
const docksRegistryState = Effect.fnUntraced(function* (
  paths: OmpPaths,
): Effect.fn.Return<RegistryState, never, FileSystem.FileSystem> {
  const active = yield* registryState(p(paths.dataRoot, "marketplaces.json"));
  if (active.kind !== "missing") return active;
  if (paths.dataRoot === paths.configRoot) return { kind: "absent" };
  const legacy = yield* registryState(p(paths.configRoot, "marketplaces.json"));
  return legacy.kind === "missing" ? { kind: "absent" } : legacy;
});

/** The warning for a registry that can hold the `docks` entry but cannot be read. */
function unreadableRegistryWarning(file: string): string {
  return `omp marketplace registry ${file} cannot be read or parsed — the docks marketplace is not removed; repair the file, then run docks-kit sync again`;
}

/**
 * Removes the folder of the retired plugin upgrade log, which only the
 * marketplace plugin upgrades wrote. The kit owns the folder. The removal is
 * one started mutation. When the removal or its status line fails, the pass
 * only warns, as the base `catch` did; a failed warning fails the pass.
 */
const removeUpgradeLog = Effect.fnUntraced(function* (ctx: Ctx) {
  const { verbose, warn } = ctx.services.logger;
  const fs = yield* FileSystem.FileSystem;
  const dir = p(kitCacheDir(ctx.home), "omp-plugin-upgrades");
  if (!(yield* pathExists(dir))) return;
  const removed = yield* Effect.result(
    Effect.andThen(
      mutationRegion(fs.remove(dir, { recursive: true, force: true })),
      bridgeSync("logger", () => verbose(`removed the retired omp plugin upgrade log ${dir}`)),
    ),
  );
  if (Result.isFailure(removed)) {
    const { failure } = removed;
    const detail = errorMessage(
      failure._tag === "PlatformError" ? nodeError(failure) : failure.cause,
    );
    yield* bridgeSync("logger", () =>
      warn(`retired omp plugin upgrade log not removed: ${detail}`),
    );
  }
});

/**
 * Uninstalls each user-scope install of a retired plugin and warns about each
 * project-scope install, which belongs to that project. Then removes the
 * `docks` marketplace when no uninstall failed and omp knows the marketplace.
 * Succeeds with the successful operations.
 */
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
      yield* bridgeSync("logger", () =>
        warn(
          `omp plugin ${pluginId} is installed at project scope and docks-kit no longer ships it; run from that project: omp plugin uninstall --scope project ${pluginId}`,
        ),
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

  // A failed uninstall keeps the marketplace, so the manual command still resolves the id.
  if (uninstallFailed) return operations;
  const registry = yield* docksRegistryState(paths);
  if (registry.kind === "unreadable") {
    yield* bridgeSync("logger", () => warn(unreadableRegistryWarning(registry.file)));
  } else if (registry.kind === "listed") {
    const args = ["plugin", "marketplace", "remove", RETIRED_MARKETPLACE];
    if (yield* runPluginCommand(ctx, paths, RETIRED_MARKETPLACE_LABEL, args)) {
      operations.push({ kind: "marketplaceRemove" });
    }
  }
  return operations;
});

/**
 * The warning of an unavailable inventory when git is present. The pass then
 * runs `omp plugin link` for the kit plugin, because no inventory row shows
 * that the link is current.
 */
const INVENTORY_UNAVAILABLE =
  "omp plugin inventory unavailable — the pi-intercom check and the retirement of the docks marketplace plugins are skipped until the next sync; sync runs omp plugin link for the kit plugin";
/** The warning of an unavailable inventory when git is missing. The pass then changes no plugin. */
const INVENTORY_UNAVAILABLE_NO_GIT =
  "omp plugin inventory unavailable — the pi-intercom check is skipped until the next sync; without git, sync runs no omp plugin change";

/**
 * Run the plugin pass. `paths` are the omp paths that the sync locked.
 * Succeeds with the number of installed kit plugins, or undefined when the
 * pass could not read the inventory and linked no kit plugin.
 *
 * Only the omp plugin commands (uninstall, marketplace removal, link) need
 * git. Without git, a real run reads the inventory, warns when it is
 * unavailable, prints the pi-intercom notice, counts the kit plugin that the
 * inventory lists, and runs no plugin command. omp itself can copy its legacy
 * marketplace registry into the active data root during that read, as it
 * does on any plugin command. A dry run and a run without omp spawn no omp
 * command and print no notice.
 */
export const syncPlugins = Effect.fn("syncPlugins")(function* (ctx: Ctx, paths: OmpPaths) {
  const { change, clearProgress, echo, progress, verbose, warn } = ctx.services.logger;
  const { deps } = ctx.services;

  if (!ctx.dryRun) yield* removeUpgradeLog(ctx);

  // The dependency probes move with #298; until then they are bridged.
  if ((yield* bridgeSync("deps.probe omp", () => deps.probe("omp"))).state === "missing") {
    yield* bridgeSync("deps.warnMissing omp", () =>
      deps.warnMissing(
        "omp",
        ctx.services.logger,
        "deployed omp config only — plugin pass skipped; re-run sync after installing",
      ),
    );
    return undefined;
  }
  const gitMissing =
    (yield* bridgeSync("deps.probe git", () => deps.probe("git"))).state === "missing";
  if (gitMissing) {
    yield* bridgeSync("deps.warnMissing git", () =>
      deps.warnMissing(
        "git",
        ctx.services.logger,
        "omp plugin changes skipped; re-run sync after installing",
      ),
    );
  }

  if (ctx.dryRun) {
    if (gitMissing) return undefined;
    // A dry run reads no inventory, so it previews the uninstall of each retired id.
    for (const pluginId of RETIRED_PLUGIN_IDS) {
      yield* bridgeSync("logger", () =>
        echo(`[dry-run] omp plugin uninstall --scope user ${pluginId}`),
      );
    }
    const registry = yield* docksRegistryState(paths);
    if (registry.kind === "unreadable") {
      yield* bridgeSync("logger", () => warn(unreadableRegistryWarning(registry.file)));
    } else if (registry.kind === "listed") {
      yield* bridgeSync("logger", () =>
        echo(`[dry-run] omp plugin marketplace remove ${RETIRED_MARKETPLACE}`),
      );
    }
    yield* bridgeSync("logger", () => echo(`[dry-run] omp plugin link ${kitPluginDir(ctx.home)}`));
    return undefined;
  }

  yield* bridgeSync("logger", () => progress("Checking installed omp plugins..."));
  const installed = yield* installedPluginsFromCli(paths);
  yield* bridgeSync("logger", () => clearProgress());

  if (installed === undefined) {
    yield* bridgeSync("logger", () =>
      warn(gitMissing ? INVENTORY_UNAVAILABLE_NO_GIT : INVENTORY_UNAVAILABLE),
    );
  } else {
    const piIntercom = installed.npm.get(PI_INTERCOM);
    if (piIntercom !== undefined) {
      yield* bridgeSync("logger", () =>
        echo(piIntercomNotice(p(paths.dataRoot, "plugins"), piIntercom.version)),
      );
    }
  }
  // The kit plugin count that the inventory shows: undefined when the inventory is unavailable.
  let pluginsInstalled: number | undefined;
  if (installed !== undefined) pluginsInstalled = installed.npm.has(KIT_PLUGIN_NAME) ? 1 : 0;
  if (gitMissing) return pluginsInstalled;

  const operations: Array<PluginOperation> = [];
  if (installed !== undefined) {
    operations.push(...(yield* retireMarketplacePlugins(ctx, paths, installed)));
  }

  // The kit plugin is linked when omp's entry resolves to the kit directory.
  // A refresh never applies: the link always points at the current files.
  const kitDir = kitPluginDir(ctx.home);
  const kitPluginPath = installed?.npm.get(KIT_PLUGIN_NAME)?.path;
  const linkedTarget = kitPluginPath === undefined ? undefined : yield* realPath(kitPluginPath);
  if (linkedTarget !== undefined && linkedTarget === (yield* realPath(kitDir))) {
    yield* bridgeSync("logger", () => verbose(`omp kit plugin ${KIT_PLUGIN_NAME} already linked`));
  } else if (yield* runPluginCommand(ctx, paths, KIT_PLUGIN_NAME, ["plugin", "link", kitDir])) {
    operations.push({ kind: "link", id: KIT_PLUGIN_NAME });
    pluginsInstalled = 1;
  }

  if (operations.length === 0) {
    yield* bridgeSync("logger", () => verbose("omp plugins already in sync"));
    return pluginsInstalled;
  }

  yield* bridgeSync("logger", () =>
    change(`omp plugins synced: ${operations.map(describeOperation).join(", ")}`),
  );
  // A link or an uninstall changes the plugins that omp loads. A marketplace
  // removal alone changes no loaded plugin.
  if (operations.some((operation) => operation.kind !== "marketplaceRemove")) {
    ctx.nextStepTriggers.ompRestart = true;
  }
  return pluginsInstalled;
});
