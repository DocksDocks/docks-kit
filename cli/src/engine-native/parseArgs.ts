import { Effect } from "effect";

import { EngineContext } from "./engineCtx";
import { HelpShown, printUsage, UsageRefused } from "./parseHelp";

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
        yield* printUsage(ctx);
        return yield* new HelpShown();
      default:
        return yield* new UsageRefused({ message: `Unknown arg: ${arg}` });
    }
  }
});
