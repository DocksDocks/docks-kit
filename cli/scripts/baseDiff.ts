import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const BASE_REF = "origin/main";

interface GitOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string;
}

interface GitResult {
  readonly ok: boolean;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export interface DiffEntry {
  readonly status: string;
  readonly baseMode: string;
  readonly mode: string;
  readonly baseBlob: string;
  readonly basePath: string;
  readonly path: string;
}

export type MergeBase =
  | { readonly ok: true; readonly commit: string }
  | { readonly ok: false; readonly problem: string };

export interface DiffScope {
  readonly untracked: (path: string) => boolean;
  readonly pathspec?: string;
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
  if (!result.ok)
    throw new Error(`git ${args.join(" ")} failed in ${root}: ${result.stderr.toString("utf8")}`);
  return result.stdout;
}

export function mergeBaseWithMain(root: string, checkName: string): MergeBase {
  const mergeBase = git(root, ["--no-optional-locks", "merge-base", "HEAD", BASE_REF]);
  if (mergeBase.ok) return { ok: true, commit: mergeBase.stdout.toString("utf8").trim() };
  if (!git(root, ["--no-optional-locks", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).ok) {
    return {
      ok: false,
      problem: `HEAD names no commit, so the ${checkName} has no base. Commit first.`,
    };
  }
  if (
    !git(root, ["--no-optional-locks", "rev-parse", "--verify", "--quiet", `${BASE_REF}^{commit}`])
      .ok
  ) {
    return {
      ok: false,
      problem: `${BASE_REF} does not exist, so the ${checkName} has no base. Run: git fetch origin main:refs/remotes/origin/main`,
    };
  }
  return {
    ok: false,
    problem: `HEAD and ${BASE_REF} have no merge base in this clone, so the ${checkName} has no base. Run: git fetch --unshallow`,
  };
}

export function commitUtcDate(root: string, commit: string): string {
  const seconds = Number(
    gitOutput(root, ["--no-optional-locks", "show", "-s", "--format=%ct", commit]).toString("utf8"),
  );
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

export function uncommittedPaths(root: string, pathspec: string): ReadonlyArray<string> {
  const fields = gitOutput(root, [
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    pathspec,
  ])
    .toString("utf8")
    .split("\0");
  const paths: Array<string> = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? "";
    if (field === "") continue;
    paths.push(field.slice(3));
    if (/[RC]/.test(field.slice(0, 2))) {
      index += 1;
      paths.push(fields[index] ?? "");
    }
  }
  return paths;
}

function rawDiff(root: string, base: string, scope: DiffScope): string {
  const limit = scope.pathspec === undefined ? [] : ["--", scope.pathspec];
  const diff = [
    "--no-optional-locks",
    "diff",
    "-z",
    "--raw",
    "--no-abbrev",
    "--find-renames",
    base,
    ...limit,
  ];
  const untracked = gitOutput(root, [
    "--no-optional-locks",
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    ...limit,
  ])
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "" && scope.untracked(path));
  if (untracked.length === 0) return gitOutput(root, diff).toString("utf8");
  const scratch = mkdtempSync(join(tmpdir(), "base-diff-"));
  try {
    const index = join(scratch, "index");
    const realIndex = gitOutput(root, ["--no-optional-locks", "rev-parse", "--git-path", "index"])
      .toString("utf8")
      .trim();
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

export function changedFiles(
  root: string,
  base: string,
  scope: DiffScope,
): ReadonlyArray<DiffEntry> {
  const fields = rawDiff(root, base, scope).split("\0");
  const entries: Array<DiffEntry> = [];
  for (let index = 0; index < fields.length - 1;) {
    const [baseMode = "", mode = "", baseBlob = "", , status = ""] = (fields[index] ?? "")
      .slice(1)
      .split(" ");
    const paired = status.startsWith("R");
    const basePath = fields[index + 1] ?? "";
    const path = paired ? (fields[index + 2] ?? "") : basePath;
    index += paired ? 3 : 2;
    entries.push({ status, baseMode, mode, baseBlob, basePath, path });
  }
  return entries;
}

export function objectTexts(
  root: string,
  objects: ReadonlyArray<string>,
): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();
  if (objects.length === 0) return texts;
  const output = gitOutput(root, ["--no-optional-locks", "cat-file", "--batch"], {
    input: `${objects.join("\n")}\n`,
  });
  let offset = 0;
  for (const object of objects) {
    const headerEnd = output.indexOf(0x0a, offset);
    const header = output.subarray(offset, headerEnd).toString("utf8");
    offset = headerEnd + 1;
    if (header.endsWith(" missing")) continue;
    const end = offset + Number(header.split(" ")[2] ?? "");
    texts.set(object, output.subarray(offset, end).toString("utf8"));
    offset = end + 1;
  }
  return texts;
}
