/**
 * Test entry for the listener-order signal case: it runs the public engine
 * seam `engine.ts engine` with the arguments of the process under
 * `BunRuntime.runMain`, as `main.ts` does, with two test layers:
 *
 * - a `LoggerService` layer whose scoped finalizer fails, so an interrupt
 *   that ends the run in-process exits 1, not 130;
 * - a `Clock` whose first sleep writes the file that
 *   `SIGNAL_ENTRY_SLEEP_MARKER` names, so the test knows that the run waits
 *   at an interruptible point (the poll sleep of a held lock).
 */
import { writeFileSync } from "node:fs";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Clock, Effect, Layer } from "effect";

import { engine } from "../../src/engine";
import { makeEngineServices } from "../../src/engine-native/services";
import { DependencyManagerService, LoggerService, PlatformService } from "../../src/services";

const services = makeEngineServices();
const marker = process.env["SIGNAL_ENTRY_SLEEP_MARKER"] ?? "";
let marked = false;

const liveClock = Clock.Clock.defaultValue();
const markingClock: Clock.Clock = Object.assign(Object.create(liveClock) as Clock.Clock, {
  sleep: (duration: Parameters<Clock.Clock["sleep"]>[0]) => {
    if (!marked && marker !== "") {
      marked = true;
      writeFileSync(marker, String(process.pid));
    }
    return liveClock.sleep(duration);
  },
});

const failingLogger = Layer.effect(
  LoggerService,
  Effect.acquireRelease(Effect.succeed(services.logger), () =>
    Effect.die(new Error("test logger finalizer failed")),
  ),
);

engine(process.argv.slice(2)).pipe(
  Effect.provideService(Clock.Clock, markingClock),
  Effect.provide(
    Layer.mergeAll(
      BunServices.layer,
      failingLogger,
      Layer.succeed(DependencyManagerService, services.deps),
      Layer.succeed(PlatformService, services.platform),
    ),
  ),
  BunRuntime.runMain,
);
