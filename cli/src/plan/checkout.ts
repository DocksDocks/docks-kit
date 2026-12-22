import path from "node:path";

import { Effect } from "effect";

import { argumentBytes, asBytes, utf8Text, workingFolderBytes } from "./bytes";
import { GIT_ENV, NO_PROGRAMS } from "./gateGit";
import { OBJECT_ID } from "./objectId";
import { PlanFiles, PlanProcess, type ProcessOptions, type ProcessResult } from "./services";
import type { FileError } from "../fileOperation";
import type { SpawnError } from "./types";

const BASE_BLOB_USAGE = "usage: docks-kit plan base-blob <commit> <path>";
const CHECKOUT_STATE_USAGE = "usage: docks-kit plan checkout-state <checkout>";

const MAX_LINKS = 40;
const SYMLINK_BATCH_LIMIT = 64;

export const BLOB_ABSENT = 1 as const;
export const BLOB_FAILED = 2 as const;

const substituted = (result: ProcessResult): string => result.stdout.replace(/\n+$/, "");

const printError = (line: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${line}\n`);
  });

const CHECKOUT_GIT_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(GIT_ENV).filter(([name]) => name !== "GIT_NO_LAZY_FETCH"),
);

const runGit = Effect.fn("plan.runGit")(function* (
  args: ReadonlyArray<string>,
  options: ProcessOptions = {},
) {
  const processes = yield* PlanProcess;
  const result = yield* processes.run("git", [...NO_PROGRAMS, ...args], {
    ...options,
    env: options.env === undefined ? CHECKOUT_GIT_ENV : { ...CHECKOUT_GIT_ENV, ...options.env },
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

export type BlobLookup = string | typeof BLOB_ABSENT | typeof BLOB_FAILED;

function parseTreeListing(stdout: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  for (const record of stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode = "", , oid = ""] = record.slice(0, tab).split(" ");
    entries.set(record.slice(tab + 1), { mode, oid });
  }
  return entries;
}

function parseBatchBlobs(output: string, target: Map<string, string>): void {
  let offset = 0;
  while (offset < output.length) {
    const newline = output.indexOf("\n", offset);
    if (newline < 0) break;
    const header = output.slice(offset, newline);
    offset = newline + 1;
    const parts = header.split(" ");
    if (parts.length !== 3 || parts[1] !== "blob") continue;
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) break;
    target.set(parts[0], output.slice(offset, offset + size));
    offset += size + 1;
  }
}

export interface CommitTreeResolver {
  readonly resolve: (target: string) => Effect.Effect<BlobLookup, SpawnError, PlanProcess>;
}

export function createCommitTreeResolver(commit: string, cwd?: string): CommitTreeResolver {
  let root: string | undefined;
  let rootFailed = false;
  const treeCache = new Map<string, ReadonlyMap<string, TreeEntry>>();
  const linkCache = new Map<string, string>();

  const loadTree = Effect.fn("plan.checkout.loadTree")(function* (tree: string) {
    const cached = treeCache.get(tree);
    if (cached !== undefined) return cached;
    const listed = yield* runGit(["ls-tree", "-z", "--full-tree", tree], { cwd });
    if (!listed.ok) return BLOB_FAILED;
    const parsed = parseTreeListing(listed.result.stdout);
    treeCache.set(tree, parsed);
    return parsed;
  });

  const loadLink = Effect.fn("plan.checkout.loadLink")(function* (
    oid: string,
    treeEntries: ReadonlyMap<string, TreeEntry>,
  ) {
    const cached = linkCache.get(oid);
    if (cached !== undefined) return cached;
    const uncached: Array<string> = [];
    for (const entry of treeEntries.values()) {
      if (entry.mode === "120000" && !linkCache.has(entry.oid)) uncached.push(entry.oid);
    }
    const unique = [...new Set(uncached)];
    if (unique.length > 1 && unique.length <= SYMLINK_BATCH_LIMIT) {
      const batch = yield* runGit(["cat-file", "--batch"], {
        cwd,
        input: Buffer.from(`${unique.join("\n")}\n`, "utf8"),
      });
      if (batch.ok) {
        parseBatchBlobs(batch.result.stdout, linkCache);
        const found = linkCache.get(oid);
        if (found !== undefined) return found;
      }
    }
    const blob = yield* runGit(["cat-file", "blob", oid], { cwd });
    if (!blob.ok) return BLOB_FAILED;
    linkCache.set(oid, blob.result.stdout);
    return blob.result.stdout;
  });

  const resolve = Effect.fn("plan.checkout.resolve")(function* (target: string) {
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
        if (trees.length === 0) return BLOB_ABSENT;
        trees.pop();
        continue;
      }
      if (root === undefined) {
        if (rootFailed) return BLOB_FAILED;
        root = yield* rootTree(commit, cwd);
        if (root === undefined) {
          rootFailed = true;
          return BLOB_FAILED;
        }
      }
      const entries = yield* loadTree(trees.at(-1) ?? root);
      if (entries === BLOB_FAILED) return BLOB_FAILED;
      const entry = entries.get(part);
      if (entry === undefined) return BLOB_ABSENT;
      switch (entry.mode) {
        case "040000":
          trees.push(entry.oid);
          break;
        case "120000": {
          links += 1;
          if (links > MAX_LINKS) return BLOB_ABSENT;
          const linkTarget = yield* loadLink(entry.oid, entries);
          if (linkTarget === BLOB_FAILED) return BLOB_FAILED;
          if (linkTarget === "" || linkTarget.startsWith("/")) return BLOB_ABSENT;
          rest = rest ? `${linkTarget}/${rest}` : linkTarget;
          break;
        }
        case "100644":
        case "100755":
          if (rest) return BLOB_ABSENT;
          return entry.oid;
        default:
          return BLOB_ABSENT;
      }
    }
    return BLOB_ABSENT;
  });

  return { resolve };
}

export const resolveBaseBlobs = Effect.fn("plan.resolveBaseBlobs")(function* (
  commit: string,
  targets: ReadonlyArray<string>,
  cwd?: string,
) {
  const resolver = createCommitTreeResolver(commit, cwd);
  const results = new Map<string, BlobLookup>();
  for (const target of targets) results.set(target, yield* resolver.resolve(target));
  return results;
});

const resolveBaseBlob = Effect.fn("plan.resolveBaseBlob")(function* (
  commit: string,
  target: string,
  cwd?: string,
) {
  return yield* createCommitTreeResolver(commit, cwd).resolve(target);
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
