import { Argument, Command, Flag } from "effect/cli";
import { Effect, Option } from "effect";
import { bail } from "../bail";

const TOOLCHAIN_USAGE = "Usage: toolchain [check|ensure <tool> [--dry-run]|outdated [--refresh]]";

const op = Argument.String("op").pipe(
  Argument.withDescription("check (default) | ensure <tool> | outdated"),
  Argument.optional,
);
const tool = Argument.String("tool").pipe(
  Argument.withDescription("Managed tool for ensure: bun"),
  Argument.optional,
);
const verbose = Flag.Boolean("verbose").pipe(
  Flag.withAlias("v"),
  Flag.withDescription("Also print no-op confirmations (present, up to date)"),
  Flag.withDefault(false),
);
const refresh = Flag.Boolean("refresh").pipe(
  Flag.withDescription("outdated: bypass the 24 h cache"),
  Flag.withDefault(false),
);
const dryRun = Flag.Boolean("dry-run").pipe(
  Flag.withDescription("ensure: preview without installing"),
  Flag.withDefault(false),
);

export const toolchainCommand = Command.make(
  "toolchain",
  { op, tool, verbose, refresh, dryRun },
  (config) =>
    Effect.gen(function* () {
      const [{ engine }, { isManagedTool, MANAGED_TOOLS }, { EngineServicesLive, LoggerService }] =
        yield* Effect.promise(() =>
          Promise.all([
            import("../engine"),
            import("../engine-native/modes"),
            import("../services"),
          ]),
        );

      const refuseOperand = Effect.gen(function* () {
        const logger = yield* LoggerService;
        yield* logger.err(TOOLCHAIN_USAGE);
        yield* logger.settle;
        return yield* Effect.sync(() => process.exit(2));
      });

      return yield* Effect.gen(function* () {
        const operation = Option.getOrElse(config.op, () => "check");
        const operand = Option.getOrUndefined(config.tool);

        switch (operation) {
          case "check":
            if (operand !== undefined) return yield* refuseOperand;
            return yield* engine({ command: "toolchain", op: "check", verbose: config.verbose });
          case "ensure":
            if (operand === undefined || !isManagedTool(operand)) {
              return yield* bail(
                `toolchain ensure needs a managed tool: ${MANAGED_TOOLS.join(", ")}`,
              );
            }
            return yield* engine({
              command: "toolchain",
              op: "ensure",
              tool: operand,
              verbose: config.verbose,
              dryRun: config.dryRun,
            });
          case "outdated":
            if (operand !== undefined) return yield* refuseOperand;
            return yield* engine({
              command: "toolchain",
              op: "outdated",
              refresh: config.refresh,
            });
          default:
            return yield* bail(
              `Unknown toolchain op '${operation}' (valid: check, ensure, outdated)`,
            );
        }
      }).pipe(Effect.provide(EngineServicesLive));
    }),
).pipe(
  Command.withDescription(
    "Verified-version floors for external tools (SoT/toolchain.json): check prints the doctor table; ensure installs one managed tool when it is missing; outdated compares verified pins with the newest upstream release (network, report only).",
  ),
);
