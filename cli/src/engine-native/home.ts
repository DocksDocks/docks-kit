import { homedir } from "node:os";

import { rawPlatform } from "./os";

export function engineHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = rawPlatform(),
): string {
  const home = platform === "win32" ? env["USERPROFILE"] : env["HOME"];
  return home !== undefined && home !== "" ? home : homedir();
}
