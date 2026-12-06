/**
 * EngineNative sync pipeline. config.yml merges through mergeOmpConfig
 * and models.yml through mergeOmpModels. Both preserve user-only keys.
 * Paths come from ompPaths because profiles, PI_CONFIG_DIR,
 * PI_CODING_AGENT_DIR, and XDG roots each move them. `engineSync` resolves
 * them once, before it takes the folder locks, and the pipeline writes only
 * there.
 * Resolution stays within the environment and file system probes so no omp
 * subcommand runs under ctx.dryRun.
 *
 * Split: file deploy lives in `ompFileDeploy.ts`, the kit plugin files in
 * `ompKitPlugin.ts`, the plugin pass (with the retirement of the docks
 * marketplace plugins) in `ompPlugins.ts`, and the retired-key prune in
 * `ompRemovals.ts`. This module keeps the orchestration plus the summary
 * surface.
 */

import { Effect } from "effect";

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
  ompPaths({ home: ctx.home, env: process.env, platform: ctx.services.platform.raw() });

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
 * and locked. The passes are Effect code: an interrupt stops a running omp
 * child through the process service and waits only for a started mutation
 * (`signalGuard.ts mutationRegion`), such as an atomic write.
 */
export const ompSync = Effect.fn("ompSync")(function* (folders: OmpWriteFolders) {
  const ctx = yield* EngineContext;
  yield* bunBootstrap(ctx, ctx.services);

  const { paths } = folders;
  const agentDir = paths.agentDir;
  if (!ctx.dryRun) yield* ensureDirectory(agentDir);

  yield* syncWholeFile(
    ctx,
    "SoT/.omp/AGENTS.md",
    p(agentDir, "AGENTS.md"),
    "omp AGENTS.md already in sync",
    "omp AGENTS.md synced",
  );
  yield* syncWholeFile(
    ctx,
    "SoT/.omp/mcp.json",
    p(agentDir, "mcp.json"),
    "omp mcp.json already in sync",
    "omp mcp.json synced",
  );
  const configFile = p(agentDir, "config.yml");
  const configBackedUp = yield* syncMergedYaml(
    ctx,
    "SoT/.omp/config.yml",
    configFile,
    mergeOmpConfig,
  );
  // mergeOmpConfig is additive, so the prune must run on the merged result.
  yield* syncOmpRemovals(ctx, configFile, configBackedUp);
  const modelsFile = p(agentDir, "models.yml");
  const modelsBackedUp = yield* syncMergedYaml(
    ctx,
    "SoT/.omp/models.yml",
    modelsFile,
    mergeOmpModels,
  );
  yield* syncOmpModelRemovals(ctx, modelsFile, modelsBackedUp);

  // The plugin pass links this directory, so the files must exist first. The
  // files deploy also without git: git gates only the omp plugin commands.
  yield* syncKitPlugin(ctx);

  const pluginsInstalled = yield* syncPlugins(ctx, paths);

  // A writing sync resolves the data root once more after the plugin pass.
  // While XDG resolution is active (Linux or macOS, a nonempty `XDG_DATA_HOME`,
  // and the default agent folder: a `PI_CODING_AGENT_DIR` changes it only for
  // the default profile, and a named profile always uses its own), omp adopts
  // the final XDG candidate of the active profile, `$XDG_DATA_HOME/omp` or
  // `$XDG_DATA_HOME/omp/profiles/<name>` for a named profile, while it exists,
  // else the config root. When this final root differs from the locked one, a
  // later omp process uses the other root and does not see the plugins of the
  // locked root, so the sync fails; the next sync locks and fills that root.
  // Only the final root counts: a candidate that appeared and disappeared again
  // during the run leaves the locked root and no failure. A dry run skips the
  // check.
  if (!ctx.dryRun) {
    const currentRoot = (yield* currentOmpPaths(ctx)).dataRoot;
    if (currentRoot !== paths.dataRoot) {
      yield* recordFailure(
        ctx,
        `omp data root moved to ${currentRoot} during the sync; run docks-kit sync again`,
      );
    }
  }
  const state: OmpState = { pluginsInstalled, agentDir };
  return state;
});

// -------------------------------------------------------------- summary ----

export const ompSummary = Effect.fnUntraced(function* (ctx: Ctx, state: OmpState) {
  const { echo } = ctx.services.logger;
  yield* echo(`omp:      ${state.agentDir}`);
  if (ctx.dryRun) return;
  yield* echo(
    state.pluginsInstalled === undefined
      ? "omp plugins: unknown (plugin inventory unavailable)"
      : `omp plugins: ${state.pluginsInstalled} installed`,
  );
});

/** The omp next steps. */
export function ompNextSteps(ctx: Ctx): Array<string> {
  const steps: Array<string> = [];
  if (ctx.verbose || ctx.nextStepTriggers.ompRestart) {
    steps.push("Restart omp to load any refreshed plugins, skills, or tools.");
  }
  return steps;
}
