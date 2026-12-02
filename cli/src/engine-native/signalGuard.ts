/**
 * The signal guard of the engine runs: the exit codes per signal, the signal
 * state, and the scopes that defer a signal exit during a started mutation.
 * The CLI entry points (`engine.ts`, `main.ts`, `commands/tidy.ts`), the tidy
 * apply, and the omp passes import it. It imports no pass and no CLI module,
 * so a pass does not load the public CLI seam.
 */
import { Effect } from "effect";

/** The exit code of each signal that `exitOnSignal` handles. */
export interface SignalExitCodes {
  readonly SIGINT: number;
  readonly SIGTERM: number;
}

/** The public CLI exits 130 for SIGINT and SIGTERM, as the Promise seam did. */
export const PUBLIC_SIGNAL_EXIT_CODES: SignalExitCodes = { SIGINT: 130, SIGTERM: 130 };

/** The raw golden channel of main.ts exits 130 for SIGINT and 143 for SIGTERM. */
export const RAW_SIGNAL_EXIT_CODES: SignalExitCodes = { SIGINT: 130, SIGTERM: 143 };

/**
 * The signal state of `exitOnSignal`: `deferred` counts the open
 * `deferSignalExit` scopes, `exitPoints` the calls that `signalExitPoint`
 * runs, and `recorded` is the exit code of the first signal that came while
 * an exit was deferred.
 */
const signals: { deferred: number; exitPoints: number; recorded: number | undefined } = {
  deferred: 0,
  exitPoints: 0,
  recorded: undefined,
};

/**
 * While the engine runs, a SIGINT or SIGTERM ends the process at once with
 * its code in `codes`, as the Promise seam did: an `omp` or installer child
 * of a bridged pass cannot be stopped from Effect code until #297, so an
 * interrupt would wait for it. The listeners go first, before the interrupt
 * listeners of `BunRuntime.runMain`, and leave when the run ends, so other
 * commands keep that interrupt. The OS releases the SQLite locks with the
 * process. Inside a `deferSignalExit` scope, a signal is recorded instead,
 * unless a `signalExitPoint` call waits. `docks-kit tidy` and the raw channel
 * of main.ts run inside it too.
 */
export const exitOnSignal = (codes: SignalExitCodes) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (code: number) => (): void => {
        if (signals.deferred > 0 && signals.exitPoints === 0) {
          signals.recorded ??= code;
          return;
        }
        process.exit(code);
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
 * For the rest of the scope, `exitOnSignal` records a SIGINT or SIGTERM
 * instead of exiting, so the steps of the scope run to their end; when the
 * last open scope closes after a recorded signal, the process exits with the
 * code of that signal. The plain steps of `tidy --apply` and the printing of
 * their result run in it, as they ran without a signal turn before, and so
 * does each started mutation of a sync (`mutationRegion`); #297 replaces it
 * with fiber interruption.
 */
export const deferSignalExit = Effect.acquireRelease(
  Effect.sync(() => {
    signals.deferred += 1;
  }),
  () =>
    Effect.sync(() => {
      signals.deferred -= 1;
      if (signals.deferred === 0 && signals.recorded !== undefined) process.exit(signals.recorded);
    }),
);

/**
 * Run the started mutation `mutation`, such as a write with its chmod or a
 * removal, to its end: an interrupt waits until it settles, and a signal that
 * comes during it is recorded and ends the process once it settled
 * (`deferSignalExit`). The locks of the run stay held until then; between two
 * mutations, an interrupt and a signal exit still end the run.
 */
export const mutationRegion = <A, E, R>(mutation: Effect.Effect<A, E, R>) =>
  Effect.uninterruptible(Effect.scoped(Effect.andThen(deferSignalExit, mutation)));

/**
 * Run `effect`, a call that can wait on a child process, as an exit point: a
 * signal recorded before it, or one that comes while it waits, exits with the
 * code of that signal at once, also inside a `deferSignalExit` scope.
 */
export const signalExitPoint = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      if (signals.recorded !== undefined) process.exit(signals.recorded);
      signals.exitPoints += 1;
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        signals.exitPoints -= 1;
      }),
  );
