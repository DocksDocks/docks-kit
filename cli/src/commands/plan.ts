import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

import { PLAN_COMMANDS, runPlan } from "../plan/commands";
import { PlanServicesLive } from "../plan/services";

const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription(`${[...PLAN_COMMANDS.keys()].join("|")} and their arguments`),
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
