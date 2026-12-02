/**
 * EngineNative run context: the shared `Ctx` shape, the `EngineContext`
 * service that carries it through the Effect code, and its construction from
 * the environment. Code that is not Effect code yet reads and writes the same
 * plain `Ctx`, which the Effect code passes on.
 */
import { Context, type Deferred, Effect, Schema } from "effect";

import { kitHome } from "../kitHome";
import { bridgeSync } from "./bridge";
import type { BunBootstrapFailure, BunRuntimeState } from "./bun";
import { engineHome } from "./home";
import type { TerminalLease } from "./logger";
import type { EngineServices } from "./services";

export interface Ctx {
  readonly repoDir: string;
  readonly home: string;
  dryRun: boolean;
  verbose: boolean;
  /** Injected capability seam (logger/deps/platform) — see services.ts. */
  readonly services: EngineServices;
  terminalLease?: TerminalLease;
  /** The Bun bootstrap outcome of this run; the first `bun.ts bunBootstrap` call creates it. */
  bunRuntime?: Deferred.Deferred<BunRuntimeState, BunBootstrapFailure>;
  /** Per-run next-step triggers (Output Policy): advice prints only when its trigger changed or --verbose. */
  readonly nextStepTriggers: {
    ompRestart: boolean;
  };
  /** Harness-CLI operations that failed this run; a non-empty list fails the sync. */
  readonly failures: Array<string>;
}

/** The run context of one engine operation. */
export class EngineContext extends Context.Service<EngineContext, Ctx>()(
  "docks-kit/EngineContext",
) {}

/** `kitHome()` refused the kit home, for example an explicit `DOCKS_KIT_HOME` without a manifest. */
export class KitHomeInvalid extends Schema.TaggedError<
  KitHomeInvalid,
  { readonly brand: unique symbol }
>()("KitHomeInvalid", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface CtxOptions {
  /**
   * True only on the harness-private native-raw channel: seed `Ctx` from the
   * unprefixed env globals DRY_RUN and DOCKS_KIT_VERBOSE
   * (the historical ${VAR:-default} contract). The public CLI takes the same
   * behavior from flags.
   */
  readonly envGlobals: boolean;
}

/**
 * Build the run context. HOME applies on every path;
 * the env globals apply only when `options.envGlobals` is true.
 */
export const makeCtx = Effect.fn("makeCtx")(function* (
  services: EngineServices,
  options: CtxOptions,
) {
  const env = process.env;
  const home = yield* bridgeSync("engineHome", () => engineHome(env));
  const globals: NodeJS.ProcessEnv = options.envGlobals ? env : {};
  // kitHome() moves with #297; until then it is bridged, and its refusal is KitHomeInvalid.
  const repoDir = yield* bridgeSync("kitHome", () => kitHome()).pipe(
    Effect.mapError(
      (failed) => new KitHomeInvalid({ message: failed.message, cause: failed.cause }),
    ),
  );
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
