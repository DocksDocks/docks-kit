import { Cause, Effect, Exit, type FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

import type { KitHomeInvalid } from "../kitHome";
import { DependencyManagerService, LoggerService, PlatformService } from "../services";
import type { BunInstallFolderFailed } from "./bun";
import { EngineContext, makeCtx } from "./engineCtx";
import type { HostProcess, ProcessStopFailed } from "./exec";
import type { LeaseHeld, LoggerWriteFailed } from "./logger";
import { modeToolchain } from "./modes";
import type { PluginFileRemoveFailed, PluginFolderRemoveFailed } from "./ompKitPlugin";
import type { OmpYamlInvalid } from "./ompYaml";
import type { Logger } from "./services";
import { engineSync, type LockAcquireError } from "./syncDispatch";

export type { Ctx } from "./engineCtx";
export { runBounded } from "./syncConcurrency";
export type { SyncConcurrency, SyncTask } from "./syncConcurrency";

export type EngineFailure =
  | LockAcquireError
  | KitHomeInvalid
  | LeaseHeld
  | PlatformError
  | OmpYamlInvalid
  | PluginFolderRemoveFailed
  | PluginFileRemoveFailed
  | BunInstallFolderFailed
  | ProcessStopFailed
  | LoggerWriteFailed;

export const runEngineNative: (
  argv: ReadonlyArray<string>,
  options?: { readonly envGlobals?: boolean },
) => Effect.Effect<
  number,
  EngineFailure,
  LoggerService | DependencyManagerService | PlatformService | HostProcess | FileSystem.FileSystem
> = Effect.fn("runEngineNative")(function* (
  argv: ReadonlyArray<string>,
  options: { readonly envGlobals?: boolean } = {},
) {
  const baseLogger = yield* LoggerService;
  const logger: Logger = {
    change: (msg) => baseLogger.change(msg),
    progress: (msg) => baseLogger.progress(msg),
    clearProgress: () => baseLogger.clearProgress(),

    verbose: (msg) => Effect.suspend(() => (ctx.verbose ? baseLogger.verbose(msg) : Effect.void)),
    warn: (msg) => baseLogger.warn(msg),
    err: (msg) => baseLogger.err(msg),
    echo: (line) => baseLogger.echo(line),
    withTerminal: (message, use) => baseLogger.withTerminal(message, use),
    settle: baseLogger.settle,
  };
  const ctx = yield* makeCtx(
    { logger, deps: yield* DependencyManagerService, platform: yield* PlatformService },
    { envGlobals: options.envGlobals === true },
  );
  const operation =
    argv[0] === "toolchain"
      ? modeToolchain(argv.slice(1))
      : engineSync(argv[0] === "sync" ? argv.slice(1) : argv);
  const refused = (message: string) => Effect.as(logger.err(message), 2);
  const exit = yield* Effect.exit(
    operation.pipe(
      Effect.provideService(EngineContext, ctx),
      Effect.catchTags({
        HelpShown: () => Effect.succeed(0),
        UsageRefused: (refusal) => refused(refusal.message),
        LockWaitInvalid: (invalid) => refused(invalid.message),
      }),
    ),
  );

  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
  const settled = yield* Effect.exit(logger.settle);
  if (Exit.isSuccess(settled)) return yield* exit;
  return yield* Effect.failCause(
    Exit.isSuccess(exit) ? settled.cause : Cause.combine(exit.cause, settled.cause),
  );
});
