import { homedir } from "node:os";

import { rawPlatform } from "./os";
import { p } from "./pathJoin";

export function engineHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = rawPlatform(),
): string {
  const home = platform === "win32" ? env["USERPROFILE"] : env["HOME"];
  return home !== undefined && home !== "" ? home : homedir();
}

export function bunRoot(home: string, env: NodeJS.ProcessEnv): string {
  const configured = env["BUN_INSTALL"];
  return configured !== undefined && configured !== "" ? configured : p(home, ".bun");
}
