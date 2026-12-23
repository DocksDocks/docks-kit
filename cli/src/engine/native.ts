import { Cause, Effect, Exit, type FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

import type { KitHomeInvalid } from "../kitHome";
import { DependencyManagerService, LoggerService, PlatformService } from "../services";
import { EngineContext, makeCtx, type BunInstallFolderFailed, type RunFlags } from "./engineCtx";
import type { HostProcess, ProcessStopFailed } from "../runtime/exec";
import type { LockAcquireError } from "../runtime/kitLock";
import type { LeaseHeld, LoggerWriteFailed } from "../runtime/logger";
import { modeToolchain, type ToolchainOperation } from "./modes";
import type { OmpTargetRefused } from "../omp/ompFileDeploy";
import type { PluginFileRemoveFailed, PluginFolderRemoveFailed } from "../omp/ompKitPlugin";
import type { OmpYamlInvalid } from "../omp/ompYaml";
import type { Logger } from "./services";
import { engineSync } from "./syncDispatch";

export type { Ctx } from "./engineCtx";

export type EngineFailure =
  | LockAcquireError
  | KitHomeInvalid
  | LeaseHeld
  | PlatformError
  | OmpYamlInvalid
  | OmpTargetRefused
  | PluginFolderRemoveFailed
  | PluginFileRemoveFailed
  | BunInstallFolderFailed
  | ProcessStopFailed
  | LoggerWriteFailed;

export type EngineOperation =
  | ({ readonly command: "sync" } & RunFlags)
  | ({ readonly command: "toolchain" } & ToolchainOperation);

export const runEngineNative: (
  operation: EngineOperation,
) => Effect.Effect<
  number,
  EngineFailure,
  LoggerService | DependencyManagerService | PlatformService | HostProcess | FileSystem.FileSystem
> = Effect.fn("runEngineNative")(function* (operation: EngineOperation) {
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
    {
      dryRun: "dryRun" in operation && operation.dryRun,
      verbose: "verbose" in operation && operation.verbose,
    },
  );
  const run = operation.command === "sync" ? engineSync() : modeToolchain(operation);
  const exit = yield* Effect.exit(
    run.pipe(
      Effect.provideService(EngineContext, ctx),
      Effect.catchTag("LockWaitInvalid", (invalid) => Effect.as(logger.err(invalid.message), 2)),
    ),
  );

  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
  const settled = yield* Effect.exit(logger.settle);
  if (Exit.isSuccess(settled)) return yield* exit;
  return yield* Effect.failCause(
    Exit.isSuccess(exit) ? settled.cause : Cause.combine(exit.cause, settled.cause),
  );
});
