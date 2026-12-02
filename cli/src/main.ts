#!/usr/bin/env bun
import { Command, CliOutput } from "effect/cli";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Exit, Fiber, Layer } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";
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

const root = rootCommand.pipe(Command.withSubcommands(COMMANDS));

/** The usage line that Effect renders for the root command, which has subcommands. */
const ROOT_USAGE = "docks-kit <subcommand> [flags]";

const defaultFormatter = CliOutput.defaultFormatter();

// v4's default formatter renders `name vversion`, but the `docks-kit` launcher
// compares `--version` against the bare `package.json` version. The CLI output
// presenter prints the result with `Console.log`, which adds the one newline.
// The root help also shows the root-only tier toggles, which take no subcommand.
const kitFormatter: CliOutput.Formatter = {
  ...defaultFormatter,
  formatVersion: (_name, version) => version,
  formatHelpDoc: (doc) =>
    defaultFormatter.formatHelpDoc(
      doc.usage === ROOT_USAGE ? { ...doc, usage: `${TIER_USAGE}\n  ${ROOT_USAGE}` } : doc,
    ),
};

/**
 * The exit of a public run: the code of a recorded signal, after every
 * finalizer, also when a finalizer failed after the signal; else the default.
 */
const signalTeardown: Teardown = (exit, onExit) => {
  const signalled = recordedSignalCode();
  if (signalled !== undefined) onExit(signalled);
  else defaultTeardown(exit, onExit);
};

// Harness-private raw channel:
// `DOCKS_KIT_ENGINE=native-raw` bypasses effect/cli and hands the raw engine
// argv to EngineNative so golden tests drive the internal vocabulary directly.
// Only this channel honors the unprefixed env globals DRY_RUN and DOCKS_KIT_VERBOSE.
// PUBLIC engine execution lives at the engine.ts seam after the CLI has
// parsed and normalized flag spellings, --flag value forms, and non-engine commands.
if (process.env["DOCKS_KIT_ENGINE"] === "native-raw") {
  const rawArgs = process.argv.slice(2);
  const rawOperation = rawArgs.join(" ") || "default";
  // The raw channel bypasses BunRuntime.runMain, so its own signal listeners
  // record the code (130 for SIGINT, 143 for SIGTERM) and interrupt the run:
  // the process service stops each child and waits for it, and a started
  // mutation settles. The process exits with the recorded code after the run.
  const run = Effect.runFork(
    Effect.scoped(
      Effect.andThen(
        // The listener runs only after `runFork` gave the fiber.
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

// Validate and normalize before parsing because the kit refuses to guess at unrecognized
// or duplicated flags, and Effect 4 would otherwise negate `--no-<flag>` into a real
// mutating run. This seam owns argument normalization.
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
  (program) => BunRuntime.runMain(program, { teardown: signalTeardown }),
);
