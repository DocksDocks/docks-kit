/**
 * Help text and the intended aborts of the EngineNative flag layer. Kept
 * dependency-free (besides injected ctx) so the dispatch loop and its callers
 * can share it without import cycles. `index.ts runEngineNative` turns each
 * abort into its exit code.
 */
import { Schema } from "effect";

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

export function printUsage(ctx: Ctx): void {
  const { echo } = ctx.services.logger;
  const argv0 = "docks-kit sync";
  echo(`Usage: ${argv0} [flags]`);
  echo("");
  echo("Global flags");
  echo("  --dry-run         preview without applying");
  echo(
    "  --verbose         also print no-op confirmations (already in sync, up to date, left as-is)",
  );
}
