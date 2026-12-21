/**
 * `docks-kit --fast` and `docks-kit --ultrafast` through the public CLI: each
 * run spawns the real entry in a temporary home, so the refusals and the
 * completions are what a user sees.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { isolatedHomeEnv } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const CLI = cliEntry();
const homes: Array<string> = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tempHome(): string {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "root-flags-")));
  homes.push(home);
  return home;
}

function run(home: string, args: ReadonlyArray<string>) {
  return spawnSync(BUN_RUNTIME, [CLI, ...args], {
    encoding: "utf8",
    env: isolatedHomeEnv(home, { DOCKS_KIT_SYNC_LOCK_WAIT_MS: "100" }),
    timeout: SPAWN_TIMEOUT_MS,
  });
}

describe("docks-kit --fast --ultrafast", () => {
  it(
    "refuses both flags before the config check, so a home without config.yml gets the conflict and no folder",
    () => {
      const home = tempHome();

      const result = run(home, ["--fast", "--ultrafast"]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Pass either --fast or --ultrafast, not both");
      expect(result.stderr).not.toContain("does not exist");
      expect(existsSync(join(home, ".omp"))).toBe(false);
      expect(existsSync(join(home, ".cache"))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );
});

it(
  "root version does not bypass conflicting tiers",
  () => {
    const home = tempHome();
    const agentDir = join(home, ".omp", "agent");
    const configPath = join(agentDir, "config.yml");
    const config = "tier:\n  openai: none\n";
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(configPath, config);

    for (const args of [
      ["--ultrafast", "--version", "--fast"],
      ["--ultrafast", "-v", "--fast"],
      ["--version", "--fast", "--ultrafast"],
      ["-v", "--fast", "--ultrafast"],
    ]) {
      const result = run(home, args);

      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("Pass either --fast or --ultrafast, not both\n");
      expect(readFileSync(configPath, "utf8")).toBe(config);
      expect(readdirSync(agentDir)).toEqual(["config.yml"]);
      expect(existsSync(join(home, ".cache"))).toBe(false);
    }
  },
  SPAWN_TIMEOUT_MS,
);

describe("docks-kit --completions", () => {
  it(
    "offers --fast and --ultrafast without negated spellings",
    () => {
      const result = run(tempHome(), ["--completions", "bash"]);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain("--fast");
      expect(result.stdout).toContain("--ultrafast");
      expect(result.stdout).not.toMatch(/--no-(?:ultra)?fast/);
    },
    SPAWN_TIMEOUT_MS,
  );
});
