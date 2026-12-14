import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { payloadSourcePaths } from "../src/payloadSource";

export function payloadTrackingProblems(
  root: string,
  trackedPaths: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const tracked = new Set(trackedPaths);
  const read = new Set<string>(payloadSourcePaths(root));
  const problems: Array<string> = [];
  for (const path of [...new Set([...read, ...tracked])].sort()) {
    if (!existsSync(join(root, ...path.split("/")))) {
      problems.push(`${path} is missing: restore it, or delete it with git rm`);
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
