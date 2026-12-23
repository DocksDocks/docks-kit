import { Context, type Deferred, Effect, Schema } from "effect";

import { kitHome } from "../kitHome";
import type { ProcessStopFailed } from "../runtime/exec";
import { engineHome } from "../runtime/home";
import type { LoggerWriteFailed } from "../runtime/logger";
import type { EngineServices } from "./services";

export type BunRuntimeState =
  | { readonly kind: "ready"; readonly executable: string }
  | {
      readonly kind: "deferred";
      readonly reason: "missing-curl" | "download-failed" | "installer-failed" | "install-failed";
    };

export class BunInstallFolderFailed extends Schema.TaggedError<
  BunInstallFolderFailed,
  { readonly brand: unique symbol }
>()("BunInstallFolderFailed", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export type BunBootstrapFailure = LoggerWriteFailed | ProcessStopFailed | BunInstallFolderFailed;

export interface Ctx {
  readonly repoDir: string;
  readonly home: string;
  readonly dryRun: boolean;
  readonly verbose: boolean;

  readonly services: EngineServices;

  bunRuntime?: Deferred.Deferred<BunRuntimeState, BunBootstrapFailure>;

  readonly nextStepTriggers: {
    ompRestart: boolean;
  };

  readonly failures: Array<string>;
}

export const recordFailure = (ctx: Ctx, message: string) =>
  Effect.suspend(() => {
    ctx.failures.push(message);
    return ctx.services.logger.warn(message);
  });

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
