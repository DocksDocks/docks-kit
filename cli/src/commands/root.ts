import { Command, Flag } from "effect/cli";
import { Console, Effect } from "effect";

import { bail } from "../engine";
import { p } from "../engine-native/exec";
import { errorMessage, printable } from "../engine-native/errorText";
import { engineHome } from "../engine-native/home";
import {
  displayTier,
  FAST_ON_TIER,
  requireDeployedConfig,
  toggleDeployedOpenAiTier,
  ULTRAFAST_ON_TIER,
  type OpenAiOnTier,
} from "../engine-native/ompFastMode";
import { ompPaths } from "../engine-native/ompPaths";
import { homeAndFolderLocks } from "../engine-native/syncDispatch";
import { SUMMARY_ROWS } from "./registry";

const FAST = "fast";
const ULTRAFAST = "ultrafast";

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

export const TIER_FLAGS: ReadonlyArray<string> = [`--${FAST}`, `--${ULTRAFAST}`];

export const TIER_USAGE = `docks-kit [--${FAST} | --${ULTRAFAST}]`;

export const TIER_CONFLICT = `Pass either --${FAST} or --${ULTRAFAST}, not both`;

export const TIER_WITH_WIZARD = `--wizard cannot run a root tier toggle; run docks-kit --${FAST} or docks-kit --${ULTRAFAST} directly`;

const TIER_MODES: Readonly<
  Record<OpenAiOnTier, { readonly name: string; readonly slash: string }>
> = {
  [FAST_ON_TIER]: { name: FAST, slash: "/fast on|off" },
  [ULTRAFAST_ON_TIER]: { name: ULTRAFAST, slash: "/fast ultra|off" },
};

const SUMMARY_COLUMN = 42;

const summaryLine = (usage: string, summary: string): string =>
  `  ${`docks-kit ${usage}`.padEnd(SUMMARY_COLUMN - 1)} ${summary}`;

const SUMMARY: ReadonlyArray<string> = [
  "docks-kit — portable AI coding agent config kit",
  "",
  ...SUMMARY_ROWS.map((row) =>
    "command" in row
      ? summaryLine(`${row.command.name} ${row.operands}`, row.summary)
      : summaryLine(
          `--${FAST} | --${ULTRAFAST}`,
          "toggle omp fast or ultrafast mode for OpenAI/Codex models",
        ),
  ),
  "",
  "Run 'docks-kit --help' for full option listings (also: --wizard, --completions).",
];

const toggleTierUnderLocks = Effect.fn("toggleTierUnderLocks")(function* (
  home: string,
  agentDir: string,
  onTier: OpenAiOnTier,
) {
  const configPath = p(agentDir, "config.yml");

  yield* requireDeployedConfig(configPath);
  const toggle = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* homeAndFolderLocks(home, [agentDir]);
      return yield* toggleDeployedOpenAiTier(configPath, onTier);
    }),
  );
  const mode = TIER_MODES[onTier];
  const state = toggle.next === onTier ? "ON" : "OFF";
  yield* Console.log(
    `omp ${mode.name} mode ${state} for OpenAI/Codex models: tier.openai ${displayTier(toggle.previous)} -> ${toggle.next} in ${printable(configPath)}`,
  );
  yield* Console.log(
    `New omp sessions use it; in a running session, use ${mode.slash} or restart omp.`,
  );
});

export const rootCommand = Command.make("docks-kit", { fast, ultrafast }, (config) =>
  Effect.gen(function* () {
    if (config.fast && config.ultrafast) {
      return yield* bail(TIER_CONFLICT);
    }
    if (!config.fast && !config.ultrafast) {
      for (const line of SUMMARY) yield* Console.log(line);
      return undefined;
    }
    const onTier = config.ultrafast ? ULTRAFAST_ON_TIER : FAST_ON_TIER;
    const home = engineHome(process.env);
    const agentDir = (yield* ompPaths({ home, env: process.env, platform: process.platform }))
      .agentDir;

    const fail = (message: string, code: number) => bail(printable(message), code);
    return yield* toggleTierUnderLocks(home, agentDir, onTier).pipe(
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
