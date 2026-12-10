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
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BUN_RUNTIME } from "../lib/cliEntry";
import { REPO_DIR } from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface PluginOnlyFixture {
  readonly home: string;
  readonly packageHome: string;
  readonly stubs: string;
  readonly records: string;
}

const writeLauncher = (stubs: string, name: string, runner: string): void => {
  if (process.platform === "win32") {
    writeFileSync(
      join(stubs, `${name}.cmd`),
      `@echo off\r\n"${BUN_RUNTIME}" "${runner}" "${name}" %*\r\n`,
    );
    return;
  }
  const launcher = join(stubs, name);
  writeFileSync(launcher, `#!/bin/sh\nexec "${BUN_RUNTIME}" "${runner}" "${name}" "$@"\n`);
  chmodSync(launcher, 0o755);
};

const pluginOnlyFixture = (): PluginOnlyFixture => {
  const root = mkdtempSync(join(tmpdir(), "docks-update-plugin-only-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  const records = join(root, "records.log");
  writeFileSync(records, "");
  const npmRoot = join(root, "npm-global", "lib", "node_modules");
  const packageHome = join(npmRoot, "docks-kit");
  mkdirSync(join(packageHome, "cli", "dist"), { recursive: true });
  writeFileSync(
    join(packageHome, "package.json"),
    `${JSON.stringify({ name: "docks-kit", version: "0.31.0", bin: { "docks-kit": "cli/dist/docks-kit.js" } }, null, 2)}\n`,
  );
  writeFileSync(
    join(packageHome, "cli", "dist", "docks-kit.js"),
    [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(records)}, \`docks-kit\\t\${process.argv.slice(2).join(" ")}\\n\`);`,
      "",
    ].join("\n"),
  );

  const stubs = join(root, "stubs");
  mkdirSync(stubs);
  const runner = join(stubs, "stub-runner.mjs");
  writeFileSync(
    runner,
    [
      'import { appendFileSync } from "node:fs";',
      "const [name, ...args] = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(records)}, \`\${name}\\t\${args.join(" ")}\\n\`);`,
      `if (name === "npm" && args[0] === "root") console.log(${JSON.stringify(npmRoot)});`,
      'if (name === "bun" && args[0] === "--version") console.log("1.4.5");',
      'if (name === "omp" && args[0] === "plugin" && args[1] === "list") console.log(\'{"npm":[],"marketplace":[]}\');',
      "",
    ].join("\n"),
  );
  for (const name of ["bun", "npm", "omp"]) writeLauncher(stubs, name, runner);
  return { home, packageHome, stubs, records };
};

const WINDOWS_SYSTEM_KEYS = ["SystemRoot", "ComSpec", "PATHEXT"] as const;

const childEnv = (fixture: PluginOnlyFixture): Record<string, string> => {
  const env: Record<string, string> = {
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    PATH: fixture.stubs,
    DOCKS_KIT_HOME: fixture.packageHome,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    LC_ALL: "C",
    TERM: "dumb",
  };
  if (process.platform !== "win32") return env;
  for (const key of WINDOWS_SYSTEM_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return {
    ...env,
    APPDATA: join(fixture.home, "AppData", "Roaming"),
    LOCALAPPDATA: join(fixture.home, "AppData", "Local"),
  };
};

describe("plugin-only update end to end", () => {
  it(
    "updates the global package, runs no sync, and prints the plugin upgrade command for a home without the kit plugin folder",
    () => {
      const fixture = pluginOnlyFixture();
      const result = spawnSync(BUN_RUNTIME, [join(REPO_DIR, "cli", "src", "main.ts"), "update"], {
        cwd: fixture.home,
        env: childEnv(fixture),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: SPAWN_TIMEOUT_MS,
      });
      const records = readFileSync(fixture.records, "utf8").split("\n");

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(records).toContain("npm\tinstall -g --prefer-online docks-kit@latest");
      expect(records.filter((line) => line.startsWith("docks-kit\t"))).toEqual([]);
      expect(existsSync(join(fixture.home, ".docks-kit", "omp-plugin"))).toBe(false);
      expect(result.stdout).toContain("omp plugin upgrade docks-kit-omp");
    },
    SPAWN_TIMEOUT_MS,
  );
});
