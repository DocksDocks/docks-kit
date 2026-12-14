import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cliEntry } from "../lib/cliEntry";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const CLI = cliEntry();
const home = mkdtempSync(join(tmpdir(), "workflow-removal-"));
const env = { ...process.env, HOME: home };
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("removed workflow configuration surface", () => {
  it(
    "rejects retired root overrides before creating prompt files",
    () => {
      for (const flag of [
        "--model-orchestrator=claude:fable@high",
        "--model-reviewer=codex:gpt-5.6-sol@high",
        "--model-implementer=codex:gpt-5.6-sol@high",
        "--review-min-score=80",
        "--review-max-rounds=2",
      ]) {
        const result = spawnSync("bun", [CLI, flag], {
          encoding: "utf8",
          env,
          timeout: SPAWN_TIMEOUT_MS,
        });
        expect(result.status, flag).toBe(2);
        expect(result.stderr, flag).toContain(`unknown flag ${flag}`);
        expect(readdirSync(home), flag).toEqual([]);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "rejects the former native workflow command without writing prompt files",
    () => {
      const result = spawnSync("bun", [CLI, "workflow"], {
        encoding: "utf8",
        env,
        timeout: SPAWN_TIMEOUT_MS,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Unknown subcommand "workflow" for "docks-kit"');
      expect(readdirSync(home)).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "omits former workflow override flags from root help",
    () => {
      const result = spawnSync("bun", [CLI, "--help"], {
        encoding: "utf8",
        env,
        timeout: SPAWN_TIMEOUT_MS,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toMatch(
        /--(?:model-orchestrator|model-reviewer|model-implementer|review-min-score|review-max-rounds)\b/,
      );
    },
    SPAWN_TIMEOUT_MS,
  );
});
