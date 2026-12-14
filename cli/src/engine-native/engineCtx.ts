import { Context, type Deferred, Effect } from "effect";

import { kitHome } from "../kitHome";
import type { BunBootstrapFailure, BunRuntimeState } from "./bun";
import { engineHome } from "./home";
import type { TerminalLease } from "./logger";
import type { EngineServices } from "./services";

export interface Ctx {
  readonly repoDir: string;
  readonly home: string;
  readonly dryRun: boolean;
  readonly verbose: boolean;

  readonly services: EngineServices;
  terminalLease?: TerminalLease;

  bunRuntime?: Deferred.Deferred<BunRuntimeState, BunBootstrapFailure>;

  readonly nextStepTriggers: {
    ompRestart: boolean;
  };

  readonly failures: Array<string>;
}

export class EngineContext extends Context.Service<EngineContext, Ctx>()(
  "docks-kit/EngineContext",
) {}

export interface RunFlags {
  readonly dryRun: boolean;
  readonly verbose: boolean;
}

export const makeCtx = Effect.fn("makeCtx")(function* (services: EngineServices, flags: RunFlags) {
  const home = engineHome(process.env);
  const repoDir = yield* kitHome();
  const ctx: Ctx = {
    repoDir,
    home,
    dryRun: flags.dryRun,
    verbose: flags.verbose,
    services,
    nextStepTriggers: {
      ompRestart: false,
    },
    failures: [],
  };
  return ctx;
});
