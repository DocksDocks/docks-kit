import { CliError } from "effect/cli";
import { Cause, Console, Effect } from "effect";
import { runEngineNative, type EngineFailure } from "./engine-native";
import { failureText } from "./engine-native/errorText";
import { nodeError } from "./engine-native/fileText";
import { targetForHost } from "./engine-native/os/targets";
import { PUBLIC_SIGNAL_EXIT_CODES, recordSignal } from "./engine-native/signalGuard";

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
 * The text of a failed run. A logger write, the kit home, a YAML failure, a
 * removal of the kit plugin prune, and the Bun installer folder keep the
 * message that they captured when they failed, so the cause is not read
 * again; a lock failure and a file operation give the message of their Node
 * error, and a held lease its own.
 */
const failureDetail = (error: EngineFailure): string => {
  switch (error._tag) {
    case "KitHomeInvalid":
    case "OmpYamlInvalid":
    case "PluginFolderRemoveFailed":
    case "PluginFileRemoveFailed":
    case "BunInstallFolderFailed":
    case "ProcessStopFailed":
    case "LoggerWriteFailed":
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

export const engine = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* requireSupportedHost();
    if (bashEngineRequested()) {
      return yield* bail(bashRemovedMessage, 2);
    }
    // A signal interrupts the run through `BunRuntime.runMain`; the recorded code is the exit code.
    const code = yield* Effect.scoped(
      Effect.andThen(
        recordSignal(PUBLIC_SIGNAL_EXIT_CODES),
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
