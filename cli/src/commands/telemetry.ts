import { Argument, Command } from "effect/cli";
import { Clock, Console, Effect } from "effect";

import { bail } from "../bail";
import type { TelemetryState } from "../engine-native/reviewTelemetry";

const action = Argument.String("action").pipe(
  Argument.withDescription(
    "on | off | status, or record (the kit plugin pipes one review dispatch row as JSON)",
  ),
);

export const telemetryCommand = Command.make("telemetry", { action }, (config) =>
  Effect.gen(function* () {
    const [
      { printable },
      { engineHome },
      { kitDbFile },
      { parseDispatchRow, recordDispatch, setTelemetry, telemetryState },
    ] = yield* Effect.promise(() =>
      Promise.all([
        import("../engine-native/errorText"),
        import("../engine-native/home"),
        import("../engine-native/kitDb"),
        import("../engine-native/reviewTelemetry"),
      ]),
    );

    const printState = Effect.fnUntraced(function* (home: string, state: TelemetryState) {
      yield* Console.log(
        state.enabledSince === null
          ? "telemetry: off"
          : `telemetry: on since ${new Date(state.enabledSince).toISOString()}`,
      );
      yield* Console.log(`database: ${printable(kitDbFile(home))}`);
      yield* Console.log(`review dispatch rows: ${state.rows}`);
    });

    const runAction = Effect.fnUntraced(function* (name: string, home: string) {
      switch (name) {
        case "on":
        case "off":
          return yield* printState(
            home,
            yield* setTelemetry(home, name === "on", yield* Clock.currentTimeMillis),
          );
        case "status":
          return yield* printState(home, yield* telemetryState(home));
        case "record": {
          const row = parseDispatchRow(yield* Effect.promise(() => Bun.stdin.text()));
          if (typeof row === "string")
            return yield* bail(`telemetry record refused the row: ${row}`);
          yield* recordDispatch(home, row, yield* Clock.currentTimeMillis);
          return undefined;
        }
        default:
          return yield* bail(`Unknown telemetry action '${name}'; use on, off, or status`);
      }
    });

    return yield* runAction(config.action, engineHome()).pipe(
      Effect.catch((error) => bail(printable(error.message), 1)),
    );
  }),
).pipe(
  Command.withDescription(
    "Local review telemetry of the plan and code reviewers: on, off (the default), or status. When on, the kit plugin stores one row per reviewer dispatch in ~/.docks-kit/kit.db; nothing leaves the machine. When on, an agent can also draft a kit report with the self-improvement skill and ask you; it searches or files on GitHub only after your answer.",
  ),
);
