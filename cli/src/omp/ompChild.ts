import { Effect } from "effect";

import { HostProcess, refusalAsResult, type ProcessOptions } from "../runtime/exec";
import type { OmpPaths } from "./ompPaths";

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
