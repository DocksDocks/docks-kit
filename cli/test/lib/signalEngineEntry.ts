/**
 * Test entry for the listener-order signal cases: it runs the public engine
 * seam `engine.ts engine` for a writing sync under the public
 * runner of `main.ts` (`publicRun.ts runPublicMain`), with the live process
 * service (`HostProcess.layer`) and two test layers. With
 * `SIGNAL_ENTRY_BEFORE_ENGINE` set, it sleeps in a loop before the engine
 * starts, as the update nudge of `sync` runs before it.
 *
 * - a `LoggerService` layer whose scoped finalizer fails, so the default
 *   teardown of an interrupt would exit 1; the public runner exits with the
 *   recorded 130;
 * - a `Clock` whose sleeps drive the case: the first sleep (the poll sleep
 *   of a held lock, an interruptible point) writes the file that
 *   `SIGNAL_ENTRY_SLEEP_MARKER` names; a later sleep, once the file that
 *   `SIGNAL_REQUEST_FILE` names holds `SIGTERM` or `SIGINT`, raises that
 *   signal on this process once.
 *
 * It runs without the self-signal preload, so it publishes its own pid record
 * (`supervisedRun.ts publishPidRecordOrExit`) when it starts. The process
 * signals only itself, so no pid can name another process.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Clock, Effect, Layer } from "effect";

import { engine } from "../../src/engine";
import { HostProcess } from "../../src/engine-native/exec";
import { makeEngineServices } from "../../src/engine-native/services";
import { DependencyManagerService, LoggerService, PlatformService } from "../../src/services";
import { runPublicMain } from "../../src/publicRun";
import { publishPidRecordOrExit } from "./supervisedRun";

publishPidRecordOrExit("signal engine entry");

const services = makeEngineServices();
const marker = process.env["SIGNAL_ENTRY_SLEEP_MARKER"] ?? "";
const request = process.env["SIGNAL_REQUEST_FILE"] ?? "";
let marked = false;
let raised = false;

/** The signal that the request file asks for, if it holds one. */
const requestedSignal = (): "SIGTERM" | "SIGINT" | undefined => {
  if (request === "" || !existsSync(request)) return undefined;
  const signal = readFileSync(request, "utf8").trim();
  return signal === "SIGTERM" || signal === "SIGINT" ? signal : undefined;
};

const liveClock = Clock.Clock.defaultValue();
const signallingClock: Clock.Clock = {
  currentTimeMillis: liveClock.currentTimeMillis,
  currentTimeMillisUnsafe: () => liveClock.currentTimeMillisUnsafe(),
  currentTimeNanos: liveClock.currentTimeNanos,
  currentTimeNanosUnsafe: () => liveClock.currentTimeNanosUnsafe(),
  monotonicTimeNanos: liveClock.monotonicTimeNanos,
  monotonicTimeNanosUnsafe: () => liveClock.monotonicTimeNanosUnsafe(),
  sleep: (duration) => {
    if (!marked) {
      marked = true;
      if (marker !== "") writeFileSync(marker, String(process.pid));
    } else if (!raised) {
      const signal = requestedSignal();
      if (signal !== undefined) {
        raised = true;
        process.kill(process.pid, signal);
      }
    }
    return liveClock.sleep(duration);
  },
};

const failingLogger = Layer.effect(
  LoggerService,
  Effect.acquireRelease(Effect.succeed(services.logger), () =>
    Effect.die(new Error("test logger finalizer failed")),
  ),
);

// With SIGNAL_ENTRY_BEFORE_ENGINE set, the entry sleeps before the engine, as
// the update nudge runs before it: the signal comes before the engine starts.
const beforeEngine = (process.env["SIGNAL_ENTRY_BEFORE_ENGINE"] ?? "") !== "";
const sync = engine({ command: "sync", dryRun: false, verbose: false });
const program = beforeEngine
  ? Effect.andThen(Effect.forever(Effect.sleep("20 millis")), sync)
  : sync;

program.pipe(
  Effect.provideService(Clock.Clock, signallingClock),
  Effect.provide(
    Layer.mergeAll(
      BunServices.layer,
      HostProcess.layer,
      failingLogger,
      Layer.succeed(DependencyManagerService, services.deps),
      Layer.succeed(PlatformService, services.platform),
    ),
  ),
  // The runner of main.ts: the signal record and the recorded exit code after every finalizer.
  runPublicMain,
);
