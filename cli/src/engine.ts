import { CliError } from "effect/cli";
import { Cause, Console, Effect, Option } from "effect";
import { runEngineNative, type EngineFailure } from "./engine-native";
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

/** The value that a failed run threw or rejected with, which its message comes from. */
const originalFailure = (error: EngineFailure): unknown => {
  switch (error._tag) {
    case "LegacyStepFailed":
    case "KitHomeInvalid":
    case "LockAcquireError":
      return error.cause;
    case "LeaseHeld":
      return error;
  }
};

/**
 * The detail of a failed run: the message of the original failure, or of a
 * defect such as a stream write error, else `unknown error`. The public seam
 * and the raw channel of main.ts print it.
 */
export const engineFailureDetail = (cause: Cause.Cause<EngineFailure>): string => {
  const failure = Cause.findErrorOption(cause);
  const error = Option.isSome(failure) ? originalFailure(failure.value) : Cause.squash(cause);
  if (error instanceof Error && error.message !== "") return error.message;
  return typeof error === "string" && error !== "" ? error : "unknown error";
};

export const engine = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* requireSupportedHost();
    if (bashEngineRequested()) {
      return yield* bail(bashRemovedMessage, 2);
    }
    const code = yield* runEngineNative(args, { envGlobals: false }).pipe(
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
