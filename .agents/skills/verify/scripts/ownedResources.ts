/**
 * The resources of a V6 run that a supervisor must be able to release when the V6 driver (`omp-smoke.ts`) cannot:
 * the owner file, in which the driver records each folder and each process group of its own before it uses it, and
 * the process checks that the driver and the qualifier (`cli/scripts/omp-qualify.ts`) share.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { sep } from "node:path";

/**
 * One record of an owner file: a folder, the id of a process group, or the id of a recorded process group that the
 * driver saw end, so that a supervisor does not signal that id again after the system gives it to another group.
 */
export type OwnedResource =
  | { readonly folder: string }
  | { readonly pgid: number }
  | { readonly ended: number };

/** The argument of the omp worker daemon process. */
const DAEMON_ARGUMENT = "__omp_worker_daemon";
/** The largest `ps` output that a process scan reads; a longer output fails the scan. */
const PS_BUFFER_BYTES = 256 * 1024 * 1024;
/** The interval of the checks that a process or process group is gone. */
const POLL_MS = 50;

/**
 * Appends `resource` as one JSON line to the owner file `file` (mode 0600) and syncs the file to disk, so a
 * supervisor that outlives the caller can read the record before the caller uses the resource.
 */
export function appendOwned(file: string, resource: OwnedResource): void {
  const bytes = Buffer.from(`${JSON.stringify(resource)}\n`);
  const descriptor = openSync(file, "a", 0o600);
  try {
    for (let written = 0; written < bytes.length; ) {
      const count = writeSync(descriptor, bytes, written, bytes.length - written);
      if (count <= 0) throw new Error("the owner file write made no progress");
      written += count;
    }
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The folders and the process groups of the owner file `file` (without the groups that an `ended` record names),
 * and each line that is not a valid record. A missing file has no records: the driver did not record a resource.
 */
export function readOwned(file: string): {
  folders: string[];
  pgids: number[];
  invalid: string[];
} {
  const folders: string[] = [];
  const recorded: number[] = [];
  const ended = new Set<number>();
  const invalid: string[] = [];
  if (!existsSync(file)) return { folders, pgids: recorded, invalid };
  const groupId = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      value = undefined;
    }
    if (typeof value !== "object" || value === null) {
      invalid.push(line);
      continue;
    }
    const folder = "folder" in value ? value.folder : undefined;
    const pgid = "pgid" in value ? groupId(value.pgid) : undefined;
    const end = "ended" in value ? groupId(value.ended) : undefined;
    if (typeof folder === "string" && folder.startsWith(sep)) folders.push(folder);
    else if (pgid !== undefined) recorded.push(pgid);
    else if (end !== undefined) ended.add(end);
    else invalid.push(line);
  }
  return { folders, pgids: recorded.filter((pgid) => !ended.has(pgid)), invalid };
}

/** True when no process of the group `pgid` is left (`kill(-pgid, 0)` fails with ESRCH). */
export function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

/** Resolves true once `ended()` holds, or false after `limitMs`. */
export async function waitUntil(ended: () => boolean, limitMs: number): Promise<boolean> {
  for (let waited = 0; waited < limitMs && !ended(); waited += POLL_MS)
    await new Promise((done) => setTimeout(done, POLL_MS));
  return ended();
}

/**
 * Sends `signal` to each group of `pgids` that is not gone, then SIGKILL after `graceMs`, and waits at most
 * `killWaitMs` more. Returns the groups that did not end.
 */
export async function stopGroups(
  pgids: readonly number[],
  graceMs: number,
  killWaitMs: number,
): Promise<number[]> {
  const send = (signal: NodeJS.Signals): void => {
    for (const pgid of pgids.filter((group) => !groupGone(group)))
      try {
        process.kill(-pgid, signal);
      } catch {
        // The group ended; `groupGone` confirms it.
      }
  };
  const allGone = (): boolean => pgids.every(groupGone);
  send("SIGTERM");
  if (!(await waitUntil(allGone, graceMs))) {
    send("SIGKILL");
    await waitUntil(allGone, killWaitMs);
  }
  return pgids.filter((pgid) => !groupGone(pgid));
}

/**
 * The process ids of the omp worker daemons whose HOME lies in `folder`. omp starts its worker daemon in a new
 * session, so the daemon outlives the omp process and each process group of the run, and it can write into its home
 * again after the folder is removed. `ps axeww` shows the environment of each process of the user on Linux and
 * macOS. A `ps` that fails, or output with a line that does not start with a process id, is a failed scan: the
 * result then gives the reason, never an empty list.
 */
export function workerDaemons(folder: string): { pids: number[] } | { failure: string } {
  // The environment of each process makes the list long, so the buffer is large.
  const listed = spawnSync("ps", ["axeww", "-o", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: PS_BUFFER_BYTES,
  });
  if (listed.status !== 0 || listed.error !== undefined)
    return {
      failure: `ps exited ${String(listed.status)}: ${(listed.stderr || String(listed.error ?? "")).trim()}`,
    };
  const lines = (listed.stdout ?? "").split("\n").filter((line) => line.trim() !== "");
  // The list holds at least the `ps` process itself.
  if (lines.length === 0) return { failure: "ps listed no process" };
  const home = ` HOME=${folder}${sep}`;
  const pids: number[] = [];
  for (const line of lines) {
    const match = /^\s*(\d+)\s/.exec(line);
    if (match === null) return { failure: "ps printed a line without a process id" };
    if (line.includes(` ${DAEMON_ARGUMENT}`) && line.includes(home)) pids.push(Number(match[1]));
  }
  return { pids };
}

/**
 * Stops each omp worker daemon of `folder` and its session group (`stopGroups`). Returns undefined when no daemon
 * is left, or the problem: a failed scan, or the daemons that did not end.
 */
export async function stopWorkerDaemons(
  folder: string,
  graceMs: number,
  killWaitMs: number,
): Promise<string | undefined> {
  const scan = workerDaemons(folder);
  if ("failure" in scan) return `the processes could not be listed: ${scan.failure}`;
  const left = await stopGroups(scan.pids, graceMs, killWaitMs);
  return left.length === 0
    ? undefined
    : `the omp worker daemon(s) ${left.join(", ")} did not end`;
}
