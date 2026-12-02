/**
 * Failure ledger for harness-CLI operations. A kit-managed plugin or
 * marketplace command that exits non-zero is recorded here so engineSync can list
 * it and exit non-zero instead of reporting a clean sync.
 */
import { Effect } from "effect";

import type { Ctx } from "./index";

/**
 * Record a failed harness-CLI operation. The warning still prints immediately so
 * position in the output is preserved; the recorded message also lets engineSync
 * list the failure in the summary and exit non-zero.
 */
export const recordFailure = (ctx: Ctx, message: string) =>
  Effect.suspend(() => {
    ctx.failures.push(message);
    return ctx.services.logger.warn(message);
  });
