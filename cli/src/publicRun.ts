import { BunRuntime } from "@effect/platform-bun";
import { Effect } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";

import {
  PUBLIC_SIGNAL_EXIT_CODES,
  recordedSignalCode,
  recordSignal,
} from "./engine-native/signalGuard";

const signalTeardown: Teardown = (exit, onExit) => {
  const signalled = recordedSignalCode();
  if (signalled !== undefined) onExit(signalled);
  else defaultTeardown(exit, onExit);
};

export const runPublicMain = <A, E>(program: Effect.Effect<A, E>): void =>
  BunRuntime.runMain(
    Effect.scoped(Effect.andThen(recordSignal(PUBLIC_SIGNAL_EXIT_CODES), program)),
    { teardown: signalTeardown },
  );
