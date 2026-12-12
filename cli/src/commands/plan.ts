import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

import { runPlan } from "../plan/commands";
import { PlanServicesLive } from "../plan/services";

const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription(
    "new|show|export|edit|status|step|list|stats|archive|retire|reopen|follow-up|follow-ups|dispositions|land-check|land-confirm|review-inputs|round-comment|record|base-blob|checkout-state and their arguments",
  ),
  Argument.variadic(),
);

export const planCommand = Command.make("plan", { args }, (config) =>
  runPlan(config.args).pipe(
    Effect.flatMap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(PlanServicesLive),
  ),
).pipe(
  Command.withDescription(
    "Plan lifecycle helper of the plan-manager skill: GitHub plan issues, plan exports and edits, and checkout snapshots.",
  ),
);
