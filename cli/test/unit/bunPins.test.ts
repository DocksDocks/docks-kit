import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
const BUN_PINS = join(REPO_DIR, "cli", "scripts", "bun-pins.ts");
const PINNED_SCRIPTS = ["docks-kit", "install.sh", "docks-kit.ps1", "install.ps1"];

let root: string;

function run(...flags: ReadonlyArray<string>) {
  return spawnSync(process.execPath, [BUN_PINS, ...flags, "--source-root", root], {
    encoding: "utf8",
  });
}

const check = () => run("--check");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "docks-bun-pins-"));
  mkdirSync(join(root, "SoT"));
  cpSync(join(REPO_DIR, "SoT", "toolchain.json"), join(root, "SoT", "toolchain.json"));
  for (const script of PINNED_SCRIPTS) cpSync(join(REPO_DIR, script), join(root, script));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Bun pins of the launchers", () => {
  it.each([
    ["docks-kit", /BUN_PIN="[^"]+"/, 'BUN_PIN="0.0.0"'],
    ["docks-kit", /BUN_FLOOR="[^"]+"/, 'BUN_FLOOR="0.0.0"'],
    ["docks-kit.ps1", /\$BunPin = "[^"]+"/, '$BunPin = "0.0.0"'],
    ["docks-kit.ps1", /\$BunFloor = "[^"]+"/, '$BunFloor = "0.0.0"'],
    ["install.sh", /BUN_PIN="[^"]+"/, 'BUN_PIN="0.0.0"'],
    ["install.ps1", /\$BunPin = "[^"]+"/, '$BunPin = "0.0.0"'],
  ] as const)(
    "fails --check when a generated Bun assignment changes in %s",
    (script, assignment, replacement) => {
      const path = join(root, script);
      const original = readFileSync(path, "utf8");
      const modified = original.replace(assignment, replacement);
      if (modified === original) throw new Error(`${script} has no matching Bun assignment`);
      writeFileSync(path, modified);

      const result = check();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `the Bun pin of ${script} differs from SoT/toolchain.json; run bun cli/scripts/bun-pins.ts with the same --source-root and without --check`,
      );
    },
  );

  it.each([
    ["docks-kit", "PIN", "--check"],
    ["docks-kit", "FLOOR", "--check"],
    ["docks-kit.ps1", "PIN", "--check"],
    ["docks-kit.ps1", "FLOOR", "--check"],
    ["install.sh", "PIN", "--check"],
    ["install.ps1", "PIN", "--check"],
    ["install.sh", "PIN", "the writer"],
    ["docks-kit.ps1", "FLOOR", "the writer"],
  ] as const)(
    "refuses a second generated block in %s (BUN %s) with %s and writes no file",
    (script, kind, mode) => {
      const path = join(root, script);
      const start = `# BEGIN GENERATED BUN ${kind}`;
      const end = `# END GENERATED BUN ${kind}`;
      const original = readFileSync(path, "utf8");
      const block = original.slice(original.indexOf(start), original.indexOf(end) + end.length);
      const doubled = `${original}\n${block.replace(/"[^"]+"/, '"0.0.0"')}\n`;
      writeFileSync(path, doubled);

      const result = mode === "--check" ? check() : run();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${script} holds more than one ${start} marker`);
      expect(readFileSync(path, "utf8")).toBe(doubled);
    },
  );
});
