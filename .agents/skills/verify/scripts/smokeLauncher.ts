/**
 * The scratch `docks-kit` script of `omp-smoke.ts`. Each mode puts a scratch `bin` folder first on the `PATH` of its
 * omp processes, and that folder holds only this script, which runs the checkout launcher. So the kit extensions,
 * which run `docks-kit` from `PATH`, use the checkout under test and never a globally installed kit. The module has
 * no side effect at import, so unit tests can load it (`cli/test/unit/ompQualify.test.ts`).
 */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The name of the script in the scratch `bin` folder. */
export const LAUNCHER_NAME = "docks-kit";

/** One word for a POSIX shell, in single quotes; each `'` becomes `'\''`. */
export const shellQuote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * Writes `<bin>/docks-kit` (mode 0755): a POSIX shell script that runs the checkout launcher `launcher` with its own
 * arguments. The launcher path goes into the script only as one quoted word. Returns the path of the script.
 */
export function writeLauncherScript(bin: string, launcher: string): string {
  const script = join(bin, LAUNCHER_NAME);
  writeFileSync(script, `#!/bin/sh\nexec ${shellQuote(launcher)} "$@"\n`);
  chmodSync(script, 0o755);
  return script;
}
