import { Argument, Command } from "effect/cli";
import { Effect } from "effect";

import { TestFiles } from "../testGuard/files";

// `argv.ts` puts a `--` after the `tests` word, so every later word reaches the tests dispatcher as it was given, and
// the dispatcher answers a word it does not know with its own usage line.
const args: Argument.Argument<ReadonlyArray<string>> = Argument.String("args").pipe(
  Argument.withDescription("guard <path>..."),
  Argument.variadic(),
);

export const testsCommand = Command.make("tests", { args }, (config) =>
  // A dynamic import: only this command loads the parser, so `--version` and the other commands of the source entry
  // start without it. `build:bundle` inlines the module into the one bundle file.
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
