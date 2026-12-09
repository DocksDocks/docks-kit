import { CliError } from "effect/cli";
import { Cause, Console, Effect } from "effect";
import { runEngineNative, type EngineFailure } from "./engine-native";
import { failureText } from "./engine-native/errorText";
import { nodeError } from "./engine-native/fileText";
import { targetForHost } from "./engine-native/os/targets";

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

export const bail = (message: string, code = 2) =>
  Console.error(message).pipe(Effect.andThen(Effect.sync(() => process.exit(code))));
