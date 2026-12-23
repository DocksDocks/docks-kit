import { Effect } from "effect";

import { bunBootstrap } from "../toolchain/bun";
import { EngineContext } from "./engineCtx";
import {
  belowFloor,
  installedVersion,
  outdatedReport,
  present,
  report,
} from "../toolchain/toolchain";
import { field } from "../toolchain/toolchainManifest";

export const MANAGED_TOOLS = ["bun"] as const;

export type ManagedTool = (typeof MANAGED_TOOLS)[number];

export const isManagedTool = (tool: string): tool is ManagedTool =>
  MANAGED_TOOLS.some((managed) => managed === tool);

export type ToolchainOperation =
  | { readonly op: "check"; readonly verbose: boolean }
  | {
      readonly op: "ensure";
      readonly tool: ManagedTool;
      readonly verbose: boolean;
      readonly dryRun: boolean;
    }
  | { readonly op: "outdated"; readonly refresh: boolean };

export const modeToolchain = Effect.fn("modeToolchain")(function* (operation: ToolchainOperation) {
  const ctx = yield* EngineContext;
  const { echo, verbose, warn } = ctx.services.logger;

  if (operation.op === "check") {
    yield* report(ctx);
    return 0;
  }
  if (operation.op === "outdated") {
    yield* outdatedReport(ctx, { refresh: operation.refresh });
    return 0;
  }

  const { tool } = operation;
  const alreadyInstalled = yield* present(ctx, tool);
  const runtime = yield* bunBootstrap(ctx, ctx.services);
  if (runtime.kind !== "ready") return 1;
  if (alreadyInstalled) {
    const probed = yield* installedVersion(ctx, tool);
    const floor = field(tool, "floor");
    const below = belowFloor(probed, floor);
    const label = probed === "" ? "version unknown" : probed;
    if (below) yield* warn(`bun ${probed} is below the kit floor ${floor}; run bun upgrade`);
    else if (ctx.dryRun) yield* echo(`[dry-run] bun present (${label})`);
    else yield* verbose(`bun present (${label})`);
  }
  return 0;
});
