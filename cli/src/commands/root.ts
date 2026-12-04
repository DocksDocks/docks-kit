/**
 * The `docks-kit` root command without its subcommands: the command summary
 * and the two root flags `--fast` and `--ultrafast`, which toggle omp's
 * OpenAI service tier in the deployed config.yml. `main.ts` adds the
 * subcommands; `argv.ts` derives the root flag surface from this value.
 */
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

/** The names of the two root tier flags; parse, early validation, help, and messages use them. */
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

/** The two root tier flags, which `argv.ts` checks before Effect runs a global action. */
export const TIER_FLAGS: ReadonlyArray<string> = [`--${FAST}`, `--${ULTRAFAST}`];

/** The root help usage form of the tier toggles. */
export const TIER_USAGE = `docks-kit [--${FAST} | --${ULTRAFAST}]`;

/** The refusal of both root tier flags in one run. */
export const TIER_CONFLICT = `Pass either --${FAST} or --${ULTRAFAST}, not both`;

/** The refusal of a root tier flag with `--wizard`, which would drop the toggle and open a picker. */
export const TIER_WITH_WIZARD = `--wizard cannot run a root tier toggle; run docks-kit --${FAST} or docks-kit --${ULTRAFAST} directly`;

/** The flag name and the omp slash command of each tier that a toggle turns on. */
const TIER_MODES: Readonly<
  Record<OpenAiOnTier, { readonly name: string; readonly slash: string }>
> = {
  [FAST_ON_TIER]: { name: FAST, slash: "/fast on|off" },
  [ULTRAFAST_ON_TIER]: { name: ULTRAFAST, slash: "/fast ultra|off" },
};

const SUMMARY: ReadonlyArray<string> = [
  "docks-kit — portable AI coding agent config kit",
  "",
  "  docks-kit sync [--dry-run]                deploy the SoT to this machine",
  "  docks-kit update [--no-sync]              self-update the kit, then sync",
  "  docks-kit toolchain [check|ensure|outdated] verified-version floors",
  "  docks-kit docs [topic]                     self-documentation",
  `  ${`docks-kit --${FAST} | --${ULTRAFAST}`.padEnd(42)}toggle omp fast or ultrafast mode for OpenAI/Codex models`,
  "  docks-kit scratch new|remove              agent temporary files and directories",
  "  docks-kit tidy [--apply] [--repo <path>] [--report] remove safe agent leftovers",
  "  docks-kit plan <command> [...]            GitHub-issue plan records (plan-manager helper)",
  "  docks-kit agent-docs <helper> <command> [...] agent-doc checks (agent-first-setup helpers)",
  "  docks-kit skill guard|score [...]          SKILL.md validator and rubric score (write-skill helpers)",
  `  ${"docks-kit tests guard <path>...".padEnd(42)}refused Vitest and Bun test forms (tests helper)`,
  "",
  "Run 'docks-kit --help' for full option listings (also: --wizard, --completions).",
];

/**
 * Toggle `tier.openai` to or from `onTier` under the sync lock of `home` and
 * the folder lock of the omp agent folder, with the wait and the held line of
 * a sync. A sync also merges `config.yml` there.
 */
const toggleTierUnderLocks = Effect.fn("toggleTierUnderLocks")(function* (
  home: string,
  agentDir: string,
  onTier: OpenAiOnTier,
) {
  const configPath = p(agentDir, "config.yml");
  // Check config.yml before any lock. A missing file ends the run before the
  // lock step can create the agent folder, and a folder that a sync creates
  // during the home lock wait is never toggled without its folder lock.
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
      return;
    }
    const onTier = config.ultrafast ? ULTRAFAST_ON_TIER : FAST_ON_TIER;
    const home = engineHome(process.env);
    const agentDir = (yield* ompPaths({ home, env: process.env, platform: process.platform }))
      .agentDir;
    // A refusal leaves config.yml unchanged and exits 2; a held lock, a lock
    // that cannot be opened, or a failed read or write exits 1, as a sync does.
    // Each line passes through `printable`: it can quote config.yml or a path.
    const fail = (message: string, code: number) => bail(printable(message), code);
    yield* toggleTierUnderLocks(home, agentDir, onTier).pipe(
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
