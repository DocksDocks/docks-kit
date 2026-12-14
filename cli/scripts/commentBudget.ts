import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "@babel/parser";

const BASE_REF = "origin/main";
const NO_BASE_REF = `${BASE_REF} does not exist, so the comment budget has no base. Run: git fetch origin main:refs/remotes/origin/main`;
const NO_MERGE_BASE = `HEAD and ${BASE_REF} have no merge base in this clone, so the comment budget has no base. Run: git fetch --unshallow`;
const FIX =
  "Move each new comment to its home: a meaning into a name or a type, a rule into a test or a lint rule, history into the commit message, and delete a comment that restates the code.";

const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const JSX_FILE = /\.(?:tsx|jsx|js)$/;
const EXCLUDED =
  /^(?:cli\/src\/generated\/|cli\/test\/fixtures\/|cli\/test\/goldens\/|SoT\/\.omp\/plugin\/extensions\/talk\.js$)/;
const REGULAR_FILE = /^100(?:644|755)$/;

interface GitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string;
}

interface GitResult {
  readonly ok: boolean;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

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

function git(root: string, args: ReadonlyArray<string>, options: GitOptions = {}): GitResult {
  const result = spawnSync("git", args, {
    cwd: root,
    env: options.env ?? process.env,
    input: options.input,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined) throw result.error;
  return { ok: result.status === 0, stdout: result.stdout, stderr: result.stderr };
}

function gitOutput(root: string, args: ReadonlyArray<string>, options?: GitOptions): Buffer {
  const result = git(root, args, options);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed in ${root}: ${result.stderr}`);
  return result.stdout;
}

function measured(text: string, path: string): number {
  try {
    return commentBytes(text, JSX_FILE.test(path));
  } catch (error) {
    throw new Error(
      `${path}: the comment budget cannot parse this file: ${(error as Error).message}. Fix its syntax, or give a file that is not code a name without a code extension.`,
      { cause: error },
    );
  }
}

function diffAgainst(root: string, base: string): string {
  const diff = ["diff", "-z", "--raw", "--no-abbrev", "--find-renames", base];
  const untracked = gitOutput(root, ["ls-files", "-z", "--others", "--exclude-standard"])
    .toString("utf8")
    .split("\0")
    .filter((path) => CODE_FILE.test(path) && !EXCLUDED.test(path));
  if (untracked.length === 0) return gitOutput(root, diff).toString("utf8");
  const scratch = mkdtempSync(join(tmpdir(), "comment-budget-"));
  try {
    const index = join(scratch, "index");
    const realIndex = gitOutput(root, ["rev-parse", "--git-path", "index"]).toString("utf8").trim();
    copyFileSync(resolve(root, realIndex), index);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    gitOutput(
      root,
      [
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env, input: untracked.join("\0") },
    );
    return gitOutput(root, diff, { env }).toString("utf8");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function checked(mode: string, path: string): boolean {
  return REGULAR_FILE.test(mode) && CODE_FILE.test(path) && !EXCLUDED.test(path);
}

function changedCodeFiles(root: string, base: string): ReadonlyArray<Change> {
  const fields = diffAgainst(root, base).split("\0");
  const changes: Array<Change> = [];
  for (let index = 0; index < fields.length - 1;) {
    const [baseMode = "", mode = "", blob = "", , status = ""] = (fields[index] ?? "")
      .slice(1)
      .split(" ");
    const paired = status.startsWith("R");
    const basePath = fields[index + 1] ?? "";
    const path = paired ? (fields[index + 2] ?? "") : basePath;
    index += paired ? 3 : 2;
    if (!checked(mode, path)) continue;
    changes.push({
      path,
      base: checked(baseMode, basePath) ? { path: basePath, blob } : undefined,
    });
  }
  return changes;
}

function blobTexts(root: string, blobs: ReadonlyArray<string>): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();
  if (blobs.length === 0) return texts;
  const output = gitOutput(root, ["cat-file", "--batch"], { input: `${blobs.join("\n")}\n` });
  let offset = 0;
  while (offset < output.length) {
    const headerEnd = output.indexOf(0x0a, offset);
    const [blob = "", , size = ""] = output.subarray(offset, headerEnd).toString("utf8").split(" ");
    const start = headerEnd + 1;
    const end = start + Number(size);
    texts.set(blob, output.subarray(start, end).toString("utf8"));
    offset = end + 1;
  }
  return texts;
}

export function budgetFindings(root: string): ReadonlyArray<string> {
  if (!git(root, ["rev-parse", "--verify", "--quiet", `${BASE_REF}^{commit}`]).ok)
    return [NO_BASE_REF];
  const mergeBase = git(root, ["merge-base", "HEAD", BASE_REF]);
  if (!mergeBase.ok) return [NO_MERGE_BASE];
  const commented = changedCodeFiles(root, mergeBase.stdout.toString("utf8").trim())
    .map((change) => ({
      ...change,
      bytes: measured(readFileSync(join(root, change.path), "utf8"), change.path),
    }))
    .filter((change) => change.bytes > 0);
  const baseTexts = blobTexts(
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
