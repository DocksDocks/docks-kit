import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { BUN_RUNTIME } from "./cliEntry";
import { REPO_DIR } from "./goldenResources";

export const BUILD_TALK_SCRIPT = join(REPO_DIR, "cli", "scripts", "build-talk.ts");

export interface TalkBuildOptions {
  readonly entry: string;
  readonly outDir: string;
}

export function runTalkBuildFunction(
  name: "buildTalk" | "checkTalk",
  options: TalkBuildOptions,
  env?: NodeJS.ProcessEnv,
): SpawnSyncReturns<string> {
  const script = JSON.stringify(pathToFileURL(BUILD_TALK_SCRIPT).href);
  const code = `import { ${name} } from ${script};\nconsole.log(JSON.stringify(await ${name}(${JSON.stringify(options)})));\n`;
  return spawnSync(BUN_RUNTIME, ["-e", code], {
    cwd: REPO_DIR,
    encoding: "utf8",
    ...(env === undefined ? {} : { env }),
  });
}
