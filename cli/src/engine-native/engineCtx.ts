import { Context, type Deferred, Effect } from "effect";

import { kitHome } from "../kitHome";
import type { BunBootstrapFailure, BunRuntimeState } from "./bun";
import { engineHome } from "./home";
import type { TerminalLease } from "./logger";
import type { EngineServices } from "./services";

export interface Ctx {
  readonly repoDir: string;
  readonly home: string;
  dryRun: boolean;
  verbose: boolean;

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

export interface CtxOptions {
  readonly envGlobals: boolean;
}

export const makeCtx = Effect.fn("makeCtx")(function* (
  services: EngineServices,
  options: CtxOptions,
) {
  const env = process.env;
  const home = engineHome(env);
  const globals: NodeJS.ProcessEnv = options.envGlobals ? env : {};
  const repoDir = yield* kitHome();
  const ctx: Ctx = {
    repoDir,
    home,
    dryRun: globals["DRY_RUN"] === "1",
    verbose: globals["DOCKS_KIT_VERBOSE"] === "1",
    services,
    nextStepTriggers: {
      ompRestart: false,
    },
    failures: [],
  };
  return ctx;
});
