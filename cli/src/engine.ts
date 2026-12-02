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
 * While the engine runs, a SIGINT or SIGTERM ends the process at once with
 * 130, as the Promise seam did: an `omp` or installer child of a bridged pass
 * cannot be stopped from Effect code until #297, so an interrupt would wait
 * for it. The listeners go first, before the interrupt listeners of
 * `BunRuntime.runMain`, and leave when the run ends, so other commands keep
 * that interrupt. The OS releases the SQLite locks with the process.
 */
const exitOnSignal = Effect.acquireRelease(
  Effect.sync(() => {
    const exit = (): never => process.exit(130);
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
