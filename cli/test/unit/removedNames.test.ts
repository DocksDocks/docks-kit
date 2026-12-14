/**
 * The public CLI refuses a name that it does not know, with the message and
 * exit code that a user sees, and writes nothing into the home folder. A
 * removed environment variable changes no command.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import {
  cleanupTemporaryDirs,
  isolatedHomeEnv,
  makeStubDir,
  temporaryDir,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const CLI = cliEntry();
afterAll(() => {
  cleanupTemporaryDirs();
});

// The golden tool stubs come first on PATH and log each call, so a refusal
// that still reached the removed launcher shows up as an `omp` call instead
// of a real session.
const stubDir = makeStubDir({}, { nativeHost: true });
const stubCalls = join(temporaryDir("removed-names-calls-"), "argv.log");
writeFileSync(stubCalls, "");

function run(args: ReadonlyArray<string>, home: string, extra: Record<string, string> = {}) {
  return spawnSync(BUN_RUNTIME, [CLI, ...args], {
    encoding: "utf8",
    env: isolatedHomeEnv(home, {
      GOLDEN_ARGV_LOG: stubCalls,
      PATH: `${stubDir}${delimiter}${process.env["PATH"] ?? ""}`,
      ...extra,
    }),
    timeout: SPAWN_TIMEOUT_MS,
  });
}

describe("unknown names", () => {
  it.each([
    [["sync", "--no-such-flag"], 2, "unknown flag --no-such-flag for 'sync'"],
    [["--no-such-flag"], 2, "unknown flag --no-such-flag"],
    [["no-such-command"], 1, 'Unknown subcommand "no-such-command" for "docks-kit"'],
    [["sync", "no-such-target"], 1, 'Unexpected positional argument: "no-such-target"'],
    [
      ["toolchain", "no-such-op"],
      2,
      "Unknown toolchain op 'no-such-op' (valid: check, ensure, outdated)",
    ],
  ] as const)(
    "refuses %j with exit %i before it writes into the home folder",
    (args, status, message) => {
      const home = temporaryDir("removed-names-");

      const result = run(args, home);

      expect(result.status).toBe(status);
      expect(result.stderr).toContain(message);
      expect(readdirSync(home)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses the removed omp launcher and its toggles without starting omp or writing config.yml",
    () => {
      // Its own home, with a deployed config.yml that a removed toggle must leave unchanged.
      const ompHome = temporaryDir("removed-names-omp-");
      const CONFIG = "tier:\n  openai: none\n";
      const configPath = join(ompHome, ".omp", "agent", "config.yml");
      mkdirSync(join(ompHome, ".omp", "agent"), { recursive: true });
      writeFileSync(configPath, CONFIG);

      const bare = run(["omp"], ompHome);
      expect(bare.status).toBe(1);
      expect(bare.stderr).toContain('Unknown subcommand "omp" for "docks-kit"');

      const toggle = run(["omp", "--fast"], ompHome);
      expect(toggle.status).toBe(2);
      expect(toggle.stderr).toContain("unknown command 'omp'");

      const ompCalls = readFileSync(stubCalls, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("omp\t"));
      expect(ompCalls).toEqual([]);
      expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
      expect(readdirSync(ompHome)).toEqual([".omp"]);
    },
    SPAWN_TIMEOUT_MS,
  );
});

describe("removed environment variables", () => {
  it.each(["native-raw", "bash"])(
    "runs each command as without it when the removed engine selector DOCKS_KIT_ENGINE=%s is set",
    (engine) => {
      const home = temporaryDir("removed-names-engine-");
      for (const args of [
        ["docs", "platforms"],
        ["toolchain", "check"],
      ]) {
        const result = run(args, home, { DOCKS_KIT_ENGINE: engine });
        expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(0);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "writes the omp files on a sync when the removed DRY_RUN=1 is set",
    () => {
      const home = temporaryDir("removed-names-dry-run-");
      const result = run(["sync"], home, { DRY_RUN: "1" });
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(home, ".omp", "agent", "AGENTS.md"))).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prints no verbose-only line on a dry run when the removed DOCKS_KIT_VERBOSE=1 is set",
    () => {
      const home = temporaryDir("removed-names-verbose-");
      const result = run(["sync", "--dry-run"], home, { DOCKS_KIT_VERBOSE: "1" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("--- Sync complete ---");
      expect(result.stdout).not.toContain(
        "Restart omp to load any refreshed plugins, skills, or tools.",
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});
