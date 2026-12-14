import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_DIR = resolve(import.meta.dirname, "..", "..", "..");
const BUN_PINS = join(REPO_DIR, "cli", "scripts", "bun-pins.ts");
const PINNED_SCRIPTS = ["docks-kit", "install.sh", "docks-kit.ps1", "install.ps1"];
const HOSTS_MODULE = join("cli", "src", "engine-native", "os", "targets.ts");

let root: string;

function run(...flags: ReadonlyArray<string>) {
  return spawnSync("bun", [BUN_PINS, ...flags, "--source-root", root], {
    encoding: "utf8",
  });
}

const check = () => run("--check");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "docks-bun-pins-"));
  mkdirSync(join(root, "SoT"));
  cpSync(join(REPO_DIR, "SoT", "toolchain.json"), join(root, "SoT", "toolchain.json"));
  for (const script of PINNED_SCRIPTS) cpSync(join(REPO_DIR, script), join(root, script));
  mkdirSync(join(root, HOSTS_MODULE, ".."), { recursive: true });
  cpSync(join(REPO_DIR, HOSTS_MODULE), join(root, HOSTS_MODULE));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const TOOLCHAIN = "SoT/toolchain.json";
const HOSTS = "HOST_TARGETS in cli/src/engine-native/os/targets.ts";

describe("generated blocks of the launchers and installers", () => {
  it("passes --check for the scripts of the checkout", () => {
    const result = check();

    expect(result.status, result.stderr).toBe(0);
  });

  it("reads the host matrix of the selected root: one more target there fails --check and the writer renders it", () => {
    const module = join(root, HOSTS_MODULE);
    const original = readFileSync(module, "utf8");
    const darwinArm = '  target("darwin-arm64", "darwin", "arm64", ["Darwin-arm64"], []),\n';
    if (!original.includes(darwinArm)) throw new Error("targets.ts has no darwin-arm64 target");
    writeFileSync(
      module,
      original.replace(
        darwinArm,
        `${darwinArm}  target("darwin-x64", "darwin", "x64", ["Darwin-x86_64"], []),\n`,
      ),
    );

    const stale = check();

    expect(stale.status).toBe(1);
    expect(stale.stderr.trim().split("\n")).toEqual(
      PINNED_SCRIPTS.map(
        (script) =>
          `the host matrix of ${script} differs from ${HOSTS}; run bun cli/scripts/bun-pins.ts with the same --source-root and without --check`,
      ),
    );
    expect(run().status).toBe(0);
    expect(readFileSync(join(root, "docks-kit"), "utf8")).toContain(
      "  Linux-x86_64 | Linux-aarch64 | Darwin-arm64 | Darwin-x86_64) ;;",
    );
    expect(readFileSync(join(root, "install.ps1"), "utf8")).toContain(
      "docks-kit supports Linux on x64 and arm64, macOS on arm64 and x64, and Windows on x64.",
    );
    expect(check().status).toBe(0);
  });

  it.each(["--check", "the writer"] as const)(
    "refuses a root without the host matrix module with %s and writes no file",
    (mode) => {
      rmSync(join(root, HOSTS_MODULE));
      const before = PINNED_SCRIPTS.map((script) => readFileSync(join(root, script), "utf8"));

      const result = mode === "--check" ? check() : run();

      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(
        `${join(root, HOSTS_MODULE)} is missing; it holds HOST_TARGETS`,
      );
      expect(PINNED_SCRIPTS.map((script) => readFileSync(join(root, script), "utf8"))).toEqual(
        before,
      );
    },
  );

  it.each([
    ["docks-kit", "Bun pin", TOOLCHAIN, /BUN_PIN="[^"]+"/, 'BUN_PIN="0.0.0"'],
    ["docks-kit", "Bun floor", TOOLCHAIN, /BUN_FLOOR="[^"]+"/, 'BUN_FLOOR="0.0.0"'],
    ["docks-kit.ps1", "Bun pin", TOOLCHAIN, /\$BunPin = "[^"]+"/, '$BunPin = "0.0.0"'],
    ["docks-kit.ps1", "Bun floor", TOOLCHAIN, /\$BunFloor = "[^"]+"/, '$BunFloor = "0.0.0"'],
    ["install.sh", "Bun pin", TOOLCHAIN, /BUN_PIN="[^"]+"/, 'BUN_PIN="0.0.0"'],
    ["install.ps1", "Bun pin", TOOLCHAIN, /\$BunPin = "[^"]+"/, '$BunPin = "0.0.0"'],
    ["docks-kit", "host matrix", HOSTS, / \| Darwin-arm64\)/, ") Darwin-x86_64)"],
    ["install.sh", "host matrix", HOSTS, /\|Linux-aarch64/, ""],
    ["docks-kit.ps1", "host matrix", HOSTS, /'AMD64' \{ \}/, "'ARM64' { }"],
    ["install.ps1", "host matrix", HOSTS, /macOS on arm64, /, ""],
  ] as const)(
    "fails --check when a hand edit changes the %s %s block",
    (script, name, source, assignment, replacement) => {
      const path = join(root, script);
      const original = readFileSync(path, "utf8");
      const modified = original.replace(assignment, replacement);
      if (modified === original) throw new Error(`${script} has no matching Bun assignment`);
      writeFileSync(path, modified);

      const result = check();

      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(
        `the ${name} of ${script} differs from ${source}; run bun cli/scripts/bun-pins.ts with the same --source-root and without --check`,
      );
    },
  );

  it.each([
    ["docks-kit", "BUN PIN", "--check"],
    ["docks-kit", "BUN FLOOR", "--check"],
    ["docks-kit.ps1", "BUN PIN", "--check"],
    ["docks-kit.ps1", "BUN FLOOR", "--check"],
    ["install.sh", "BUN PIN", "--check"],
    ["install.ps1", "BUN PIN", "--check"],
    ["install.sh", "BUN PIN", "the writer"],
    ["docks-kit.ps1", "BUN FLOOR", "the writer"],
    ["docks-kit", "HOSTS", "--check"],
    ["install.ps1", "HOSTS", "the writer"],
  ] as const)(
    "refuses a second generated block in %s (%s) with %s and writes no file",
    (script, kind, mode) => {
      const path = join(root, script);
      const start = `# BEGIN GENERATED ${kind}`;
      const end = `# END GENERATED ${kind}`;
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
