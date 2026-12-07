/**
 * Effect rim over the engine's injectable capabilities: Context.Services with
 * live layers built from the shared factory (engine-native/services.ts).
 * Composed ONCE at main.ts, for the public CLI
 * and the raw golden channel — command code accesses services via `yield*`,
 * never by re-providing.
 */
import { Context, Effect, Layer } from "effect";
import { HostProcess } from "./engine-native/exec";
import type { Logger } from "./engine-native/logger";
import {
  makeEngineServices,
  type DependencyManager,
  type EngineServices,
  type Platform,
} from "./engine-native/services";

export class LoggerService extends Context.Service<LoggerService, Logger>()("docks-kit/Logger") {}

export class DependencyManagerService extends Context.Service<
  DependencyManagerService,
  DependencyManager
>()("docks-kit/DependencyManager") {}

export class PlatformService extends Context.Service<PlatformService, Platform>()(
  "docks-kit/Platform",
) {}

/** The three engine services of `services` as one layer. */
export const engineServicesLayer = (
  services: EngineServices,
): Layer.Layer<LoggerService | DependencyManagerService | PlatformService> =>
  Layer.mergeAll(
    Layer.succeed(LoggerService, services.logger),
    Layer.succeed(DependencyManagerService, services.deps),
    Layer.succeed(PlatformService, services.platform),
  );

/**
 * The live engine services and the process service. The version reads of the
 * dependency manager run through the same `HostProcess` as the passes.
 */
export const EngineServicesLive = Layer.unwrap(
  Effect.gen(function* () {
    const process = yield* HostProcess;
    return engineServicesLayer(makeEngineServices({ process }));
  }),
).pipe(Layer.provideMerge(HostProcess.layer));
