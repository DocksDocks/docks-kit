import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "@babel/parser";
import { BASE_REF, changedFiles, mergeBaseWithMain, objectTexts } from "./baseDiff.ts";

const FIX =
  "Move each new comment to its home: a meaning into a name or a type, a rule into a test or a lint rule, history into the commit message, and delete a comment that restates the code.";

const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const JSX_FILE = /\.(?:tsx|jsx|js)$/;
const EXCLUDED =
  /^(?:cli\/test\/fixtures\/|cli\/test\/goldens\/|SoT\/\.omp\/plugin\/extensions\/talk\.js$)/;
const REGULAR_FILE = /^100(?:644|755)$/;

interface Change {
  readonly path: string;
  readonly base: { readonly path: string; readonly blob: string } | undefined;
}

export function commentBytes(text: string, jsx = false): number {
  const comments = parse(text, {
    sourceType: "module",
    plugins: jsx ? ["typescript", "jsx"] : ["typescript"],
    errorRecovery: true,
  }).comments;
  let bytes = 0;
  for (const comment of comments ?? []) {
    const raw = text.slice(comment.start ?? 0, comment.end ?? 0);
    bytes += Buffer.byteLength(raw);
  }
  return bytes;
}

function measured(text: string, path: string): number {
  try {
    return commentBytes(text, JSX_FILE.test(path));
  } catch (error) {
    const message =
      typeof error === "object" && error !== null && "message" in error ? error.message : undefined;
    throw new Error(
      `${path}: the comment budget cannot parse this file: ${String(message)}. Fix its syntax, or give a file that is not code a name without a code extension.`,
      { cause: error },
    );
  }
}

const isCode = (path: string): boolean => CODE_FILE.test(path) && !EXCLUDED.test(path);

function checked(mode: string, path: string): boolean {
  return REGULAR_FILE.test(mode) && isCode(path);
}

function changedCodeFiles(root: string, base: string): ReadonlyArray<Change> {
  return changedFiles(root, base, { untracked: isCode }).flatMap(
    ({ baseMode, mode, baseBlob, basePath, path }) =>
      checked(mode, path)
        ? [
            {
              path,
              base: checked(baseMode, basePath) ? { path: basePath, blob: baseBlob } : undefined,
            },
          ]
        : [],
  );
}

export function budgetFindings(root: string): ReadonlyArray<string> {
  const mergeBase = mergeBaseWithMain(root, "comment budget");
  if (!mergeBase.ok) return [mergeBase.problem];
  const commented = changedCodeFiles(root, mergeBase.commit)
    .map((change) => ({
      ...change,
      bytes: measured(readFileSync(join(root, change.path), "utf8"), change.path),
    }))
    .filter((change) => change.bytes > 0);
  const baseTexts = objectTexts(
    root,
    commented.flatMap((change) => (change.base === undefined ? [] : [change.base.blob])),
  );
  const findings: Array<string> = [];
  for (const { path, base, bytes } of commented) {
    const allowed = base === undefined ? 0 : measured(baseTexts.get(base.blob) ?? "", base.path);
    if (bytes > allowed) {
      findings.push(
        `${path}: ${bytes - allowed} new comment bytes, ${bytes} against ${allowed} in ${base?.path ?? "no file"} at the merge base with ${BASE_REF}. ${FIX}`,
      );
    }
  }
  return findings;
}

if (import.meta.main) {
  const findings = budgetFindings(resolve(import.meta.dirname, "..", ".."));
  for (const finding of findings) console.error(finding);
  process.exit(findings.length === 0 ? 0 : 1);
}
