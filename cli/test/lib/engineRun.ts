/**
 * Run EngineNative in-process with test engine services, under the layers
 * that main.ts provides with the live ones.
 */
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

import { runEngineNative } from "../../src/engine-native";
import { HostProcess } from "../../src/engine-native/exec";
import type { EngineServices } from "../../src/engine-native/services";
import { engineServicesLayer } from "../../src/services";

/**
 * The layers of one engine run: the Bun platform services, `services`, and
 * the process service `hostProcess` (the live one when absent).
 */
export const engineLayer = (
  services: EngineServices,
  hostProcess: Layer.Layer<HostProcess> = HostProcess.layer,
) => Layer.mergeAll(BunServices.layer, engineServicesLayer(services), hostProcess);

/** Run the engine operation `argv` with `services` and resolve with its exit code. */
export function runEngine(
  argv: ReadonlyArray<string>,
  services: EngineServices,
  options?: {
    readonly envGlobals?: boolean;
    readonly hostProcess?: Layer.Layer<HostProcess>;
  },
): Promise<number> {
  return Effect.runPromise(
    runEngineNative(argv, options).pipe(
      Effect.provide(engineLayer(services, options?.hostProcess)),
    ),
  );
}
