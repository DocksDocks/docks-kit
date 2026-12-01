/**
 * The public CLI refuses each name that the omp-only cutover removed, with
 * the message and exit code that a user sees, and writes nothing into the
 * home folder. Codex left in 0.23.0 (#181), Claude Code in the same release
 * (#182), and universal skills, the sync targets, `--prune`, and the
 * `harnesses` and `skills` commands left in 0.24.0 (#183).
 * `--skip-plugin-refresh` left in 0.30.0 (#252). The `omp` free-model
 * launcher left in 0.32.0 (#283).
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUN_RUNTIME, cliEntry } from "../lib/cliEntry";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const CLI = cliEntry();
const home = mkdtempSync(join(tmpdir(), "removed-names-"));
const stubDir = mkdtempSync(join(tmpdir(), "removed-names-bin-"));
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(stubDir, { recursive: true, force: true });
});

// A stub `omp` first on PATH records each call, so a refusal that still
// reached the removed launcher shows up as a call instead of a real session.
const ompCalls = join(stubDir, "omp-calls.log");
const ompSource = join(stubDir, "omp.mjs");
writeFileSync(
  ompSource,
  `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(ompCalls)}, process.argv.slice(2).join(" ") + "\\n");\n`,
);
if (process.platform === "win32") {
  writeFileSync(
    join(stubDir, "omp.cmd"),
    `@echo off\r\n"${process.execPath}" "${ompSource}" %*\r\n`,
  );
} else {
  const stub = join(stubDir, "omp");
  writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${ompSource}" "$@"\n`);
  chmodSync(stub, 0o755);
}

// The CLI reads its home from USERPROFILE on Windows and from HOME elsewhere.
// The four agent-folder variables are empty, so the child resolves
// `<home>/.omp/agent` and never a real profile folder.
const envFor = (root: string) => ({
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  PI_CODING_AGENT_DIR: "",
  OMP_PROFILE: "",
  PI_PROFILE: "",
  PI_CONFIG_DIR: "",
  PATH: `${stubDir}${delimiter}${process.env["PATH"] ?? ""}`,
});

const HARNESS_FILES = [".agents", ".claude", ".claude.json", ".codex"];

/** Run the public CLI, then check that the refusal wrote no harness file. */
function run(args: ReadonlyArray<string>, root = home) {
  const result = spawnSync(BUN_RUNTIME, [CLI, ...args], {
    encoding: "utf8",
    env: envFor(root),
    timeout: SPAWN_TIMEOUT_MS,
  });
  for (const file of HARNESS_FILES) {
    expect(existsSync(join(root, file)), `${args.join(" ")}: ${file}`).toBe(false);
  }
  return result;
}

describe("names removed by the omp-only cutover", () => {
  it(
    "refuses each sync target word as an unexpected positional argument",
    () => {
      for (const args of [
        ["sync", "agents", "--dry-run"],
        ["sync", "omp", "--dry-run"],
        ["sync", "claude"],
        ["sync", "codex"],
      ]) {
        const word = args[1];
        const result = run(args);
        expect(result.status, word).toBe(1);
        expect(result.stderr, word).toContain(`Unexpected positional argument: "${word}"`);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses the removed sync flags as unknown flags",
    () => {
      for (const flag of [
        "--claude-model=opus",
        "--claude-effort=high",
        "--claude-advisor=on",
        "--claude-compact-window=680k",
        "--claude-permissive",
        "--claude-plugin=supabase",
        "--reconcile",
        "--codex-model=x",
        "--codex-effort=low",
        "--skip-bubblewrap",
        "--prune",
        "--agents",
        "--omp",
        "--remove-plugins",
        "--skip-plugin-refresh",
      ]) {
        const result = run(["sync", "--dry-run", flag]);
        expect(result.status, flag).toBe(2);
        expect(result.stderr, flag).toContain(`unknown flag ${flag} for 'sync'`);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses --skip-plugin-refresh on a writing sync before it writes an omp or kit file",
    () => {
      const result = run(["sync", "--skip-plugin-refresh"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("unknown flag --skip-plugin-refresh for 'sync'");
      for (const folder of [".omp", ".pi", ".docks-kit", join(".cache", "docks-kit")]) {
        expect(existsSync(join(home, folder)), folder).toBe(false);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses the removed commands as unknown subcommands",
    () => {
      for (const command of ["model", "plugins", "models", "status", "harnesses", "skills"]) {
        const result = run([command]);
        expect(result.status, command).toBe(1);
        expect(result.stderr, command).toContain(`Unknown subcommand "${command}" for "docks-kit"`);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses the removed omp launcher and its toggles without starting omp or writing config.yml",
    () => {
      // Its own home, with a deployed config.yml that a removed toggle must leave unchanged.
      const ompHome = mkdtempSync(join(tmpdir(), "removed-names-omp-"));
      try {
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

        expect(existsSync(ompCalls)).toBe(false);
        expect(readFileSync(configPath, "utf8")).toBe(CONFIG);
        expect(existsSync(join(ompHome, ".docks-kit", "kit.db"))).toBe(false);
      } finally {
        rmSync(ompHome, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses the removed toolchain upgrade operation",
    () => {
      const result = run(["toolchain", "upgrade"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        "Unknown toolchain op 'upgrade' (valid: check, ensure, outdated)",
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});
