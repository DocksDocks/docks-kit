import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";

export const BUDGET_FILE = "cli/test/fixtures/comment-budget.json";
export const WRITE_COMMAND = "bun cli/scripts/comment-budget.ts --write";

const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const EXCLUDED =
  /^(?:cli\/src\/generated\/|cli\/test\/fixtures\/|cli\/test\/goldens\/|SoT\/\.omp\/plugin\/extensions\/talk\.js$)/;
const DIRECTIVE = /^(?:\/\/|\/\*)\s*(?:oxlint-|eslint-|@ts-|\/\s*<reference|[#@]__PURE__)/;

export type Budget = Readonly<Record<string, number>>;

export function commentBytes(text: string): number {
  const comments = parse(text, {
    sourceType: "module",
    plugins: ["typescript"],
    errorRecovery: true,
  }).comments;
  let bytes = 0;
  for (const comment of comments ?? []) {
    const raw = text.slice(comment.start ?? 0, comment.end ?? 0);
    if (!DIRECTIVE.test(raw)) bytes += Buffer.byteLength(raw);
  }
  return bytes;
}

export function codeFiles(root: string): ReadonlyArray<string> {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => CODE_FILE.test(path) && !EXCLUDED.test(path) && existsSync(join(root, path)))
    .sort();
}

export function measure(root: string): Budget {
  const measured: Record<string, number> = {};
  for (const path of codeFiles(root)) {
    const bytes = commentBytes(readFileSync(join(root, path), "utf8"));
    if (bytes > 0) measured[path] = bytes;
  }
  return measured;
}

export function readBudget(root: string): Budget | undefined {
  const file = join(root, BUDGET_FILE);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Budget) : undefined;
}

export function budgetFindings(measured: Budget, budget: Budget): ReadonlyArray<string> {
  const findings: Array<string> = [];
  for (const [path, bytes] of Object.entries(measured)) {
    const allowed = budget[path] ?? 0;
    if (bytes > allowed) {
      findings.push(
        `${path}: ${bytes} comment bytes over a budget of ${allowed}. Move each new comment to its home: a rule into a test, a type, or a lint rule, history into the commit message, and delete a comment that restates the code.`,
      );
    } else if (bytes < allowed) {
      findings.push(
        `${path}: ${bytes} comment bytes under a budget of ${allowed}. Lower the budget: ${WRITE_COMMAND}`,
      );
    }
  }
  for (const path of Object.keys(budget)) {
    if (measured[path] === undefined) {
      findings.push(
        `${path}: the budget names a file with no comments. Lower the budget: ${WRITE_COMMAND}`,
      );
    }
  }
  return findings;
}

export function lowerBudget(measured: Budget, budget: Budget | undefined): Budget {
  if (budget === undefined) return measured;
  const lowered: Record<string, number> = {};
  for (const [path, bytes] of Object.entries(measured))
    lowered[path] = Math.min(bytes, budget[path] ?? 0);
  return lowered;
}

export function writeBudget(root: string, budget: Budget): void {
  const sorted = Object.fromEntries(
    Object.entries(budget)
      .filter(([, bytes]) => bytes > 0)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  writeFileSync(join(root, BUDGET_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
}
