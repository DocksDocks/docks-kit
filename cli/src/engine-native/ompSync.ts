import { Effect } from "effect";

import { bunBootstrap } from "./bun";
import { EngineContext, type Ctx } from "./engineCtx";
import { p } from "./exec";
import { recordFailure } from "./failures";
import { ompPaths, type OmpPaths } from "./ompPaths";
import { mergeOmpConfig, mergeOmpModels } from "./ompYaml";
import { ensureDirectory, syncMergedYaml, syncWholeFile } from "./ompFileDeploy";
import { recordOmpFullSync } from "./ompFullSync";
import { syncKitPlugin } from "./ompKitPlugin";
import { syncPlugins } from "./ompPlugins";
import { syncOmpModelRemovals, syncOmpRemovals } from "./ompRemovals";

export interface OmpState {
  readonly pluginsInstalled: number | undefined;

  readonly agentDir: string;
}

export interface OmpWriteFolders {
  readonly paths: OmpPaths;
}

const currentOmpPaths = (ctx: Ctx) =>
  ompPaths({ home: ctx.home, env: process.env, platform: ctx.services.platform.raw() });

export const ompWriteFolders = Effect.fn("ompWriteFolders")(function* () {
  const paths = yield* currentOmpPaths(yield* EngineContext);
  const folders: OmpWriteFolders = { paths };
  return folders;
});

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

  yield* syncOmpRemovals(ctx, configFile, configBackedUp);
  const modelsFile = p(agentDir, "models.yml");
  const modelsBackedUp = yield* syncMergedYaml(
    ctx,
    "SoT/.omp/models.yml",
    modelsFile,
    mergeOmpModels,
  );
  yield* syncOmpModelRemovals(ctx, modelsFile, modelsBackedUp);

  yield* syncKitPlugin(ctx);

  const pluginsInstalled = yield* syncPlugins(ctx, paths);

  if (!ctx.dryRun) {
    const currentRoot = (yield* currentOmpPaths(ctx)).dataRoot;
    if (currentRoot !== paths.dataRoot) {
      yield* recordFailure(
        ctx,
        `omp data root moved to ${currentRoot} during the sync; run docks-kit sync again`,
      );
    } else if (ctx.failures.length === 0) {
      yield* recordOmpFullSync(paths);
    }
  }
  const state: OmpState = { pluginsInstalled, agentDir };
  return state;
});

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

export function ompNextSteps(ctx: Ctx): Array<string> {
  const steps: Array<string> = [];
  if (ctx.verbose || ctx.nextStepTriggers.ompRestart) {
    steps.push("Restart omp to load any refreshed plugins, skills, or tools.");
  }
  return steps;
}
