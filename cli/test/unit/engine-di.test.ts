import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { syncLockPath } from "../../src/engine-native/scratch";
import { makeEngineServices } from "../../src/engine-native/services";
import { runEngine } from "../lib/engineRun";

describe("native CLI argument and output behavior", () => {
  async function withIsolatedHome(run: (home: string) => Promise<void>): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), "engine-di-"));
    const keys = ["HOME", "USERPROFILE", "DOCKS_KIT_HOME", "DRY_RUN", "DOCKS_KIT_VERBOSE"] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<
      (typeof keys)[number],
      string | undefined
    >;
    try {
      for (const key of keys) delete process.env[key];
      // engineHome reads USERPROFILE on win32, so both keys point at the temp home.
      process.env["HOME"] = home;
      process.env["USERPROFILE"] = home;
      await run(home);
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("lists the global flags in sync help and no sync target", async () => {
    await withIsolatedHome(async () => {
      const stdout: Array<string> = [];
      const stderr: Array<string> = [];
      const services = makeEngineServices({
        sinks: {
          stdout: (chunk) => void stdout.push(chunk),
          stderr: (chunk) => void stderr.push(chunk),
        },
      });
      expect(await runEngine(["sync", "--help"], services)).toBe(0);
      const help = stdout.join("");
      expect(help).toContain("Usage: docks-kit sync [flags]");
      for (const flag of ["--dry-run", "--verbose"]) {
        expect(help).toContain(flag);
      }
      for (const removed of ["agents", "--prune", "claude", "--skip-plugin-refresh"]) {
        expect(help).not.toContain(removed);
      }
      expect(stderr).toEqual([]);
    });
  });

  it("refuses the removed --skip-plugin-refresh with exit 2 before it takes a lock or writes an omp file", async () => {
    await withIsolatedHome(async (home) => {
      const stderr: Array<string> = [];
      const services = makeEngineServices({
        sinks: { stdout: () => {}, stderr: (chunk) => void stderr.push(chunk) },
      });

      expect(await runEngine(["sync", "--skip-plugin-refresh"], services)).toBe(2);

      expect(stderr.join("")).toContain("Unknown arg: --skip-plugin-refresh");
      for (const folder of [".omp", ".pi", ".docks-kit"]) {
        expect(existsSync(join(home, folder)), folder).toBe(false);
      }
      expect(existsSync(syncLockPath(home)), "sync lock").toBe(false);
    });
  });
});
