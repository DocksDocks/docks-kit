import { Context, Layer } from "effect";
import type { Logger } from "./engine-native/logger";
import {
  makeEngineServices,
  type DependencyManager,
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

const live = makeEngineServices();

export const EngineServicesLive = Layer.mergeAll(
  Layer.succeed(LoggerService, live.logger),
  Layer.succeed(DependencyManagerService, live.deps),
  Layer.succeed(PlatformService, live.platform),
);
