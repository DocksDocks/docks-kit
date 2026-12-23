import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

import { engine } from "../../src/engine";
import type { EngineOperation } from "../../src/engine/native";
import { runPublicMain } from "../../src/publicRun";
import { EngineServicesLive } from "../../src/services";

const GOLDEN_OPERATIONS: Record<string, EngineOperation> = {
  sync: { command: "sync", dryRun: false, verbose: false },
  "sync --dry-run": { command: "sync", dryRun: true, verbose: false },
  "sync --verbose": { command: "sync", dryRun: false, verbose: true },
  "sync --dry-run --verbose": { command: "sync", dryRun: true, verbose: true },
  "toolchain check": { command: "toolchain", op: "check", verbose: false },
};

const command = process.argv.slice(2).join(" ");
const operation = GOLDEN_OPERATIONS[command];
if (operation === undefined) {
  process.stderr.write(`golden engine entry: no operation for '${command}'\n`);
  process.exit(2);
}

engine(operation).pipe(
  Effect.provide(Layer.mergeAll(BunServices.layer, EngineServicesLive)),
  runPublicMain,
);
