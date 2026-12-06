import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** The checkout root: the dependencies and the helper under test come from here. */
const checkout = join(import.meta.dirname, "../../..");
/** The bound of the nested run: its planted cleanup takes 3 s, past the 1 s limit of its hook. */
const NESTED_RUN_MS = 15_000;

describe("suite cleanup", () => {
  it(
    "fails the afterAll hook when a planted cleanup overruns its limit",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "suite-cleanup-"));
      try {
        symlinkSync(join(checkout, "node_modules"), join(dir, "node_modules"), "junction");
        writeFileSync(join(dir, "package.json"), '{"private":true}');
        writeFileSync(join(dir, "vitest.config.mjs"), 'export default {cacheDir:".cache"}');
        const helper = JSON.stringify(join(checkout, "cli", "test", "lib", "suiteCleanup.ts"));
        // The planted cleanup waits in real time: the limit of the hook is what this case checks.
        writeFileSync(
          join(dir, "fixture.test.ts"),
          [
            'import { setTimeout as sleep } from "node:timers/promises";',
            'import { expect, it } from "vitest";',
            `import { registerSuiteCleanup } from ${helper};`,
            'it("passes", () => expect(1 + 1).toBe(2));',
            "registerSuiteCleanup(() => sleep(3_000), 1_000);",
            "",
          ].join("\n"),
        );
        const run = spawnSync(
          process.execPath,
          [
            join(dir, "node_modules", "vitest", "vitest.mjs"),
            "run",
            "--config",
            "vitest.config.mjs",
            "fixture.test.ts",
          ],
          {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
            timeout: NESTED_RUN_MS,
          },
        );
        if (run.error) throw run.error;
        const output = `${run.stdout}${run.stderr}`;
        expect(output).toMatch(/afterAll/);
        expect(output).toContain("Hook timed out in 1000ms");
        expect(output).toMatch(/Tests\s+1 passed \(1\)/);
        expect(run.status, output).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    },
    NESTED_RUN_MS + 5_000,
  );
});
