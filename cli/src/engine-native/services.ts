/**
 * Shared service factory — the single construction point for the engine's
 * injectable capabilities (Output Policy in DESIGN.md). The Effect rim wraps
 * them in Layers (cli/src/services.ts `engineServicesLayer`), which main.ts
 * provides to the public CLI and to the harness-private native-raw entry, so
 * every execution path shares one implementation.
 */
import type { Effect } from "effect";

import type { LegacyStepFailed } from "./bridge";
import {
  DEPENDENCIES,
  defaultProbeExecutor,
  resolveDependency,
  resolvePath,
  resolveVersion,
  type DependencySpec,
  type ProbeExecutor,
  type ProbeResult,
  type ToolId,
} from "./deps";
import { makeLogger, type Logger, type LoggerSinks } from "./logger";
import { platformName, rawPlatform, type PlatformName } from "./os";

export type { Logger } from "./logger";

/**
 * The dependency methods. `probe`, `version`, and `path` are Effects that
 * fail with `LegacyStepFailed` when a bridged call into the process layer or
 * the home lookup throws or rejects.
 */
export interface DependencyManager {
  readonly spec: (id: ToolId) => DependencySpec;
  readonly probe: (id: ToolId) => Effect.Effect<ProbeResult, LegacyStepFailed>;
  readonly version: (id: ToolId) => Effect.Effect<string, LegacyStepFailed>;
  readonly path: (id: ToolId) => Effect.Effect<string, LegacyStepFailed>;
  readonly warnMissing: (id: ToolId, logger: Logger, context?: string) => void;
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
}

/** Platform view over an injectable platform id. */
export const makePlatform = (pf: NodeJS.Platform = rawPlatform()): Platform => ({
  raw: () => pf,
  name: () => platformName(pf),
});

/** DependencyManager whose hints default to the INJECTED platform, not the host. */
export const makeDependencyManager = (
  platform: Platform,
  exec: ProbeExecutor = defaultProbeExecutor,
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
    warnMissing: (id, logger, context) => {
      if (warned.has(id)) return;
      warned.add(id);
      const suffix = context !== undefined && context !== "" ? ` (${context})` : "";
      logger.warn(`${id} not installed — ${DEPENDENCIES[id].installHint(platform.raw())}${suffix}`);
    },
  };
};

export const makeEngineServices = (opts?: EngineServiceOptions): EngineServices => {
  const platform = makePlatform();
  const logger = makeLogger(opts?.sinks ?? {});
  return {
    logger,
    deps: makeDependencyManager(platform),
    platform,
  };
};
