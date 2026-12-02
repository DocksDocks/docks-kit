/**
 * Test entry for the listener-order signal case: it runs the public engine
 * seam `engine.ts engine` with the arguments of the process under
 * `BunRuntime.runMain`, as `main.ts` does, with the live process service
 * (`HostProcess.layer`) and two test layers:
 *
 * - a `LoggerService` layer whose scoped finalizer fails, so the default
 *   teardown of an interrupt would exit 1; the teardown of `main.ts`, which
 *   this entry gives `runMain` too, exits with the recorded 130;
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
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Clock, Effect, Layer } from "effect";
import { defaultTeardown } from "effect/Runtime";

import { engine } from "../../src/engine";
import { HostProcess } from "../../src/engine-native/exec";
import { recordedSignalCode } from "../../src/engine-native/signalGuard";
import { makeEngineServices } from "../../src/engine-native/services";
import { DependencyManagerService, LoggerService, PlatformService } from "../../src/services";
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
const signallingClock: Clock.Clock = Object.assign(Object.create(liveClock) as Clock.Clock, {
  sleep: (duration: Parameters<Clock.Clock["sleep"]>[0]) => {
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
});

const failingLogger = Layer.effect(
  LoggerService,
  Effect.acquireRelease(Effect.succeed(services.logger), () =>
    Effect.die(new Error("test logger finalizer failed")),
  ),
);

engine(process.argv.slice(2)).pipe(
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
  (program) =>
    BunRuntime.runMain(program, {
      // The teardown of main.ts: the recorded signal code, after every finalizer.
      teardown: (exit, onExit) => {
        const signalled = recordedSignalCode();
        if (signalled !== undefined) onExit(signalled);
        else defaultTeardown(exit, onExit);
      },
    }),
);
