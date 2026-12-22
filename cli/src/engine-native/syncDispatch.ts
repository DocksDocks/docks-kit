import { Cause, Effect } from "effect";

import * as payload from "../payload";
import { EngineContext, type Ctx } from "./engineCtx";
import type { OmpPaths } from "./ompPaths";
import { ompNextSteps, ompSummary, ompSync, ompWriteFolders } from "./ompSync";
import { folderLocks, homeLock, lockWaitMs } from "./syncLocks";

export const engineSync = Effect.fn("engineSync")(function* () {
  const ctx = yield* EngineContext;
  if (ctx.dryRun) {
    yield* Effect.sync(() => payload.preloadPayload());
    return yield* runPipeline(yield* ompWriteFolders());
  }
  return yield* Effect.scoped(lockedSync(ctx)).pipe(
    Effect.catchTag("KitLockHeld", (held) => Effect.as(ctx.services.logger.err(held.message), 1)),
  );
});

const lockedSync = Effect.fn("lockedSync")(function* (ctx: Ctx) {
  const waitMs = yield* lockWaitMs;
  yield* homeLock(ctx.home, waitMs);
  const omp = yield* ompWriteFolders();
  yield* folderLocks([omp.agentDir, omp.dataRoot], waitMs);
  yield* Effect.sync(() => payload.preloadPayload());
  return yield* runPipeline(omp);
});

const runPipeline = Effect.fn("runPipeline")(function* (omp: OmpPaths) {
  const ctx = yield* EngineContext;
  const { echo, withTerminal } = ctx.services.logger;

  const ompState = yield* withTerminal("Syncing omp...", (lease) =>
    Effect.suspend(() => {
      ctx.terminalLease = lease;
      return ompSync(omp, { payloadPreloaded: true });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          ctx.terminalLease = undefined;
        }),
      ),
    ),
  ).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : printFailures(ctx).pipe(
            Effect.catchCause((printed) => Effect.failCause(Cause.combine(cause, printed))),
            Effect.andThen(Effect.failCause(cause)),
          ),
    ),
  );

  yield* echo("");
  yield* echo("--- Sync complete ---");
  yield* echo(`Repo:     ${ctx.repoDir}`);
  yield* ompSummary(ctx, ompState);

  const advice = ompNextSteps(ctx);
  if (advice.length > 0) {
    yield* echo("");
    for (const line of advice) yield* echo(line);
  }
  return (yield* printFailures(ctx)) ? 1 : 0;
});

const printFailures = Effect.fnUntraced(function* (ctx: Ctx) {
  const { echo } = ctx.services.logger;
  if (ctx.failures.length === 0) return false;
  yield* echo("");
  yield* echo("--- Failures ---");
  for (const failure of ctx.failures) yield* echo(`- ${failure}`);
  return true;
});
