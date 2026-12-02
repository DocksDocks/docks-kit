/**
 * Direct mode for `toolchain`. Same public argv vocabulary, golden-tested
 * messages, same exit codes. It calls the Effect passes of `toolchain.ts` and
 * `bun.ts` directly.
 */
import { Effect } from "effect";

import { bunBootstrap } from "./bun";
import { EngineContext } from "./engineCtx";
import { UsageRefused } from "./parseHelp";
import { belowFloor, field, installedVersion, outdatedReport, present, report } from "./toolchain";

const TOOLCHAIN_USAGE = "Usage: toolchain [check|ensure <tool> [--dry-run]|outdated [--refresh]]";

export const modeToolchain = Effect.fn("modeToolchain")(function* (args: ReadonlyArray<string>) {
  const ctx = yield* EngineContext;
  const { echo, verbose, warn } = ctx.services.logger;
  const words = args.filter((arg) => !arg.startsWith("--"));
  const op = words[0] ?? "check";
  const tool = words[1] ?? "";
  for (const arg of args) {
    if (arg === "--verbose") ctx.verbose = true;
    else if (arg === "--dry-run") ctx.dryRun = true;
  }
  if (words.length > (op === "ensure" ? 2 : 1)) {
    return yield* new UsageRefused({ message: TOOLCHAIN_USAGE });
  }

  if (op === "check") {
    yield* report(ctx);
    return 0;
  }
  if (op === "outdated") {
    yield* outdatedReport(ctx, { refresh: args.includes("--refresh") });
    return 0;
  }
  if (op !== "ensure") return yield* new UsageRefused({ message: TOOLCHAIN_USAGE });
  if (tool === "") return yield* new UsageRefused({ message: "Usage: toolchain ensure <tool>" });
  if (tool !== "bun") {
    return yield* new UsageRefused({
      message: "toolchain ensure supports managed tools only (bun)",
    });
  }
  // `bun` is the one managed tool, and its bootstrap is silent when Bun is
  // already installed. Probe first so the no-op confirmation the `--verbose`
  // contract promises is not mistaken for a fresh install.
  const alreadyInstalled = yield* present(ctx, "bun");
  const runtime = yield* bunBootstrap(ctx, ctx.services);
  if (runtime.kind !== "ready") return 1;
  if (alreadyInstalled) {
    // A present tool whose --version cannot be read reports `unknown` in the
    // doctor table; keep the same vocabulary rather than an empty pair of
    // parentheses. `ensure` never upgrades (policy `present`), but a Bun
    // below the kit floor is a real problem, so it warns on every run.
    const probed = yield* installedVersion(ctx, "bun");
    const floor = field("bun", "floor");
    const below = belowFloor(probed, floor);
    const label = probed === "" ? "version unknown" : probed;
    yield* Effect.sync(() => {
      if (below) warn(`bun ${probed} is below the kit floor ${floor}; run bun upgrade`);
      else if (ctx.dryRun) echo(`[dry-run] bun present (${label})`);
      else verbose(`bun present (${label})`);
    });
  }
  return 0;
});
