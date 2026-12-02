/**
 * The bridge from Effect code into engine code that is not Effect code yet
 * (plan DocksDocks/docks-kit#290, bridge rule D1). A bridged step runs without
 * interruption, so an interrupt waits until the legacy work settles and no
 * scope, such as a held lock, closes under it. A throw or a rejection becomes
 * `LegacyStepFailed` with the original value as its cause. The last child of
 * #290 removes this module with its last caller.
 */
import { Effect, Predicate, Schema } from "effect";

/** A bridged step threw or rejected; `cause` is the original value. */
export class LegacyStepFailed extends Schema.TaggedError<
  LegacyStepFailed,
  { readonly brand: unique symbol }
>()("LegacyStepFailed", {
  step: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * The text of a thrown or rejected value, as the engine seam printed it: the
 * message of an `Error`, a non-empty string, else `unknown error`. It never
 * coerces the value and reads `message` once, and a check or a `message`
 * getter that throws also gives `unknown error`, so it cannot throw itself.
 */
export const failureText = (cause: unknown): string => {
  if (typeof cause === "string") return cause !== "" ? cause : "unknown error";
  try {
    if (Predicate.isError(cause)) {
      const message: unknown = cause.message;
      if (typeof message === "string" && message !== "") return message;
    }
  } catch {
    // A value whose check or `message` getter throws has no readable text.
  }
  return "unknown error";
};

const stepFailure =
  (step: string) =>
  (cause: unknown): LegacyStepFailed =>
    new LegacyStepFailed({ step, message: failureText(cause), cause });

/** Run the synchronous legacy step `run` as the step `step`. */
export const bridgeSync = <A>(step: string, run: () => A): Effect.Effect<A, LegacyStepFailed> =>
  Effect.uninterruptible(Effect.try({ try: run, catch: stepFailure(step) }));

/** Run the legacy Promise step `run` as the step `step`; an interrupt waits until it settles. */
export const bridgePromise = <A>(
  step: string,
  run: () => PromiseLike<A>,
): Effect.Effect<A, LegacyStepFailed> =>
  Effect.uninterruptible(Effect.tryPromise({ try: () => run(), catch: stepFailure(step) }));
