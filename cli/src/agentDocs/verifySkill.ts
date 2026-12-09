/**
 * `docks-kit agent-docs verify-skill detect | write-gate <path>... | entry-gate`: check the project `verify` skill and
 * guard each write that creates it. The skill lives at `.agents/skills/verify/SKILL.md`. The steps and the meaning of
 * each line live in the plan-workspace reference `verify-skill-template.md`. Run it from the repository root.
 *
 * Output lines:
 *   detect      `verify skill: present` or `verify skill: missing`; one `verify unverified: <n>:<line>` line for
 *               each line of the skill that holds `not observed:`; `ERROR verify skill check failed: cannot read
 *               <file>` when the skill cannot be read.
 *   write-gate  one `target occupied: <path> ...` line for each path that must not be written: a symlink, a path
 *               that holds a `..` segment, a path whose nearest existing folder cannot be entered or resolves outside
 *               the current folder, or a path with a symlink as a parent folder. Segments split at the separators of
 *               the host: `/` on POSIX, where `\` is an ordinary character of a name, and `\` or `/` on Windows.
 *               Nothing for a writable path; a parent folder that does not exist yet passes, so the write may create
 *               it.
 *   entry-gate  `target occupied: .agents/skills/verify exists` when an entry is there, a dangling symlink included.
 *
 * Exit status: 2 after an ERROR line, 1 for a usage error, otherwise 0. `target occupied` lines do not change the
 * status.
 */
import path from "node:path";

import { Effect } from "effect";

import { UsageError } from "./shared";
import { AgentDocsFiles, errorDetail, printLines, writeStderr } from "./services";

const USAGE = "usage: docks-kit agent-docs verify-skill detect | write-gate <path>... | entry-gate";
const SKILL_DIR = ".agents/skills/verify";
const SKILL_FILE = `${SKILL_DIR}/SKILL.md`;
const UNVERIFIED_MARK = "not observed:";

/** The detect lines; on `ok: false`, `lines` still holds every line, the ERROR line included. */
export interface VerifySkillResult {
  readonly ok: boolean;
  readonly lines: ReadonlyArray<string>;
}

/** The detect lines for the current folder. On `ok: false`, the cause is on stderr. */
export const verifySkillLines = Effect.fn("verifySkill.lines")(function* () {
  const files = yield* AgentDocsFiles;
  const lines: Array<string> = [];
  let ok = true;
  if ((yield* files.stat(SKILL_FILE)) === "file") {
    lines.push("verify skill: present");
    const text = yield* files
      .readFile(SKILL_FILE, "utf8")
      .pipe(
        Effect.catchTag("FileError", (error) =>
          writeStderr(
            `verify-skill: cannot read ${SKILL_FILE} (${errorDetail(error)}); make it readable and run detect again\n`,
          ).pipe(Effect.as(null)),
        ),
      );
    if (text === null) {
      lines.push(`ERROR verify skill check failed: cannot read ${SKILL_FILE}`);
      ok = false;
    } else {
      // `grep -n` numbers lines from 1 and ends the last line at the end of the file.
      text
        .replace(/\n$/u, "")
        .split("\n")
        .forEach((line, index) => {
          if (line.includes(UNVERIFIED_MARK)) lines.push(`verify unverified: ${index + 1}:${line}`);
        });
    }
  } else {
    lines.push("verify skill: missing");
  }
  const result: VerifySkillResult = { ok, lines };
  return result;
});

/** The folder that `cd` would enter for `target`: its nearest existing ancestor folder. */
const nearestFolder = Effect.fn("verifySkill.nearestFolder")(function* (target: string) {
  const files = yield* AgentDocsFiles;
  let folder = path.dirname(target);
  while ((yield* files.stat(folder)) !== "directory") {
    const parent = path.dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  return folder;
});

type PathSyntax = Pick<typeof path, "parse" | "sep">;

/** True when `char` separates two segments of a path on the host of `pathApi`; POSIX names may hold a `\`. */
const isSeparator = (char: string | undefined, pathApi: PathSyntax): boolean =>
  char === "/" || char === pathApi.sep;

/** The segments of `target` after its root, split at each separator of the host of `pathApi`. */
export function pathSegments(target: string, pathApi: PathSyntax): Array<string> {
  const segments: Array<string> = [];
  let start = pathApi.parse(target).root.length;
  for (let end = start; end <= target.length; end += 1) {
    if (end === target.length || isSeparator(target[end], pathApi)) {
      segments.push(target.slice(start, end));
      start = end + 1;
    }
  }
  return segments;
}

/**
 * The parent folders of `target`, outermost first, each as spelled in `target`: the text before each separator of the
 * host of `pathApi` that ends a segment. The root of an absolute path and an empty segment (a doubled separator) name
 * no parent of their own.
 */
export function parentFolders(target: string, pathApi: PathSyntax): Array<string> {
  const parents: Array<string> = [];
  for (let end = pathApi.parse(target).root.length; end < target.length; end += 1) {
    if (isSeparator(target[end], pathApi) && end > 0 && !isSeparator(target[end - 1], pathApi))
      parents.push(target.slice(0, end));
  }
  return parents;
}

/** True when the real path `resolved` is `root` or a path below it, with the separator of the host of `pathApi`. */
export function isInside(root: string, resolved: string, pathApi: PathSyntax): boolean {
  const folder = root.endsWith(pathApi.sep) ? root : `${root}${pathApi.sep}`;
  return `${resolved}${pathApi.sep}`.startsWith(folder);
}

/**
 * The first parent folder of `target` that is a symlink, as spelled in `target`, or null. A parent that does not exist
 * ends the search: nothing below it exists either.
 */
const linkedParent = Effect.fn("verifySkill.linkedParent")(function* (target: string) {
  const files = yield* AgentDocsFiles;
  for (const parent of parentFolders(target, path)) {
    if (yield* files.isSymlink(parent)) return parent;
    if (!(yield* files.entryExists(parent))) return null;
  }
  return null;
});

/**
 * The refusal for one path that a step wants to write, or null when the write may go on. A write must never go
 * through a symlink, the target or any parent folder of it, or land outside the repository.
 */
const refusal = Effect.fn("verifySkill.refusal")(function* (root: string, target: string) {
  const files = yield* AgentDocsFiles;
  if (yield* files.isSymlink(target)) return `target occupied: ${target} is a symlink`;
  // The kernel resolves `link/..` to the parent of the link target, while path.dirname and the nearest-folder search
  // remove `..` as text. No path with `..` passes, so both agree.
  if (pathSegments(target, path).includes(".."))
    return `target occupied: ${target} holds a .. segment`;
  const folder = yield* nearestFolder(target);
  // `cd` needs search permission on the folder; realpath alone does not check it. The native realpath resolves each
  // part as the kernel does; the JavaScript one removes `..` as text before it follows a symlink.
  const resolved = yield* files.canSearch(folder).pipe(
    Effect.andThen(files.realPathNative(folder)),
    Effect.catchTag("FileError", () => Effect.succeed(null)),
  );
  if (resolved === null) return `target occupied: cannot resolve the folder of ${target}`;
  if (!isInside(root, resolved, path))
    return `target occupied: ${target} resolves outside the repository`;
  // A parent link that stays inside the repository still sends the write to another path than the one checked.
  const parent = yield* linkedParent(target);
  if (parent !== null)
    return `target occupied: ${target} has the symlink ${parent} as a parent folder`;
  return null;
});

const writeGateLines = Effect.fn("verifySkill.writeGateLines")(function* (
  targets: ReadonlyArray<string>,
) {
  const files = yield* AgentDocsFiles;
  // The working folder is the physical path, as `pwd -P` prints it.
  const root = yield* files.workingFolder;
  const lines: Array<string> = [];
  for (const target of targets) {
    const line = yield* refusal(root, target);
    if (line !== null) lines.push(line);
  }
  return lines;
});

/** Run `verify-skill <args>` and return its exit status; a usage error fails with UsageError. */
export const runVerifySkill = Effect.fn("verifySkill.run")(function* (args: ReadonlyArray<string>) {
  const files = yield* AgentDocsFiles;
  const [command, ...rest] = args;
  let result: VerifySkillResult;
  if (command === "detect" && rest.length === 0) result = yield* verifySkillLines();
  else if (command === "write-gate" && rest.length > 0)
    result = { ok: true, lines: yield* writeGateLines(rest) };
  else if (command === "entry-gate" && rest.length === 0)
    result = {
      ok: true,
      lines: (yield* files.entryExists(SKILL_DIR)) ? [`target occupied: ${SKILL_DIR} exists`] : [],
    };
  else return yield* new UsageError({ usage: USAGE });
  yield* printLines(result.lines);
  return result.ok ? 0 : 2;
});
