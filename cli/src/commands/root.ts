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
import { engineHome } from "../engine-native/home";
import {
  FAST_ON_TIER,
  requireDeployedConfig,
  toggleDeployedOpenAiTier,
  ULTRAFAST_ON_TIER,
  type FastToggle,
  type OpenAiOnTier,
} from "../engine-native/ompFastMode";
import { ompPaths } from "../engine-native/ompPaths";
import { ExitError } from "../engine-native/parseArgs";
import { withHomeAndFolderLocks } from "../engine-native/syncDispatch";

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
  "  docks-kit --fast | --ultrafast            toggle omp fast or ultrafast mode for OpenAI/Codex models",
  "  docks-kit scratch new|remove              agent temporary files and directories",
  "  docks-kit tidy [--apply] [--repo <path>] [--report] remove safe agent leftovers",
  "  docks-kit plan <command> [...]            GitHub-issue plan records (plan-manager helper)",
  "  docks-kit agent-docs <helper> <command> [...] agent-doc checks (agent-first-setup helpers)",
  "  docks-kit skill guard|score [...]          SKILL.md validator and rubric score (write-skill helpers)",
  "",
  "Run 'docks-kit --help' for full option listings (also: --wizard, --completions).",
];

/**
 * Toggle `tier.openai` to or from `onTier` under the sync lock of `home` and
 * the folder lock of the omp agent folder, with the wait and the held line of
 * a sync. A sync also merges `config.yml` there. Return 0 after the toggle, 1
 * for a held lock, and 2 for a failed toggle or an invalid wait bound.
 */
async function toggleTierUnderLocks(
  home: string,
  agentDir: string,
  onTier: OpenAiOnTier,
): Promise<number> {
  const configPath = p(agentDir, "config.yml");
  const err = (line: string) => console.error(line);
  // Check config.yml before any lock. A missing file ends the run before the
  // lock step can create the agent folder, and a folder that a sync creates
  // during the home lock wait is never toggled without its folder lock.
  try {
    requireDeployedConfig(configPath);
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    return 2;
  }
  try {
    return await withHomeAndFolderLocks(home, [agentDir], err, async () => {
      let toggle: FastToggle;
      try {
        toggle = toggleDeployedOpenAiTier(configPath, onTier);
      } catch (error) {
        err(error instanceof Error ? error.message : String(error));
        return 2;
      }
      const mode = TIER_MODES[onTier];
      const state = toggle.next === onTier ? "ON" : "OFF";
      console.log(
        `omp ${mode.name} mode ${state} for OpenAI/Codex models: tier.openai ${toggle.previous} -> ${toggle.next} in ${configPath}`,
      );
      console.log(
        `New omp sessions use it; in a running session, use ${mode.slash} or restart omp.`,
      );
      return 0;
    });
  } catch (error) {
    // An invalid DOCKS_KIT_SYNC_LOCK_WAIT_MS prints its error line, then throws ExitError(2).
    if (error instanceof ExitError) return error.code;
    throw error;
  }
}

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
    const agentDir = ompPaths({ home, env: process.env, platform: process.platform }).agentDir;
    const code = yield* Effect.tryPromise({
      try: () => toggleTierUnderLocks(home, agentDir, onTier),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.catch((message) => bail(message)));
    if (code !== 0) return yield* Effect.sync(() => process.exit(code));
  }),
).pipe(
  Command.withDescription(
    "Portable AI coding agent config kit — SoT sync engine + helpers for Oh My Pi. --fast toggles OpenAI/Codex fast mode in the deployed omp config and exits; --ultrafast does the same for ultrafast mode.",
  ),
);
