/**
 * EngineNative — the supported sync/toolchain engine.
 *
 * Golden suites drive it through main.ts's harness-private `native-raw`
 * channel, which bypasses effect/cli so tests see the internal argv
 * vocabulary directly.
 *
 * Split: run context lives in `engineCtx.ts`, the bounded runner in
 * `syncConcurrency.ts`, and sync dispatch in `syncDispatch.ts`. This
 * module keeps the entry routing and re-exports the public surface so
 * existing import paths keep working.
 */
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

/**
 * A run that failed: each failure keeps the original value that the seam
 * prints. An unrecovered file operation of an omp pass fails with its
 * `PlatformError` (a failed upgrade-log removal is recovered when its warning
 * succeeds; when that warning fails, the run fails with the `LoggerWriteFailed`
 * of the warning, not with the removal error), a YAML merge or prune with
 * `OmpYamlInvalid`, a kit plugin prune
 * removal with `PluginFolderRemoveFailed` or `PluginFileRemoveFailed`, and the
 * temporary installer folder of the Bun bootstrap with
 * `BunInstallFolderFailed`, and the failed stop of an interrupted child with
 * `ProcessStopFailed`.
 */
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

/**
 * Run one engine operation and succeed with its exit code. Help, a refused
 * usage, and an invalid lock wait are already exit codes, after their text.
 * `options.envGlobals` defaults to false; only the main.ts native-raw branch
 * sets it, so the public CLI ignores env globals.
 */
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
    // `ctx` exists before any line prints: makeCtx prints nothing.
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
  // An interrupted run does not wait for its writes. Otherwise the run waits
  // until every write settled, and a write error fails the run after its own
  // failure, as the throwing `finally` of the Promise seam did.
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
  const settled = yield* Effect.exit(logger.settle);
  if (Exit.isSuccess(settled)) return yield* exit;
  return yield* Effect.failCause(
    Exit.isSuccess(exit) ? settled.cause : Cause.combine(exit.cause, settled.cause),
  );
});
