import { execFileSync } from "node:child_process";
import { lstatSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import {
  folderOf,
  payloadSourcePaths,
  PLUGIN_SOURCE_PREFIX,
  readPayloadFile,
  realFolderProblem,
  type PayloadPath,
} from "../src/payloadSource";

const NOT_A_REAL_FOLDER =
  "the CLI reads no payload file through it: make it a real folder, or delete it";
const NO_LISTING = "the CLI cannot list the payload files";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function readProblem(
  root: string,
  path: PayloadPath,
  realFolders: Set<string>,
  stats: Stats,
): string | undefined {
  try {
    readPayloadFile(root, path, realFolders, stats);
    return undefined;
  } catch (error) {
    return `${messageOf(error)}; the CLI cannot load it: make it a readable UTF-8 file, or delete it`;
  }
}

export function payloadTrackingProblems(
  root: string,
  trackedPaths: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const tracked = new Set(trackedPaths);
  let listed: ReadonlyArray<PayloadPath>;
  try {
    listed = payloadSourcePaths(root);
  } catch (error) {
    return [`${messageOf(error)}; ${NO_LISTING}`];
  }
  const read = new Map<string, PayloadPath>(listed.map((path) => [path, path]));
  const realFolders = new Set<string>();
  const problems = new Set<string>();
  for (const path of [...new Set([...read.keys(), ...tracked])].sort()) {
    const folderProblem = realFolderProblem(root, folderOf(path), realFolders);
    if (folderProblem !== undefined) {
      problems.add(`${folderProblem}; ${NOT_A_REAL_FOLDER}`);
      continue;
    }
    const present = lstatSync(join(root, ...path.split("/")), { throwIfNoEntry: false });
    const listedPath = read.get(path);
    const readFailure =
      present !== undefined && listedPath !== undefined
        ? readProblem(root, listedPath, realFolders, present)
        : undefined;
    if (present === undefined) {
      problems.add(`${path} is missing: restore it, or delete it with git rm`);
    } else if (readFailure !== undefined) {
      problems.add(readFailure);
    } else if (!tracked.has(path)) {
      problems.add(
        `${path} is not tracked, so a checkout deploys it and a release does not: add it with git add, or delete it`,
      );
    } else if (listedPath === undefined) {
      problems.add(
        `${path} is tracked but outside the payload: move it under ${PLUGIN_SOURCE_PREFIX}, or delete it with git rm`,
      );
    }
  }
  return [...problems];
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, "..", "..");
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "SoT"], {
    cwd: root,
    encoding: "utf8",
  }).split("\0");
  const problems = payloadTrackingProblems(
    root,
    tracked.filter((path) => path !== ""),
  );
  for (const problem of problems) console.error(`[payload-check] ${problem}`);
  process.exit(problems.length === 0 ? 0 : 1);
}
