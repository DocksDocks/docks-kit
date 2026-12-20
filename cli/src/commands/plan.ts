import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

import { PLAN_COMMAND_CHOICES } from "../plan/commandNames";

const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription(`${PLAN_COMMAND_CHOICES} and their arguments`),
  Argument.variadic(),
);

export const planCommand = Command.make("plan", { args }, (config) =>
  Effect.promise(() => import("../plan/commands")).pipe(
    Effect.flatMap(({ runPlan }) => runPlan(config.args)),
    Effect.flatMap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
  ),
).pipe(
  Command.withDescription(
    "Plan lifecycle helper of the plan-manager skill: GitHub plan issues, plan exports and edits, and checkout snapshots.",
  ),
);
