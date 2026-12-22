import os from "node:os";
import path from "node:path";

import { Effect, Exit } from "effect";

import { gitBlobId, type GitObjectFormat } from "./core";
import { DISPOSITIONS_REFUSED, refused } from "./gateGit";
import { errorText, escapeControls, GIT_ENV, gitResult, refusal, runGit } from "./git";
import { PlanFiles } from "./services";
import { attempt, PlanRefusal } from "./types";

const dispositionsRefusal = (reason: string): PlanRefusal => refusal(reason, DISPOSITIONS_REFUSED);

const pathList = (paths: ReadonlyArray<string>): string =>
  `${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ""}`;

const shownPath = (bytes: string): string => Buffer.from(bytes, "latin1").toString("utf8");

interface Entry {
  readonly mode: string;
  readonly oid: string;
}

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

const checkWorkTree = Effect.fn("plan.checkoutProof.checkWorkTree")(function* (
  top: Buffer,
  reviewed: ReadonlyMap<string, Entry>,
  format: GitObjectFormat,
  head: string,
) {
  const files = yield* PlanFiles;
  const at = (file: string): Buffer =>
    Buffer.concat([top, Buffer.from("/"), Buffer.from(file, "latin1")]);
  const differs = (file: string): PlanRefusal =>
    dispositionsRefusal(`the checkout differs from ${head}: ${shownPath(file)}`);
  const folders = new Set<string>();
  const listings = new Map<string, Set<string>>();
  const holds = Effect.fn("plan.checkoutProof.holds")(function* (parent: string, name: string) {
    let names = listings.get(parent);
    if (names === undefined) {
      const entries = yield* files.readDirNames(parent === "" ? top : at(parent));
      names = new Set(entries.map((entry) => entry.toString("latin1")));
      listings.set(parent, names);
    }
    return names.has(name);
  });
  for (const [file, entry] of reviewed) {
    yield* Effect.gen(function* () {
      let parent = "";
      for (const name of file.split("/")) {
        const current = parent === "" ? name : `${parent}/${name}`;
        if (!(yield* holds(parent, name))) return yield* differs(current);
        if (current !== file && !folders.has(current)) {
          if ((yield* files.lstat(at(current)))?.isDirectory !== true)
            return yield* differs(current);
          folders.add(current);
        }
        parent = current;
      }
      const stat = yield* files.lstat(at(file));
      if (stat === undefined) return yield* differs(file);
      let oid: string;
      if (entry.mode === "120000") {
        if (!stat.isSymbolicLink) return yield* differs(file);
        const target = yield* files.linkTarget(at(file));
        if (target === undefined) return yield* differs(file);
        oid = gitBlobId(target, format);
      } else if (entry.mode === "100644" || entry.mode === "100755") {
        if (!stat.isFile) return yield* differs(file);
        if (
          process.platform !== "win32" &&
          ((stat.mode & 0o100) !== 0) !== (entry.mode === "100755")
        )
          return yield* differs(file);
        const computed = yield* files.fileBlobId(at(file), format);
        if (computed === undefined) return yield* differs(file);
        oid = computed;
      } else return yield* differs(file);
      if (oid !== entry.oid) return yield* differs(file);
      return undefined;
    }).pipe(
      Effect.catchTag("FileError", (error) =>
        Effect.fail(
          dispositionsRefusal(`cannot read ${shownPath(file)} of the checkout: ${error.message}`),
        ),
      ),
    );
  }
});

function parseIndexFlags(
  bytes: Buffer,
  format: GitObjectFormat,
): { readonly split: boolean; readonly intentToAdd: string | undefined } {
  const oidLength = format === "sha1" ? 20 : 32;
  try {
    if (bytes.toString("latin1", 0, 4) !== "DIRC")
      return refused("the index file has no index header");
    const version = bytes.readUInt32BE(4);
    if (version < 2 || version > 4)
      return refused(`the index file has version ${version}, which the gate does not read`);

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

      if ((extended & 0x2000) !== 0 && intentToAdd === undefined) intentToAdd = name;
      previous = name;
    }

    let split = false;
    while (offset + 8 <= bytes.length - oidLength) {
      if (bytes.toString("latin1", offset, offset + 4) === "link") split = true;
      offset += 8 + bytes.readUInt32BE(offset + 4);
    }
    return { split, intentToAdd };
  } catch (error) {
    if (error instanceof PlanRefusal) throw error;
    return refused(`cannot read the index file: ${errorText(error)}`);
  }
}

const indexFlags = Effect.fn("plan.checkoutProof.indexFlags")(function* (
  file: Buffer,
  format: GitObjectFormat,
) {
  const bytes = yield* (yield* PlanFiles)
    .readBytes(file)
    .pipe(
      Effect.catchTag("FileError", (error) =>
        Effect.fail(dispositionsRefusal(`cannot read the index file: ${error.message}`)),
      ),
    );
  if (bytes === undefined) return { split: false, intentToAdd: undefined };
  return yield* attempt(() => parseIndexFlags(bytes, format));
});

const gitOut = (args: ReadonlyArray<string>, encoding: "utf8" | "latin1" = "utf8") =>
  runGit(args, { prefix: DISPOSITIONS_REFUSED, encoding });

export const checkCheckout = Effect.fn("plan.checkoutProof.checkCheckout")(function* (
  head: string,
  sharedTop?: Buffer,
) {
  const files = yield* PlanFiles;
  const forbidden = yield* gitResult(
    ["config", "--get-regexp", "-z", "^core\\.(worktree|sparsecheckout|splitindex)$"],
    { prefix: DISPOSITIONS_REFUSED, encoding: "utf8", accepted: [0, 1] },
  );
  if (forbidden.status === 0) {
    const keys = new Set(
      forbidden.stdout
        .split("\0")
        .filter((entry) => entry !== "")
        .map((entry) => {
          const newline = entry.indexOf("\n");
          return (newline < 0 ? entry : entry.slice(0, newline)).toLowerCase();
        }),
    );
    for (const [key, advice] of [
      ["core.worktree", "run the gate in a checkout without it"],
      ["core.sparseCheckout", "run the gate in a full checkout"],
      ["core.splitIndex", "run the gate without a split index"],
    ] as const) {
      if (keys.has(key.toLowerCase()))
        return yield* dispositionsRefusal(`the repository sets ${key}; ${advice}`);
    }
  }
  const revInfo = (yield* gitOut(["rev-parse", "--show-object-format", "--show-cdup"])).replace(
    /\n$/,
    "",
  );
  const revBreak = revInfo.indexOf("\n");
  const format = (revBreak < 0 ? revInfo : revInfo.slice(0, revBreak)).trim();
  const cdup = revBreak < 0 ? "" : revInfo.slice(revBreak + 1);
  if (format !== "sha1" && format !== "sha256")
    return yield* dispositionsRefusal(
      `the repository uses the object format ${format}, which the gate does not read`,
    );
  const reviewed = new Map<string, Entry>();
  const gitlinks: Array<string> = [];
  for (const { fields, file } of listingEntries(
    yield* gitOut(["ls-tree", "-r", "-z", "--full-tree", head], "latin1"),
  )) {
    if (fields[0] === "160000") gitlinks.push(escapeControls(shownPath(file)));
    reviewed.set(file, { mode: fields[0], oid: fields[2] });
  }
  if (gitlinks.length > 0)
    return yield* dispositionsRefusal(
      `the checkout holds the submodule ${pathList(gitlinks)}; the disposition gate supports no submodule`,
    );
  const atTop = ["-C", cdup === "" ? "." : cdup];

  const indexFile = Buffer.from(
    (yield* gitOut(["rev-parse", "--git-path", "index"], "latin1")).replace(/\n$/, ""),
    "latin1",
  );
  const { split, intentToAdd } = yield* indexFlags(indexFile, format);
  if (split)
    return yield* dispositionsRefusal("the index is a split index; run the gate without it");
  if (intentToAdd !== undefined)
    return yield* dispositionsRefusal(
      `the index holds an intent-to-add entry: ${shownPath(intentToAdd)}`,
    );

  const indexed = new Map<string, Entry>();
  for (const { fields, file } of listingEntries(
    yield* gitOut([...atTop, "ls-files", "-s", "-z"], "latin1"),
  )) {
    if (fields[2] !== "0")
      return yield* dispositionsRefusal(`the index holds an unmerged entry: ${shownPath(file)}`);
    indexed.set(file, { mode: fields[0], oid: fields[1] });
  }
  const indexDiffers = (file: string) =>
    dispositionsRefusal(`the index differs from ${head}: ${shownPath(file)}`);
  for (const [file, entry] of indexed) {
    const tree = reviewed.get(file);
    if (tree === undefined || tree.mode !== entry.mode || tree.oid !== entry.oid)
      return yield* indexDiffers(file);
  }
  for (const file of reviewed.keys()) if (!indexed.has(file)) return yield* indexDiffers(file);

  const top =
    sharedTop ??
    Buffer.from(
      (yield* gitOut(["rev-parse", "--show-toplevel"], "latin1")).replace(/\n$/, ""),
      "latin1",
    );
  yield* checkWorkTree(top, reviewed, format, head);

  const folder = yield* files
    .makeTempDir(path.join(os.tmpdir(), "docks-kit-gate-"))
    .pipe(
      Effect.mapError((error) =>
        dispositionsRefusal(
          `cannot create the private folder of the checkout proof: ${error.message}`,
        ),
      ),
    );
  const listing = yield* Effect.exit(
    gitResult([...atTop, "ls-files", "--others", "--exclude-standard", "-z"], {
      prefix: DISPOSITIONS_REFUSED,
      encoding: "latin1",
      accepted: [0],
      env: { ...GIT_ENV, GIT_INDEX_FILE: path.join(folder, "index") },
    }),
  );
  const removal = yield* Effect.exit(
    files
      .removeEmptyDir(folder)
      .pipe(
        Effect.mapError((error) =>
          dispositionsRefusal(`cannot remove the private folder ${folder}: ${error.message}`),
        ),
      ),
  );
  if (Exit.isFailure(listing)) return yield* Effect.failCause(listing.cause);
  if (Exit.isFailure(removal)) return yield* Effect.failCause(removal.cause);
  for (const other of listing.value.stdout.split("\0"))
    if (other !== "" && !reviewed.has(other))
      return yield* dispositionsRefusal(`the checkout differs from ${head}: ${shownPath(other)}`);

  const current = (yield* gitOut(["rev-parse", "HEAD"])).trim();
  if (current !== head) return yield* dispositionsRefusal(`HEAD is ${current}, not ${head}`);
  return undefined;
});
