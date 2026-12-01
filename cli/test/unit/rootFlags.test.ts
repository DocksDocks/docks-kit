/**
 * `docks-kit --fast` and `docks-kit --ultrafast` through the public CLI: each
 * run spawns the real entry in a temporary home, so the toggle, its refusals,
 * and the lock files are what a user sees.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { syncLockPath } from "../../src/engine-native/scratch";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { childEnv } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const CLI = cliEntry();
const homes: Array<string> = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const CONFIG = `# user note
tier:
  openai: none
  anthropic: priority

advisor:
  enabled: true
`;

/** The lock file that a writing sync takes inside the omp agent folder. */
const FOLDER_LOCK = ".docks-kit-sync-lock.db";

/** A temporary home; `seed` writes the deployed omp config.yml. */
function tempHome(seed: boolean): { readonly home: string; readonly configPath: string } {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "root-flags-")));
  homes.push(home);
  const agentDir = join(home, ".omp", "agent");
  const configPath = join(agentDir, "config.yml");
  if (seed) {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(configPath, CONFIG);
  }
  return { home, configPath };
}

/**
 * Run the public CLI in `home`. The four agent-folder variables are empty, so
 * the child resolves `<home>/.omp/agent` and never a real profile folder.
 */
function run(home: string, args: ReadonlyArray<string>) {
  const result = spawnSync(BUN_RUNTIME, [CLI, ...args], {
    encoding: "utf8",
    env: childEnv({
      HOME: home,
      USERPROFILE: home,
      DOCKS_KIT_ENGINE: "",
      PI_CODING_AGENT_DIR: "",
      OMP_PROFILE: "",
      PI_PROFILE: "",
      PI_CONFIG_DIR: "",
      DOCKS_KIT_SYNC_LOCK_WAIT_MS: "100",
    }),
    timeout: SPAWN_TIMEOUT_MS,
  });
  // The kit joins its paths with "/", so compare output without separator style.
  return {
    status: result.status,
    stdout: result.stdout.replaceAll("\\", "/"),
    stderr: result.stderr.replaceAll("\\", "/"),
  };
}

const shown = (path: string) => path.replaceAll("\\", "/");

describe("docks-kit --fast", () => {
  it(
    "turns fast mode on and off and changes only tier.openai",
    () => {
      const { home, configPath } = tempHome(true);

      const on = run(home, ["--fast"]);
      expect(on.status).toBe(0);
      expect(on.stdout).toContain(
        `omp fast mode ON for OpenAI/Codex models: tier.openai none -> priority in ${shown(configPath)}`,
      );
      expect(on.stdout).toContain(
        "New omp sessions use it; in a running session, use /fast on|off or restart omp.",
      );
      expect(readFileSync(configPath, "utf8")).toBe(
        CONFIG.replace("openai: none", "openai: priority"),
      );

      const off = run(home, ["--fast"]);
      expect(off.status).toBe(0);
      expect(off.stdout).toContain(
        `omp fast mode OFF for OpenAI/Codex models: tier.openai priority -> none in ${shown(configPath)}`,
      );
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a missing config.yml with exit 2 and creates no omp folder",
    () => {
      const { home, configPath } = tempHome(false);

      const result = run(home, ["--fast"]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        `${shown(configPath)} does not exist; run 'docks-kit sync' first`,
      );
      expect(existsSync(join(home, ".omp"))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "stays a root flag: sync refuses it as its own unknown flag",
    () => {
      const { home, configPath } = tempHome(true);

      const result = run(home, ["sync", "--fast"]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("unknown flag --fast for 'sync'");
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("docks-kit --ultrafast", () => {
  it(
    "turns ultrafast mode on and off and changes only tier.openai",
    () => {
      const { home, configPath } = tempHome(true);

      const on = run(home, ["--ultrafast"]);
      expect(on.status).toBe(0);
      expect(on.stdout).toContain(
        `omp ultrafast mode ON for OpenAI/Codex models: tier.openai none -> ultrafast in ${shown(configPath)}`,
      );
      expect(on.stdout).toContain(
        "New omp sessions use it; in a running session, use /fast ultra|off or restart omp.",
      );
      expect(parse(readFileSync(configPath, "utf8"))).toEqual({
        tier: { openai: "ultrafast", anthropic: "priority" },
        advisor: { enabled: true },
      });

      const off = run(home, ["--ultrafast"]);
      expect(off.status).toBe(0);
      expect(off.stdout).toContain(
        `omp ultrafast mode OFF for OpenAI/Codex models: tier.openai ultrafast -> none in ${shown(configPath)}`,
      );
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("docks-kit --fast --ultrafast", () => {
  it.each([[["--fast", "--ultrafast"]], [["--ultrafast", "--fast"]]])(
    "refuses %j with exit 2 before any lock or write",
    (args) => {
      const { home, configPath } = tempHome(true);

      const result = run(home, args);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Pass either --fast or --ultrafast, not both");
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
      expect(existsSync(syncLockPath(home))).toBe(false);
      expect(existsSync(join(home, ".omp", "agent", FOLDER_LOCK))).toBe(false);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses both flags before the config check, so a home without config.yml gets the conflict and no folder",
    () => {
      const { home } = tempHome(false);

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

describe("docks-kit --completions", () => {
  it(
    "offers --fast and --ultrafast without negated spellings",
    () => {
      const { home } = tempHome(false);

      const result = run(home, ["--completions", "bash"]);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain("--fast");
      expect(result.stdout).toContain("--ultrafast");
      expect(result.stdout).not.toMatch(/--no-(?:ultra)?fast/);
    },
    SPAWN_TIMEOUT_MS,
  );
});
