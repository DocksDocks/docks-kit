/**
 * The folder rules of the omp qualification gate (`cli/scripts/omp-qualify.ts`) and the V6 driver (`omp-smoke.ts`):
 * where the gate makes the private talk registry folder of a smoke mode, when two paths name one folder, and when a
 * folder is confirmed gone. The module has no side effect at import.
 */
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import { lstat as lstatAsync } from "node:fs/promises";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { allowedRemovalRoots, removalRootOf } from "../../../../cli/src/scratch/scratch.ts";
import { socketFileName, sunPathFault } from "../../../../cli/talk/transport/endpoint.ts";

/** The name prefix of a private talk registry folder, as the V6 driver makes it when it runs alone. */
const REGISTRY_PREFIX = "dkt-";
/** The largest process id (`PID_MAX_LIMIT` of 64-bit Linux), for the longest socket name in a registry folder. */
const LARGEST_PID = 4_194_304;

/** The roots of a registry folder in the order of the tries, and the refusal of each other root. */
export interface RegistryCandidates {
  readonly candidates: string[];
  /** One `<root> <reason>` line for each root that cannot hold a registry folder. */
  readonly refused: string[];
}

/**
 * The roots in which a registry folder may be made, in the order of the tries: each root of `roots` (the removal
 * roots of the launcher, in its order) but `scratch` (the real path of the kit scratch root), then `scratch`, which
 * is the deepest. A root is refused when the longest talk socket path in a new folder in it does not fit in
 * `sun_path`, when the device of the root or of its governing root cannot be read (`devs` gives the device of each
 * root or the error code of its read), or when it lies on another filesystem than its governing root: the root from
 * which `./docks-kit scratch remove` removes a folder in it, which refuses a folder on another filesystem.
 */
export function registryCandidates(input: {
  readonly roots: readonly string[];
  readonly scratch: string;
  readonly devs: ReadonlyMap<string, bigint | string>;
  readonly platform: NodeJS.Platform;
}): RegistryCandidates {
  const ordered = [
    ...input.roots.filter((root) => root !== input.scratch),
    ...input.roots.filter((root) => root === input.scratch),
  ];
  const candidates: string[] = [];
  const refused: string[] = [];
  for (const root of ordered) {
    const folder = join(root, `${REGISTRY_PREFIX}XXXXXX`);
    if (sunPathFault(join(folder, socketFileName(LARGEST_PID)), input.platform) !== undefined) {
      refused.push(`${root} leaves no room in sun_path for a talk socket path`);
      continue;
    }
    const governing = removalRootOf(folder, input.roots) ?? root;
    const unread = [root, governing].find((path) => typeof input.devs.get(path) !== "bigint");
    if (unread !== undefined) {
      refused.push(`${root} cannot be read (${String(input.devs.get(unread) ?? "no device")})`);
      continue;
    }
    if (input.devs.get(root) !== input.devs.get(governing)) {
      refused.push(
        `${root} is on another filesystem than ${governing}, the root from which ./docks-kit scratch remove removes a folder in it`,
      );
      continue;
    }
    candidates.push(root);
  }
  return { candidates, refused };
}

/** The device of `path`, as a bigint so that no precision is lost. */
function realDev(path: string): bigint {
  return statSync(path, { bigint: true }).dev;
}

/** The error code of a failed file system call, without its message, which names paths. */
function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "no error code";
}

/** The registry folder that `makeRegistryFolder` made in `root`, or why no root holds one. */
export type RegistryFolder =
  | { readonly folder: string; readonly root: string; readonly refused: string[] }
  | { readonly failure: string; readonly refused: string[] };

/** The failure of a `makeRegistryFolder` call whose caller stopped it. */
const STOPPED = "the caller stopped the registry folder step before the folder was made";

/**
 * Makes a private talk registry folder (mode 0700) as `<root>/dkt-XXXXXX`. It reads the removal roots of the
 * launcher for `home` again on each call (`allowedRemovalRoots`, the kit scratch root `scratch`, the temporary
 * root `tmp`), orders and checks them (`registryCandidates`), and makes the folder in the first candidate where
 * `mkdtemp` succeeds, which also proves that the root is a folder that the caller can write and search. Each
 * candidate where the folder cannot be made is refused too. Once `signal` is aborted the call reads nothing more:
 * it checks the signal before the lookup of the roots and after it, and the signal also ends that lookup at its next
 * step, so the synchronous reads after it never run once the caller stopped.
 */
export async function makeRegistryFolder(
  input: {
    readonly home: string;
    readonly scratch: string;
    readonly tmp: string;
    readonly platform: NodeJS.Platform;
    readonly signal?: AbortSignal;
    readonly onReadRoots?: () => void;
  },
  readDev: (path: string) => bigint = realDev,
): Promise<RegistryFolder> {
  // A function, so each check reads the signal again: an abort can come while the lookup of the roots runs.
  const stopped = (): boolean => input.signal?.aborted === true;
  if (stopped()) return { failure: STOPPED, refused: [] };
  input.onReadRoots?.();
  let roots: readonly string[];
  try {
    roots = await Effect.runPromise(
      allowedRemovalRoots(input).pipe(Effect.provide(BunServices.layer)),
      { signal: input.signal },
    );
  } catch (error) {
    return {
      failure: stopped()
        ? STOPPED
        : `the removal roots of the launcher could not be read: ${errorCode(error)}`,
      refused: [],
    };
  }
  if (stopped()) return { failure: STOPPED, refused: [] };
  let scratch = input.scratch;
  try {
    scratch = realpathSync(input.scratch);
  } catch {
    // A missing scratch root is no removal root, so the given path orders nothing.
  }
  const devs = new Map<string, bigint | string>();
  for (const root of roots)
    try {
      devs.set(root, readDev(root));
    } catch (error) {
      devs.set(root, errorCode(error));
    }
  const { candidates, refused } = registryCandidates({
    roots,
    scratch,
    devs,
    platform: input.platform,
  });
  for (const root of candidates)
    try {
      return { folder: mkdtempSync(join(root, REGISTRY_PREFIX)), root, refused };
    } catch (error) {
      refused.push(`${root} the folder cannot be made (${errorCode(error)})`);
    }
  return {
    failure: `no root from which ./docks-kit scratch remove removes holds a registry folder: ${refused.join("; ") || "no root"}`,
    refused,
  };
}

/**
 * The `stat` call that `sameFolder` uses. It asks for bigint device and inode numbers; a substitute can show what a
 * call without that option would compare.
 */
export type FolderStat = (
  path: string,
  options: { readonly bigint: true },
) => { readonly dev: bigint | number; readonly ino: bigint | number };

/**
 * True when `a` and `b` name one folder, also through a link above one of them: the device and inode decide. Both
 * are read as bigint values, as an inode above 2^53 loses its precision as a number.
 */
export function sameFolder(a: string, b: string, stat: FolderStat = statSync): boolean {
  const first = stat(a, { bigint: true });
  const second = stat(b, { bigint: true });
  return first.dev === second.dev && first.ino === second.ino;
}

/**
 * Whether `path` exists, by `lstat`: `absent` only when the lookup fails with `ENOENT`, `present` when it succeeds
 * (with whether it is a directory, not a link to one), and `unconfirmed` for any other failure (such as `EACCES` on a
 * parent folder, with its error code) or for a lookup that does not settle by its cutoff (`late`), so a path that
 * cannot be looked up never counts as removed.
 */
export type PathState =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly directory: boolean }
  | { readonly kind: "unconfirmed"; readonly code: string; readonly late: boolean };

/** The reason of a lookup that did not settle by its cutoff. */
export const LATE_LOOKUP = "the lookup did not end by its cutoff";

/** The longest wait for the check of a folder that a `scratch new` call printed (`folderProblem`). */
export const FOLDER_CHECK_MS = 5_000;

export type PathLstat = (path: string) => Promise<{ isDirectory(): boolean }>;

/**
 * The state of `path` by an asynchronous `lstat` that races `cutoff` (a `Date.now()` value). A lookup that cannot
 * start before `cutoff`, or that is still pending at it, is `unconfirmed` and `late`: a timer settles it while the
 * read runs, so a stalled lookup delays no deadline of the caller. The read may go on; its result no longer counts.
 */
export function pathState(
  path: string,
  cutoff: number,
  lstat: PathLstat = lstatAsync,
): Promise<PathState> {
  const late: PathState = { kind: "unconfirmed", code: LATE_LOOKUP, late: true };
  if (Date.now() >= cutoff) return Promise.resolve(late);
  const { promise, resolve } = Promise.withResolvers<PathState>();
  const timer = setTimeout(() => resolve(late), Math.max(0, cutoff - Date.now()));
  void lstat(path).then(
    (stat) =>
      resolve(Date.now() <= cutoff ? { kind: "present", directory: stat.isDirectory() } : late),
    (error: unknown) => {
      const code =
        error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : "no error code";
      resolve(
        Date.now() > cutoff
          ? late
          : code === "ENOENT"
            ? { kind: "absent" }
            : { kind: "unconfirmed", code, late: false },
      );
    },
  );
  void promise.then(() => clearTimeout(timer));
  return promise;
}

/**
 * The problem of `path` as the folder that a `scratch new` call printed, or undefined when an `lstat` that settles
 * by `cutoff` shows a directory (not a link). The settle of the call only records the path for the cleanup; this
 * bounded check decides whether the folder can be used.
 */
export async function folderProblem(
  path: string,
  cutoff: number,
  lstat: PathLstat = lstatAsync,
): Promise<string | undefined> {
  const state = await pathState(path, cutoff, lstat);
  if (state.kind === "absent") return `${path} does not exist`;
  if (state.kind === "unconfirmed") return `${path} cannot be looked up (${state.code})`;
  return state.directory ? undefined : `${path} is not a directory`;
}
