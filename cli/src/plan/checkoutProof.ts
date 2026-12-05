/**
 * The clean-checkout proof of the disposition gate (contract, Disposition gate; D16): the checkout is the reviewed commit,
 * read without writing an index or an object and without running a filter, a hook, or a monitor. `checkCheckout` is its
 * one entry point.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Effect, Exit } from "effect";

import { errorText, escapeControls, GIT_ENV, gitResult, refusal, refused, runGit } from "./gateGit";
import { attempt, PlanRefusal } from "./types";

/** The first of `paths` and the count of the others, for a refusal. */
const pathList = (paths: ReadonlyArray<string>): string =>
  `${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ""}`;

/** A path as git printed it with one character per byte, as text for a refusal. */
const shownPath = (bytes: string): string => Buffer.from(bytes, "latin1").toString("utf8");

/** The mode and object ID of one tree or index entry. */
interface Entry {
  readonly mode: string;
  readonly oid: string;
}

/** The NUL-separated `<fields>\t<path>` records of a git listing, with the fields split at spaces. */
function listingEntries(
  listing: string,
): Array<{ readonly fields: Array<string>; readonly file: string }> {
  return listing
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const tab = entry.indexOf("\t");
      return { fields: entry.slice(0, tab).split(" "), file: entry.slice(tab + 1) };
    });
}

// The size of each read of a regular file while the gate hashes it, so that no file is read into memory whole.
const HASH_CHUNK = 1 << 16;

/**
 * The Git blob ID of the regular file `file`, read in chunks of `chunk` through one open file: the header takes the
 * size of the open file, and the bytes read must be exactly that many, else the file changed during the read and the
 * result is undefined.
 */
function fileBlobId(file: Buffer, format: "sha1" | "sha256", chunk: Buffer): string | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const hash = createHash(format).update(`blob ${size}\0`);
    let total = 0;
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > size) return undefined;
      hash.update(chunk.subarray(0, read));
    }
    return total === size ? hash.digest("hex") : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Each reviewed path holds its reviewed bytes, read in process (D16): each name of the path is an entry of its parent
 * folder with the same bytes, read from the folder itself and so free of any ignore rule or case folding; its folders
 * are folders, not links; a regular file holds the blob bytes, with the executable bit of its mode on hosts other than
 * Windows; a symbolic link holds the blob bytes as its target. `format` is the object format of the repository, `top`
 * the work tree as bytes.
 */
function checkWorkTree(
  top: Buffer,
  reviewed: ReadonlyMap<string, Entry>,
  format: "sha1" | "sha256",
  head: string,
): void {
  const at = (file: string): Buffer =>
    Buffer.concat([top, Buffer.from("/"), Buffer.from(file, "latin1")]);
  const differs = (file: string): never =>
    refused(`the checkout differs from ${head}: ${shownPath(file)}`);
  const chunk = Buffer.allocUnsafe(HASH_CHUNK);
  const folders = new Set<string>();
  const listings = new Map<string, Set<string>>();
  const holds = (parent: string, name: string): boolean => {
    let names = listings.get(parent);
    if (names === undefined) {
      const entries = fs.readdirSync(parent === "" ? top : at(parent), { encoding: "buffer" });
      names = new Set(entries.map((entry) => entry.toString("latin1")));
      listings.set(parent, names);
    }
    return names.has(name);
  };
  for (const [file, entry] of reviewed) {
    try {
      let parent = "";
      for (const name of file.split("/")) {
        const current = parent === "" ? name : `${parent}/${name}`;
        if (!holds(parent, name)) differs(current);
        if (current !== file && !folders.has(current)) {
          if (fs.lstatSync(at(current), { throwIfNoEntry: false })?.isDirectory() !== true)
            differs(current);
          folders.add(current);
        }
        parent = current;
      }
      const stat = fs.lstatSync(at(file), { throwIfNoEntry: false });
      if (stat === undefined) return differs(file);
      let oid: string;
      if (entry.mode === "120000") {
        if (!stat.isSymbolicLink()) differs(file);
        const target = fs.readlinkSync(at(file), { encoding: "buffer" });
        oid = createHash(format).update(`blob ${target.length}\0`).update(target).digest("hex");
      } else if (entry.mode === "100644" || entry.mode === "100755") {
        if (!stat.isFile()) differs(file);
        if (
          process.platform !== "win32" &&
          ((stat.mode & 0o100) !== 0) !== (entry.mode === "100755")
        )
          differs(file);
        oid = fileBlobId(at(file), format, chunk) ?? differs(file);
      } else return differs(file);
      if (oid !== entry.oid) differs(file);
    } catch (error) {
      if (error instanceof PlanRefusal) throw error;
      refused(`cannot read ${shownPath(file)} of the checkout: ${errorText(error)}`);
    }
  }
}

/**
 * The flags of the index file `file` from its bytes (index format versions 2 to 4): whether it holds the `link`
 * extension of a split index, and the first entry with the intent-to-add flag; a missing file has neither. Reading the
 * bytes in process keeps git from refreshing a shared index file before the gate refuses it.
 */
function indexFlags(
  file: Buffer,
  format: "sha1" | "sha256",
): { readonly split: boolean; readonly intentToAdd: string | undefined } {
  const oidLength = format === "sha1" ? 20 : 32;
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.toString("latin1", 0, 4) !== "DIRC")
      return refused("the index file has no index header");
    const version = bytes.readUInt32BE(4);
    if (version < 2 || version > 4)
      return refused(`the index file has version ${version}, which the gate does not read`);
    // Each entry: 40 bytes of stat data, the object ID, 2 bytes of flags, 2 bytes of extended flags when the flags say
    // so, then the path: NUL-terminated and padded to 8 bytes (versions 2 and 3), or prefix-compressed (version 4).
    const fixed = 40 + oidLength;
    let offset = 12;
    let previous = "";
    let intentToAdd: string | undefined;
    for (let count = bytes.readUInt32BE(8); count > 0; count -= 1) {
      const flags = bytes.readUInt16BE(offset + fixed);
      let at = offset + fixed + 2;
      const extended = (flags & 0x4000) === 0 ? 0 : bytes.readUInt16BE(at);
      if ((flags & 0x4000) !== 0) at += 2;
      let name: string;
      if (version === 4) {
        let byte = bytes[at];
        let drop = byte & 0x7f;
        at += 1;
        while ((byte & 0x80) !== 0) {
          byte = bytes[at];
          drop = ((drop + 1) << 7) + (byte & 0x7f);
          at += 1;
        }
        const end = bytes.indexOf(0, at);
        name = previous.slice(0, previous.length - drop) + bytes.toString("latin1", at, end);
        offset = end + 1;
      } else {
        const end = bytes.indexOf(0, at);
        name = bytes.toString("latin1", at, end);
        offset += (end - offset + 8) & ~7;
      }
      // The intent-to-add bit of the extended flags.
      if ((extended & 0x2000) !== 0 && intentToAdd === undefined) intentToAdd = name;
      previous = name;
    }
    // The extensions: a 4-byte signature and a 4-byte size each, up to the trailing checksum.
    let split = false;
    while (offset + 8 <= bytes.length - oidLength) {
      if (bytes.toString("latin1", offset, offset + 4) === "link") split = true;
      offset += 8 + bytes.readUInt32BE(offset + 4);
    }
    return { split, intentToAdd };
  } catch (error) {
    if (error instanceof PlanRefusal) throw error;
    // A missing index file is an empty index, as git reads it: no flags, and the entry comparison still runs.
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { split: false, intentToAdd: undefined };
    return refused(`cannot read the index file: ${errorText(error)}`);
  }
}
/**
 * The checkout is the reviewed commit `head`, proven read-only (contract, Disposition gate; D16). It refuses a
 * `core.worktree` key and a sparse checkout (`core.sparseCheckout`, any value). The index (`ls-files -s`, stage 0 only)
 * lists exactly the entries of the tree of `head` (`ls-tree -r`), so a staged change or an unmerged entry refuses; each
 * reviewed path holds its reviewed bytes (`checkWorkTree`); the files that are not ignored, listed against an empty
 * index in a new private folder, are reviewed paths, with the exact spelling. No call writes an index or an object or
 * runs a filter, a hook, or a monitor, and every call's stderr is empty. HEAD is read last.
 */
export const checkCheckout = Effect.fn("plan.checkoutProof.checkCheckout")(function* (
  head: string,
) {
  // A configured work tree can make `git -C` find another repository than the gate reads, and a sparse checkout leaves
  // reviewed paths out of the work tree, so each key refuses when it is present at all: `git config --get-all` exits 0
  // when it is set and 1 when it is not. The gate has refused every variable that points git at other configuration.
  for (const [key, advice] of [
    ["core.worktree", "run the gate in a checkout without it"],
    ["core.sparseCheckout", "run the gate in a full checkout"],
    ["core.splitIndex", "run the gate without a split index"],
  ] as const) {
    const lookup = yield* gitResult(["config", "--get-all", key], "utf8", [0, 1]);
    if (lookup.status === 0) return yield* refusal(`the repository sets ${key}; ${advice}`);
  }
  const format = (yield* runGit(["rev-parse", "--show-object-format"])).trim();
  if (format !== "sha1" && format !== "sha256")
    return yield* refusal(
      `the repository uses the object format ${format}, which the gate does not read`,
    );
  const reviewed = new Map<string, Entry>();
  const gitlinks: Array<string> = [];
  for (const { fields, file } of listingEntries(
    yield* runGit(["ls-tree", "-r", "-z", "--full-tree", head], "latin1"),
  )) {
    if (fields[0] === "160000") gitlinks.push(escapeControls(shownPath(file)));
    reviewed.set(file, { mode: fields[0], oid: fields[2] });
  }
  if (gitlinks.length > 0)
    return yield* refusal(
      `the checkout holds the submodule ${pathList(gitlinks)}; the disposition gate supports no submodule`,
    );
  const cdup = (yield* runGit(["rev-parse", "--show-cdup"])).replace(/\n$/, "");
  const atTop = ["-C", cdup === "" ? "." : cdup];
  // The index file, read in process before git opens it: git would refresh a shared index file of a split index, and
  // `ls-files -s` shows no intent-to-add flag.
  const indexFile = Buffer.from(
    (yield* runGit(["rev-parse", "--git-path", "index"], "latin1")).replace(/\n$/, ""),
    "latin1",
  );
  const { split, intentToAdd } = yield* attempt(() => indexFlags(indexFile, format));
  if (split) return yield* refusal("the index is a split index; run the gate without it");
  if (intentToAdd !== undefined)
    return yield* refusal(`the index holds an intent-to-add entry: ${shownPath(intentToAdd)}`);
  // The real index: stage 0 only, and exactly the reviewed entries.
  const indexed = new Map<string, Entry>();
  for (const { fields, file } of listingEntries(
    yield* runGit([...atTop, "ls-files", "-s", "-z"], "latin1"),
  )) {
    if (fields[2] !== "0")
      return yield* refusal(`the index holds an unmerged entry: ${shownPath(file)}`);
    indexed.set(file, { mode: fields[0], oid: fields[1] });
  }
  const indexDiffers = (file: string) =>
    refusal(`the index differs from ${head}: ${shownPath(file)}`);
  for (const [file, entry] of indexed) {
    const tree = reviewed.get(file);
    if (tree === undefined || tree.mode !== entry.mode || tree.oid !== entry.oid)
      return yield* indexDiffers(file);
  }
  for (const file of reviewed.keys()) if (!indexed.has(file)) return yield* indexDiffers(file);
  // The work tree bytes.
  const top = Buffer.from(
    (yield* runGit(["rev-parse", "--show-toplevel"], "latin1")).replace(/\n$/, ""),
    "latin1",
  );
  yield* attempt(() => checkWorkTree(top, reviewed, format, head));
  // The files that are not ignored, listed against a missing index file in a new 0700 folder, so no user index state
  // hides one; the folder is removed after the listing, and a failure to remove it refuses after the listing result.
  const folder = yield* attempt(() => {
    try {
      return fs.mkdtempSync(path.join(os.tmpdir(), "docks-kit-gate-"));
    } catch (error) {
      return refused(`cannot create the private folder of the checkout proof: ${errorText(error)}`);
    }
  });
  const listing = yield* Effect.exit(
    gitResult([...atTop, "ls-files", "--others", "--exclude-standard", "-z"], "latin1", [0], {
      ...GIT_ENV,
      GIT_INDEX_FILE: path.join(folder, "index"),
    }),
  );
  const removal = yield* Effect.exit(
    attempt(() => {
      try {
        fs.rmdirSync(folder);
      } catch (error) {
        refused(`cannot remove the private folder ${folder}: ${errorText(error)}`);
      }
    }),
  );
  if (Exit.isFailure(listing)) return yield* Effect.failCause(listing.cause);
  if (Exit.isFailure(removal)) return yield* Effect.failCause(removal.cause);
  for (const other of listing.value.stdout.split("\0"))
    if (other !== "" && !reviewed.has(other))
      return yield* refusal(`the checkout differs from ${head}: ${shownPath(other)}`);
  // HEAD is read after the proof, so a switch during the proof refuses too.
  const current = (yield* runGit(["rev-parse", "HEAD"])).trim();
  if (current !== head) return yield* refusal(`HEAD is ${current}, not ${head}`);
});
