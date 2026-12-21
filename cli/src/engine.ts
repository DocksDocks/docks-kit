import { CliError } from "effect/cli";
import { Cause, Console, Effect } from "effect";
import { runEngineNative, type EngineFailure, type EngineOperation } from "./engine-native";
import { failureText } from "./engine-native/errorText";
import { nodeError } from "./engine-native/fileText";
import { targetForHost } from "./engine-native/os/targets";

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
  let detail: string;
  switch (error._tag) {
    case "KitHomeInvalid":
    case "OmpYamlInvalid":
    case "OmpTargetRefused":
    case "PluginFolderRemoveFailed":
    case "PluginFileRemoveFailed":
    case "BunInstallFolderFailed":
    case "ProcessStopFailed":
    case "LoggerWriteFailed":
      detail = error.message;
      break;
    case "LockAcquireError":
      detail = failureText(error.cause);
      break;
    case "PlatformError":
      detail = failureText(nodeError(error));
      break;
    case "LeaseHeld":
      detail = failureText(error);
      break;
  }
  return detail;
};

export const engineFailureDetail = (cause: Cause.Cause<EngineFailure>): string => {
  const last = cause.reasons.filter((reason) => !Cause.isInterruptReason(reason)).at(-1);
  if (last === undefined) return failureText(undefined);
  return Cause.isFailReason(last) ? failureDetail(last.error) : failureText(last.defect);
};

const flagWords = (flags: ReadonlyArray<readonly [boolean, string]>): Array<string> =>
  flags.flatMap(([given, word]) => (given ? [word] : []));

const operationWords = (operation: EngineOperation): Array<string> => {
  if (operation.command === "sync") {
    return [
      "sync",
      ...flagWords([
        [operation.dryRun, "--dry-run"],
        [operation.verbose, "--verbose"],
      ]),
    ];
  }
  let words: Array<string>;
  switch (operation.op) {
    case "check":
      words = ["toolchain", "check", ...flagWords([[operation.verbose, "--verbose"]])];
      break;
    case "ensure":
      words = [
        "toolchain",
        "ensure",
        operation.tool,
        ...flagWords([
          [operation.verbose, "--verbose"],
          [operation.dryRun, "--dry-run"],
        ]),
      ];
      break;
    case "outdated":
      words = ["toolchain", "outdated", ...flagWords([[operation.refresh, "--refresh"]])];
      break;
  }
  return words;
};

export const engine = (operation: EngineOperation) =>
  Effect.gen(function* () {
    yield* requireSupportedHost();

    const code = yield* runEngineNative(operation).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.fail(
              new CliError.UserError({
                cause: Cause.squash(cause),
                userMessage: `engine operation '${operationWords(operation).join(" ")}' failed: ${engineFailureDetail(cause)}`,
              }),
            ),
      ),
    );
    if (code !== 0) {
      return yield* Effect.sync(() => process.exit(code));
    }
    return undefined;
  });

export const bail = (message: string, code = 2) =>
  Console.error(message).pipe(Effect.andThen(Effect.sync(() => process.exit(code))));
