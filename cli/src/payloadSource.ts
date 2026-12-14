import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const FIXED_PAYLOAD_PATHS = [
  "SoT/toolchain.json",
  "SoT/.omp/AGENTS.md",
  "SoT/.omp/config.yml",
  "SoT/.omp/mcp.json",
  "SoT/.omp/models.yml",
] as const;

const PLUGIN_PAYLOAD_DIR = "SoT/.omp/plugin";

export type PayloadPath =
  | (typeof FIXED_PAYLOAD_PATHS)[number]
  | `${typeof PLUGIN_PAYLOAD_DIR}/${string}`;

export type PayloadFiles = ReadonlyMap<PayloadPath, string>;

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function payloadSourcePaths(root: string): ReadonlyArray<PayloadPath> {
  const pluginDir = join(root, ...PLUGIN_PAYLOAD_DIR.split("/"));
  const pluginPaths = readdirSync(pluginDir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry): PayloadPath => {
      const inPlugin = relative(pluginDir, join(entry.parentPath, entry.name));
      return `${PLUGIN_PAYLOAD_DIR}/${inPlugin.split(sep).join("/")}`;
    })
    .sort();
  return [...FIXED_PAYLOAD_PATHS, ...pluginPaths];
}

export function readPayloadFile(root: string, path: PayloadPath): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(root, ...path.split("/")));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${path} cannot be read: ${reason}`, { cause: error });
  }
  try {
    return STRICT_UTF8.decode(bytes);
  } catch (error) {
    throw new Error(`${path} is not valid UTF-8`, { cause: error });
  }
}

export function readPayloadFiles(root: string): PayloadFiles {
  return new Map(payloadSourcePaths(root).map((path) => [path, readPayloadFile(root, path)]));
}

export function payloadFiles(): PayloadFiles {
  return readPayloadFiles(resolve(import.meta.dirname, "..", ".."));
}
