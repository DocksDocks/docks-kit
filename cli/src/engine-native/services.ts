/**
 * Shared service factory — the single construction point for the engine's
 * injectable capabilities (the output policy is in logger.ts). The Effect rim wraps
 * them in Layers (cli/src/services.ts `engineServicesLayer`), which main.ts
 * provides to the public CLI and to the harness-private native-raw entry, so
 * every execution path shares one implementation.
 */
import { Effect } from "effect";

import {
  DEPENDENCIES,
  hostProbeExecutor,
  resolveDependency,
  resolvePath,
  resolveVersion,
  type DependencySpec,
  type ProbeExecutor,
  type ProbeResult,
  type ToolId,
} from "./deps";
import { liveHostProcess, type HostProcess, type ProcessStopFailed } from "./exec";
import { makeLogger, type Logger, type LoggerSinks, type LoggerWriteFailed } from "./logger";
import { platformName, rawPlatform, type PlatformName } from "./os";

export type { Logger } from "./logger";

/**
 * The dependency methods. `probe`, `version`, and `path` are Effects that
 * fail with `ProcessStopFailed` when the stop of an interrupted version read
 * fails.
 */
export interface DependencyManager {
  readonly spec: (id: ToolId) => DependencySpec;
  readonly probe: (id: ToolId) => Effect.Effect<ProbeResult, ProcessStopFailed>;
  readonly version: (id: ToolId) => Effect.Effect<string, ProcessStopFailed>;
  readonly path: (id: ToolId) => Effect.Effect<string, ProcessStopFailed>;
  readonly warnMissing: (
    id: ToolId,
    logger: Logger,
    context?: string,
  ) => Effect.Effect<void, LoggerWriteFailed>;
}

export interface Platform {
  readonly raw: () => NodeJS.Platform;
  readonly name: () => PlatformName;
}

export interface EngineServices {
  readonly logger: Logger;
  readonly deps: DependencyManager;
  readonly platform: Platform;
}

export interface EngineServiceOptions {
  readonly sinks?: LoggerSinks;
  /** The process service of the version reads; the live one when absent. */
  readonly process?: HostProcess["Service"];
}

/** Platform view over an injectable platform id. */
export const makePlatform = (pf: NodeJS.Platform = rawPlatform()): Platform => ({
  raw: () => pf,
  name: () => platformName(pf),
});

/** DependencyManager whose hints default to the INJECTED platform, not the host. */
export const makeDependencyManager = (
  platform: Platform,
  exec: ProbeExecutor = hostProbeExecutor(liveHostProcess),
): DependencyManager => {
  const warned = new Set<ToolId>();
  return {
    spec: (id) => {
      const s = DEPENDENCIES[id];
      return { ...s, installHint: (pf = platform.raw()) => s.installHint(pf) };
    },
    probe: (id) => resolveDependency(DEPENDENCIES[id], exec, platform.raw()),
    version: (id) => resolveVersion(DEPENDENCIES[id], exec, platform.raw()),
    path: (id) => resolvePath(DEPENDENCIES[id], exec, platform.raw()),
    warnMissing: (id, logger, context) =>
      Effect.suspend(() => {
        if (warned.has(id)) return Effect.void;
        warned.add(id);
        const suffix = context !== undefined && context !== "" ? ` (${context})` : "";
        return logger.warn(
          `${id} not installed — ${DEPENDENCIES[id].installHint(platform.raw())}${suffix}`,
        );
      }),
  };
};

export const makeEngineServices = (opts?: EngineServiceOptions): EngineServices => {
  const platform = makePlatform();
  const logger = makeLogger(opts?.sinks ?? {});
  return {
    logger,
    deps: makeDependencyManager(platform, hostProbeExecutor(opts?.process ?? liveHostProcess)),
    platform,
  };
};
