import { CliError } from "effect/cli";
import { Cause, Console, Effect } from "effect";
import { runEngineNative, type EngineFailure } from "./engine-native";
import { failureText } from "./engine-native/bridge";
import { targetForHost } from "./engine-native/os/targets";

/**
 * The single seam between the typed CLI and EngineNative. Engine execution
 * stays in-process after effect/cli has parsed the subcommand and its flag spellings.
 */
const bashRemovedMessage = "bash engine removed — recover at tag bash-engine-final";
const bashEngineRequested = (): boolean => process.env["DOCKS_KIT_ENGINE"] === "bash";
const requireSupportedHost = () => {
  const platform = process.platform;
  const arch = process.arch;
  return targetForHost(platform, arch) !== undefined
    ? Effect.void
    : bail(
        `unsupported host ${platform}/${arch}; docks-kit supports Linux on x64 and arm64, macOS on arm64, and Windows on x64`,
        2,
      );
};

/**
 * The text of a failed run. A bridged step and the kit home keep the message
 * that they captured when they failed, so the cause is not read again; a lock
 * failure gives the message of its Node error, and a held lease its own.
 */
const failureDetail = (error: EngineFailure): string => {
  switch (error._tag) {
    case "LegacyStepFailed":
    case "KitHomeInvalid":
      return error.message;
    case "LockAcquireError":
      return failureText(error.cause);
    case "LeaseHeld":
      return failureText(error);
  }
};

/**
 * The detail of a failed run: the message of the last failure or defect of
 * the run, else `unknown error`. A cleanup step that throws after a failed
 * pass, such as the terminal release, the ledger write, or a buffered flush,
 * comes after the pass failure, so its error wins, as it did with `finally`.
 * The public seam and the raw channel of main.ts print it.
 */
export const engineFailureDetail = (cause: Cause.Cause<EngineFailure>): string => {
  const last = cause.reasons.filter((reason) => !Cause.isInterruptReason(reason)).at(-1);
  if (last === undefined) return failureText(undefined);
  return Cause.isFailReason(last) ? failureDetail(last.error) : failureText(last.defect);
};

/**
 * The signal state of `exitOnSignal`: `deferred` counts the open
 * `deferSignalExit` scopes, `exitPoints` the calls that `signalExitPoint`
 * runs, and `recorded` is true once a signal came while an exit was deferred.
 */
const signals = { deferred: 0, exitPoints: 0, recorded: false };

/** The exit of a signal while `exitOnSignal` is active: 130 for SIGINT and SIGTERM. */
const exitNow = (): never => process.exit(130);

/**
 * While the engine runs, a SIGINT or SIGTERM ends the process at once with
 * 130, as the Promise seam did: an `omp` or installer child of a bridged pass
 * cannot be stopped from Effect code until #297, so an interrupt would wait
 * for it. The listeners go first, before the interrupt listeners of
 * `BunRuntime.runMain`, and leave when the run ends, so other commands keep
 * that interrupt. The OS releases the SQLite locks with the process. Inside a
 * `deferSignalExit` scope, a signal is recorded instead, unless a
 * `signalExitPoint` call waits. `docks-kit tidy` runs inside it too.
 */
export const exitOnSignal = Effect.acquireRelease(
  Effect.sync(() => {
    const exit = (): void => {
      if (signals.deferred > 0 && signals.exitPoints === 0) {
        signals.recorded = true;
        return;
      }
      exitNow();
    };
    process.prependListener("SIGINT", exit);
    process.prependListener("SIGTERM", exit);
    return exit;
  }),
  (exit) =>
    Effect.sync(() => {
      process.off("SIGINT", exit);
      process.off("SIGTERM", exit);
    }),
);

/**
 * For the rest of the scope, `exitOnSignal` records a SIGINT or SIGTERM
 * instead of exiting, so the steps of the scope run to their end; when the
 * last open scope closes after a recorded signal, the process exits with 130.
 * The plain steps of `tidy --apply` and the printing of their result run in
 * it, as they ran without a signal turn before; #297 replaces it with fiber
 * interruption.
 */
export const deferSignalExit = Effect.acquireRelease(
  Effect.sync(() => {
    signals.deferred += 1;
  }),
  () =>
    Effect.sync(() => {
      signals.deferred -= 1;
      if (signals.deferred === 0 && signals.recorded) exitNow();
    }),
);

/**
 * Run `effect`, a call that can wait on a child process, as an exit point: a
 * signal recorded before it, or one that comes while it waits, exits with 130
 * at once, also inside a `deferSignalExit` scope.
 */
export const signalExitPoint = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      if (signals.recorded) exitNow();
      signals.exitPoints += 1;
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        signals.exitPoints -= 1;
      }),
  );

export const engine = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* requireSupportedHost();
    if (bashEngineRequested()) {
      return yield* bail(bashRemovedMessage, 2);
    }
    const code = yield* Effect.scoped(
      Effect.andThen(exitOnSignal, runEngineNative(args, { envGlobals: false })),
    ).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.fail(
              new CliError.UserError({
                cause: Cause.squash(cause),
                userMessage: `engine operation '${args.join(" ") || "default"}' failed: ${engineFailureDetail(cause)}`,
              }),
            ),
      ),
    );
    if (code !== 0) {
      return yield* Effect.sync(() => process.exit(code));
    }
  });

/** Print a message to stderr and exit — for CLI-side validation failures. */
export const bail = (message: string, code = 2) =>
  Console.error(message).pipe(Effect.andThen(Effect.sync(() => process.exit(code))));
