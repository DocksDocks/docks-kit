import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { isObject, parseJson } from "../src/engine-native/jq";
import type { JsonObject } from "../src/engine-native/sharedTypes";
import { payloadBytes, payloadPaths, payloadText } from "../src/payload";

const SOURCE_PREFIX = "SoT/.omp/plugin/";
const SOURCE_MANIFEST = `${SOURCE_PREFIX}package.json`;
const KEYWORDS = ["omp-plugin", "oh-my-pi", "omp"];
const USAGE = "usage: bun cli/scripts/pack-plugin.ts <out-dir> [version]";

function jsonObject(text: string, name: string): JsonObject {
  const value = parseJson(text);
  if (value === undefined || !isObject(value)) throw new Error(`${name} is not a JSON object`);
  return value;
}

function publishManifest(
  name: string,
  version: string,
  source: JsonObject,
  root: JsonObject,
): JsonObject {
  const manifest: JsonObject = {
    name,
    version,
    license: "MIT",
    homepage: "https://github.com/DocksDocks/docks-kit#readme",
    bugs: { url: "https://github.com/DocksDocks/docks-kit/issues" },
    keywords: KEYWORDS,
  };
  for (const key of ["type", "description", "omp"]) {
    const value = source[key];
    if (value === undefined) throw new Error(`${SOURCE_MANIFEST} has no ${key} field`);
    manifest[key] = value;
  }
  const repository = root["repository"];
  if (repository === undefined) throw new Error("package.json has no repository field");
  manifest["repository"] = repository;
  return manifest;
}

export async function packPlugin(outDir: string, version?: string): Promise<string> {
  const root = jsonObject(
    readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8"),
    "package.json",
  );
  const packageVersion = version ?? root["version"];
  if (typeof packageVersion !== "string" || packageVersion === "") {
    throw new Error("package.json has no version, and no version argument was given");
  }
  const sourceManifest = jsonObject(payloadText(SOURCE_MANIFEST), SOURCE_MANIFEST);
  const name = sourceManifest["name"];
  if (typeof name !== "string" || name === "") throw new Error(`${SOURCE_MANIFEST} has no name`);
  const destination = resolve(outDir);
  const stage = mkdtempSync(join(tmpdir(), `${name}-pack-`));
  try {
    for (const source of payloadPaths(SOURCE_PREFIX)) {
      const target = join(stage, source.slice(SOURCE_PREFIX.length));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(
        target,
        source === SOURCE_MANIFEST
          ? `${JSON.stringify(publishManifest(name, packageVersion, sourceManifest, root), null, 2)}\n`
          : payloadBytes(source),
      );
    }
    mkdirSync(destination, { recursive: true });
    const pack = spawnSync("bun", ["pm", "pack", "--destination", destination, "--quiet"], {
      cwd: stage,
      encoding: "utf8",
    });
    if (pack.error) throw pack.error;
    if (pack.status !== 0) {
      throw new Error(`bun pm pack exited with ${String(pack.status)}: ${pack.stderr}`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const tarball = join(destination, `${name}-${packageVersion}.tgz`);
  if (!existsSync(tarball)) throw new Error(`bun pm pack did not write ${tarball}`);
  return tarball;
}

if (import.meta.main) {
  const [outDir, version, ...extra] = process.argv.slice(2);
  if (outDir === undefined || extra.length > 0) {
    console.error(USAGE);
    process.exit(2);
  }
  console.log(await packPlugin(outDir, version));
}
