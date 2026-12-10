#!/usr/bin/env bun
import { Command, CliOutput } from "effect/cli";
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, Fiber, Layer } from "effect";
import { EngineServicesLive } from "./services";
import { GENERATED_PACKAGE_VERSION } from "./generated/sotPayload";
import { COMMANDS, prepareArgv } from "./argv";
import { rootCommand, TIER_USAGE } from "./commands/root";
import { engineFailureDetail } from "./engine";
import { runEngineNative } from "./engine-native";
import { OmpYamlReader } from "./engine-native/ompFastMode";
import {
  RAW_SIGNAL_EXIT_CODES,
  recordedSignalCode,
  recordSignal,
} from "./engine-native/signalGuard";
import { runPublicMain } from "./publicRun";

const root = rootCommand.pipe(Command.withSubcommands(COMMANDS));

const ROOT_USAGE = "docks-kit <subcommand> [flags]";

const defaultFormatter = CliOutput.defaultFormatter();

const kitFormatter: CliOutput.Formatter = {
  ...defaultFormatter,
  formatVersion: (_name, version) => version,
  formatHelpDoc: (doc) =>
    defaultFormatter.formatHelpDoc(
      doc.usage === ROOT_USAGE ? { ...doc, usage: `${TIER_USAGE}\n  ${ROOT_USAGE}` } : doc,
    ),
};

if (process.env["DOCKS_KIT_ENGINE"] === "native-raw") {
  const rawArgs = process.argv.slice(2);
  const rawOperation = rawArgs.join(" ") || "default";

  const run = Effect.runFork(
    Effect.scoped(
      Effect.andThen(
        recordSignal(RAW_SIGNAL_EXIT_CODES, () => Effect.runFork(Fiber.interrupt(run))),
        runEngineNative(rawArgs, { envGlobals: true }).pipe(
          Effect.provide(Layer.mergeAll(BunServices.layer, EngineServicesLive)),
        ),
      ),
    ),
  );
  const exit = await Effect.runPromise(Fiber.await(run));
  const signalled = recordedSignalCode();
  if (signalled !== undefined) process.exit(signalled);
  if (Exit.isSuccess(exit)) process.exit(exit.value);
  process.stderr.write(
    `docks-kit raw operation '${rawOperation}' failed: ${engineFailureDetail(exit.cause)}\n`,
  );
  process.exit(1);
}

const prepared = prepareArgv(process.argv.slice(2));
if (prepared.kind === "reject") {
  process.stderr.write(`${prepared.message}\n`);
  process.exit(prepared.exitCode);
}

Command.runWith(root, { version: GENERATED_PACKAGE_VERSION })(prepared.args).pipe(
  Effect.provide(
    Layer.mergeAll(
      BunServices.layer,
      EngineServicesLive,
      OmpYamlReader.layer,
      CliOutput.layer(kitFormatter),
    ),
  ),
  runPublicMain,
);
