import { Effect } from "effect";

import * as payload from "../payload";
import { bunBootstrap } from "../toolchain/bun";
import { EngineContext, recordFailure, type Ctx } from "../engine/engineCtx";
import { ensureDirectory } from "../runtime/fileText";
import { ompPaths, type OmpPaths } from "./ompPaths";
import { mergeOmpModels } from "./ompYaml";
import { deployYaml, prepareMergedYaml, prepareOmpConfig, syncWholeFile } from "./ompFileDeploy";
import { recordOmpFullSync } from "./ompFullSync";
import { syncKitPlugin } from "./ompKitPlugin";
import { syncPlugins } from "./ompPlugins";
import { p } from "../runtime/pathJoin";

export interface OmpState {
  readonly pluginsInstalled: number | undefined;

  readonly agentDir: string;
}

const currentOmpPaths = (ctx: Ctx) =>
  ompPaths({ home: ctx.home, env: process.env, platform: ctx.services.platform.raw() });

export const ompWriteFolders = Effect.fn("ompWriteFolders")(function* () {
  return yield* currentOmpPaths(yield* EngineContext);
});

export const ompSync = Effect.fn("ompSync")(function* (
  paths: OmpPaths,
  options?: { readonly payloadPreloaded?: boolean },
) {
  const ctx = yield* EngineContext;
  if (!options?.payloadPreloaded) {
    yield* Effect.sync(() => {
      if (Object.hasOwn(payload, "preloadPayload")) payload.preloadPayload();
    });
  }
  const agentDir = paths.agentDir;
  const config = yield* prepareOmpConfig(p(agentDir, "config.yml"));
  const models = yield* prepareMergedYaml(
    "SoT/.omp/models.yml",
    p(agentDir, "models.yml"),
    mergeOmpModels,
  );
  yield* bunBootstrap(ctx, ctx.services);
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
  yield* deployYaml(ctx, config);
  yield* deployYaml(ctx, models);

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
