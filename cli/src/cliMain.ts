import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer } from "effect";
import { Command, CliOutput } from "effect/cli";

import { EngineServicesLive } from "./services";
import { KIT_VERSION } from "./kitVersion";
import { prepareArgv } from "./argv";
import { COMMANDS } from "./commands/registry";
import { rootCommand, TIER_USAGE } from "./commands/root";
import { OmpYamlReader } from "./engine-native/ompFastMode";
import { runPublicMain } from "./publicRun";

const root = rootCommand.pipe(
  Command.withSubcommands(COMMANDS),
  Command.provide(Layer.mergeAll(EngineServicesLive, OmpYamlReader.layer)),
);

const ROOT_USAGE = "docks-kit <subcommand> [flags]";

const defaultFormatter = CliOutput.defaultFormatter();

const kitFormatter: CliOutput.Formatter = {
  formatCliError: defaultFormatter.formatCliError,
  formatError: defaultFormatter.formatError,
  formatErrors: defaultFormatter.formatErrors,
  formatVersion: (_name, version) => version,
  formatHelpDoc: (doc) =>
    defaultFormatter.formatHelpDoc(
      doc.usage === ROOT_USAGE ? { ...doc, usage: `${TIER_USAGE}\n  ${ROOT_USAGE}` } : doc,
    ),
};

export function runCli(args: ReadonlyArray<string>): void {
  const prepared = prepareArgv(args);
  if (prepared.kind === "reject") {
    process.stderr.write(`${prepared.message}\n`);
    process.exit(prepared.exitCode);
  }

  Command.runWith(root, { version: KIT_VERSION })(prepared.args).pipe(
    Effect.provide(Layer.mergeAll(BunServices.layer, CliOutput.layer(kitFormatter))),
    runPublicMain,
  );
}
