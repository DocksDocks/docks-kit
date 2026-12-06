/**
 * The `omp` child processes of a sync. Every `omp` command that the
 * plugin pass runs starts through `spawnOmp`, which keeps each child on the
 * locked data root when that root is the config root.
 */
import { Effect } from "effect";

import { HostProcess, refusalAsResult, type ProcessOptions } from "./exec";
import type { OmpPaths } from "./ompPaths";

/**
 * Run `omp args` for a sync that locked the data root of `paths`. While XDG
 * resolution is active (Linux or macOS, a nonempty `XDG_DATA_HOME`, and the
 * default agent folder: a `PI_CODING_AGENT_DIR` changes it only for the
 * default profile, and a named profile always uses its own), omp adopts the
 * final XDG candidate of the active profile, `$XDG_DATA_HOME/omp` or
 * `$XDG_DATA_HOME/omp/profiles/<name>` for a named profile, as its data root
 * while that path exists, else the config root. Another sync can create or
 * remove that path after this sync took its locks.
 * When the locked data root is the config root, the child gets no
 * `XDG_DATA_HOME`, so its resolver keeps the locked config root.
 * When the locked data root is the XDG candidate, the child gets the
 * environment of this process and resolves XDG again: once the candidate has
 * disappeared, the child falls back to the config root, which the sync did not
 * lock as a data root. The final root check of `ompSync` reports that move
 * when the root still differs at its end.
 * The child is a writer in its own group: an interrupt stops it and waits for
 * its end before the locks of the sync close. A refused argument gives a
 * result with the error of the encoder, which the caller records as a failed
 * child.
 */
export const spawnOmp = Effect.fnUntraced(function* (
  paths: OmpPaths,
  args: ReadonlyArray<string>,
  stdio: ProcessOptions["stdio"],
) {
  const hostProcess = yield* HostProcess;
  if (paths.dataRoot !== paths.configRoot) {
    return yield* refusalAsResult(hostProcess.run("omp", args, { stdio }));
  }
  const env = { ...process.env };
  delete env["XDG_DATA_HOME"];
  return yield* refusalAsResult(hostProcess.run("omp", args, { stdio, env }));
});
