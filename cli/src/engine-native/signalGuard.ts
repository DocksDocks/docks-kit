import { Effect } from "effect";

export interface SignalExitCodes {
  readonly SIGINT: number;
  readonly SIGTERM: number;
}

export const PUBLIC_SIGNAL_EXIT_CODES: SignalExitCodes = { SIGINT: 130, SIGTERM: 130 };

export const RAW_SIGNAL_EXIT_CODES: SignalExitCodes = { SIGINT: 130, SIGTERM: 143 };

let recorded: number | undefined;

export const recordedSignalCode = (): number | undefined => recorded;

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

export const mutationRegion = <A, E, R>(mutation: Effect.Effect<A, E, R>) =>
  Effect.uninterruptible(mutation);
