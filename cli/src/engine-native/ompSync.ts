/**
 * EngineNative sync pipeline. config.yml merges through mergeOmpConfig
 * and models.yml through mergeOmpModels. Both preserve user-only keys.
 * Paths come from ompPaths because profiles, PI_CONFIG_DIR,
 * PI_CODING_AGENT_DIR, and XDG roots each move them. `engineSync` resolves
 * them once, before it takes the folder locks, and the pipeline writes only
 * there.
 * Resolution stays within the environment and filesystem probes so no omp
 * subcommand runs under ctx.dryRun.
 *
 * Split: file deploy lives in `ompFileDeploy.ts`, the kit plugin files in
 * `ompKitPlugin.ts`, the plugin pass (with the retirement of the docks
 * marketplace plugins) in `ompPlugins.ts`, and the retired-key prune in
 * `ompRemovals.ts`. This module keeps the orchestration plus the summary
 * surface.
 */

import { Effect } from "effect";

import { bridgePromise, bridgeSync } from "./bridge";
import { bunBootstrap } from "./bun";
import { EngineContext, type Ctx } from "./engineCtx";
import { p } from "./exec";
import { recordFailure } from "./failures";
import { ompPaths, type OmpPaths } from "./ompPaths";
import { mergeOmpConfig, mergeOmpModels } from "./ompYaml";
import { ensureDirectory, syncMergedYaml, syncWholeFile } from "./ompFileDeploy";
import { syncKitPlugin } from "./ompKitPlugin";
import { syncPlugins } from "./ompPlugins";
import { syncOmpModelRemovals, syncOmpRemovals } from "./ompRemovals";

export interface OmpState {
  /** The installed kit plugins, or undefined when the plugin pass could not read the inventory. */
  readonly pluginsInstalled: number | undefined;
  /** The omp agent folder that the sync wrote. */
  readonly agentDir: string;
}

/** The omp folders that a sync writes. */
export interface OmpWriteFolders {
  readonly paths: OmpPaths;
}

/** The omp paths of the run context `ctx`, from the environment and the XDG data root probe. */
const currentOmpPaths = (ctx: Ctx) =>
  bridgeSync("ompPaths", () =>
    ompPaths({
      home: ctx.home,
      env: process.env,
      platform: ctx.services.platform.raw(),
    }),
  );

/**
 * Resolve the omp paths of this run. `engineSync` resolves them once, under
 * the sync lock, takes a folder lock in each folder, and gives the result to
 * `ompSync`. A second resolution could pick an XDG data root that another
 * sync created after the locks.
 */
export const ompWriteFolders = Effect.fn("ompWriteFolders")(function* () {
  const paths = yield* currentOmpPaths(yield* EngineContext);
  const folders: OmpWriteFolders = { paths };
  return folders;
});

/**
 * Run the omp pipeline in `folders`, the folders that `engineSync` resolved
 * and locked. Each pass that a later child of plan #290 moves runs through
 * the bridge, so an interrupt waits until the pass settles.
 */
export const ompSync = Effect.fn("ompSync")(function* (folders: OmpWriteFolders) {
  const ctx = yield* EngineContext;
  yield* bridgePromise("bunBootstrap", () => bunBootstrap(ctx, ctx.services));

  const { paths } = folders;
  const agentDir = paths.agentDir;
  if (!ctx.dryRun) yield* bridgeSync("ensureDirectory", () => ensureDirectory(agentDir));

  yield* bridgeSync("syncWholeFile AGENTS.md", () =>
    syncWholeFile(
      ctx,
      "SoT/.omp/AGENTS.md",
      p(agentDir, "AGENTS.md"),
      "omp AGENTS.md already in sync",
      "omp AGENTS.md synced",
    ),
  );
  yield* bridgeSync("syncWholeFile mcp.json", () =>
    syncWholeFile(
      ctx,
      "SoT/.omp/mcp.json",
      p(agentDir, "mcp.json"),
      "omp mcp.json already in sync",
      "omp mcp.json synced",
    ),
  );
  const configFile = p(agentDir, "config.yml");
  const configBackedUp = yield* bridgeSync("syncMergedYaml config.yml", () =>
    syncMergedYaml(ctx, "SoT/.omp/config.yml", configFile, mergeOmpConfig),
  );
  // mergeOmpConfig is additive, so the prune must run on the merged result.
  yield* bridgeSync("syncOmpRemovals", () => syncOmpRemovals(ctx, configFile, configBackedUp));
  const modelsFile = p(agentDir, "models.yml");
  const modelsBackedUp = yield* bridgeSync("syncMergedYaml models.yml", () =>
    syncMergedYaml(ctx, "SoT/.omp/models.yml", modelsFile, mergeOmpModels),
  );
  yield* bridgeSync("syncOmpModelRemovals", () =>
    syncOmpModelRemovals(ctx, modelsFile, modelsBackedUp),
  );

  // The plugin pass links this directory, so the files must exist first. The
  // files deploy also without git: git gates only the omp plugin commands.
  yield* bridgeSync("syncKitPlugin", () => syncKitPlugin(ctx));

  const pluginsInstalled = yield* bridgePromise("syncPlugins", () => syncPlugins(ctx, paths));

  // omp adopts `$XDG_DATA_HOME/omp` once it exists. When another sync created
  // it during this run, a later omp process uses that root and does not see
  // the plugins of the locked root. The next sync locks and fills the new root.
  if (!ctx.dryRun) {
    const currentRoot = (yield* currentOmpPaths(ctx)).dataRoot;
    if (currentRoot !== paths.dataRoot) {
      yield* Effect.sync(() =>
        recordFailure(
          ctx,
          `omp data root moved to ${currentRoot} during the sync; run docks-kit sync again`,
        ),
      );
    }
  }
  const state: OmpState = { pluginsInstalled, agentDir };
  return state;
});

// -------------------------------------------------------------- summary ----

export function ompSummary(ctx: Ctx, state: OmpState): void {
  const { echo } = ctx.services.logger;
  echo(`omp:      ${state.agentDir}`);
  if (ctx.dryRun) return;
  echo(
    state.pluginsInstalled === undefined
      ? "omp plugins: unknown (plugin inventory unavailable)"
      : `omp plugins: ${state.pluginsInstalled} installed`,
  );
}

/** The omp next steps. */
export function ompNextSteps(ctx: Ctx): Array<string> {
  const steps: Array<string> = [];
  if (ctx.verbose || ctx.nextStepTriggers.ompRestart) {
    steps.push("Restart omp to load any refreshed plugins, skills, or tools.");
  }
  return steps;
}
