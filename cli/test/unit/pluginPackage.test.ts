import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packPlugin } from "../../scripts/pack-plugin";
import { isObject, parseJson } from "../../src/engine-native/jq";
import type { JsonObject } from "../../src/engine-native/sharedTypes";
import { payloadBytes, payloadPaths, payloadText } from "../../src/payload";
import { removeFolder, tempDir } from "../lib/extensions/harness";

const checkout = join(import.meta.dirname, "../../..");
const SOURCE_PREFIX = "SoT/.omp/plugin/";

function jsonObject(text: string, name: string): JsonObject {
  const value = parseJson(text);
  if (value === undefined || !isObject(value)) throw new Error(`${name} is not a JSON object`);
  return value;
}

function tar(...args: ReadonlyArray<string>): string {
  const run = spawnSync("tar", args, { encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`tar ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout;
}

const rootManifest = jsonObject(
  readFileSync(join(checkout, "package.json"), "utf8"),
  "package.json",
);
const rootVersion = String(rootManifest["version"]);
const sourceManifest = jsonObject(
  payloadText(`${SOURCE_PREFIX}package.json`),
  "the plugin manifest",
);
const deployed = payloadPaths(SOURCE_PREFIX).map((source) => ({
  source,
  member: `package/${source.slice(SOURCE_PREFIX.length)}`,
}));

describe("docks-kit-omp package", () => {
  let out = "";
  let extracted = "";
  let members: ReadonlyArray<string> = [];
  let manifest: JsonObject = {};

  beforeAll(async () => {
    out = mkdtempSync(join(tmpdir(), "plugin-pack-"));
    const tarball = await packPlugin(out);
    extracted = join(out, "extracted");
    mkdirSync(extracted);
    tar("-xzf", tarball, "-C", extracted);
    members = tar("-tzf", tarball)
      .split(/\r?\n/)
      .filter((member) => member !== "" && !member.endsWith("/"));
    manifest = jsonObject(
      readFileSync(join(extracted, "package", "package.json"), "utf8"),
      "the packed manifest",
    );
  });

  afterAll(() => removeFolder(out));

  it.each([
    { label: "the root package version", version: undefined, expected: rootVersion },
    { label: "an explicit version", version: "1.2.3-rc.1", expected: "1.2.3-rc.1" },
  ])("names the tarball and the manifest after $label", async ({ version, expected }) => {
    const folder = tempDir("plugin-pack-version-");
    const tarball = await packPlugin(folder, version);
    expect(tarball).toBe(join(folder, `docks-kit-omp-${expected}.tgz`));
    const packed = jsonObject(tar("-xzOf", tarball, "package/package.json"), "the packed manifest");
    expect(packed["version"]).toBe(expected);
  });

  it("holds exactly the files that sync deploys, with the same bytes", () => {
    expect([...members].sort()).toEqual(deployed.map(({ member }) => member).sort());
    const changed = deployed
      .filter(({ source }) => source !== `${SOURCE_PREFIX}package.json`)
      .filter(
        ({ source, member }) => !readFileSync(join(extracted, member)).equals(payloadBytes(source)),
      )
      .map(({ member }) => member);
    expect(changed).toEqual([]);
  });

  it("writes the publish manifest from the plugin manifest", () => {
    expect(manifest).toEqual({
      name: "docks-kit-omp",
      version: rootVersion,
      type: sourceManifest["type"],
      description: sourceManifest["description"],
      omp: sourceManifest["omp"],
      license: rootManifest["license"],
      repository: rootManifest["repository"],
      homepage: rootManifest["homepage"],
      bugs: rootManifest["bugs"],
      keywords: ["omp-plugin", "oh-my-pi", "omp"],
    });
  });

  it.each(["skills/", "agents/code-reviewer.md", "agents/plan-reviewer.md", "rules/", "commands/"])(
    "holds %s",
    (prefix) => {
      expect(members.filter((member) => member.startsWith(`package/${prefix}`))).not.toEqual([]);
    },
  );

  it("ships each manifest extension with every module that it imports by a relative path", () => {
    const omp = manifest["omp"];
    const entries = isObject(omp) && Array.isArray(omp["extensions"]) ? omp["extensions"] : [];
    const pending = entries.map((entry) => posix.join("package", String(entry)));
    expect(pending).not.toEqual([]);
    const missing: Array<string> = [];
    const seen = new Set<string>();
    for (let member = pending.pop(); member !== undefined; member = pending.pop()) {
      if (seen.has(member)) continue;
      seen.add(member);
      if (!member.startsWith("package/") || !members.includes(member)) {
        missing.push(member);
        continue;
      }
      const code = readFileSync(join(extracted, member), "utf8");
      for (const [, specifier = ""] of code.matchAll(/\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g)) {
        pending.push(posix.join(posix.dirname(member), specifier));
      }
    }
    expect(missing).toEqual([]);
  });

  it.each(["config.yml", "models.yml", "mcp.json", "AGENTS.md"])("leaves out %s", (name) => {
    expect(members.filter((member) => posix.basename(member) === name)).toEqual([]);
  });

  it("prints the tarball path when it runs as a command", () => {
    const folder = tempDir("plugin-pack-cli-");
    const run = spawnSync("bun", [join(checkout, "cli/scripts/pack-plugin.ts"), folder], {
      cwd: folder,
      encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
    const printed = run.stdout.trim();
    expect(printed).toBe(join(folder, `docks-kit-omp-${rootVersion}.tgz`));
    expect(tar("-tzf", printed).split(/\r?\n/)).toContain("package/package.json");
  });
});
