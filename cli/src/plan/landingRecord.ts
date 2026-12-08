/**
 * The landing files of a pull request in the landing folder (`landingDirectory`), shared by every worktree of the
 * repository: the record that `land-check` writes for `land-confirm` (contract, Merge without the question), the
 * confirmation that `land-confirm` writes after its four checks hold, and the deviation mark of a `land-confirm`
 * refusal, which a later `land-confirm` run that holds removes. `archive --pr` reads all three (contract, Archive).
 * Each file is written by byte path, readable by the owner only, and read by one exact pattern. The landing folder
 * needs Git 2.31 (`git rev-parse --path-format`).
 */
import path from "node:path";

import { Effect } from "effect";

import { escapeControls, requireGit } from "./gateGit";
import type { MergeCommit } from "./github";
import { refuse } from "./output";
import { landingDirectory } from "./repository";
import { PlanFiles } from "./services";
import { PlanRefusal } from "./types";

/** The merge path that a record proves: the merge question, or the merge without it after all eight gates. */
export type LandingPath = "question" | "unattended";
const isLandingPath = (value: string): value is LandingPath =>
  value === "question" || value === "unattended";

/** The kinds of landing file, by their file name suffix. */
export type LandingFileKind = "record" | "confirmed" | "deviation";
const KINDS: ReadonlyArray<LandingFileKind> = ["record", "confirmed", "deviation"];

/** What `land-check` checked: the repository, its default branch, the pull request, its head and base, and the path. */
export interface LandingRecord {
  readonly host: string;
  readonly nameWithOwner: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly pr: string;
  readonly head: string;
  readonly base: string;
  readonly path: LandingPath;
}

/** A landing that `land-confirm` checked: the pull request, its merge commit, and the reviewed head and base. */
export interface Landing {
  readonly pr: string;
  readonly merge: string;
  readonly head: string;
  readonly base: string;
}

const RECORD =
  /^host ([^\s/]+)\nrepository ([^\s/]+)\/([^\s/]+)\ndefault ([A-Za-z0-9._/-]+)\npull request ([0-9]+)\nhead ([0-9a-f]+)\nbase ([0-9a-f]+)\npath (\S+)\n$/;
// The record of docks-kit 0.33.33: no path line, and no confirmation was ever written for it.
const SIX_LINE_RECORD =
  /^host [^\s/]+\nrepository [^\s/]+\/[^\s/]+\ndefault [A-Za-z0-9._/-]+\npull request [0-9]+\nhead [0-9a-f]+\nbase [0-9a-f]+\n$/;
const CONFIRMATION =
  /^pull request ([0-9]+)\nmerge ([0-9a-f]+)\nhead ([0-9a-f]+)\nbase ([0-9a-f]+)\n$/;

/** The byte path of the landing file `kind` of pull request `pr` in `directory`, a byte string. */
const landingFile = (directory: string, pr: string, kind: LandingFileKind): Buffer =>
  Buffer.from(path.join(directory, `land-${pr}.${kind}`), "latin1");

/** The lines of a record. */
export const recordLines = (record: LandingRecord): ReadonlyArray<string> => [
  `host ${record.host}`,
  `repository ${record.nameWithOwner}`,
  `default ${record.defaultBranch}`,
  `pull request ${record.pr}`,
  `head ${record.head}`,
  `base ${record.base}`,
  `path ${record.path}`,
];

/** The lines of a confirmation, which a deviation mark starts with. */
export const landingLines = (landing: Landing): ReadonlyArray<string> => [
  `pull request ${landing.pr}`,
  `merge ${landing.merge}`,
  `head ${landing.head}`,
  `base ${landing.base}`,
];

/** The landing file `kind` of `pr` with `lines`, each ended by LF, readable by the owner only. */
export const writeLandingFile = Effect.fn("plan.landingRecord.write")(function* (
  directory: string,
  pr: string,
  kind: LandingFileKind,
  lines: ReadonlyArray<string>,
) {
  const files = yield* PlanFiles;
  const file = landingFile(directory, pr, kind);
  yield* files.writeFile(file, lines.map((line) => `${line}\n`).join(""), 0o600);
  yield* files.chmod(file, 0o600);
});

/** Remove the landing file `kind` of `pr`; a missing file is no failure. */
export const removeLandingFile = Effect.fn("plan.landingRecord.removeOne")(function* (
  directory: string,
  pr: string,
  kind: LandingFileKind,
) {
  yield* (yield* PlanFiles).remove(landingFile(directory, pr, kind));
});

/** Remove every landing file of `pr`; a missing file is no failure. */
export const removeLandingFiles = Effect.fn("plan.landingRecord.remove")(function* (
  directory: string,
  pr: string,
) {
  for (const kind of KINDS) yield* removeLandingFile(directory, pr, kind);
});

/** The text of the landing file `kind` of `pr`, or undefined when there is none. */
export const readLandingFile = Effect.fn("plan.landingRecord.read")(function* (
  directory: string,
  pr: string,
  kind: LandingFileKind,
) {
  const bytes = yield* (yield* PlanFiles).readBytes(landingFile(directory, pr, kind));
  return bytes?.toString("utf8");
});

/** The record that `text` holds, or undefined when it is no record of the current form or names another path. */
export function parseRecord(text: string): LandingRecord | undefined {
  const match = RECORD.exec(text);
  if (match === null) return undefined;
  const [, host, owner, name, defaultBranch, pr, head, base, landingPath] = match;
  if (!isLandingPath(landingPath)) return undefined;
  return {
    host,
    owner,
    name,
    nameWithOwner: `${owner}/${name}`,
    defaultBranch,
    pr,
    head,
    base,
    path: landingPath,
  };
}

/** Whether `text` is a record of docks-kit 0.33.33, which predates the path line and the confirmation. */
export const isSixLineRecord = (text: string): boolean => SIX_LINE_RECORD.test(text);

/** The landing that the confirmation `text` names, or undefined when it is no confirmation. */
export function parseConfirmation(text: string): Landing | undefined {
  const match = CONFIRMATION.exec(text);
  if (match === null) return undefined;
  const [, pr, merge, head, base] = match;
  return { pr, merge, head, base };
}

/**
 * The landing proof that `archive --pr` requires of pull request `pr` (contract, Archive): no deviation mark, which a
 * refused `land-confirm` leaves and a later run that holds removes, and, for a land-check record of either path whose
 * pull request landed with a merge commit `merge` of other than one parent, the confirmation of that record and that
 * commit, which `land-confirm` can give. A one-parent squash or rebase landing, which `land-confirm` cannot prove, a
 * six-line record of 0.33.33, no record, and a record whose head is not the second parent of a two-parent `merge`, a
 * record of an earlier head that a later landing outdated, need no confirmation. Each refusal names its next step.
 */
export const checkLandingProof = Effect.fn("plan.landingRecord.checkLandingProof")(function* (
  pr: string,
  merge: MergeCommit,
) {
  const unreadable = (error: { readonly message: string }): PlanRefusal =>
    refuse(
      `archive refused: cannot read the landing record: ${error.message}; repair the docks-review folder of the common git folder, then run archive again`,
    );
  yield* requireGit(31, "archive --pr", "archive refused: ");
  const directory = yield* landingDirectory().pipe(Effect.mapError(unreadable));
  const read = (kind: LandingFileKind) =>
    readLandingFile(directory, pr, kind).pipe(Effect.mapError(unreadable));
  const marked = (yield* read("deviation")) !== undefined;
  const text = yield* read("record");
  const parsed = text === undefined ? undefined : parseRecord(text);
  // A record of another pull request is no record of this one, and a record of a head that did not land is outdated.
  const record =
    parsed?.pr === pr && (merge.parents.length !== 2 || parsed.head === merge.parents[1])
      ? parsed
      : undefined;
  const rerun = escapeControls(
    `land-confirm --pr ${pr} --merge ${merge.oid} --base ${record?.base ?? "<reviewed-base>"} --head ${record?.head ?? "<reviewed-head>"}`,
  );
  if (marked)
    return yield* refuse(
      `archive refused: land-confirm reported a landing deviation for pull request #${pr}; when the landing holds, run ${rerun} again, whose pass clears the mark, then run archive again`,
    );
  if (text === undefined || isSixLineRecord(text)) return;
  if (parsed?.pr !== pr)
    return yield* unreadable({
      message: `land-${pr}.record is no land-check record of pull request #${pr}`,
    });
  if (merge.parents.length === 1 || record === undefined) return;
  const confirmation = yield* read("confirmed");
  const landing = confirmation === undefined ? undefined : parseConfirmation(confirmation);
  if (
    landing?.pr !== pr ||
    landing.head !== record.head ||
    landing.base !== record.base ||
    landing.merge !== merge.oid
  )
    return yield* refuse(
      `archive refused: the land-check record of pull request #${pr} has no matching land-confirm confirmation; run ${rerun}, then run archive again`,
    );
});
