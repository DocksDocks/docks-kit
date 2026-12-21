import path from "node:path";

import { Effect } from "effect";

import { escapeControls, requireGit } from "./gateGit";
import type { MergeCommit } from "./github";
import { refuse } from "./output";
import { landingDirectory } from "./repository";
import { PlanFiles } from "./services";
import { PlanRefusal } from "./types";

export type LandingPath = "question" | "unattended";
const isLandingPath = (value: string): value is LandingPath =>
  value === "question" || value === "unattended";

export type LandingFileKind = "record" | "confirmed" | "deviation";
const KINDS: ReadonlyArray<LandingFileKind> = ["record", "confirmed", "deviation"];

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

export interface Landing {
  readonly pr: string;
  readonly merge: string;
  readonly head: string;
  readonly base: string;
}

const RECORD =
  /^host ([^\s/]+)\nrepository ([^\s/]+)\/([^\s/]+)\ndefault ([A-Za-z0-9._/-]+)\npull request ([0-9]+)\nhead ([0-9a-f]+)\nbase ([0-9a-f]+)\npath (\S+)\n$/;

const SIX_LINE_RECORD =
  /^host [^\s/]+\nrepository [^\s/]+\/[^\s/]+\ndefault [A-Za-z0-9._/-]+\npull request [0-9]+\nhead [0-9a-f]+\nbase [0-9a-f]+\n$/;
const CONFIRMATION =
  /^pull request ([0-9]+)\nmerge ([0-9a-f]+)\nhead ([0-9a-f]+)\nbase ([0-9a-f]+)\n$/;

const landingFile = (directory: string, pr: string, kind: LandingFileKind): Buffer =>
  Buffer.from(path.join(directory, `land-${pr}.${kind}`), "latin1");

export const recordLines = (record: LandingRecord): ReadonlyArray<string> => [
  `host ${record.host}`,
  `repository ${record.nameWithOwner}`,
  `default ${record.defaultBranch}`,
  `pull request ${record.pr}`,
  `head ${record.head}`,
  `base ${record.base}`,
  `path ${record.path}`,
];

export const landingLines = (landing: Landing): ReadonlyArray<string> => [
  `pull request ${landing.pr}`,
  `merge ${landing.merge}`,
  `head ${landing.head}`,
  `base ${landing.base}`,
];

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

export const removeLandingFile = Effect.fn("plan.landingRecord.removeOne")(function* (
  directory: string,
  pr: string,
  kind: LandingFileKind,
) {
  yield* (yield* PlanFiles).remove(landingFile(directory, pr, kind));
});

export const removeLandingFiles = Effect.fn("plan.landingRecord.remove")(function* (
  directory: string,
  pr: string,
) {
  for (const kind of KINDS) yield* removeLandingFile(directory, pr, kind);
});

export const readLandingFile = Effect.fn("plan.landingRecord.read")(function* (
  directory: string,
  pr: string,
  kind: LandingFileKind,
) {
  const bytes = yield* (yield* PlanFiles).readBytes(landingFile(directory, pr, kind));
  return bytes?.toString("utf8");
});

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

const isSixLineRecord = (text: string): boolean => SIX_LINE_RECORD.test(text);

function parseConfirmation(text: string): Landing | undefined {
  const match = CONFIRMATION.exec(text);
  if (match === null) return undefined;
  const [, pr, merge, head, base] = match;
  return { pr, merge, head, base };
}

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
  if (text === undefined || isSixLineRecord(text)) return undefined;
  if (parsed?.pr !== pr)
    return yield* unreadable({
      message: `land-${pr}.record is no land-check record of pull request #${pr}`,
    });
  if (merge.parents.length === 1 || record === undefined) return undefined;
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
  return undefined;
});
