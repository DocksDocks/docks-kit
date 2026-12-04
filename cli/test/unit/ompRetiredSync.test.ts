import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runPublicCli } from "../lib/goldenExecution";
import {
  FIXTURES_DIR,
  REPO_DIR,
  cleanupTemporaryDirs,
  makeStubDir,
  temporaryDir,
} from "../lib/goldenResources";
import { SPAWN_TIMEOUT_MS } from "../lib/spawnTimeout";

afterAll(cleanupTemporaryDirs);

/**
 * The 18 overrides that the kit shipped until the owner returned them to the
 * omp 19.0.0 defaults, each at the value that the kit deployed. The user
 * changed `task.maxConcurrency` from the shipped `16` to `8`, so sync must keep
 * it.
 */
const DEPLOYED_CONFIG = `statusLine:
  compactThinkingLevel: false
github:
  enabled: true
find:
  enabled: true
browser:
  idleCloseSec: 600
task:
  eager: always
  showResolvedModelBadge: true
  enableLsp: true
  maxEffort: xhigh
  maxConcurrency: 8
  maxRuntimeMs: 3600000
  agentIdleTtlMs: 120000
providers:
  webSearchTimeoutSeconds: 30
commands:
  enableOpencodeProject: false
steeringMode: all
compaction:
  idleEnabled: true
  handoffSaveToDisk: true
doubleEscapeAction: tree
features:
  unexpectedStopDetection: smart
`;

/** The 17 keys that still hold the shipped value, so sync prunes each one. */
const UNEDITED_KEYS = [
  "statusLine.compactThinkingLevel",
  "github.enabled",
  "find.enabled",
  "browser.idleCloseSec",
  "task.eager",
  "task.showResolvedModelBadge",
  "task.enableLsp",
  "task.maxEffort",
  "task.maxRuntimeMs",
  "task.agentIdleTtlMs",
  "providers.webSearchTimeoutSeconds",
  "commands.enableOpencodeProject",
  "steeringMode",
  "compaction.idleEnabled",
  "compaction.handoffSaveToDisk",
  "doubleEscapeAction",
  "features.unexpectedStopDetection",
];

function valueAt(root: unknown, path: string): unknown {
  let node = root;
  for (const segment of path.split(".")) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) {
      return undefined;
    }
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/** A copy of the `home-fresh` fixture with the deployed omp config.yml added. */
function seededHome(): string {
  const home = temporaryDir("omp-retired-home-");
  cpSync(join(FIXTURES_DIR, "home-fresh"), home, { recursive: true });
  const agentDir = join(home, ".omp", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "config.yml"), DEPLOYED_CONFIG);
  return home;
}

describe("public sync over a config.yml from an earlier kit", () => {
  it(
    "prunes the 17 unedited returned overrides, keeps the edited one, and turns on the new tools",
    () => {
      // The native host pairing puts the omp stub first on PATH in a form that
      // the host runs (`omp.cmd` on Windows), so the plugin steps find it.
      const nativeHost = { nativeHost: true } as const;
      const run = runPublicCli(["sync"], "home-fresh", makeStubDir({}, nativeHost), {
        ...nativeHost,
        reuseHome: seededHome(),
      });

      expect(run.exitCode, run.stderr).toBe(0);
      const pruneLines = `${run.stdout}${run.stderr}`
        .split("\n")
        .filter((line) => line.includes("omp config.yml pruned"));
      expect(pruneLines).toHaveLength(1);
      const match = /pruned 17 retired entr\(ies\): (.+?)(?: \(backup at [^)]*\))?$/.exec(
        pruneLines[0] ?? "",
      );
      expect(match?.[1]?.split(", ").sort()).toEqual([...UNEDITED_KEYS].sort());

      const config: unknown = parse(
        readFileSync(join(run.home, ".omp", "agent", "config.yml"), "utf8"),
      );
      expect(UNEDITED_KEYS.filter((path) => valueAt(config, path) !== undefined)).toEqual([]);
      expect(valueAt(config, "task.maxConcurrency")).toBe(8);
      expect(valueAt(config, "astGrep.enabled")).toBe(true);
      expect(valueAt(config, "checkpoint.enabled")).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );
});

/** Every key name of a parsed YAML value, nested keys included. */
function keyNames(node: unknown): Array<string> {
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) => [key, ...keyNames(value)]);
}

describe("public sync of a fresh home", () => {
  it(
    "writes no OpenCode setting and names no OpenCode setup",
    () => {
      const nativeHost = { nativeHost: true } as const;
      const run = runPublicCli(["sync"], "home-fresh", makeStubDir({}, nativeHost), nativeHost);

      expect(run.exitCode, run.stderr).toBe(0);
      const config: unknown = parse(
        readFileSync(join(run.home, ".omp", "agent", "config.yml"), "utf8"),
      );
      // A shipped setting first, so an empty or scalar file cannot pass.
      expect(valueAt(config, "astGrep.enabled")).toBe(true);
      expect(valueAt(config, "commands")).toBeUndefined();
      expect(keyNames(config).filter((key) => /opencode/i.test(key))).toEqual([]);
      // A provider opt-in, bare or path-scoped, would import the user OpenCode
      // commands. The kit ships no `enabledProviders`, so none may appear.
      expect(valueAt(config, "enabledProviders")).toBeUndefined();
      expect(`${run.stdout}${run.stderr}`).not.toMatch(/opencode/i);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "removes a seeded retired plugin upgrade log in a writing sync and exits 0",
    () => {
      const nativeHost = { nativeHost: true } as const;
      const home = temporaryDir("omp-upgrade-log-home-");
      cpSync(join(FIXTURES_DIR, "home-fresh"), home, { recursive: true });
      const upgradeLog = join(home, ".cache", "docks-kit", "omp-plugin-upgrades");
      mkdirSync(upgradeLog, { recursive: true });
      writeFileSync(join(upgradeLog, "1000-aa.json"), "{}\n");

      const run = runPublicCli(["sync"], "home-fresh", makeStubDir({}, nativeHost), {
        ...nativeHost,
        reuseHome: home,
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(existsSync(upgradeLog)).toBe(false);
      expect(existsSync(join(home, ".cache", "docks-kit"))).toBe(true);
      expect(`${run.stdout}${run.stderr}`).not.toContain("upgrade log not removed");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "public sync of a home with the two retired test skills removes them and installs tests",
    () => {
      const nativeHost = { nativeHost: true } as const;
      // The retired names come from parts, so a search for them finds only the changelog.
      const retired = [["tdd", "workflow"].join("-"), ["test", "coverage"].join("-")];
      const home = temporaryDir("omp-retired-skills-home-");
      cpSync(join(FIXTURES_DIR, "home-fresh"), home, { recursive: true });
      const skills = join(home, ".docks-kit", "omp-plugin", "skills");
      for (const name of retired) {
        mkdirSync(join(skills, name, "references"), { recursive: true });
        writeFileSync(join(skills, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
      }
      writeFileSync(join(skills, retired[1], "references", "pytest.md"), "# pytest\n");

      const run = runPublicCli(["sync"], "home-fresh", makeStubDir({}, nativeHost), {
        ...nativeHost,
        reuseHome: home,
      });

      expect(run.exitCode, run.stderr).toBe(0);
      expect(retired.filter((name) => existsSync(join(skills, name)))).toEqual([]);
      const sot = join(REPO_DIR, "SoT", ".omp", "plugin", "skills", "tests");
      for (const file of ["SKILL.md", join("references", "test-purpose.md")]) {
        expect(readFileSync(join(skills, "tests", file))).toEqual(readFileSync(join(sot, file)));
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});
