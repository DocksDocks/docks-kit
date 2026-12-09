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

export const engineServicesLayer = (
  services: EngineServices,
): Layer.Layer<LoggerService | DependencyManagerService | PlatformService> =>
  Layer.mergeAll(
    Layer.succeed(LoggerService, services.logger),
    Layer.succeed(DependencyManagerService, services.deps),
    Layer.succeed(PlatformService, services.platform),
  );

export const EngineServicesLive = Layer.unwrap(
  Effect.gen(function* () {
    const process = yield* HostProcess;
    return engineServicesLayer(makeEngineServices({ process }));
  }),
).pipe(Layer.provideMerge(HostProcess.layer));
