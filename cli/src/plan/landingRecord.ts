/**
 * The landing files of a pull request in the landing folder (`landingDirectory`), shared by every worktree of the
 * repository: the record that `land-check` writes for `land-confirm` (contract, Merge without the question), the
 * confirmation that `land-confirm` writes after its four checks hold, and the deviation mark of a `land-confirm`
 * refusal. `archive --pr` reads all three (contract, Archive). Each file is written by byte path, readable by the owner
 * only, and read by one exact pattern.
 */
import path from "node:path";

import { Effect } from "effect";

import { refuse } from "./output";
import { landingDirectory } from "./repository";
import { PlanFiles } from "./services";
import { PlanRefusal } from "./types";

/** The merge path that a record proves: the merge question, or the merge without it after all eight gates. */
export type LandingPath = "question" | "unattended";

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
  /^host ([^\s/]+)\nrepository ([^\s/]+)\/([^\s/]+)\ndefault ([A-Za-z0-9._/-]+)\npull request ([0-9]+)\nhead ([0-9a-f]+)\nbase ([0-9a-f]+)\npath (question|unattended)\n$/;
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

/** Remove every landing file of `pr`; a missing file is no failure. */
export const removeLandingFiles = Effect.fn("plan.landingRecord.remove")(function* (
  directory: string,
  pr: string,
) {
  const files = yield* PlanFiles;
  for (const kind of KINDS) yield* files.remove(landingFile(directory, pr, kind));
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

/** The record that `text` holds, or undefined when it is no record of the current form. */
export function parseRecord(text: string): LandingRecord | undefined {
  const match = RECORD.exec(text);
  if (match === null) return undefined;
  const [, host, owner, name, defaultBranch, pr, head, base, landingPath] = match;
  return {
    host,
    owner,
    name,
    nameWithOwner: `${owner}/${name}`,
    defaultBranch,
    pr,
    head,
    base,
    path: landingPath === "question" ? "question" : "unattended",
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
 * refused `land-confirm` leaves, and, for a land-check record of either path whose pull request landed with the
 * two-parent merge commit `merge`, the confirmation of that record and that commit, which `land-confirm` can give. A
 * one-parent squash or rebase landing, which `land-confirm` cannot prove, a six-line record of 0.33.33, and no record
 * need no confirmation.
 */
export const checkLandingProof = Effect.fn("plan.landingRecord.checkLandingProof")(function* (
  pr: string,
  merge: { readonly oid: string; readonly parents: number },
) {
  const unreadable = (error: { readonly message: string }): PlanRefusal =>
    refuse(`archive refused: cannot read the landing record: ${error.message}`);
  const directory = yield* landingDirectory().pipe(Effect.mapError(unreadable));
  const read = (kind: LandingFileKind) =>
    readLandingFile(directory, pr, kind).pipe(Effect.mapError(unreadable));
  if ((yield* read("deviation")) !== undefined)
    return yield* refuse(
      `archive refused: land-confirm reported a landing deviation for pull request #${pr}`,
    );
  const text = yield* read("record");
  if (text === undefined || isSixLineRecord(text)) return;
  const record = parseRecord(text);
  if (record === undefined || record.pr !== pr)
    return yield* unreadable({
      message: `land-${pr}.record is no land-check record of pull request #${pr}`,
    });
  if (merge.parents !== 2) return;
  const confirmation = yield* read("confirmed");
  const landing = confirmation === undefined ? undefined : parseConfirmation(confirmation);
  if (
    landing?.pr !== pr ||
    landing.head !== record.head ||
    landing.base !== record.base ||
    landing.merge !== merge.oid
  )
    return yield* refuse(
      `archive refused: the land-check record of pull request #${pr} has no matching land-confirm confirmation`,
    );
});
