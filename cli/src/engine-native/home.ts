/** The engine home root that locates the kit store, the caches, and the omp folders. */
import { homedir } from "node:os";

/**
 * Resolve the engine home root the way the harness resolves `~`. On Windows,
 * USERPROFILE applies and HOME is ignored. Elsewhere, HOME applies. The
 * platform home is the fallback.
 */
export function engineHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = platform === "win32" ? env["USERPROFILE"] : env["HOME"];
  return home !== undefined && home !== "" ? home : homedir();
}
