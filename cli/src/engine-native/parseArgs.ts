/**
 * EngineNative flag layer: the argv dispatch loop of `docks-kit sync`.
 * Help text and the intended aborts live in parseHelp.ts.
 */
import { Effect } from "effect";

import { EngineContext } from "./engineCtx";
import { HelpShown, printUsage, UsageRefused } from "./parseHelp";

/**
 * Read the sync flags into the run context. `-h` or `--help` prints the help
 * and fails with `HelpShown`; any other word fails with `UsageRefused`.
 */
export const parseArgs = Effect.fn("parseArgs")(function* (args: ReadonlyArray<string>) {
  const ctx = yield* EngineContext;
  for (const arg of args) {
    switch (arg) {
      case "--dry-run":
        ctx.dryRun = true;
        continue;
      case "--verbose":
        ctx.verbose = true;
        continue;
      case "-h":
      case "--help":
        yield* Effect.sync(() => printUsage(ctx));
        return yield* new HelpShown();
      default:
        return yield* new UsageRefused({ message: `Unknown arg: ${arg}` });
    }
  }
});
