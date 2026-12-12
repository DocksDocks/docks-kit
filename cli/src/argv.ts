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
import { telemetryCommand } from "./commands/telemetry";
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
  telemetryCommand,
] as const;

const SURFACES: ArgvSurfaces = buildSurfaces(rootCommand, COMMANDS, GlobalFlag.BuiltIns);

const reject = (message: string): ArgvOutcome => ({
  kind: "reject",
  message,
  exitCode: 2,
});

export const subcommandName = (args: ReadonlyArray<string>): string | undefined =>
  scanSubcommandName(args, SURFACES);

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

const rootTierRefusal = (names: ReadonlyArray<string | undefined>): string | undefined => {
  const tiers = TIER_FLAGS.filter((flag) => names.includes(flag));
  if (tiers.length > 1) return TIER_CONFLICT;
  if (tiers.length === 1 && names.includes("--wizard")) return TIER_WITH_WIZARD;
  return undefined;
};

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
