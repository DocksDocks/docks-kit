/**
 * Help text and the intended aborts of the EngineNative flag layer.
 * `index.ts runEngineNative` turns each abort into its exit code.
 */
import { Effect, Schema } from "effect";

import type { Ctx } from "./index";

/** The run printed its help; it exits 0. */
export class HelpShown extends Schema.TaggedError<HelpShown, { readonly brand: unique symbol }>()(
  "HelpShown",
  {},
) {}

/** The arguments are not a usage of the operation; the run prints `message` and exits 2. */
export class UsageRefused extends Schema.TaggedError<
  UsageRefused,
  { readonly brand: unique symbol }
>()("UsageRefused", { message: Schema.String }) {}

export const printUsage = Effect.fnUntraced(function* (ctx: Ctx) {
  const { echo } = ctx.services.logger;
  const argv0 = "docks-kit sync";
  yield* echo(`Usage: ${argv0} [flags]`);
  yield* echo("");
  yield* echo("Global flags");
  yield* echo("  --dry-run         preview without applying");
  yield* echo(
    "  --verbose         also print no-op confirmations (already in sync, up to date, left as-is)",
  );
});
