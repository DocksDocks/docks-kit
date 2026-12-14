import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { BUN_RUNTIME } from "./cliEntry";
import { REPO_DIR } from "./goldenResources";

export const BUILD_TALK_SCRIPT = join(REPO_DIR, "cli", "scripts", "build-talk.ts");

export function runTalkBuildFunction(
  name: "buildTalk" | "runBuildTalk",
  args: ReadonlyArray<unknown>,
  env?: NodeJS.ProcessEnv,
): SpawnSyncReturns<string> {
  const script = JSON.stringify(pathToFileURL(BUILD_TALK_SCRIPT).href);
  const call = `${name}(...${JSON.stringify(args)})`;
  const code = `import { ${name} } from ${script};\nconsole.log(JSON.stringify(await ${call}));\n`;
  return spawnSync(BUN_RUNTIME, ["-e", code], {
    cwd: REPO_DIR,
    encoding: "utf8",
    ...(env === undefined ? {} : { env }),
  });
}
