import path from "node:path";

import { Effect } from "effect";

import { UsageError } from "./shared";
import { AgentDocsFiles, errorDetail, printLines, writeStderr } from "./services";

const USAGE = "usage: docks-kit agent-docs verify-skill detect | write-gate <path>... | entry-gate";
const SKILL_DIR = ".agents/skills/verify";
const SKILL_FILE = `${SKILL_DIR}/SKILL.md`;
const UNVERIFIED_MARK = "not observed:";

interface VerifySkillResult {
  readonly ok: boolean;
  readonly lines: ReadonlyArray<string>;
}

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

const isSeparator = (char: string | undefined, pathApi: PathSyntax): boolean =>
  char === "/" || char === pathApi.sep;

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

export function parentFolders(target: string, pathApi: PathSyntax): Array<string> {
  const parents: Array<string> = [];
  for (let end = pathApi.parse(target).root.length; end < target.length; end += 1) {
    if (isSeparator(target[end], pathApi) && end > 0 && !isSeparator(target[end - 1], pathApi))
      parents.push(target.slice(0, end));
  }
  return parents;
}

export function isInside(root: string, resolved: string, pathApi: PathSyntax): boolean {
  const folder = root.endsWith(pathApi.sep) ? root : `${root}${pathApi.sep}`;
  return `${resolved}${pathApi.sep}`.startsWith(folder);
}

const linkedParent = Effect.fn("verifySkill.linkedParent")(function* (target: string) {
  const files = yield* AgentDocsFiles;
  for (const parent of parentFolders(target, path)) {
    if (yield* files.isSymlink(parent)) return parent;
    if (!(yield* files.entryExists(parent))) return null;
  }
  return null;
});

const refusal = Effect.fn("verifySkill.refusal")(function* (root: string, target: string) {
  const files = yield* AgentDocsFiles;
  if (yield* files.isSymlink(target)) return `target occupied: ${target} is a symlink`;

  if (pathSegments(target, path).includes(".."))
    return `target occupied: ${target} holds a .. segment`;
  const folder = yield* nearestFolder(target);

  const resolved = yield* files.canSearch(folder).pipe(
    Effect.andThen(files.realPathNative(folder)),
    Effect.catchTag("FileError", () => Effect.succeed(null)),
  );
  if (resolved === null) return `target occupied: cannot resolve the folder of ${target}`;
  if (!isInside(root, resolved, path))
    return `target occupied: ${target} resolves outside the repository`;

  const parent = yield* linkedParent(target);
  if (parent !== null)
    return `target occupied: ${target} has the symlink ${parent} as a parent folder`;
  return null;
});

const writeGateLines = Effect.fn("verifySkill.writeGateLines")(function* (
  targets: ReadonlyArray<string>,
) {
  const files = yield* AgentDocsFiles;

  const root = yield* files.workingFolder;
  const lines: Array<string> = [];
  for (const target of targets) {
    const line = yield* refusal(root, target);
    if (line !== null) lines.push(line);
  }
  return lines;
});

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
