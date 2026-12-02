import { CliError } from "effect/cli";
import { Cause, Console, Effect } from "effect";
import { runEngineNative, type EngineFailure } from "./engine-native";
import { failureText } from "./engine-native/bridge";
import { nodeError } from "./engine-native/fileText";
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
 * The text of a failed run. A bridged step, the kit home, a YAML failure, and
 * a plugin folder removal keep the message that they captured when they
 * failed, so the cause is not read again; a lock failure and a file operation
 * give the message of their Node error, and a held lease its own.
 */
const failureDetail = (error: EngineFailure): string => {
  switch (error._tag) {
    case "LegacyStepFailed":
    case "KitHomeInvalid":
    case "OmpYamlInvalid":
    case "PluginFolderRemoveFailed":
      return error.message;
    case "LockAcquireError":
      return failureText(error.cause);
    case "PlatformError":
      return failureText(nodeError(error));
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

export const engine = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* requireSupportedHost();
    if (bashEngineRequested()) {
      return yield* bail(bashRemovedMessage, 2);
    }
    const code = yield* Effect.scoped(
      Effect.andThen(
        exitOnSignal(PUBLIC_SIGNAL_EXIT_CODES),
        runEngineNative(args, { envGlobals: false }),
      ),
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
