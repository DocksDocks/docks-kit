import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";

export const CONFIG_PATH = "SoT/.omp/config.yml";
export const CONFIG_IS_STABLE = false;

const FIXED_PAYLOAD_PATHS = [
  "SoT/toolchain.json",
  "SoT/.omp/AGENTS.md",
  CONFIG_PATH,
  "SoT/.omp/mcp.json",
  "SoT/.omp/models.yml",
] as const;

const PLUGIN_PAYLOAD_DIR = "SoT/.omp/plugin";
export const PLUGIN_SOURCE_PREFIX = `${PLUGIN_PAYLOAD_DIR}/`;

export type PayloadPath =
  | (typeof FIXED_PAYLOAD_PATHS)[number]
  | `${typeof PLUGIN_PAYLOAD_DIR}/${string}`;

export type PayloadFiles = ReadonlyMap<PayloadPath, string>;

export interface PayloadReader extends Pick<PayloadFiles, "keys" | "get"> {
  readonly getBytes?: (path: PayloadPath) => Buffer | undefined;
  readonly preload?: () => void;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type FileKind = Pick<Stats, "isFile" | "isDirectory" | "isSymbolicLink" | "isFIFO">;

export function fileKindProblem(kind: FileKind): string | undefined {
  if (kind.isFile()) return undefined;
  if (kind.isDirectory()) return "is a folder";
  if (kind.isSymbolicLink()) return "is a symbolic link";
  if (kind.isFIFO()) return "is a FIFO";
  return "is not a regular file";
}

const errorCode = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

export const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

export function realFolderProblem(
  root: string,
  folder: string,
  realFolders: Set<string>,
): string | undefined {
  let checked = "";
  for (const part of folder === "" ? [] : folder.split("/")) {
    checked = checked === "" ? part : `${checked}/${part}`;
    if (realFolders.has(checked)) continue;
    let stats: Stats;
    try {
      stats = lstatSync(join(root, ...checked.split("/")));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      const reason = error instanceof Error ? error.message : String(error);
      return `${checked} cannot be read: ${reason}`;
    }
    if (stats.isSymbolicLink()) return `${checked} is a symbolic link, not a folder`;
    if (!stats.isDirectory()) return `${checked} is not a folder`;
    realFolders.add(checked);
  }
  return undefined;
}

function entriesUnder(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? entriesUnder(join(dir, entry.name)).map((name) => `${entry.name}/${name}`)
      : [entry.name],
  );
}

export function payloadSourcePaths(root: string): ReadonlyArray<PayloadPath> {
  const folderProblem = realFolderProblem(root, PLUGIN_PAYLOAD_DIR, new Set());
  if (folderProblem !== undefined) throw new Error(folderProblem);
  const pluginPaths = entriesUnder(join(root, ...PLUGIN_PAYLOAD_DIR.split("/")))
    .map((entry): PayloadPath => `${PLUGIN_PAYLOAD_DIR}/${entry}`)
    .sort();
  return [...FIXED_PAYLOAD_PATHS, ...pluginPaths];
}

function unreadable(path: PayloadPath, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`${path} cannot be read: ${reason}`, { cause: error });
}

interface DecodedPayloadEntry {
  readonly text: string;
  readonly bytes: Buffer;
}

function readPayloadEntry(
  root: string,
  path: PayloadPath,
  realFolders: Set<string>,
  existingStats?: Stats,
): DecodedPayloadEntry {
  const folderProblem = realFolderProblem(root, folderOf(path), realFolders);
  if (folderProblem !== undefined) throw new Error(folderProblem);
  const file = join(root, ...path.split("/"));
  let stats: Stats;
  if (existingStats !== undefined) {
    stats = existingStats;
  } else {
    try {
      stats = lstatSync(file);
    } catch (error) {
      throw unreadable(path, error);
    }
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
    return { text: STRICT_UTF8.decode(bytes), bytes };
  } catch (error) {
    throw new Error(`${path} is not valid UTF-8`, { cause: error });
  }
}

export function readPayloadFile(
  root: string,
  path: PayloadPath,
  realFolders: Set<string> = new Set(),
  existingStats?: Stats,
): string {
  return readPayloadEntry(root, path, realFolders, existingStats).text;
}

export function readPayloadFiles(root: string): PayloadFiles {
  const realFolders = new Set<string>();
  return new Map(
    payloadSourcePaths(root).map((path) => [path, readPayloadFile(root, path, realFolders)]),
  );
}

export function lazyPayloadFiles(root: string): PayloadReader {
  let paths: ReadonlyArray<PayloadPath> | undefined;
  let pathSet: ReadonlySet<PayloadPath> | undefined;
  const cache = new Map<PayloadPath, DecodedPayloadEntry>();

  const ensurePaths = (): ReadonlyArray<PayloadPath> => {
    if (paths === undefined) {
      paths = payloadSourcePaths(root);
      pathSet = new Set(paths);
    }
    return paths;
  };

  const load = (path: PayloadPath): DecodedPayloadEntry | undefined => {
    const cached = cache.get(path);
    if (cached !== undefined) return cached;
    ensurePaths();
    if (!pathSet?.has(path)) return undefined;
    const entry = readPayloadEntry(root, path, new Set());
    cache.set(path, entry);
    return entry;
  };

  const preload = (): void => {
    const freshRealFolders = new Set<string>();
    const freshPaths = payloadSourcePaths(root);
    const freshEntries = new Map<PayloadPath, DecodedPayloadEntry>();
    for (const path of freshPaths) {
      freshEntries.set(path, readPayloadEntry(root, path, freshRealFolders));
    }
    paths = freshPaths;
    pathSet = new Set(freshPaths);
    cache.clear();
    for (const [path, entry] of freshEntries) {
      cache.set(path, entry);
    }
  };

  return {
    keys: () => ensurePaths().values(),
    get: (path) => load(path)?.text,
    getBytes: (path) => {
      const entry = load(path);
      return entry === undefined ? undefined : Buffer.from(entry.bytes);
    },
    preload,
  };
}

export function payloadFiles(): PayloadReader {
  return lazyPayloadFiles(resolve(import.meta.dirname, "..", ".."));
}
