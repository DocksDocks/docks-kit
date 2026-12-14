import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";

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

function entriesUnder(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? entriesUnder(join(dir, entry.name)).map((name) => `${entry.name}/${name}`)
      : [entry.name],
  );
}

export function payloadSourcePaths(root: string): ReadonlyArray<PayloadPath> {
  const pluginPaths = entriesUnder(join(root, ...PLUGIN_PAYLOAD_DIR.split("/")))
    .map((entry): PayloadPath => `${PLUGIN_PAYLOAD_DIR}/${entry}`)
    .sort();
  return [...FIXED_PAYLOAD_PATHS, ...pluginPaths];
}

type FileKind = Pick<Stats, "isFile" | "isDirectory" | "isSymbolicLink" | "isFIFO">;

export function fileKindProblem(kind: FileKind): string | undefined {
  if (kind.isFile()) return undefined;
  if (kind.isDirectory()) return "is a folder";
  if (kind.isSymbolicLink()) return "is a symbolic link";
  if (kind.isFIFO()) return "is a FIFO";
  return "is not a regular file";
}

function unreadable(path: PayloadPath, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`${path} cannot be read: ${reason}`, { cause: error });
}

export function readPayloadFile(root: string, path: PayloadPath): string {
  const file = join(root, ...path.split("/"));
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch (error) {
    throw unreadable(path, error);
  }
  const kindProblem = fileKindProblem(stats);
  if (kindProblem !== undefined) throw new Error(`${path} ${kindProblem}`);
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    throw unreadable(path, error);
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
