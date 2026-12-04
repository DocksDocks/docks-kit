/**
 * `docks-kit plan base-blob`, `checkout-state`, `source-snapshot`, `quote-path`, and `name-aliases`: the first two
 * are the former shell helpers `base-blob.sh` and `checkout-state.sh`, over git, with their output and exit codes.
 * Paths are byte strings (`bytes.ts`): the arguments and git output keep each byte as one character, and each byte is
 * written back as the same byte. git prints its own errors on stderr, as it did under the shell scripts. Every git
 * call runs with `--no-replace-objects`, so a local `refs/replace/` entry cannot change an object that a helper reads.
 */
import path from "node:path";

import { Effect } from "effect";

import { argumentBytes, asBytes, utf8Text, workingFolderBytes } from "./bytes";
import {
  MAX_OUTPUT_MIB,
  PlanFiles,
  PlanProcess,
  type ProcessOptions,
  type ProcessResult,
} from "./services";
import type { FileError, SpawnError } from "./types";

const BASE_BLOB_USAGE = "usage: docks-kit plan base-blob <commit> <path>";
const CHECKOUT_STATE_USAGE = "usage: docks-kit plan checkout-state <checkout>";
const SOURCE_SNAPSHOT_USAGE = "usage: docks-kit plan source-snapshot <commit> <folder>";
const QUOTE_PATH_USAGE = "usage: docks-kit plan quote-path <path>";
const NAME_ALIASES_USAGE = "usage: docks-kit plan name-aliases < <NUL-terminated paths>";
// The walk follows at most 40 links, as git and Linux do. This also ends a loop.
const MAX_LINKS = 40;
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

/** `$(command)` of a shell: the output without its trailing newlines. */
const substituted = (result: ProcessResult): string => result.stdout.replace(/\n+$/, "");

const printError = (line: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${line}\n`);
  });

/**
 * Run git without replacement objects and with GIT_NO_LAZY_FETCH, with its stderr passed through. Only git 2.45 and
 * later honor GIT_NO_LAZY_FETCH, so only `source-snapshot`, which refuses an older git, promises no fetch. A git that
 * could not start prints why.
 */
const runGit = Effect.fn("plan.runGit")(function* (
  args: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", ["--no-replace-objects", ...args], {
    ...options,
    env: { ...(options.env ?? process.env), GIT_NO_LAZY_FETCH: "1" },
    encoding: "latin1",
    inheritStderr: true,
  });
  if (result.error) yield* printError(`git: ${result.error.message}`);
  return { result, ok: result.error === undefined && result.status === 0 };
});

/**
 * The tree-ish of the root of `<commit>` (a byte string), or undefined when git fails. A commit that is UTF-8 text
 * goes to git as the argument, as under the shell script. Other bytes cannot pass on a command line, so git reads
 * `<commit>^{tree}` from stdin and prints the tree id. git runs in the folder `cwd`.
 */
const rootTree = Effect.fn("plan.rootTree")(function* (commit: string, cwd: string | undefined) {
  const text = utf8Text(commit);
  if (text !== undefined) return text;
  const resolved = yield* runGit(["cat-file", "--batch-check=%(objectname)"], {
    cwd,
    input: Buffer.from(`${commit}^{tree}\n`, "latin1"),
  });
  if (!resolved.ok) return undefined;
  const line = substituted(resolved.result);
  if (OBJECT_ID.test(line)) return line;
  // git prints `<name> missing` or `<name> ambiguous`, with the bytes of the name.
  yield* Effect.sync(() => {
    process.stderr.write(Buffer.from(`base-blob: ${line}\n`, "latin1"));
  });
  return undefined;
});

/** The mode and object id of a tree entry. */
interface TreeEntry {
  readonly mode: string;
  readonly oid: string;
}

/**
 * The entry `name` of the tree `tree` (a commit names its root tree), undefined when the tree has no such entry, or
 * 2 when git fails. `ls-tree -z` prints each name unquoted, as its raw bytes, so the name compares byte for byte, and
 * no path passes to git. git runs in the folder `cwd`.
 */
const treeEntry = Effect.fn("plan.treeEntry")(function* (
  tree: string,
  name: string,
  cwd: string | undefined,
) {
  const listed = yield* runGit(["ls-tree", "-z", "--full-tree", tree], { cwd });
  if (!listed.ok) return 2 as const;
  // A record is `<mode> <type> <object id><tab><name>`.
  for (const record of listed.result.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0 || record.slice(tab + 1) !== name) continue;
    const [mode = "", , oid = ""] = record.slice(0, tab).split(" ");
    const entry: TreeEntry = { mode, oid };
    return entry;
  }
  return undefined;
});

/** The blob id that `base-blob` prints, or its exit code without output: 1 absent, 2 a git failure. */
type BlobLookup = string | 1 | 2;

/**
 * The walk of `base-blob`: the blob id of the file `target` in the tree of `commit`, as a checkout of `commit` would
 * open it. Both are byte strings. git runs in the folder `cwd`, or in the working folder when `cwd` is undefined. The
 * walk reads one path part at a time and looks it up in the listing of the tree that it has reached, by object id. A
 * folder link and a file link resolve from the folder that holds the link, and `..` goes to the parent of the real
 * folder that the walk has reached. Absent (1): a missing path, a folder, a submodule, a file with more path parts
 * after it, a link with an empty, absolute, or outside target, or more than 40 links. 2: a git failure.
 */
export const resolveBaseBlob = Effect.fn("plan.resolveBaseBlob")(function* (
  commit: string,
  target: string,
  cwd?: string,
) {
  // The root, resolved at the first lookup, then the object id of each folder that the walk has entered; `..` drops
  // the last one.
  let root: string | undefined;
  const trees: Array<string> = [];
  let rest = target;
  let links = 0;
  while (rest !== "") {
    let part: string;
    const slash = rest.indexOf("/");
    // A part after a slash stays, so that `file/` and a link to `dir/` keep a part.
    if (slash >= 0) {
      part = rest.slice(0, slash);
      rest = rest.slice(slash + 1) || ".";
    } else {
      part = rest;
      rest = "";
    }
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (trees.length === 0) return 1;
      trees.pop();
      continue;
    }
    root ??= yield* rootTree(commit, cwd);
    if (root === undefined) return 2;
    const entry = yield* treeEntry(trees.at(-1) ?? root, part, cwd);
    if (entry === 2) return 2;
    if (entry === undefined) return 1;
    switch (entry.mode) {
      case "040000":
        trees.push(entry.oid);
        break;
      case "120000": {
        links += 1;
        if (links > MAX_LINKS) return 1;
        const blob = yield* runGit(["cat-file", "blob", entry.oid], { cwd });
        if (!blob.ok) return 2;
        // The raw bytes of the target; its trailing newlines are part of its name.
        const linkTarget = blob.result.stdout;
        if (linkTarget === "" || linkTarget.startsWith("/")) return 1;
        rest = rest ? `${linkTarget}/${rest}` : linkTarget;
        break;
      }
      case "100644":
      case "100755":
        if (rest) return 1;
        return entry.oid;
      default:
        return 1;
    }
  }
  return 1;
});

/**
 * `base-blob <commit> <path>`: print the blob id of the file `<path>` in the tree of `<commit>` (`resolveBaseBlob`) and
 * return 0. The arguments are read as bytes. Exit 1: absent. Exit 2: a git failure, wrong arguments, or an argument
 * whose bytes cannot be recovered (a U+FFFD without /proc, see `bytes.ts`).
 */
export const baseBlob = Effect.fn("plan.baseBlob")(function* (args: ReadonlyArray<string>) {
  if (args.length !== 2 || !args[0]) {
    yield* printError(BASE_BLOB_USAGE);
    return 2;
  }
  const bytes = yield* argumentBytes(args);
  if (!bytes.ok) {
    yield* printError(`base-blob: ${bytes.cause}`);
    return 2;
  }
  const [commit = "", target = ""] = bytes.value;
  const blob: BlobLookup = yield* resolveBaseBlob(commit, target);
  if (blob === 1 || blob === 2) return blob;
  yield* Effect.sync(() => {
    process.stdout.write(`${blob}\n`);
  });
  return 0;
});

/**
 * `resolveBaseBlob` in this process, for a synchronous caller outside the CLI: the review-benchmark scripts read many
 * instruction files, and one CLI process per file costs a Bun start each. `commit` and `target` are UTF-8 text; git
 * runs in the repository folder `cwd` and prints its errors on stderr. A git that could not start is a failure (2), as
 * under `docks-kit plan base-blob`.
 */
export const baseBlobSync = (cwd: string, commit: string, target: string): BlobLookup =>
  Effect.runSync(
    resolveBaseBlob(asBytes(commit), asBytes(target), cwd).pipe(
      Effect.catchTag("SpawnError", (error) =>
        printError(error.message).pipe(Effect.as(2 as const)),
      ),
      Effect.provide(PlanProcess.layer),
    ),
  );

/** The sorted listing lines of a checkout, or the exit code of a failed listing. */
type Listing = ReadonlyArray<string> | 1 | 2;

/** The links of one checkout-state run: their private scratch folder, made at the first link, and their count. */
interface GitFolders {
  folder: string | undefined;
  links: number;
}

/**
 * A path that git takes on its command line for the absolute folder `bytes`: the folder itself when its bytes are
 * UTF-8, otherwise a link with an ASCII name, in the scratch folder of the run, whose target holds the bytes. git
 * runs in the real folder, so a path that it prints keeps its bytes.
 */
const gitFolder = Effect.fn("plan.gitFolder")(function* (folders: GitFolders, bytes: string) {
  const text = utf8Text(bytes);
  if (text !== undefined) return text;
  const files = yield* PlanFiles;
  const folder = folders.folder ?? (yield* files.scratchFolder("plan-git-folders"));
  folders.folder = folder;
  const link = path.join(folder, String(folders.links));
  folders.links += 1;
  yield* files.symlink(Buffer.from(bytes, "latin1"), link);
  return link;
});

/** `"<path>"` as `git hash-object --stdin-paths` reads a C-quoted path, so a quote, backslash, or CR keeps its byte. */
const quotedPath = (file: string): string =>
  `"${file.replace(/[\\"]/g, "\\$&").replace(/\r/g, "\\r")}"`;

/** The listing of the checkout that holds the folder `checkout`, a path that git takes (see `gitFolder`). */
const checkoutListing: (
  checkout: string,
  folders: GitFolders,
) => Effect.Effect<Listing, FileError | SpawnError, PlanProcess | PlanFiles> = Effect.fn(
  "plan.checkoutListing",
)(function* (checkout: string, folders: GitFolders) {
  const files = yield* PlanFiles;
  const env = { ...process.env, LC_ALL: "C" };
  const top = yield* runGit(["-C", checkout, "rev-parse", "--show-toplevel"], { env });
  if (!top.ok) return 2;
  const topPath = substituted(top.result);
  const topFolder = yield* gitFolder(folders, topPath);
  const listed = yield* runGit(
    ["-C", topFolder, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { env },
  );
  if (!listed.ok) return 2;
  if (/[\t\n]/.test(listed.result.stdout)) {
    yield* printError("checkout-state: a path holds a tab or a newline");
    return 1;
  }
  // An untracked repository is listed as `<path>/`. An unmerged path is listed once per stage; one line stays.
  const names = listed.result.stdout.split("\0");
  names.pop();
  const paths = [...new Set(names.map((name) => name.replace(/\/$/, "")))].sort();
  const lines: Array<string> = [];
  const regular: Array<string> = [];
  const executable: Array<string> = [];
  for (const name of paths) {
    const file = `${topPath}/${name}`;
    const entry = yield* files.entry(Buffer.from(file, "latin1"));
    switch (entry.kind) {
      case "link":
        if (entry.target.includes("\n")) {
          yield* printError("checkout-state: a link target holds a newline");
          return 1;
        }
        lines.push(`${name}\tlink\t${entry.target}`);
        break;
      case "file":
        regular.push(name);
        executable.push(entry.executable ? "x" : "");
        break;
      case "directory": {
        const folder = yield* gitFolder(folders, file);
        // A folder that is not a checkout gives the toplevel of the outer checkout.
        const sub = yield* runGit(["-C", folder, "rev-parse", "--show-toplevel"], { env });
        if (!sub.ok) return 2;
        if (substituted(sub.result) !== file) {
          lines.push(`${name}\tspecial`);
          break;
        }
        const head = yield* runGit(["-C", folder, "rev-parse", "HEAD"], { env });
        if (!head.ok) return 2;
        lines.push(`${name}\tsubmodule\t${substituted(head.result)}`);
        // The status of the submodule listing is the status of this listing.
        const nested = yield* checkoutListing(folder, folders);
        if (nested === 1 || nested === 2) return nested;
        for (const line of nested) lines.push(`${name}/${line}`);
        break;
      }
      case "special":
        lines.push(`${name}\tspecial`);
        break;
      case "missing":
        lines.push(`${name}\tmissing`);
        break;
    }
  }
  if (regular.length > 0) {
    // One hash-object process reads all regular files, with the raw bytes on disk and no filter.
    const input = Buffer.from(regular.map((name) => `${quotedPath(name)}\n`).join(""), "latin1");
    const hashed = yield* runGit(
      ["-C", topFolder, "hash-object", "--no-filters", "--stdin-paths"],
      { env, input },
    );
    if (!hashed.ok) return 2;
    const blobs = hashed.result.stdout.split("\n");
    regular.forEach((name, index) =>
      lines.push(`${name}\t${blobs[index] ?? ""}\t${executable[index]}`.replace(/\t$/, "")),
    );
  }
  // Each character is one byte, so the default order is the byte order of `LC_ALL=C sort`.
  return lines.sort();
});

/** The listing of the checkout that holds the argument `checkout`; the links of the run go away at its end. */
const listCheckout = Effect.fn("plan.listCheckout")(function* (checkout: string) {
  const bytes = yield* argumentBytes([checkout]);
  if (!bytes.ok) {
    yield* printError(`checkout-state: ${bytes.cause}`);
    return 1 as const;
  }
  let folderBytes = bytes.value[0] ?? "";
  // A relative path that is UTF-8 goes to git as it is, and git resolves it from the working folder that it inherits;
  // other bytes reach git through a link, whose target must be absolute.
  if (utf8Text(folderBytes) === undefined && !path.isAbsolute(folderBytes)) {
    const working = yield* workingFolderBytes();
    if (!working.ok) {
      yield* printError(`checkout-state: ${working.cause}`);
      return 1 as const;
    }
    folderBytes = `${working.value}/${folderBytes}`;
  }
  return yield* Effect.acquireUseRelease(
    Effect.sync((): GitFolders => ({ folder: undefined, links: 0 })),
    (folders) =>
      gitFolder(folders, folderBytes).pipe(
        Effect.flatMap((folder) => checkoutListing(folder, folders)),
      ),
    ({ folder }) =>
      folder === undefined ? Effect.void : PlanFiles.use((files) => files.removeFolder(folder)),
  );
});

/**
 * `checkout-state <checkout>`: print the state on disk of each cached or untracked, not ignored path of the checkout
 * that holds `<checkout>`, one sorted line per path, and return 0. Lines: `<path>\t<blob id>[\tx]` for a regular file
 * (raw bytes, `x` when executable), `<path>\tlink\t<target>`, `<path>\tsubmodule\t<head>` followed by the lines of the
 * submodule under `<path>/`, `<path>\tmissing`, and `<path>\tspecial`. Paths keep their bytes, also when they are not
 * UTF-8. Exit 1: a path with a tab or a newline, a link target with a newline, or a `<checkout>` whose bytes cannot
 * be recovered (a U+FFFD without /proc, see `bytes.ts`). Exit 2: a failed command or wrong arguments. A failure
 * prints nothing on stdout.
 */
export const checkoutState = Effect.fn("plan.checkoutState")(function* (
  args: ReadonlyArray<string>,
) {
  if (args.length !== 1 || !args[0]) {
    yield* printError(CHECKOUT_STATE_USAGE);
    return 2;
  }
  const listing = yield* listCheckout(args[0]).pipe(
    Effect.catchTags({
      FileError: (error) => printError(error.message).pipe(Effect.as(2 as const)),
      SpawnError: (error) => printError(error.message).pipe(Effect.as(2 as const)),
    }),
  );
  if (listing === 1 || listing === 2) return listing;
  const output = Buffer.from(listing.map((line) => `${line}\n`).join(""), "latin1");
  yield* Effect.sync(() => {
    process.stdout.write(output);
  });
  return 0;
});

// The blobs of one `git cat-file --batch` run hold at most this many bytes, so that a run needs no large buffer; a
// tree whose blobs need more gets one run per such batch, and a larger blob gets a run of its own.
const SNAPSHOT_BATCH_BYTES = 64 * 1024 * 1024;
// The largest blob that a run of its own returns within the output limit of a child process (MAX_OUTPUT_MIB): that
// limit less room for the header line `<oid> blob <size>` and the line break after the bytes. A larger blob stops the
// snapshot.
const SNAPSHOT_BLOB_BYTES = MAX_OUTPUT_MIB * 1024 * 1024 - 256;

/**
 * Test-only inputs of `writeSnapshot`, which the tests pass in-process; the `source-snapshot` command passes none, and
 * no environment variable reaches them. `git` gives the folder and the environment of every git call. `blobLimit`
 * and `batchBytes` can only lower SNAPSHOT_BLOB_BYTES and SNAPSHOT_BATCH_BYTES. `extraFile` writes one empty file
 * that the listing does not hold, as a volume that merges two names gives one name that the commit does not hold.
 * `platform` replaces `process.platform` for the host check (POSIX only).
 */
export interface SnapshotTestInputs {
  readonly git?: ProcessOptions;
  readonly blobLimit?: number;
  readonly batchBytes?: number;
  readonly extraFile?: string;
  readonly platform?: NodeJS.Platform;
}

/** The kind that the snapshot manifest names for each tree entry mode. */
const SNAPSHOT_KINDS: Readonly<Record<string, string>> = {
  "100644": "file",
  "100755": "file",
  "120000": "link",
  "160000": "gitlink",
};

// The C escapes of `git ls-tree` without `-z` for these bytes; another byte that needs quoting is `\ooo` in octal.
const C_ESCAPES: Readonly<Record<string, string>> = {
  "\u0007": "\\a",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\v": "\\v",
  "\f": "\\f",
  "\r": "\\r",
  '"': '\\"',
  "\\": "\\\\",
};

/** Whether git quotes this byte: a control byte, `"`, `\`, DEL, or a byte from 0x80 on (core.quotePath). */
const quotedByte = (char: string): boolean => {
  const code = char.charCodeAt(0);
  return code < 0x20 || code === 0x22 || code === 0x5c || code >= 0x7f;
};

/**
 * The byte string `file` as `git ls-tree` prints a path without `-z`: unchanged when no byte needs quoting, otherwise
 * in double quotes with C escapes, so each path is one line and decodes back to its bytes.
 */
export const cQuotedPath = (file: string): string => {
  const chars = [...file];
  if (!chars.some(quotedByte)) return file;
  const escaped = chars.map((char) =>
    quotedByte(char)
      ? (C_ESCAPES[char] ?? `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`)
      : char,
  );
  return `"${escaped.join("")}"`;
};

/** One entry of the tree listing of a snapshot. */
interface SnapshotEntry {
  readonly mode: string;
  readonly oid: string;
  readonly size: number;
  readonly file: string;
}

const snapshotFailure = (message: string): Effect.Effect<2> =>
  printError(`source-snapshot: ${message}`).pipe(Effect.as(2 as const));

// git 2.45.0 added GIT_NO_LAZY_FETCH; an older git ignores it and can fetch a missing object of a partial clone.
const NO_LAZY_FETCH_GIT = { major: 2, minor: 45 } as const;

/**
 * 2 with a message when `git --version` fails or reports a git older than NO_LAZY_FETCH_GIT, as the review round
 * says; undefined when the git is new enough.
 */
const refuseOldGit = Effect.fn("plan.refuseOldGit")(function* (git: ProcessOptions) {
  const probe = yield* runGit(["--version"], git);
  const reported = probe.ok ? substituted(probe.result) : "";
  const version = /^git version (\d+)\.(\d+)/.exec(reported);
  const major = Number(version?.[1] ?? 0);
  const minor = Number(version?.[2] ?? 0);
  const { major: needMajor, minor: needMinor } = NO_LAZY_FETCH_GIT;
  if (major > needMajor || (major === needMajor && minor >= needMinor)) return undefined;
  return yield* snapshotFailure(
    `this command needs git ${needMajor}.${needMinor} or later; this git reports ${reported || "no version"}`,
  );
});

/**
 * Whether the repository is a partial clone, as git 2.45 `promisor_remote_config` reads it: `extensions.partialClone`
 * is set, a `remote.<name>.promisor` reads true, or a `remote.<name>.partialCloneFilter` is set. A missing object of
 * such a clone can be fetched on demand, so a snapshot of it is refused. 2: git failed. The probes run without
 * `GIT_CONFIG`, which makes `git config` read that one file instead of the configuration that the object reads use.
 */
const partialClone = Effect.fn("plan.partialClone")(function* (options: ProcessOptions) {
  const git: ProcessOptions = {
    ...options,
    env: Object.fromEntries(
      Object.entries(options.env ?? process.env).filter(([key]) => key !== "GIT_CONFIG"),
    ),
  };
  const extension = yield* runGit(["config", "--get", "extensions.partialClone"], git);
  if (extension.ok) return true;
  if (extension.result.status !== 1) return 2 as const;
  const promisors = yield* runGit(
    ["config", "--type=bool", "--get-regexp", String.raw`^remote\..*\.promisor$`],
    git,
  );
  if (!promisors.ok && promisors.result.status !== 1) return 2 as const;
  if (promisors.result.stdout.split("\n").some((line) => line.endsWith(" true"))) return true;
  // git prints a config key with its section and its name in lower case.
  const filters = yield* runGit(
    ["config", "--get-regexp", String.raw`^remote\..*\.partialclonefilter$`],
    git,
  );
  if (!filters.ok && filters.result.status !== 1) return 2 as const;
  return filters.ok;
});

/**
 * The contents of the blobs `oids` from one `git cat-file --batch` run, by object id, or 2 when git fails or a blob is
 * missing. The output is `<oid> blob <size>`, a line break, the bytes, and a line break for each blob.
 */
const batchBlobs = Effect.fn("plan.batchBlobs")(function* (
  oids: ReadonlyArray<string>,
  git: ProcessOptions,
) {
  const read = yield* runGit(["cat-file", "--batch"], {
    ...git,
    input: oids.map((oid) => `${oid}\n`).join(""),
  });
  if (!read.ok) return 2 as const;
  const output = read.result.stdout;
  const blobs = new Map<string, string>();
  let at = 0;
  for (const oid of oids) {
    const end = output.indexOf("\n", at);
    const [name, type, size] = output.slice(at, end < 0 ? undefined : end).split(" ");
    if (end < 0 || name !== oid || type !== "blob" || size === undefined || !/^\d+$/.test(size))
      return yield* snapshotFailure(`git cat-file cannot read the blob ${oid}`);
    const start = end + 1;
    at = start + Number(size);
    if (output[at] !== "\n") return yield* snapshotFailure(`git cat-file gave a short blob ${oid}`);
    blobs.set(oid, output.slice(start, at));
    at += 1;
  }
  return blobs;
});

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * The name that a host which folds case or normalizes names stores for the byte string `name`: its UTF-8 text in NFC,
 * case-folded (upper case, then lower case, then NFC again). A name that is not UTF-8 keeps its bytes, behind a NUL
 * that no path holds, so it can only equal itself.
 */
const hostNameKey = (name: string): string => {
  let text: string;
  try {
    text = STRICT_UTF8.decode(Buffer.from(name, "latin1"));
  } catch {
    return `\0${name}`;
  }
  return text.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
};

/**
 * The first two different paths among the byte strings `paths` and their parent folders that are one name after NFC
 * and case folding (hostNameKey), or undefined when there is none. A host that folds case or normalizes names would
 * write both to one destination.
 */
const firstNameAlias = (paths: Iterable<string>): readonly [string, string] | undefined => {
  const seen = new Map<string, string>();
  for (const file of paths) {
    // The parent folders first, so a pair names the shortest paths that alias.
    const names: Array<string> = [];
    for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1))
      names.push(file.slice(0, slash));
    names.push(file);
    for (const name of names) {
      const key = hostNameKey(name);
      const other = seen.get(key);
      if (other === undefined) seen.set(key, name);
      else if (other !== name) return [other, name];
    }
  }
  return undefined;
};

/** The message of an alias pair of firstNameAlias. */
const aliasMessage = ([first, second]: readonly [string, string]): string =>
  `the paths ${cQuotedPath(first)} and ${cQuotedPath(second)} are one name on a host that folds case or normalizes names`;

/**
 * Why the tree path `file` cannot be written under the snapshot root `tree` as the same literal path, or undefined
 * when it can: a path part that is empty, `.`, or `..` (an absolute path has an empty first part), or a destination
 * that resolves outside `tree`. The paths are byte strings, so they resolve without the working folder.
 */
const unsafeDestination = (tree: string, file: string): string | undefined => {
  if (file.split("/").some((part) => part === "" || part === "." || part === ".."))
    return `the tree path ${cQuotedPath(file)} has an empty, \`.\`, or \`..\` part`;
  const root = path.posix.normalize(tree);
  return path.posix.normalize(`${root}/${file}`).startsWith(`${root}/`)
    ? undefined
    : `the tree path ${cQuotedPath(file)} resolves outside the snapshot`;
};

/**
 * Write the snapshot of the tree of `commit` in the new folder `folder` (a byte string), as `source-snapshot` says.
 * Every check that needs no write runs before the first write. `inputs` is for tests only (SnapshotTestInputs).
 */
export const writeSnapshot = Effect.fn("plan.writeSnapshot")(function* (
  commit: string,
  folder: string,
  inputs: SnapshotTestInputs = {},
) {
  const git = inputs.git ?? {};
  if ((inputs.platform ?? process.platform) === "win32")
    return yield* snapshotFailure("this command needs a POSIX host; run phase 6 in WSL");
  const blobLimit = Math.min(inputs.blobLimit ?? SNAPSHOT_BLOB_BYTES, SNAPSHOT_BLOB_BYTES);
  const batchLimit = Math.min(inputs.batchBytes ?? SNAPSHOT_BATCH_BYTES, SNAPSHOT_BATCH_BYTES);
  const oldGit = yield* refuseOldGit(git);
  if (oldGit !== undefined) return oldGit;
  const partial = yield* partialClone(git);
  if (partial === 2) return 2 as const;
  if (partial)
    return yield* snapshotFailure(
      "this repository is a partial clone, which can fetch missing objects on demand; use a full clone",
    );
  const listed = yield* runGit(
    ["ls-tree", "-r", "-z", "-l", "--full-tree", "--end-of-options", commit],
    git,
  );
  if (!listed.ok) return 2 as const;
  const tree = `${folder}/tree`;
  const entries: Array<SnapshotEntry> = [];
  // A record is `<mode> <type> <object id> <size><tab><path>`; the size of a gitlink is `-`.
  for (const record of listed.result.stdout.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode = "", , oid = "", size = ""] = record.slice(0, tab).split(/ +/);
    const file = record.slice(tab + 1);
    if (tab < 0 || SNAPSHOT_KINDS[mode] === undefined)
      return yield* snapshotFailure(`the tree entry ${cQuotedPath(file)} has the mode ${mode}`);
    const unsafe = unsafeDestination(tree, file);
    if (unsafe !== undefined) return yield* snapshotFailure(unsafe);
    const blobBytes = mode === "160000" ? 0 : Number(size);
    if (blobBytes > blobLimit)
      return yield* snapshotFailure(
        `the blob of ${cQuotedPath(file)} has ${blobBytes} bytes, more than the ${blobLimit} bytes that one read of a child process can return`,
      );
    entries.push({ mode, oid, size: blobBytes, file });
  }
  const blobEntries = entries.filter((entry) => entry.mode !== "160000");
  const alias = firstNameAlias(blobEntries.map(({ file }) => file));
  if (alias !== undefined) return yield* snapshotFailure(aliasMessage(alias));
  // Every folder of the snapshot, parents first; each one is created once, and an existing one is a failure.
  const folders = new Set<string>();
  for (const { file } of blobEntries)
    for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1))
      folders.add(file.slice(0, slash));
  // The paths of each blob, so that each batch writes only its own paths.
  const pathsByOid = new Map<string, Array<string>>();
  const sizes = new Map<string, number>();
  for (const { oid, size, file } of blobEntries) {
    const paths = pathsByOid.get(oid);
    if (paths === undefined) pathsByOid.set(oid, [file]);
    else paths.push(file);
    sizes.set(oid, size);
  }
  const batches: Array<Array<string>> = [];
  let batchBytes = 0;
  for (const [oid, size] of sizes) {
    const last = batches.at(-1);
    if (last !== undefined && batchBytes + size <= batchLimit) {
      last.push(oid);
      batchBytes += size;
    } else {
      batches.push([oid]);
      batchBytes = size;
    }
  }
  const files = yield* PlanFiles;
  const bytesOf = (text: string): Buffer => Buffer.from(text, "latin1");
  // The folder is new: its parent must exist, and an existing path is refused, so a failure removes nothing that
  // existed before.
  yield* files.makeDirectory(bytesOf(folder));
  yield* files.makeDirectory(bytesOf(tree));
  for (const name of [...folders].sort()) yield* files.makeDirectory(bytesOf(`${tree}/${name}`));
  for (const batch of batches) {
    const blobs = yield* batchBlobs(batch, git);
    if (blobs === 2) return 2 as const;
    for (const [oid, content] of blobs)
      for (const file of pathsByOid.get(oid) ?? [])
        yield* files.writeNewBytes(bytesOf(`${tree}/${file}`), bytesOf(content), 0o444);
  }
  if (inputs.extraFile !== undefined)
    yield* files.writeNewBytes(bytesOf(`${tree}/${inputs.extraFile}`), bytesOf(""), 0o444);
  // The written tree must hold exactly the folders and files of the listing, by their stored names, so a volume that
  // folds case or normalizes names cannot merge two committed paths into one.
  const expected = new Set([
    ...[...folders].map((name) => `${name}/`),
    ...blobEntries.map(({ file }) => file),
  ]);
  const written = (yield* files.listTree(bytesOf(tree))).map(({ name, directory }) =>
    directory ? `${name}/` : name,
  );
  const extra = written.filter((name) => !expected.has(name));
  if (extra.length > 0 || written.length !== expected.size)
    return yield* snapshotFailure(
      `the written tree does not match the commit${extra.length > 0 ? `; it holds ${extra.map(cQuotedPath).join(", ")}` : ""}; the volume may fold case or normalize names`,
    );
  const manifest = entries
    .map(({ mode, file }) => `${mode} ${SNAPSHOT_KINDS[mode]} ${cQuotedPath(file)}\n`)
    .join("");
  yield* files.writeNewBytes(bytesOf(`${folder}/MANIFEST.part`), bytesOf(manifest), 0o444);
  yield* files.rename(bytesOf(`${folder}/MANIFEST.part`), bytesOf(`${folder}/MANIFEST`));
  return 0 as const;
});

/**
 * `source-snapshot <commit> <folder>`: create the new folder `<folder>`, whose parent must exist, write the files of
 * the tree of `<commit>` under `<folder>/tree` from the raw git objects, so no attribute, filter, replacement object,
 * or lazy fetch applies, and return 0. A regular file holds its blob, a symbolic link becomes a regular file that
 * holds only its target, and a gitlink gets no file. Each file is read-only and none is executable. The last write is
 * `<folder>/MANIFEST`: one line per tree entry, `<mode> <kind> <path>`, with the kind `file`, `link`, or `gitlink`
 * and the path quoted as `git ls-tree` without `-z` quotes it (cQuotedPath). Exit 2: wrong arguments, a Windows host
 * (the command needs a POSIX host; phase 6 on Windows runs in WSL), a commit that is not UTF-8 text, a git older than
 * 2.45 or one whose version cannot be read, a partial clone, an existing `<folder>`, a failed git read (a missing
 * object is not fetched), an unknown entry mode, a tree path with an empty, `.`, or `..` part or outside the
 * snapshot, two written paths that are one name after NFC and case folding (firstNameAlias), a blob larger than the
 * output limit of a child process allows (SNAPSHOT_BLOB_BYTES), a written tree that differs from the listing, or a
 * failed write. Every check except the last two runs before the first write. A failed call publishes no new
 * `MANIFEST`, leaves an existing destination as it was, and removes nothing that existed before the call.
 */
export const sourceSnapshot = Effect.fn("plan.sourceSnapshot")(function* (
  args: ReadonlyArray<string>,
) {
  if (args.length !== 2 || !args[0] || !args[1]) {
    yield* printError(SOURCE_SNAPSHOT_USAGE);
    return 2;
  }
  const bytes = yield* argumentBytes(args);
  if (!bytes.ok) return yield* snapshotFailure(bytes.cause);
  const [commitBytes = "", folder = ""] = bytes.value;
  const commit = utf8Text(commitBytes);
  if (commit === undefined) return yield* snapshotFailure("the commit is not UTF-8 text");
  return yield* writeSnapshot(commit, folder).pipe(
    Effect.catchTags({
      FileError: (error) => snapshotFailure(error.message),
      SpawnError: (error) => snapshotFailure(error.message),
    }),
  );
});

/**
 * `quote-path <path>`: print the path, read as bytes, as `git ls-tree` without `-z` quotes it (cQuotedPath), and a
 * line break, and return 0, so a shell block writes one manifest line per path. Exit 2: wrong arguments or an argument
 * whose bytes cannot be recovered.
 */
export const quotePath = Effect.fn("plan.quotePath")(function* (args: ReadonlyArray<string>) {
  if (args.length !== 1 || !args[0]) {
    yield* printError(QUOTE_PATH_USAGE);
    return 2;
  }
  const bytes = yield* argumentBytes(args);
  if (!bytes.ok) {
    yield* printError(`quote-path: ${bytes.cause}`);
    return 2;
  }
  const line = Buffer.from(`${cQuotedPath(bytes.value[0] ?? "")}\n`, "latin1");
  yield* Effect.sync(() => {
    process.stdout.write(line);
  });
  return 0;
});

/**
 * `name-aliases`: read NUL-terminated paths (byte strings) on stdin, and return 0 when no two of them or of their
 * parent folders are one name after NFC and case folding (firstNameAlias). Exit 1: such a pair, which it names on
 * stderr. Exit 2: an argument or an unreadable stdin. The base-instructions block of phase 6 runs it on the paths
 * that it will copy, before the first copy.
 */
export const nameAliases = Effect.fn("plan.nameAliases")(function* (args: ReadonlyArray<string>) {
  if (args.length !== 0) {
    yield* printError(NAME_ALIASES_USAGE);
    return 2;
  }
  const files = yield* PlanFiles;
  const input = yield* files.readBytes("/dev/stdin");
  if (input === undefined) {
    yield* printError("name-aliases: stdin cannot be read");
    return 2;
  }
  const paths = input.toString("latin1").split("\0").slice(0, -1);
  const alias = firstNameAlias(paths);
  if (alias === undefined) return 0;
  yield* printError(`name-aliases: ${aliasMessage(alias)}`);
  return 1;
});
