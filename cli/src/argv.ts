import { GlobalFlag } from "effect/cli";
import { docsCommand } from "./commands/docs";
import { syncCommand } from "./commands/sync";
import { toolchainCommand } from "./commands/toolchain";
import { updateCommand } from "./commands/update";
import { scratchCommand } from "./commands/scratch";
import { tidyCommand } from "./commands/tidy";
import { planCommand } from "./commands/plan";
import { agentDocsCommand } from "./commands/agentDocs";
import { skillCommand } from "./commands/skill";
import { testsCommand } from "./commands/tests";
import { rootCommand, TIER_CONFLICT, TIER_FLAGS, TIER_WITH_WIZARD } from "./commands/root";
import {
  buildSurfaces,
  normalizeArgv,
  scanArgv,
  subcommandName as scanSubcommandName,
  type ArgvSurfaces,
} from "./argvSurface";
import { validateScannedArgv } from "./argvValidate";

export type ArgvOutcome =
  | { readonly kind: "reject"; readonly message: string; readonly exitCode: number }
  | { readonly kind: "accept"; readonly args: ReadonlyArray<string> };

/**
 * The one subcommand list. `main.ts` registers it with Effect, and the argv
 * surfaces below accept the same words. The order is the `--help` order.
 */
export const COMMANDS = [
  syncCommand,
  updateCommand,
  toolchainCommand,
  docsCommand,
  scratchCommand,
  tidyCommand,
  planCommand,
  agentDocsCommand,
  skillCommand,
  testsCommand,
] as const;

const SURFACES: ArgvSurfaces = buildSurfaces(rootCommand, COMMANDS, GlobalFlag.BuiltIns);

const reject = (message: string): ArgvOutcome => ({
  kind: "reject",
  message,
  exitCode: 2,
});

/** The resolved subcommand word, or undefined at the root. */
export const subcommandName = (args: ReadonlyArray<string>): string | undefined =>
  scanSubcommandName(args, SURFACES);

// `docks-kit plan`, `docks-kit agent-docs`, `docks-kit skill`, and `docks-kit tests` pass every later word to their
// dispatcher, which parses them as the former scripts did, so a `--` after the command word keeps Effect from reading
// them as flags or adding its own refusal.
const RAW_PASSTHROUGH: ReadonlySet<string> = new Set(["plan", "agent-docs", "skill", "tests"]);

const spliceRawBoundary = (args: ReadonlyArray<string>, word: string): ReadonlyArray<string> => {
  const index = args.findIndex(
    (token, at) => token === word && subcommandName(args.slice(0, at + 1)) === word,
  );
  return [...args.slice(0, index + 1), "--", ...args.slice(index + 1)];
};

const passthroughBoundary = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const word = subcommandName(args);
  return word !== undefined && RAW_PASSTHROUGH.has(word) ? spliceRawBoundary(args, word) : args;
};

/**
 * The root tier toggles act only through the root handler, but Effect runs a
 * global action such as `--help`, `--version`, or `--wizard` before it. So
 * the refusals that hold whatever action follows run here, before Effect parses.
 */
const rootTierRefusal = (names: ReadonlyArray<string | undefined>): string | undefined => {
  const tiers = TIER_FLAGS.filter((flag) => names.includes(flag));
  if (tiers.length > 1) return TIER_CONFLICT;
  if (tiers.length === 1 && names.includes("--wizard")) return TIER_WITH_WIZARD;
  return undefined;
};

/** Validate the argument list, then hand back the arguments Effect 4 should parse. */
export const prepareArgv = (args: ReadonlyArray<string>): ArgvOutcome => {
  const boundaryArgs = passthroughBoundary(args);
  const subcommand = subcommandName(boundaryArgs);
  const commandSurface =
    subcommand === undefined ? SURFACES.rootSurface : SURFACES.commandSurfaces.get(subcommand);
  const { flags, normalizations } = scanArgv(boundaryArgs, commandSurface, SURFACES);
  const message =
    validateScannedArgv(subcommand, commandSurface, SURFACES, flags) ??
    (subcommand === undefined
      ? rootTierRefusal(flags.map((flag) => flag.canonicalName))
      : undefined);
  if (message !== undefined) return reject(message);
  return { kind: "accept", args: normalizeArgv(boundaryArgs, normalizations) };
};
