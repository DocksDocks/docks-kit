import type { ArgvSurfaces, FlagSurface, ScannedFlag } from "./argvSurface";

export const validateScannedArgv = (
  subcommand: string | undefined,
  commandSurface: FlagSurface | undefined,
  surfaces: ArgvSurfaces,
  flags: ReadonlyArray<ScannedFlag>,
): string | undefined => {
  const unknownCommandWouldMisdiagnoseFlag =
    subcommand !== undefined &&
    commandSurface === undefined &&
    flags.some((flag) => flag.canonicalName === undefined);
  if (unknownCommandWouldMisdiagnoseFlag) {
    return `unknown command '${subcommand}'`;
  }

  for (const flag of flags) {
    if (flag.canonicalName !== undefined) continue;
    const scope = subcommand === undefined ? "" : ` for '${subcommand}'`;
    return `unknown flag ${flag.token}${scope}`;
  }

  for (const flag of flags) {
    if (!flag.hasValue || flag.takesValue) continue;

    return `flag ${flag.name} does not take a value`;
  }

  const seen = new Set<string>();
  for (const flag of flags) {
    const name = flag.canonicalName;
    if (name === undefined) continue;
    const duplicateAllowed =
      commandSurface?.repeatableFlags.includes(name) === true ||
      surfaces.globalSurface.repeatableFlags.includes(name) ||
      surfaces.globalSurface.actionFlags.has(name);
    if (!duplicateAllowed && seen.has(name)) {
      return `flag ${name} was given more than once`;
    }
    seen.add(name);
  }

  return undefined;
};
