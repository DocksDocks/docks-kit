import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { isObject, parseJson } from "../src/engine-native/jq";
import type { JsonObject } from "../src/engine-native/sharedTypes";
import { payloadBytes, payloadPaths, payloadText } from "../src/payload";
import { PLUGIN_SOURCE_PREFIX } from "../src/payloadSource";

const SOURCE_MANIFEST = `${PLUGIN_SOURCE_PREFIX}package.json`;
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
  const manifest: JsonObject = { name, version, keywords: KEYWORDS };
  for (const key of ["type", "description", "omp"]) {
    const value = source[key];
    if (value === undefined) throw new Error(`${SOURCE_MANIFEST} has no ${key} field`);
    manifest[key] = value;
  }
  for (const key of ["license", "repository", "homepage", "bugs"]) {
    const value = root[key];
    if (value === undefined) throw new Error(`package.json has no ${key} field`);
    manifest[key] = value;
  }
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
    for (const source of payloadPaths(PLUGIN_SOURCE_PREFIX)) {
      const target = join(stage, source.slice(PLUGIN_SOURCE_PREFIX.length));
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
