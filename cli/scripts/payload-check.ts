import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { payloadSourcePaths, readPayloadFile, type PayloadPath } from "../src/payloadSource";

function readProblem(root: string, path: PayloadPath): string | undefined {
  try {
    readPayloadFile(root, path);
    return undefined;
  } catch (error) {
    return `${error instanceof Error ? error.message : String(error)}; the CLI cannot load it: make it a readable UTF-8 file, or delete it`;
  }
}

export function payloadTrackingProblems(
  root: string,
  trackedPaths: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const tracked = new Set(trackedPaths);
  const listed = payloadSourcePaths(root);
  const read = new Set<string>(listed);
  const unreadable = new Map<string, string>(
    listed.flatMap((path) => {
      const problem = readProblem(root, path);
      return problem === undefined ? [] : [[path, problem] as const];
    }),
  );
  const problems: Array<string> = [];
  for (const path of [...new Set([...read, ...tracked])].sort()) {
    const present = lstatSync(join(root, ...path.split("/")), { throwIfNoEntry: false });
    const readFailure = unreadable.get(path);
    if (present === undefined) {
      problems.push(`${path} is missing: restore it, or delete it with git rm`);
    } else if (readFailure !== undefined) {
      problems.push(readFailure);
    } else if (!tracked.has(path)) {
      problems.push(
        `${path} is not tracked, so a checkout deploys it and a release does not: add it with git add, or delete it`,
      );
    } else if (!read.has(path)) {
      problems.push(
        `${path} is tracked but outside the payload: move it under SoT/.omp/plugin/, or delete it with git rm`,
      );
    }
  }
  return problems;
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
