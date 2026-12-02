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
import { Effect, type FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { DependencyManagerService, LoggerService, PlatformService } from "../services";
import type { LegacyStepFailed } from "./bridge";
import type { BunInstallFolderFailed } from "./bun";
import { EngineContext, makeCtx, type KitHomeInvalid } from "./engineCtx";
import type { LeaseHeld } from "./logger";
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
 * `PlatformError` (a failed upgrade-log removal only warns), a YAML merge or
 * prune with `OmpYamlInvalid`, a kit plugin prune removal with
 * `PluginFolderRemoveFailed` or `PluginFileRemoveFailed`, and the temporary
 * installer folder of the Bun bootstrap with `BunInstallFolderFailed`.
 */
export type EngineFailure =
  | LegacyStepFailed
  | LockAcquireError
  | KitHomeInvalid
  | LeaseHeld
  | PlatformError
  | OmpYamlInvalid
  | PluginFolderRemoveFailed
  | PluginFileRemoveFailed
  | BunInstallFolderFailed;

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
  LoggerService | DependencyManagerService | PlatformService | FileSystem.FileSystem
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
    verbose: (msg) => {
      if (ctx.verbose) baseLogger.verbose(msg);
    },
    warn: (msg) => baseLogger.warn(msg),
    err: (msg) => baseLogger.err(msg),
    echo: (line) => baseLogger.echo(line),
    acquireTerminal: (message) => baseLogger.acquireTerminal(message),
  };
  const ctx = yield* makeCtx(
    { logger, deps: yield* DependencyManagerService, platform: yield* PlatformService },
    { envGlobals: options.envGlobals === true },
  );
  const operation =
    argv[0] === "toolchain"
      ? modeToolchain(argv.slice(1))
      : engineSync(argv[0] === "sync" ? argv.slice(1) : argv);
  const refused = (message: string) =>
    Effect.sync(() => {
      logger.err(message);
      return 2;
    });
  return yield* operation.pipe(
    Effect.provideService(EngineContext, ctx),
    Effect.catchTags({
      HelpShown: () => Effect.succeed(0),
      UsageRefused: (refusal) => refused(refusal.message),
      LockWaitInvalid: (invalid) => refused(invalid.message),
    }),
  );
});
