import { Effect } from "effect";

const SIGNAL_EXIT_CODE = 130;

let recorded: number | undefined;

export const recordedSignalCode = (): number | undefined => recorded;

export const recordSignal = Effect.acquireRelease(
  Effect.sync(() => {
    recorded = undefined;
    const listener = (): void => {
      recorded ??= SIGNAL_EXIT_CODE;
    };
    process.prependListener("SIGINT", listener);
    process.prependListener("SIGTERM", listener);
    return listener;
  }),
  (listener) =>
    Effect.sync(() => {
      process.off("SIGINT", listener);
      process.off("SIGTERM", listener);
    }),
);

export const mutationRegion = <A, E, R>(mutation: Effect.Effect<A, E, R>) =>
  Effect.uninterruptible(mutation);
