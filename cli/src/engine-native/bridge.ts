/**
 * The bridge from Effect code into engine code that is not Effect code yet
 * (plan DocksDocks/docks-kit#290, bridge rule D1). A bridged step runs without
 * interruption, so an interrupt waits until the legacy work settles and no
 * scope, such as a held lock, closes under it. A throw or a rejection becomes
 * `LegacyStepFailed` with the original value as its cause. The last child of
 * #290 removes this module with its last caller.
 */
import { Effect, Schema } from "effect";

import { errorMessage } from "./errorText";

/** A bridged step threw or rejected; `cause` is the original value. */
export class LegacyStepFailed extends Schema.TaggedError<
  LegacyStepFailed,
  { readonly brand: unique symbol }
>()("LegacyStepFailed", {
  step: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const stepFailure =
  (step: string) =>
  (cause: unknown): LegacyStepFailed =>
    new LegacyStepFailed({ step, message: errorMessage(cause), cause });

/** Run the synchronous legacy step `run` as the step `step`. */
export const bridgeSync = <A>(step: string, run: () => A): Effect.Effect<A, LegacyStepFailed> =>
  Effect.uninterruptible(Effect.try({ try: run, catch: stepFailure(step) }));

/** Run the legacy Promise step `run` as the step `step`; an interrupt waits until it settles. */
export const bridgePromise = <A>(
  step: string,
  run: () => PromiseLike<A>,
): Effect.Effect<A, LegacyStepFailed> =>
  Effect.uninterruptible(Effect.tryPromise({ try: () => run(), catch: stepFailure(step) }));
