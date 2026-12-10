import { Effect } from "effect";

import type { Ctx } from "./index";

export const recordFailure = (ctx: Ctx, message: string) =>
  Effect.suspend(() => {
    ctx.failures.push(message);
    return ctx.services.logger.warn(message);
  });
