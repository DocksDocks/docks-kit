/**
 * The signal guard of the engine runs: the exit codes per signal, the record
 * of the first signal, and the region of a started mutation. A signal does
 * not end the process at once: the runtime interrupts the run, the process
 * service stops each child and waits for it, and only a started mutation
 * runs to its end. The CLI entries (`main.ts`, the raw channel, and the test
 * entry) then exit with the recorded code (`recordedSignalCode`). This module
 * imports no pass and no CLI module, so a pass does not load the public CLI
 * seam.
 */
import { Effect } from "effect";

/** The exit code of each signal that `recordSignal` records. */
export interface SignalExitCodes {
  readonly SIGINT: number;
  readonly SIGTERM: number;
}

/** The public CLI exits 130 for SIGINT and SIGTERM, as the Promise seam did. */
export const PUBLIC_SIGNAL_EXIT_CODES: SignalExitCodes = { SIGINT: 130, SIGTERM: 130 };

/** The raw golden channel of main.ts exits 130 for SIGINT and 143 for SIGTERM. */
export const RAW_SIGNAL_EXIT_CODES: SignalExitCodes = { SIGINT: 130, SIGTERM: 143 };

/** The exit code of the first SIGINT or SIGTERM that `recordSignal` saw in this process. */
let recorded: number | undefined;

/** The exit code of the first recorded signal, or `undefined` when no signal came. */
export const recordedSignalCode = (): number | undefined => recorded;

/**
 * For the rest of the scope, record the exit code in `codes` of the first
 * SIGINT or SIGTERM, and run `onSignal` after each one (the raw channel
 * interrupts its run there; under `BunRuntime.runMain` the runtime does it).
 * The listeners go first, so the code is recorded before an interrupt, and a
 * finalizer that fails after the signal cannot change the exit code.
 */
export const recordSignal = (codes: SignalExitCodes, onSignal: () => void = () => {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (code: number) => (): void => {
        recorded ??= code;
        onSignal();
      };
      const listeners = { SIGINT: listener(codes.SIGINT), SIGTERM: listener(codes.SIGTERM) };
      process.prependListener("SIGINT", listeners.SIGINT);
      process.prependListener("SIGTERM", listeners.SIGTERM);
      return listeners;
    }),
    (listeners) =>
      Effect.sync(() => {
        process.off("SIGINT", listeners.SIGINT);
        process.off("SIGTERM", listeners.SIGTERM);
      }),
  );

/**
 * Run the started mutation `mutation`, such as a write with its chmod or a
 * removal, to its end: an interrupt waits until it settles. The locks of the
 * run stay held until then; between two mutations, an interrupt ends the run.
 */
export const mutationRegion = <A, E, R>(mutation: Effect.Effect<A, E, R>) =>
  Effect.uninterruptible(mutation);
