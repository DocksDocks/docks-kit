import { Command, Flag } from "effect/cli";
import { Console, Effect } from "effect";

import { bail } from "../bail";
import {
  FAST,
  SUMMARY,
  TIER_CONFLICT,
  TIER_FLAGS,
  TIER_USAGE,
  TIER_WITH_WIZARD,
  ULTRAFAST,
} from "../summary";

export { TIER_CONFLICT, TIER_FLAGS, TIER_USAGE, TIER_WITH_WIZARD };

const fast = Flag.Boolean(FAST).pipe(
  Flag.withDescription(
    "Toggle fast mode (tier.openai priority/none) for OpenAI and Codex models in the deployed omp config, then exit",
  ),
  Flag.withoutNegation,
  Flag.withDefault(false),
);
const ultrafast = Flag.Boolean(ULTRAFAST).pipe(
  Flag.withDescription(
    "Toggle ultrafast mode (tier.openai ultrafast/none) for OpenAI and Codex models in the deployed omp config, then exit",
  ),
  Flag.withoutNegation,
  Flag.withDefault(false),
);

export const rootCommand = Command.make("docks-kit", { fast, ultrafast }, (config) =>
  Effect.gen(function* () {
    if (config.fast && config.ultrafast) {
      return yield* bail(TIER_CONFLICT);
    }
    if (!config.fast && !config.ultrafast) {
      for (const line of SUMMARY) yield* Console.log(line);
      return undefined;
    }
    const [
      { errorMessage, printable },
      { p },
      { engineHome },
      {
        displayTier,
        FAST_ON_TIER,
        requireDeployedConfig,
        toggleDeployedOpenAiTier,
        ULTRAFAST_ON_TIER,
      },
      { ompPaths },
      { homeAndFolderLocks },
    ] = yield* Effect.promise(() =>
      Promise.all([
        import("../engine-native/errorText"),
        import("../engine-native/exec"),
        import("../engine-native/home"),
        import("../engine-native/ompFastMode"),
        import("../engine-native/ompPaths"),
        import("../engine-native/syncLocks"),
      ]),
    );
    const tierModes = {
      [FAST_ON_TIER]: { name: FAST, slash: "/fast on|off" },
      [ULTRAFAST_ON_TIER]: { name: ULTRAFAST, slash: "/fast ultra|off" },
    } as const;
    const onTier = config.ultrafast ? ULTRAFAST_ON_TIER : FAST_ON_TIER;
    const home = engineHome(process.env);
    const agentDir = (yield* ompPaths({ home, env: process.env, platform: process.platform }))
      .agentDir;

    const fail = (message: string, code: number) => bail(printable(message), code);
    const configPath = p(agentDir, "config.yml");
    return yield* Effect.gen(function* () {
      yield* requireDeployedConfig(configPath);
      const toggle = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* homeAndFolderLocks(home, [agentDir]);
          return yield* toggleDeployedOpenAiTier(configPath, onTier);
        }),
      );
      const mode = tierModes[onTier];
      const state = toggle.next === onTier ? "ON" : "OFF";
      yield* Console.log(
        `omp ${mode.name} mode ${state} for OpenAI/Codex models: tier.openai ${displayTier(toggle.previous)} -> ${toggle.next} in ${printable(configPath)}`,
      );
      yield* Console.log(
        `New omp sessions use it; in a running session, use ${mode.slash} or restart omp.`,
      );
    }).pipe(
      Effect.catchTags({
        TierToggleError: (error) => fail(error.reason.message, 2),
        LockWaitInvalid: (error) => fail(error.message, 2),
        KitLockHeld: (error) => fail(error.message, 1),
        LockAcquireError: (error) => fail(error.message, 1),
        ConfigWriteError: (error) => fail(error.message, 1),
        PlatformError: (error) =>
          fail(
            error.cause === undefined
              ? error.message
              : `${error.message}: ${errorMessage(error.cause)}`,
            1,
          ),
      }),
    );
  }),
).pipe(
  Command.withDescription(
    "Portable AI coding agent config kit — SoT sync engine + helpers for Oh My Pi. Each root tier flag toggles its OpenAI/Codex mode in the deployed omp config and exits.",
  ),
);
