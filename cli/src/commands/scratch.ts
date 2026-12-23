import { Argument, Command } from "effect/cli";
import { Console, Effect } from "effect";

import { bail } from "../bail";
import type { RemovalOutcome } from "../scratch/scratch";

const action = Argument.String("action").pipe(
  Argument.withDescription("new <label> | remove <path>..."),
);
const operands: Argument.Argument<ReadonlyArray<string>> = Argument.String("operands").pipe(
  Argument.withDescription("The label for new, or the paths for remove"),
  Argument.variadic(),
);

export const scratchCommand = Command.make("scratch", { action, operands }, (config) =>
  Effect.gen(function* () {
    const [
      { tmpdir },
      { errorMessage },
      { nodeError },
      { engineHome },
      { rawPlatform },
      { allowedRemovalRoots, createScratchDir, removeTemporaryPaths, scratchRoot },
    ] = yield* Effect.promise(() =>
      Promise.all([
        import("node:os"),
        import("../runtime/errorText"),
        import("../runtime/fileText"),
        import("../runtime/home"),
        import("../runtime/os"),
        import("../scratch/scratch"),
      ]),
    );
    const home = engineHome();
    switch (config.action) {
      case "new": {
        const [label, ...rest] = config.operands;
        if (label === undefined || rest.length > 0)
          return yield* bail("scratch new needs one label");
        const created = yield* createScratchDir(scratchRoot(home), label).pipe(
          Effect.catch((error) =>
            bail(error._tag === "PlatformError" ? errorMessage(nodeError(error)) : error.message),
          ),
        );
        return yield* Console.log(created);
      }
      case "remove": {
        if (config.operands.length === 0) {
          return yield* bail("scratch remove needs at least one path");
        }

        const roots = yield* allowedRemovalRoots({
          home,
          scratch: scratchRoot(home),
          tmp: tmpdir(),
          platform: rawPlatform(),
        }).pipe(Effect.catchTag("PlatformError", (error) => Effect.die(nodeError(error))));
        const completed = Array.from<RemovalOutcome | undefined>({
          length: config.operands.length,
        });
        let flushed = false;
        const flushOutcomes = Effect.gen(function* () {
          if (flushed) return;
          flushed = true;
          for (const outcome of completed) {
            if (outcome === undefined) continue;
            if (outcome.kind === "removed") {
              yield* Console.log(`removed ${outcome.path}`);
            } else {
              yield* Console.log(`refused ${outcome.path}: ${outcome.reason}`);
            }
          }
        });
        const outcomes = yield* removeTemporaryPaths(config.operands, roots, home, {
          onOutcome: (index, outcome) => {
            completed[index] = outcome;
          },
        }).pipe(Effect.ensuring(flushOutcomes));
        if (outcomes.some((outcome) => outcome.kind === "refused")) {
          yield* Effect.sync(() => {
            process.exitCode = 1;
          });
        }
        return undefined;
      }
      default:
        return yield* bail(`Unknown scratch action '${config.action}'; use new or remove`);
    }
  }),
).pipe(
  Command.withDescription(
    "Create an agent temporary directory, or remove agent temporary files and directories; removal accepts only paths inside the scratch root, the system temporary directory, /tmp, or /var/tmp (on Windows, only the first two).",
  ),
);
