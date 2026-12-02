/**
 * The runner of the public CLI. It records SIGINT and SIGTERM around the whole
 * command run, before the command starts a child, so the update nudge of
 * `sync`, `update`, `tidy`, and the engine all exit 130 on a signal. The
 * runtime interrupts the run on the signal, and the process exits with the
 * recorded code after every finalizer, also when a finalizer or a stop failed
 * after the signal. `main.ts` and the signal test entry use it.
 */
import { BunRuntime } from "@effect/platform-bun";
import { Effect } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";

import {
  PUBLIC_SIGNAL_EXIT_CODES,
  recordedSignalCode,
  recordSignal,
} from "./engine-native/signalGuard";

/** The exit of a public run: the code of a recorded signal, else the default teardown. */
export const signalTeardown: Teardown = (exit, onExit) => {
  const signalled = recordedSignalCode();
  if (signalled !== undefined) onExit(signalled);
  else defaultTeardown(exit, onExit);
};

/** Run `program` as the public CLI: with the signal record and `signalTeardown`. */
export const runPublicMain = <A, E>(program: Effect.Effect<A, E>): void =>
  BunRuntime.runMain(
    Effect.scoped(Effect.andThen(recordSignal(PUBLIC_SIGNAL_EXIT_CODES), program)),
    { teardown: signalTeardown },
  );
