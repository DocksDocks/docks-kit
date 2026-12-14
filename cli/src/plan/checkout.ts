import path from "node:path";

import { Effect } from "effect";

import { argumentBytes, asBytes, utf8Text, workingFolderBytes } from "./bytes";
import { OBJECT_ID } from "./objectId";
import { PlanFiles, PlanProcess, type ProcessOptions, type ProcessResult } from "./services";
import type { FileError } from "../fileOperation";
import type { SpawnError } from "./types";

const BASE_BLOB_USAGE = "usage: docks-kit plan base-blob <commit> <path>";
const CHECKOUT_STATE_USAGE = "usage: docks-kit plan checkout-state <checkout>";

const MAX_LINKS = 40;

const substituted = (result: ProcessResult): string => result.stdout.replace(/\n+$/, "");

const printError = (line: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${line}\n`);
  });

const runGit = Effect.fn("plan.runGit")(function* (
  args: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", args, {
    ...options,
    encoding: "latin1",
    inheritStderr: true,
  });
  if (result.error) yield* printError(`git: ${result.error.message}`);
  return { result, ok: result.error === undefined && result.status === 0 };
});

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

  yield* Effect.sync(() => {
    process.stderr.write(Buffer.from(`base-blob: ${line}\n`, "latin1"));
  });
  return undefined;
});

interface TreeEntry {
  readonly mode: string;
  readonly oid: string;
}

const treeEntry = Effect.fn("plan.treeEntry")(function* (
  tree: string,
  name: string,
  cwd: string | undefined,
) {
  const listed = yield* runGit(["ls-tree", "-z", "--full-tree", tree], { cwd });
  if (!listed.ok) return 2 as const;

  for (const record of listed.result.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0 || record.slice(tab + 1) !== name) continue;
    const [mode = "", , oid = ""] = record.slice(0, tab).split(" ");
    const entry: TreeEntry = { mode, oid };
    return entry;
  }
  return undefined;
});

type BlobLookup = string | 1 | 2;

const resolveBaseBlob = Effect.fn("plan.resolveBaseBlob")(function* (
  commit: string,
  target: string,
  cwd?: string,
) {
  let root: string | undefined;
  const trees: Array<string> = [];
  let rest = target;
  let links = 0;
  while (rest !== "") {
    let part: string;
    const slash = rest.indexOf("/");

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

export const baseBlobSync = (cwd: string, commit: string, target: string): BlobLookup =>
  Effect.runSync(
    resolveBaseBlob(asBytes(commit), asBytes(target), cwd).pipe(
      Effect.catchTag("SpawnError", (error) =>
        printError(error.message).pipe(Effect.as(2 as const)),
      ),
      Effect.provide(PlanProcess.layer),
    ),
  );

type Listing = ReadonlyArray<string> | 1 | 2;

interface GitFolders {
  folder: string | undefined;
  links: number;
}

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

const quotedPath = (file: string): string =>
  `"${file.replace(/[\\"]/g, "\\$&").replace(/\r/g, "\\r")}"`;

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

        const sub = yield* runGit(["-C", folder, "rev-parse", "--show-toplevel"], { env });
        if (!sub.ok) return 2;
        if (substituted(sub.result) !== file) {
          lines.push(`${name}\tspecial`);
          break;
        }
        const head = yield* runGit(["-C", folder, "rev-parse", "HEAD"], { env });
        if (!head.ok) return 2;
        lines.push(`${name}\tsubmodule\t${substituted(head.result)}`);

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

  return lines.sort();
});

const listCheckout = Effect.fn("plan.listCheckout")(function* (checkout: string) {
  const bytes = yield* argumentBytes([checkout]);
  if (!bytes.ok) {
    yield* printError(`checkout-state: ${bytes.cause}`);
    return 1 as const;
  }
  let folderBytes = bytes.value[0] ?? "";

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
