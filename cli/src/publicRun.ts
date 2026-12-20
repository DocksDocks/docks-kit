import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import { Effect } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";

import { recordedSignalCode, recordSignal } from "./engine-native/signalGuard";

const signalTeardown: Teardown = (exit, onExit) => {
  const signalled = recordedSignalCode();
  if (signalled !== undefined) onExit(signalled);
  else defaultTeardown(exit, onExit);
};

export const runPublicMain = <A, E>(program: Effect.Effect<A, E>): void =>
  BunRuntime.runMain(Effect.scoped(Effect.andThen(recordSignal, program)), {
    teardown: signalTeardown,
  });
