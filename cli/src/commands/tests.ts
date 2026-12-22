import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription("guard <path>..."),
  Argument.variadic(),
);

export const testsCommand = Command.make("tests", { args }, (config) =>
  Effect.promise(() =>
    Promise.all([import("../testGuard/commands"), import("../testGuard/files")]),
  ).pipe(
    Effect.flatMap(([{ runTests }, { TestFiles }]) =>
      runTests(config.args).pipe(Effect.provide(TestFiles.layer)),
    ),
    Effect.flatMap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
  ),
).pipe(
  Command.withDescription(
    "Test checks of the tests skill: the guard refuses literal-only assertions, count marks, and unconditional skip and focus marks in Vitest and Bun tests.",
  ),
);
