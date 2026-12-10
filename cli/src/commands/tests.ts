import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

import { TestFiles } from "../testGuard/files";

const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription("guard <path>..."),
  Argument.variadic(),
);

export const testsCommand = Command.make("tests", { args }, (config) =>
  Effect.promise(() => import("../testGuard/commands")).pipe(
    Effect.flatMap(({ runTests }) => runTests(config.args)),
    Effect.flatMap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(TestFiles.layer),
  ),
).pipe(
  Command.withDescription(
    "Test checks of the tests skill: the guard refuses literal-only assertions, count marks, and unconditional skip and focus marks in Vitest and Bun tests.",
  ),
);
