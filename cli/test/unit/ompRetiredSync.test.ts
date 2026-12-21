import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Predicate } from "effect";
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

function valueAt(root: unknown, path: string): unknown {
  let node = root;
  for (const segment of path.split(".")) {
    if (
      typeof node !== "object" ||
      !Predicate.hasProperty(node, segment) ||
      !Object.hasOwn(node, segment)
    ) {
      return undefined;
    }
    node = node[segment];
  }
  return node;
}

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
