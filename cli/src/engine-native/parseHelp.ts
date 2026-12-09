import { Effect, Schema } from "effect";

import type { Ctx } from "./index";

export class HelpShown extends Schema.TaggedError<HelpShown, { readonly brand: unique symbol }>()(
  "HelpShown",
  {},
) {}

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
