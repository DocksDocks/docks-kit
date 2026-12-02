/**
 * The process sweep that the V6 driver (`omp-smoke.ts`) and the qualifier (`cli/scripts/omp-qualify.ts`) run
 * before they remove a folder of a run. A process belongs to the run when its environment holds the run marker
 * (`RUN_MARKER`, which each descendant inherits) or when its HOME lies in a folder of the run, as for the omp worker
 * daemon, which starts in a new session. `ps axeww` shows the environment of each process of the user on Linux and
 * macOS. A scan that fails, does not end in time, or prints a line that it cannot read is a failed scan, never an
 * empty one.
 */
import { execFile } from "node:child_process";
import { sep } from "node:path";

/** The variable that carries the run marker of the qualifier. */
export const RUN_MARKER = "DOCKS_KIT_QUALIFY_RUN";

/** What makes a process part of the run: a run marker, or a HOME in one of the folders. */
export interface RunMatch {
  /** A process matches a marker `m` when its marker value is `m` or starts with `m-`. */
  readonly markers: readonly string[];
  readonly folders: readonly string[];
}

/** The largest `ps` output that a scan reads; the environment of each process makes the output long. */
const PS_BUFFER_BYTES = 256 * 1024 * 1024;
/** A `ps` that runs longer than this is a failed scan. */
const SCAN_TIMEOUT_MS = 10_000;
/** The interval of the scans while the sweep waits for processes to end. */
const POLL_MS = 100;
/** One line of `ps -o pid=,stat=,command=`: the process id, the state, and the command with its environment. */
const PS_LINE = /^\s*(\d+)\s+(\S+)\s?(.*)$/;
const MARKER_TOKEN = new RegExp(`(?:^|\\s)${RUN_MARKER}=(\\S+)`);

/** True when the process line `command` belongs to the run of `match`. */
function belongs(command: string, match: RunMatch): boolean {
  const value = MARKER_TOKEN.exec(command)?.[1];
  if (value !== undefined && match.markers.some((marker) => value === marker || value.startsWith(`${marker}-`)))
    return true;
  return match.folders.some(
    (folder) => command.includes(` HOME=${folder}${sep}`) || command.endsWith(` HOME=${folder}`),
  );
}

/**
 * The process ids of the live processes of the run of `match`, without zombies (state `Z`), the calling process,
 * and the `ps` process; or the reason why the scan failed.
 */
export function scanRun(match: RunMatch): Promise<{ pids: number[] } | { failure: string }> {
  return new Promise((done) => {
    const ps = execFile(
      "ps",
      ["axeww", "-o", "pid=,stat=,command="],
      { encoding: "utf8", maxBuffer: PS_BUFFER_BYTES, timeout: SCAN_TIMEOUT_MS, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        if (error !== null) {
          const reason =
            "killed" in error && error.killed
              ? `ps did not end within ${SCAN_TIMEOUT_MS / 1_000} s`
              : `ps failed: ${String(error.message)} ${stderr.trim()}`.trim();
          return done({ failure: reason });
        }
        const lines = stdout.split("\n").filter((line) => line.trim() !== "");
        // The list holds at least the `ps` process itself.
        if (lines.length === 0) return done({ failure: "ps listed no process" });
        const pids: number[] = [];
        for (const line of lines) {
          const parsed = PS_LINE.exec(line);
          if (parsed === null) return done({ failure: "ps printed a line without a process id" });
          const pid = Number(parsed[1]);
          if (pid === process.pid || pid === ps.pid || parsed[2]!.startsWith("Z")) continue;
          if (belongs(parsed[3] ?? "", match)) pids.push(pid);
        }
        done({ pids });
      },
    );
  });
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids)
    try {
      process.kill(pid, signal);
    } catch {
      // The process ended; the next scan confirms it.
    }
}

/**
 * Ends each process of the run of `match`: SIGTERM, then scans until none is left or `graceMs` passed, then SIGKILL
 * to the ones left and scans again for at most `killWaitMs`. Returns undefined after a scan that finds no process,
 * or the problem: a failed scan, or the processes that did not end. The caller then keeps the folders of the run.
 */
export async function sweepRun(
  match: RunMatch,
  graceMs: number,
  killWaitMs: number,
): Promise<string | undefined> {
  let scan = await scanRun(match);
  if ("failure" in scan) return `the processes could not be listed: ${scan.failure}`;
  if (scan.pids.length === 0) return undefined;
  for (const [signal, limitMs] of [
    ["SIGTERM", graceMs],
    ["SIGKILL", killWaitMs],
  ] as const) {
    signalAll(scan.pids, signal);
    const until = Date.now() + limitMs;
    do {
      await new Promise((wait) => setTimeout(wait, POLL_MS));
      scan = await scanRun(match);
      if ("failure" in scan) return `the processes could not be listed: ${scan.failure}`;
      if (scan.pids.length === 0) return undefined;
    } while (Date.now() < until);
  }
  return `the process(es) ${scan.pids.join(", ")} did not end after SIGKILL`;
}
