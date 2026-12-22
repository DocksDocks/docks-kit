import path from "node:path";

import { Effect } from "effect";

import type { RepoTarget } from "./args";
import { workingFolderBytes, type Recovered } from "./bytes";
import { sha256Hex } from "./core";
import { refusal } from "./git";
import { reviewPath } from "./repository";
import type { ReviewKind } from "./reviews";
import { roundGit, type InputFile } from "./roundGit";
import { PlanFiles } from "./services";
import type { FileError } from "../fileOperation";

const RECORD_VERSION = "review-inputs 1";

const RECORD_FILE = "inputs.txt";

const CHANGED_ENTRY_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

export interface RecordedRound {
  readonly target: RepoTarget;
  readonly number: number;
  readonly kind: ReviewKind;
  readonly round: number;
}

export const recordHeader = ({ target, number, kind, round }: RecordedRound): Array<string> => [
  RECORD_VERSION,
  `target ${target.host} ${target.owner}/${target.name}`,
  `issue ${number}`,
  `kind ${kind}`,
  `round ${round}`,
];

export interface InstructionFile {
  readonly path: Buffer;
  readonly digest: string;
}

export const reviewFolder = Effect.fn("plan.roundRecord.reviewFolder")(function* (prefix: string) {
  const printed = (yield* roundGit(prefix)(["rev-parse", "--git-path", "docks-review"], {
    encoding: "latin1",
  })).stdout;
  const resolved = yield* reviewPath(printed);
  if (resolved.kind === "path") return resolved.path;
  if (resolved.kind === "empty")
    return yield* refusal("git rev-parse failed: empty git path", prefix);
  return yield* refusal(resolved.cause, prefix);
});

export const instructionFiles = Effect.fn("plan.roundRecord.instructionFiles")(function* (
  prefix: string,
  folder: string,
  shown: string,
  number: number,
  round: number,
) {
  const files = yield* PlanFiles;
  const reviews = yield* reviewFolder(prefix);
  const working = yield* workingFolderBytes();
  if (!working.ok) return yield* refusal(working.cause, prefix);
  const absolute = path.resolve(working.value, folder);
  const pattern = new RegExp(
    `^code-review-${number}-round-${round}-base-instructions\\.[A-Za-z0-9]{6}$`,
  );
  const notFolder = `--instructions ${shown} is not a base-instructions folder of round ${round} in the review folder`;
  const top = Buffer.from(absolute, "latin1");
  if (path.dirname(absolute) !== path.resolve(reviews) || !pattern.test(path.basename(absolute))) {
    const failed: Recovered<ReadonlyArray<InstructionFile>> = { ok: false, cause: notFolder };
    return failed;
  }
  const stats = yield* files.lstat(top);
  if (stats === undefined || !stats.isDirectory) {
    const failed: Recovered<ReadonlyArray<InstructionFile>> = { ok: false, cause: notFolder };
    return failed;
  }
  const found: Array<InstructionFile> = [];
  const changedMessage = `--instructions ${shown} changed while it was read`;
  const walk = (relative: Buffer): Effect.Effect<string | undefined, FileError> =>
    Effect.gen(function* () {
      const at = relative.length === 0 ? top : Buffer.concat([top, Buffer.from("/"), relative]);
      for (const name of yield* files.readDirNames(at)) {
        const inner =
          relative.length === 0 ? name : Buffer.concat([relative, Buffer.from("/"), name]);
        const full = Buffer.concat([top, Buffer.from("/"), inner]);
        const entry = yield* files.lstat(full);
        if (entry === undefined) return changedMessage;
        if (entry.isDirectory) {
          const failure = yield* walk(inner);
          if (failure !== undefined) return failure;
        } else if (entry.isFile) {
          const bytes = yield* files.readBytes(full);
          if (bytes === undefined) return changedMessage;
          found.push({ path: inner, digest: sha256Hex(bytes) });
        } else
          return `--instructions ${shown} holds ${inner.toString("utf8")}, which is not a regular file or a folder`;
      }
      return undefined;
    });
  const failure = yield* walk(Buffer.alloc(0)).pipe(
    Effect.catchTag("FileError", (error) =>
      error.code !== undefined && CHANGED_ENTRY_CODES.has(error.code)
        ? Effect.succeed(changedMessage)
        : Effect.fail(error),
    ),
  );
  if (failure !== undefined) {
    const failed: Recovered<ReadonlyArray<InstructionFile>> = { ok: false, cause: failure };
    return failed;
  }
  if (!found.some((file) => file.path.equals(Buffer.from("MANIFEST")))) {
    const failed: Recovered<ReadonlyArray<InstructionFile>> = {
      ok: false,
      cause: `--instructions ${shown} holds no MANIFEST`,
    };
    return failed;
  }
  const recovered: Recovered<ReadonlyArray<InstructionFile>> = {
    ok: true,
    value: found.sort((left, right) => Buffer.compare(left.path, right.path)),
  };
  return recovered;
});

export const instructionLines = (files: ReadonlyArray<InstructionFile>): Array<string> =>
  files.map((file) => `instruction ${file.digest} ${file.path.toString("hex")}`);

export const fileLine = (file: InputFile): string =>
  `file ${sha256Hex(file.bytes)} ${file.name}${file.lines === undefined ? "" : ` ${file.lines} lines`}`;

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
  const folder = path.join(
    reviews,
    `${phase}-${number}-round-${round}-inputs-${sha256Hex(record)}`,
  );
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

export interface InputsRecord {
  readonly fields: ReadonlyMap<string, string>;
  readonly files: ReadonlyArray<string>;
  readonly instructions: ReadonlyArray<string>;
}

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
  if (record === undefined || sha256Hex(record) !== named[1]) return undefined;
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
      if (file === undefined || bytes === undefined || sha256Hex(bytes) !== digest)
        return undefined;
      fileLines.push(line);
      names.add(file);
      if (file === exportName) exported = bytes;
    } else fields.set(key, rest.join(" "));
  }
  if ((yield* entriesOf(target, held)) !== names.size + 1) return undefined;
  const read: InputsRecord = { fields, files: fileLines, instructions };
  return { record: read, names, exported };
});
