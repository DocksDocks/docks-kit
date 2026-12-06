/**
 * The inputs folder of a review round on disk (D8): its record of lines, named by the SHA-256 of the record, the
 * base-instructions folder that a code round records by digests, the write of the folder through a `.part` folder,
 * and the read that `round-comment` checks it with.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { Effect, Predicate } from "effect";

import { workingFolderBytes, type Recovered } from "./bytes";
import { refusal } from "./gateGit";
import type { RepoTarget } from "./records";
import { reviewPath } from "./repository";
import type { ReviewKind } from "./reviews";
import { roundGit, type InputFile } from "./roundGit";
import { PlanFiles } from "./services";
import { attempt, type FileError } from "./types";

const RECORD_VERSION = "review-inputs 1";
/** The file that holds the record of an inputs folder. */
export const RECORD_FILE = "inputs.txt";

export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

// The error codes of an entry of a base-instructions folder that is gone or is of another kind than the walk read: a
// file that is missing, a folder that became a file, or a file that became a folder. They mean that the folder
// changed, not that I/O failed.
const CHANGED_ENTRY_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

const changedEntry = (error: unknown): boolean =>
  Predicate.hasProperty(error, "code") &&
  Predicate.isString(error.code) &&
  CHANGED_ENTRY_CODES.has(error.code);

/** The round that a record names: its target, issue, kind, and number. */
export interface RecordedRound {
  readonly target: RepoTarget;
  readonly number: number;
  readonly kind: ReviewKind;
  readonly round: number;
}

/** The first lines of a record: its version, the target, the issue, the kind, and the round. */
export const recordHeader = ({ target, number, kind, round }: RecordedRound): Array<string> => [
  RECORD_VERSION,
  `target ${target.host} ${target.owner}/${target.name}`,
  `issue ${number}`,
  `kind ${kind}`,
  `round ${round}`,
];

/** A base-instructions file: its path in the folder as bytes and the SHA-256 of its bytes. */
export interface InstructionFile {
  readonly path: Buffer;
  readonly digest: string;
}

/**
 * The review folder, `git rev-parse --git-path docks-review` resolved by `reviewPath`, as one character per byte, read
 * through `gitResult` as every git call of a round command (D17).
 */
export const reviewFolder = Effect.fn("plan.roundRecord.reviewFolder")(function* (prefix: string) {
  const printed = (yield* roundGit(prefix)(["rev-parse", "--git-path", "docks-review"], {
    encoding: "latin1",
  })).stdout;
  const resolved = yield* reviewPath(printed);
  switch (resolved.kind) {
    case "path":
      return resolved.path;
    case "empty":
      return yield* refusal("git rev-parse failed: empty git path", prefix);
    case "lost":
      return yield* refusal(resolved.cause, prefix);
  }
});

/**
 * The files of the base-instructions folder `folder` (bytes, one character per byte; `shown` as given) of round
 * `round` of plan `number`, in byte order of their paths: a real folder `code-review-<n>-round-<k>-base-instructions.XXXXXX`
 * of the review folder that holds `MANIFEST` and only regular files and folders. A path outside the review folder or
 * with another name refuses. When the folder is gone or is no folder, holds an entry of another kind or no
 * `MANIFEST`, or an entry changes while it is read, the result says why, so that `review-inputs` can refuse it and
 * `round-comment` can report changed inputs.
 */
export const instructionFiles = Effect.fn("plan.roundRecord.instructionFiles")(function* (
  prefix: string,
  folder: string,
  shown: string,
  number: number,
  round: number,
) {
  const reviews = yield* reviewFolder(prefix);
  const working = yield* workingFolderBytes();
  if (!working.ok) return yield* refusal(working.cause, prefix);
  const absolute = path.resolve(working.value, folder);
  const pattern = new RegExp(
    `^code-review-${number}-round-${round}-base-instructions\\.[A-Za-z0-9]{6}$`,
  );
  const notFolder = `--instructions ${shown} is not a base-instructions folder of round ${round} in the review folder`;
  const top = Buffer.from(absolute, "latin1");
  if (path.dirname(absolute) !== path.resolve(reviews) || !pattern.test(path.basename(absolute)))
    return yield* refusal(notFolder, prefix);
  return yield* attempt((): Recovered<ReadonlyArray<InstructionFile>> => {
    const stats = fs.lstatSync(top, { throwIfNoEntry: false });
    if (stats === undefined || !stats.isDirectory()) return { ok: false, cause: notFolder };
    const found: Array<InstructionFile> = [];
    const walk = (relative: Buffer): string | undefined => {
      const at = relative.length === 0 ? top : Buffer.concat([top, Buffer.from("/"), relative]);
      // Bun returns plain names for a byte listing, so each entry gets its own lstat.
      for (const name of fs.readdirSync(at, { encoding: "buffer" })) {
        const inner =
          relative.length === 0 ? name : Buffer.concat([relative, Buffer.from("/"), name]);
        const full = Buffer.concat([top, Buffer.from("/"), inner]);
        const entry = fs.lstatSync(full);
        if (entry.isDirectory()) {
          const failure = walk(inner);
          if (failure !== undefined) return failure;
        } else if (entry.isFile()) {
          found.push({ path: inner, digest: sha256(fs.readFileSync(full)) });
        } else
          return `--instructions ${shown} holds ${inner.toString("utf8")}, which is not a regular file or a folder`;
      }
      return undefined;
    };
    let failure: string | undefined;
    try {
      failure = walk(Buffer.alloc(0));
    } catch (error) {
      if (!changedEntry(error)) throw error;
      failure = `--instructions ${shown} changed while it was read`;
    }
    if (failure !== undefined) return { ok: false, cause: failure };
    if (!found.some((file) => file.path.equals(Buffer.from("MANIFEST"))))
      return { ok: false, cause: `--instructions ${shown} holds no MANIFEST` };
    return { ok: true, value: found.sort((left, right) => Buffer.compare(left.path, right.path)) };
  });
});

/** The `instruction` lines of a record. */
export const instructionLines = (files: ReadonlyArray<InstructionFile>): Array<string> =>
  files.map((file) => `instruction ${file.digest} ${file.path.toString("hex")}`);

/** The `file` line of a record for an input file. */
export const fileLine = (file: InputFile): string =>
  `file ${sha256(file.bytes)} ${file.name}${file.lines === undefined ? "" : ` ${file.lines} lines`}`;

/**
 * `operation` on the inputs folder `folder` of `identity`, such as the read of an artifact or the listing: when it fails
 * and `lstat` shows that another folder or a link replaced the folder, or that it is gone, the result is undefined, a
 * changed input; a failure of the same folder stays.
 */
function unlessReplaced<A, R>(
  folder: Buffer,
  identity: string,
  operation: Effect.Effect<A, FileError, R>,
): Effect.Effect<A | undefined, FileError, R | PlanFiles> {
  return operation.pipe(
    Effect.catchTag("FileError", (error) =>
      Effect.gen(function* () {
        const now = yield* (yield* PlanFiles).folderIdentity(folder);
        return now === identity ? yield* error : undefined;
      }),
    ),
  );
}

/**
 * The number of entries of the inputs folder `folder` while it is still the real folder of `identity`, which its
 * identity before the listing and after the listing attempt show, also when the listing fails. Undefined when another
 * folder or a link replaced it, or it is gone: a changed input. A listing error of the same folder stays.
 */
const entriesOf = Effect.fn("plan.roundRecord.entriesOf")(function* (
  folder: Buffer,
  identity: string,
) {
  const files = yield* PlanFiles;
  if ((yield* files.folderIdentity(folder)) !== identity) return undefined;
  const entries = yield* unlessReplaced(folder, identity, files.folderEntryCount(folder));
  if (entries === undefined || (yield* files.folderIdentity(folder)) !== identity) return undefined;
  return entries;
});

/**
 * Write the inputs folder `<phase>-<n>-round-<k>-inputs-<sha256>` of the review folder `reviews` (D8), named by the
 * SHA-256 of its record: an identical folder stays as it is; otherwise the folder is written again through a `.part`
 * folder, which a failed write or rename removes, keeping the failure. Identical takes the kind rule that
 * `readInputs` checks before a post: one real folder, the same before and after its files are read, that holds
 * exactly the files, each a regular file with the recorded bytes, so a link, a pipe, or a folder in place of a file
 * is replaced, as is a folder that another folder or a link replaced while a read failed; other I/O failures stay.
 * Returns the folder, as one character per byte.
 */
export const writeInputs = Effect.fn("plan.roundRecord.writeInputs")(function* (
  reviews: string,
  phase: string,
  number: number,
  round: number,
  header: ReadonlyArray<string>,
  inputs: ReadonlyArray<InputFile>,
  instructions: ReadonlyArray<InstructionFile>,
) {
  const files = yield* PlanFiles;
  yield* files.ensurePrivateDirectory(Buffer.from(reviews, "latin1"));
  const record = Buffer.from(
    `${[...header, ...inputs.map(fileLine), ...instructionLines(instructions)].join("\n")}\n`,
    "utf8",
  );
  const folder = path.join(reviews, `${phase}-${number}-round-${round}-inputs-${sha256(record)}`);
  const all: ReadonlyArray<InputFile> = [...inputs, { name: RECORD_FILE, bytes: record }];
  const at = (base: string, name: string): Buffer => Buffer.from(path.join(base, name), "latin1");
  const target = Buffer.from(folder, "latin1");
  const held = yield* files.folderIdentity(target);
  let same = false;
  if (held !== undefined) {
    same = true;
    for (const file of all) {
      const bytes = yield* unlessReplaced(
        target,
        held,
        files.regularFileBytes(at(folder, file.name)),
      );
      same = bytes !== undefined && bytes.equals(file.bytes);
      if (!same) break;
    }
    if (same) same = (yield* entriesOf(target, held)) === all.length;
  }
  if (same) return folder;
  const part = Buffer.from(`${folder}.part`, "latin1");
  yield* files.removeFolder(part);
  yield* Effect.gen(function* () {
    yield* files.ensurePrivateDirectory(part);
    for (const file of all)
      yield* files.writeBytes(at(`${folder}.part`, file.name), file.bytes, 0o600);
    yield* files.removeFolder(Buffer.from(folder, "latin1"));
    yield* files.rename(part, Buffer.from(folder, "latin1"));
  }).pipe(Effect.tapError(() => files.removeFolder(part).pipe(Effect.ignore)));
  return folder;
});

/** The record of an inputs folder: its lines by key, its `file` lines, and its `instruction` lines. */
export interface InputsRecord {
  readonly fields: ReadonlyMap<string, string>;
  readonly files: ReadonlyArray<string>;
  readonly instructions: ReadonlyArray<string>;
}

/**
 * The checks of the inputs folder `inputs` (bytes, one character per byte) of `phase` (T5.2) that need no commit: its
 * name is the SHA-256 of its record, the record names the target, the issue, the kind, and the round, and the folder
 * holds exactly the recorded files with their digests. The kind rule is that of `writeInputs`: the folder is one real
 * folder, the same before and after its files are read, and each file a regular file, neither a link nor a pipe.
 * Returns the record, the names of its files, and the bytes of the dispatched export (`export.md` of a plan round,
 * `plan.md` of a code round); no other file is kept after its digest. Undefined when anything differs, a file or the
 * folder that is gone, replaced, or of another kind included, also when a read fails while the folder was replaced;
 * other I/O failures stay.
 */
export const readInputs = Effect.fn("plan.roundRecord.readInputs")(function* (
  prefix: string,
  recorded: RecordedRound,
  inputs: string,
  phase: string,
) {
  const files = yield* PlanFiles;
  const working = yield* workingFolderBytes();
  if (!working.ok) return yield* refusal(working.cause, prefix);
  const folder = path.resolve(working.value, inputs);
  const named = new RegExp(
    `^${phase}-${recorded.number}-round-${recorded.round}-inputs-([0-9a-f]{64})$`,
  ).exec(path.basename(folder));
  const target = Buffer.from(folder, "latin1");
  const held = yield* files.folderIdentity(target);
  if (named === null || held === undefined) return undefined;
  const record = yield* unlessReplaced(
    target,
    held,
    files.regularFileBytes(Buffer.from(path.join(folder, RECORD_FILE), "latin1")),
  );
  if (record === undefined || sha256(record) !== named[1]) return undefined;
  const lines = record.toString("utf8").replace(/\n$/, "").split("\n");
  const expected = recordHeader(recorded);
  if (
    lines.slice(0, expected.length).join("\n").toLowerCase() !== expected.join("\n").toLowerCase()
  )
    return undefined;
  const exportName = recorded.kind === "plan" ? "export.md" : "plan.md";
  const fields = new Map<string, string>();
  const fileLines: Array<string> = [];
  const instructions: Array<string> = [];
  const names = new Set<string>();
  let exported: Buffer | undefined;
  for (const line of lines.slice(expected.length)) {
    const [key, ...rest] = line.split(" ");
    if (key === "instruction") instructions.push(line);
    else if (key === "file") {
      const [digest, file] = rest;
      const bytes = yield* unlessReplaced(
        target,
        held,
        files.regularFileBytes(Buffer.from(path.join(folder, file ?? ""), "latin1")),
      );
      if (file === undefined || bytes === undefined || sha256(bytes) !== digest) return undefined;
      fileLines.push(line);
      names.add(file);
      if (file === exportName) exported = bytes;
    } else fields.set(key, rest.join(" "));
  }
  if ((yield* entriesOf(target, held)) !== names.size + 1) return undefined;
  const read: InputsRecord = { fields, files: fileLines, instructions };
  return { record: read, names, exported };
});
