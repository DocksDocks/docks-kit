/**
 * The process rules of the V6 driver (`omp-smoke.ts`) and the qualifier (`cli/scripts/omp-qualify.ts`). One rule
 * holds for both: they never signal a process group or a process that a list names. A signal goes only to a program
 * that they started, through its child handle, while its exit is not reported, and right after a check that the
 * process is still their child with the start time that it had at spawn (`stopLeader`). A group or a list is only
 * probed: `awaitGroupEmpty` sends signal 0, which only checks, and a sweep (`sweepRun`) waits for the processes of
 * a run to end. Every short subprocess runs through `runBounded`, which stops its work at a deadline and at an
 * output limit and stops the program only under the same rule.
 *
 * A process belongs to a run when its environment holds the run marker (`RUN_MARKER`, which each descendant
 * inherits) or a HOME in a folder of the run, as for the omp worker daemon, which starts in a new session. On Linux
 * the scan reads the environment of each process from `/proc/<pid>/environ` as NUL-separated entries, so an
 * argument that looks like a variable does not count. On other platforms `ps axeww` prints the arguments and the
 * environment as one text, so a line that names the marker or a folder is only a possible member. A scan that
 * fails, does not end in time, or prints a line that it cannot read is a failed scan, never an empty one.
 */
import {
  type ChildProcessByStdio,
  type SpawnOptionsWithStdioTuple,
  spawn,
} from "node:child_process";
import { readFile as readFileAsync } from "node:fs/promises";
import { sep } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isObject, parseJson } from "../../../../cli/src/runtime/jq.ts";

/** The variable that carries the run marker of the qualifier. */
export const RUN_MARKER = "DOCKS_KIT_QUALIFY_RUN";

/** What makes a process part of the run: a run marker, or a HOME in one of the folders. */
export interface RunMatch {
  /** A process matches a marker `m` when its marker value is `m` or starts with `m-`. */
  readonly markers: readonly string[];
  readonly folders: readonly string[];
}

/** The interval of the scans while a sweep waits for the processes of a run to end. */
const POLL_MS = 100;
/** The interval of the probes of a process group and of an exit report. */
const PROBE_MS = 50;
/**
 * The time that a `stop: "leader"` call of `runBounded` keeps after its work, for the identity check, the stop,
 * and the wait for its process group.
 */
export const LEADER_RESERVE_MS = 2_000;
/** An identity read ends this long before the deadline of its stop; a later read sends nothing. */
const IDENTITY_MARGIN_MS = 500;
/** The largest `ps` list that a scan reads. */
const PS_MAX_BYTES = 4 * 1024 * 1024;
/** The largest output of one identity query. */
const IDENTITY_MAX_BYTES = 4_096;
/** The program that reads the parent and the start of a process outside Linux, by absolute path. */
const IDENTITY_PROGRAM = "/bin/ps";
/** One line of `ps -o pid=,stat=,command=`: the process id, the state, and the command with its environment. */
const PS_LINE = /^\s*(\d+)\s+(\S+)\s?(.*)$/;
/** One line of `ps -o pid=,stat=`. */
const PS_SHORT_LINE = /^\s*(\d+)\s+(\S+)\s*$/;
/** Each run marker assignment of a `ps axeww` line, with its value. */
const MARKER_TOKENS = new RegExp(`(?:^|\\s)${RUN_MARKER}=(\\S+)`, "g");

/**
 * A child whose process this module may stop: a Node child process, or a Bun subprocess behind an adapter. `kill`
 * returns true only when the signal was sent.
 */
export interface Leader {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: string | number | null;
  kill(signal: NodeJS.Signals): boolean;
}

/** The start of a process as its identity check reads it, or why it could not be read. */
export type ProcessStart = { readonly start: string } | { readonly failure: string };

/** What `stopLeader` sent (`no signal`, `SIGTERM`, `SIGKILL`, or `SIGTERM and SIGKILL`), and whether the exit came. */
export interface StopReport {
  readonly sent: string;
  readonly exited: boolean;
  readonly reason?: string;
}

/** The identity of a process: its parent and its start. */
interface Identity {
  readonly parent: number;
  readonly start: string;
  /** The state letter of `/proc/<pid>/stat` on Linux. */
  readonly state?: string;
  /** The virtual memory size of `/proc/<pid>/stat` on Linux: 0 once an exiting process released its memory. */
  readonly vsize?: string;
}

/**
 * Where an identity check reads: the platform, the identity program outside Linux, and the reader of `/proc` on
 * Linux (by default an asynchronous read, which a test can replace by one that never settles).
 */
interface IdentitySource {
  readonly platform?: NodeJS.Platform | undefined;
  readonly identityProgram?: string | undefined;
  readonly readFile?: ProcReader | undefined;
}

/**
 * Reads a file below `/proc`; a test can give another reader. The scan awaits each read, so a timer can settle the
 * scan at its cutoff while a read is slow.
 */
export type ProcReader = (path: string) => Buffer | string | Promise<Buffer | string>;

/** The error code of a failed call, without its message. */
function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "no error code";
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, Math.max(0, ms));
  return promise;
}

/**
 * `work`, or `late` once `cutoff` passes while `work` is pending. `cutoff` is read again every `PROBE_MS`, so a
 * lowered cutoff also ends the wait. The read behind `work` may go on; its result no longer counts.
 */
function settleBy<T>(work: Promise<T>, cutoff: () => number, late: T): Promise<T> {
  const { promise, resolve } = Promise.withResolvers<T>();
  const check = (): void => {
    if (Date.now() >= cutoff()) resolve(late);
  };
  const timer = setTimeout(check, Math.max(0, cutoff() - Date.now()));
  const watch = setInterval(check, PROBE_MS);
  void work.then(resolve, () => resolve(late));
  void promise.finally(() => {
    clearTimeout(timer);
    clearInterval(watch);
  });
  return promise;
}

/** The fields of `/proc/<pid>/stat` after the command name, which can hold spaces and parentheses. */
function statFields(text: string): string[] | undefined {
  const end = text.lastIndexOf(")");
  return end < 0
    ? undefined
    : text
        .slice(end + 1)
        .trim()
        .split(/\s+/);
}

/** The parent (field 4) and the start in clock ticks (field 22) of `/proc/<pid>/stat`, or the read failure. */
async function procIdentity(
  pid: number,
  readFile: ProcReader,
): Promise<Identity | { readonly failure: string; readonly code?: string }> {
  let text: string;
  try {
    text = (await readFile(`/proc/${String(pid)}/stat`)).toString();
  } catch (error) {
    const code = errorCode(error);
    return { failure: `/proc/${String(pid)}/stat cannot be read (${code})`, code };
  }
  const fields = statFields(text);
  const parent = Number(fields?.[1]);
  const start = fields?.[19];
  if (!Number.isInteger(parent) || start === undefined || !/^\d+$/.test(start))
    return { failure: `/proc/${String(pid)}/stat has no parent or start` };
  return { parent, start, state: fields?.[0] ?? "", vsize: fields?.[20] ?? "" };
}

/** The longest parent chain that a scan follows; a longer one counts as reaching this program. */
const MAX_PARENT_STEPS = 1_024;

/**
 * True when an unreadable process of this user with the parent `parent` counts as a possible member of the run of
 * `match`: its parent chain (`/proc/<pid>/stat` field 4, up to pid 1) reaches this program, or a NUL-separated
 * argument of its `/proc/<pid>/cmdline` is a folder of the run, lies below one, or contains a marker. A failed read
 * of a `stat` in the chain, a chain over `MAX_PARENT_STEPS` steps, or a failed `cmdline` read counts too; a process
 * whose own `cmdline` is gone (`ENOENT`, `ESRCH`) ended and does not count.
 */
async function tracedToRun(
  pid: number,
  parent: number,
  match: RunMatch,
  readFile: ProcReader,
): Promise<boolean> {
  let current = parent;
  for (let step = 0; current > 1; step += 1) {
    if (current === process.pid || step >= MAX_PARENT_STEPS) return true;
    const ancestor = await procIdentity(current, readFile);
    if ("failure" in ancestor) return true;
    current = ancestor.parent;
  }
  let cmdline: string;
  try {
    cmdline = (await readFile(`/proc/${String(pid)}/cmdline`)).toString();
  } catch (error) {
    const code = errorCode(error);
    return code !== "ENOENT" && code !== "ESRCH";
  }
  return cmdline
    .split("\0")
    .some(
      (argument) =>
        match.markers.some((marker) => argument.includes(marker)) ||
        match.folders.some(
          (folder) => argument === folder || argument.startsWith(`${folder}${sep}`),
        ),
    );
}

/** The failure of a Linux identity read that did not settle by its cutoff. */
const LATE_IDENTITY = "the identity read did not end by its cutoff";

/**
 * Reads the parent and the start of `pid` until `cutoff`: on Linux from `/proc/<pid>/stat` with the asynchronous
 * reader of `source`, raced against `cutoff`, elsewhere with `<identityProgram> -o ppid=,lstart= -p <pid>`
 * (`identityProgramRead`). `cutoff` is read again while the read runs, so a lowered deadline also ends a read that
 * already started. A read that cannot start before `cutoff`, that does not settle by it, or that ends after it is a
 * failure, so a late identity never authorizes a signal.
 */
async function readIdentity(
  pid: number,
  source: IdentitySource,
  cutoff: () => number,
): Promise<Identity | { readonly failure: string }> {
  if (Date.now() >= cutoff())
    return { failure: "no time was left for the identity read before its deadline" };
  const identity =
    (source.platform ?? process.platform) === "linux"
      ? await settleBy(procIdentity(pid, source.readFile ?? readProcFile), cutoff, {
          failure: LATE_IDENTITY,
        })
      : await identityProgramRead(pid, source.identityProgram ?? IDENTITY_PROGRAM, cutoff);
  if (!("failure" in identity) && Date.now() > cutoff())
    return { failure: "the identity read ended after its deadline" };
  return identity;
}

/**
 * The parent and the start of `pid` from `<program> -o ppid=,lstart= -p <pid>`, through `startBounded`
 * (`stop: "none"`) until `cutoff`. A watch reads `cutoff` every `PROBE_MS` and stops the query (`abort`) once a
 * lowered cutoff has passed: the query then settles at once as a failure, and it sends no signal.
 */
async function identityProgramRead(
  pid: number,
  program: string,
  cutoff: () => number,
): Promise<Identity | { readonly failure: string }> {
  const run = startBounded({
    program,
    argv: ["-o", "ppid=,lstart=", "-p", String(pid)],
    env: process.env,
    deadline: cutoff(),
    reserveMs: 0,
    maxBytes: IDENTITY_MAX_BYTES,
    stop: "none",
  });
  const watch = setInterval(() => {
    if (Date.now() >= cutoff()) run.abort(cutoff());
  }, PROBE_MS);
  let result: BoundedResult;
  try {
    result = await run.settled;
  } finally {
    clearInterval(watch);
  }
  if (!result.ok) return { failure: `${program} ${result.failure}` };
  if (result.code !== 0) {
    const stderr = result.stderr.trim();
    return {
      failure: `${program} exited ${String(result.code ?? result.signal)}${stderr ? `: ${stderr}` : ""}`,
    };
  }
  const parsed = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(result.stdout.trim());
  if (parsed === null) return { failure: `${program} printed no parent and start` };
  return { parent: Number(parsed[1]), start: parsed[2] };
}

/**
 * A deadline as a `Date.now()` value, or a function that reads it each time, for a deadline that a caller can lower
 * while the wait runs (`BoundedRun.abort`).
 */
export type Deadline = number | (() => number);

/** The function that reads `deadline` each time. */
function deadlineReader(deadline: Deadline): () => number {
  return typeof deadline === "number" ? () => deadline : deadline;
}

/**
 * Records the start of the process of `child` right after its spawn, for the identity check of `stopLeader`. The
 * process must be a child of this program. Outside Linux the read runs the identity program until `deadline`
 * minus the identity margin; a lowered `deadline` function also ends a read that already runs.
 */
export async function recordStart(
  child: Leader,
  options: IdentitySource & { readonly deadline: Deadline },
): Promise<ProcessStart> {
  const pid = child.pid;
  if (pid === undefined) return { failure: "the process did not start" };
  const deadline = deadlineReader(options.deadline);
  const identity = await readIdentity(pid, options, () => deadline() - IDENTITY_MARGIN_MS);
  if ("failure" in identity) return identity;
  if (identity.parent !== process.pid)
    return {
      failure: `the process ${String(pid)} has the parent ${String(identity.parent)}, not this program`,
    };
  return { start: identity.start };
}

/** True when the exit of `child` is reported, so its process id can belong to another process now. */
function reported(child: Leader): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** The problem of the identity of `child`, or undefined when it is still the child with the recorded start. */
async function identityProblem(
  child: Leader,
  start: ProcessStart,
  source: IdentitySource,
  deadline: () => number,
): Promise<string | undefined> {
  if ("failure" in start) return `the start of the process was not recorded: ${start.failure}`;
  const pid = child.pid;
  if (pid === undefined) return "the process did not start";
  const identity = await readIdentity(pid, source, () => deadline() - IDENTITY_MARGIN_MS);
  if ("failure" in identity) return `the identity check failed: ${identity.failure}`;
  if (identity.parent !== process.pid)
    return `the process ${String(pid)} has the parent ${String(identity.parent)}, not this program`;
  if (identity.start !== start.start)
    return `the process ${String(pid)} has the start ${identity.start}, not ${start.start}`;
  return undefined;
}

function sentText(sent: readonly NodeJS.Signals[]): string {
  return sent.length === 0 ? "no signal" : sent.join(" and ");
}

/** Resolves true once the exit of `child` is reported, or false at `until`, which it reads before each probe. */
async function awaitExitReport(child: Leader, until: () => number): Promise<boolean> {
  while (!reported(child)) {
    if (Date.now() >= until()) return false;
    await sleep(Math.min(PROBE_MS, until() - Date.now()));
  }
  return true;
}

/**
 * Stops the process of `child` with `signals` in order (`["SIGKILL"]` or `["SIGTERM", "SIGKILL"]`), never its
 * process group. Right before each signal it requires that the exit of the child is not reported and that the
 * process still has this program as its parent and the recorded start; otherwise it sends nothing more. A signal
 * counts as sent only when the child handle accepts it (`kill` returns true). After a signal it waits for the exit
 * report: up to `graceMs` before the next signal, up to `deadline` after the last. A `deadline` function is read
 * again at each step, so a lowered deadline also shortens a stop that already started.
 */
export async function stopLeader(
  options: IdentitySource & {
    readonly child: Leader;
    readonly start: ProcessStart;
    readonly signals: readonly ("SIGTERM" | "SIGKILL")[];
    readonly graceMs: number;
    readonly deadline: Deadline;
  },
): Promise<StopReport> {
  const { child, signals } = options;
  const deadline = deadlineReader(options.deadline);
  const sent: NodeJS.Signals[] = [];
  for (const [index, signal] of signals.entries()) {
    if (reported(child)) return { sent: sentText(sent), exited: true };
    const problem = await identityProblem(child, options.start, options, deadline);
    if (reported(child)) return { sent: sentText(sent), exited: true };
    if (problem !== undefined) return { sent: sentText(sent), exited: false, reason: problem };
    // The identity result counts only up to its cutoff: a pause between the read and the signal sends nothing.
    if (Date.now() > deadline() - IDENTITY_MARGIN_MS)
      return {
        sent: sentText(sent),
        exited: false,
        reason: "the identity check ended after its cutoff, so no signal was sent",
      };
    if (!child.kill(signal))
      return {
        sent: sentText(sent),
        exited: reported(child),
        reason: `the child handle did not send ${signal}`,
      };
    sent.push(signal);
    const graceEnd = Date.now() + options.graceMs;
    const until =
      index < signals.length - 1 ? (): number => Math.min(graceEnd, deadline()) : deadline;
    if (await awaitExitReport(child, until)) return { sent: sentText(sent), exited: true };
  }
  return {
    sent: sentText(sent),
    exited: false,
    reason: `the process did not report its exit after ${sentText(sent)}`,
  };
}

/**
 * True when no process of the group `pgid` is left now: signal 0 only checks, and ESRCH means none. For a caller that
 * needs only a current observation, not a proof within a deadline.
 */
export function groupEmptyNow(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

/**
 * Resolves true once the process group `pgid` is empty, or false at `deadline`. It sends no signal. The clock is
 * checked before each probe and at the success decision, so a group that first clears after `deadline` is false. A
 * `deadline` function is read again before each probe, so a lowered deadline ends a wait that already started.
 */
export async function awaitGroupEmpty(pgid: number, deadline: Deadline): Promise<boolean> {
  const by = deadlineReader(deadline);
  for (;;) {
    if (Date.now() > by()) return false;
    if (groupEmptyNow(pgid)) return Date.now() <= by();
    await sleep(Math.min(PROBE_MS, by() - Date.now()));
  }
}

/**
 * An incremental UTF-8 decoder of one output stream: each call with a chunk returns the text it completes, and the
 * call without a chunk returns the rest. A character whose bytes come in two chunks is decoded whole.
 */
export function utf8Decoder(): (chunk?: Buffer) => string {
  const decoder = new StringDecoder("utf8");
  return (chunk) => (chunk === undefined ? decoder.end() : decoder.write(chunk));
}

type BoundedSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">,
) => ChildProcessByStdio<null, Readable, Readable>;

/** One short subprocess for `runBounded`. */
export interface BoundedCall extends IdentitySource {
  readonly program: string;
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** The end of the whole call, the stop and the group wait included. */
  readonly deadline: number;
  /** The time before `deadline` at which the work stops; a call without it left does not start. */
  readonly reserveMs: number;
  /** The most output bytes, standard output and standard error together, that the call reads. */
  readonly maxBytes: number;
  /**
   * `leader`: after a late or oversized call, check the identity and send SIGKILL to the program, then wait for
   * its process group. `none` (the identity query itself): record no identity and send nothing.
   */
  readonly stop: "leader" | "none";
  readonly spawnProcess?: BoundedSpawn | undefined;
}

/**
 * The end of a `runBounded` call: its exit and output, or why it failed. `groupEmpty` is the proof of its process
 * group: true only when the runner confirmed by the deadline of the call that the group is empty, or when no process
 * started. A live group, a failed probe, a stop that was not verified, and a group wait that a lowered deadline cut
 * short all give false. A `stop: "none"` call does not wait for its group, so it gives false once a process started.
 */
export type BoundedResult =
  | {
      readonly ok: true;
      readonly pid: number | undefined;
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly groupEmpty: boolean;
    }
  | {
      readonly ok: false;
      readonly pid: number | undefined;
      readonly failure: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly groupEmpty: boolean;
    };

/** A started `runBounded` call: its result, and the stop of its caller (`abort`), which a cleanup uses. */
export interface BoundedRun {
  readonly settled: Promise<BoundedResult>;
  /**
   * Ends the work now, as a late call (`stopped by its caller`), and lowers the deadline of the call to `deadline`
   * when that is earlier. The work, the identity check and SIGKILL with `stop: "leader"`, and the group wait all read
   * that one deadline, so an abort also shortens a stop or a group wait that already runs.
   */
  readonly abort: (deadline: number) => void;
}

/** Runs one short subprocess as `runBounded` does and returns it at once, so a caller can stop it (`abort`). */
export function startBounded(call: BoundedCall): BoundedRun {
  const aborted = Promise.withResolvers<number>();
  return {
    settled: boundedRun(call, aborted.promise),
    abort: (deadline) => aborted.resolve(deadline),
  };
}

/**
 * Runs one short subprocess in its own process group, and sends no signal that the call did not ask for. The
 * work ends at the close of its output, at `deadline - reserveMs` (`timed out`), or after `maxBytes`
 * (`output over <n> bytes`); a close that the runner reads only after `deadline - reserveMs` is late too. The output
 * is decoded as UTF-8 across chunks (`utf8Decoder`). With `stop: "leader"`, a late or oversized call gets the
 * identity check and SIGKILL (`stopLeader`); an identity read not done by `deadline` minus the identity margin sends
 * nothing (`stop not verified`). Then the call waits until `deadline` for its process group to be empty, also after
 * a normal end; a process left, or a group that first clears after `deadline`, fails the call. The result carries
 * the proof of the group (`groupEmpty`).
 */
export function runBounded(call: BoundedCall): Promise<BoundedResult> {
  return startBounded(call).settled;
}

async function boundedRun(call: BoundedCall, abort: Promise<number>): Promise<BoundedResult> {
  const workEnd = call.deadline - call.reserveMs;
  if (Date.now() >= workEnd)
    return {
      ok: false,
      pid: undefined,
      failure: "not started: no time was left before its deadline",
      stdout: "",
      stderr: "",
      groupEmpty: true,
    };
  const child = (call.spawnProcess ?? spawn)(call.program, call.argv, {
    ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
    env: call.env ?? process.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = child.pid;
  // One deadline for the work, the start record, the stop, and the group wait. `abort` lowers it while any of them
  // runs, and each one reads it again (`by`), so a stop of the caller also shortens an identity query or a group wait
  // that already started.
  let deadline = call.deadline;
  const by = (): number => deadline;
  const start =
    call.stop === "leader" && pid !== undefined
      ? recordStart(child, { ...call, deadline: by })
      : undefined;
  const decoders = { stdout: utf8Decoder(), stderr: utf8Decoder() };
  let stdout = "";
  let stderr = "";
  let bytes = 0;
  let closed: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let startError: Error | undefined;
  let ignoringStreamErrors = false;
  const ended = Promise.withResolvers<"closed" | "late" | "over" | "error" | "aborted">();
  void abort.then((stopBy) => {
    deadline = Math.min(deadline, stopBy);
    ended.resolve("aborted");
  });
  const onStreamError = (error: Error): void => {
    if (ignoringStreamErrors) return;
    startError ??= error;
    ended.resolve("error");
  };
  const read =
    (stream: "stdout" | "stderr") =>
    (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > call.maxBytes) {
        ignoringStreamErrors = true;
        child.stdout.destroy();
        child.stderr.destroy();
        return ended.resolve("over");
      }
      if (stream === "stdout") stdout += decoders.stdout(chunk);
      else stderr += decoders.stderr(chunk);
    };
  child.stdout.on("error", onStreamError);
  child.stderr.on("error", onStreamError);
  child.stdout.on("data", read("stdout"));
  child.stderr.on("data", read("stderr"));
  child.on("error", (error) => {
    startError = error;
    ended.resolve("error");
  });
  child.on("close", (code, signal) => {
    closed = { code, signal };
    ended.resolve("closed");
  });
  // After a stall of the event loop the timer and the close can be due together; the check phase runs after the
  // pending output and close events, so a call that ended in time is not judged late.
  const timer = setTimeout(
    () => setImmediate(() => ended.resolve("late")),
    Math.max(0, workEnd - Date.now()),
  );
  let settled: "closed" | "late" | "over" | "error" | "aborted";
  try {
    settled = await ended.promise;
  } finally {
    clearTimeout(timer);
  }
  // A close that the event loop delivers only after the end of the work is no proof in time.
  const end =
    settled === "closed"
      ? startError !== undefined
        ? "error"
        : Date.now() > workEnd
          ? "late"
          : "closed"
      : settled;
  stdout += decoders.stdout();
  stderr += decoders.stderr();
  const release = (): void => {
    ignoringStreamErrors = true;
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  };
  if (pid === undefined) {
    release();
    return {
      ok: false,
      pid,
      failure: `could not start: ${startError?.message ?? "no process"}`,
      stdout,
      stderr,
      groupEmpty: true,
    };
  }
  if (end === "closed" && closed !== undefined) {
    const exit = {
      ok: true,
      pid,
      code: closed.code,
      signal: closed.signal,
      stdout,
      stderr,
    } as const;
    if (call.stop === "none") return { ...exit, groupEmpty: false };
    if (await awaitGroupEmpty(pid, by)) return { ...exit, groupEmpty: true };
    release();
    return {
      ok: false,
      pid,
      failure: "the process group was not confirmed empty after its program ended",
      stdout,
      stderr,
      groupEmpty: false,
    };
  }
  const base =
    end === "over"
      ? `output over ${String(call.maxBytes)} bytes`
      : end === "error"
        ? `failed: ${startError?.message ?? "no message"}`
        : end === "aborted"
          ? "stopped by its caller"
          : "timed out";
  if (start === undefined) {
    release();
    return { ok: false, pid, failure: base, stdout, stderr, groupEmpty: false };
  }
  const stop = await stopLeader({
    ...call,
    child,
    start: await start,
    signals: ["SIGKILL"],
    graceMs: 0,
    deadline: by,
  });
  release();
  if (!stop.exited)
    return {
      ok: false,
      pid,
      failure: `${base}; stop not verified: ${stop.reason ?? "no reason"}; the runner sent ${stop.sent}`,
      stdout,
      stderr,
      groupEmpty: false,
    };
  const empty = await awaitGroupEmpty(pid, by);
  return {
    ok: false,
    pid,
    failure: `${base}; the runner sent ${stop.sent}${empty ? "" : "; the process group was not confirmed empty by its deadline"}`,
    stdout,
    stderr,
    groupEmpty: empty,
  };
}

/**
 * True when the process line `command` of `ps axeww` names the run of `match`: one of its run marker assignments
 * (an argument can hold another one before the environment entry) has a marker of the run, or a field
 * `HOME=<folder>` ends at a field boundary or goes on below the folder.
 */
function namesRun(command: string, match: RunMatch): boolean {
  for (const token of command.matchAll(MARKER_TOKENS)) {
    const value = token[1];
    if (match.markers.some((marker) => value === marker || value.startsWith(`${marker}-`)))
      return true;
  }
  return match.folders.some((folder) => {
    const field = `HOME=${folder}`;
    for (let at = command.indexOf(field); at >= 0; at = command.indexOf(field, at + 1)) {
      const before = at === 0 ? " " : command[at - 1];
      const after = command[at + field.length];
      if (/\s/.test(before) && (after === undefined || after === sep || /\s/.test(after)))
        return true;
    }
    return false;
  });
}

/** True when one NUL-separated environment entry is the marker of the run or a HOME in a folder of the run. */
function memberEntry(entry: string, match: RunMatch): boolean {
  const marker = `${RUN_MARKER}=`;
  if (entry.startsWith(marker)) {
    const value = entry.slice(marker.length);
    return match.markers.some((each) => value === each || value.startsWith(`${each}-`));
  }
  if (!entry.startsWith("HOME=")) return false;
  const home = entry.slice("HOME=".length);
  return match.folders.some((folder) => home === folder || home.startsWith(`${folder}${sep}`));
}

/** The real and effective user ids of `/proc/<pid>/status`. */
async function procUsers(pid: number, readFile: ProcReader): Promise<number[] | undefined> {
  const line = (await readFile(`/proc/${String(pid)}/status`))
    .toString()
    .split("\n")
    .find((each) => each.startsWith("Uid:"));
  return line?.slice("Uid:".length).trim().split(/\s+/).slice(0, 2).map(Number);
}

/** The members of a run that one scan found. */
export type ScanResult =
  | { readonly confirmed: number[]; readonly possible: number[] }
  | { readonly failure: string };

/**
 * One scan of the processes of the run of `match`, without zombies (state `Z`), the calling process, and the `ps`
 * process. The whole scan races its cutoff: the `ps` list runs through `runBounded` with its work ending at `cutoff`
 * (the stop of a late `ps` has `LEADER_RESERVE_MS` after it), each `/proc` read is awaited, and a scan not done by
 * `cutoff` fails (`the scan did not end by its cutoff`), also while a read is slow. When the cutoff comes while the
 * `ps` list still runs, the scan waits for the stop of its runner, inside that reserve, and adds the result of the
 * runner to the failure, so no `ps` process stays without a report. On Linux (`ps axww -o pid=,stat=`) a process
 * whose `/proc` environment holds the marker or a HOME in a folder is confirmed, whoever owns it. Only when the
 * environment cannot be read (`EACCES`, `EPERM`) does the scan read `/proc/<pid>/status` and skip a process whose
 * real and effective ids are not this user's (real or effective id). Such a process of this user that started no
 * earlier than this program is possible only when its parent chain reaches this program or its command line names a
 * folder or a marker (`tracedToRun`); a failed read of its `stat` counts too. A process that ended (`ENOENT`,
 * `ESRCH`) is skipped; another error fails the scan. Elsewhere (`ps axeww -o pid=,stat=,command=`) a line that names
 * the marker or a folder is possible.
 */
export async function scanRun(
  match: RunMatch,
  cutoff: number,
  platform: NodeJS.Platform = process.platform,
  readFile: ProcReader = readProcFile,
  spawnProcess: BoundedSpawn = spawn,
): Promise<ScanResult> {
  const linux = platform === "linux";
  const listed = runBounded({
    program: "ps",
    argv: linux ? ["axww", "-o", "pid=,stat="] : ["axeww", "-o", "pid=,stat=,command="],
    env: process.env,
    deadline: cutoff + LEADER_RESERVE_MS,
    reserveMs: LEADER_RESERVE_MS,
    maxBytes: PS_MAX_BYTES,
    stop: "leader",
    platform,
    spawnProcess,
  });
  const concreteFailure: { value?: { readonly failure: string } } = {};
  const timer = Promise.withResolvers<"cutoff">();
  const timeout = setTimeout(() => timer.resolve("cutoff"), Math.max(0, cutoff - Date.now()));
  let result: ScanResult | "cutoff";
  try {
    result = await Promise.race([
      scanWork(listed, match, cutoff, linux, readFile, concreteFailure),
      timer.promise,
    ]);
  } finally {
    clearTimeout(timeout);
  }
  if (result === "cutoff") {
    if (concreteFailure.value !== undefined) return concreteFailure.value;
    // The runner ends a late `ps` list within its stop reserve; its result is part of the failure.
    const ps = await listed;
    if (!ps.ok) return { failure: `${LATE_SCAN}; ps ${ps.failure}` };
    if (ps.code !== 0)
      return {
        failure:
          `${LATE_SCAN}; ps failed: exit ${String(ps.code ?? ps.signal)} ${ps.stderr.trim()}`.trim(),
      };
    return { failure: LATE_SCAN };
  }
  return "failure" in result || Date.now() <= cutoff ? result : { failure: LATE_SCAN };
}

/** The failure of a scan that did not end by its cutoff. */
const LATE_SCAN = "the scan did not end by its cutoff";

/** Reads a file below `/proc` without blocking the event loop. */
function readProcFile(path: string): Promise<Buffer> {
  return readFileAsync(path);
}

const PROC_SCAN_CONCURRENCY = 32;

type PidScanOutcome = "skip" | "confirmed" | "possible" | { readonly failure: string };

async function inspectLinuxPid(
  pid: number,
  match: RunMatch,
  ownStart: bigint,
  users: ReadonlyArray<number | undefined>,
  readFile: ProcReader,
): Promise<PidScanOutcome> {
  // A readable environment decides alone. The user ids of `status`, and then `stat` and `cmdline`, count only when
  // that environment cannot be read.
  let environ: string;
  try {
    environ = (await readFile(`/proc/${String(pid)}/environ`)).toString();
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ESRCH") return "skip";
    if (code !== "EACCES" && code !== "EPERM")
      return { failure: `/proc/${String(pid)}/environ cannot be read (${code})` };
    let ids: number[] | undefined;
    try {
      ids = await procUsers(pid, readFile);
    } catch (statusError) {
      const statusCode = errorCode(statusError);
      if (statusCode === "ENOENT" || statusCode === "ESRCH") return "skip";
      return { failure: `/proc/${String(pid)}/status cannot be read (${statusCode})` };
    }
    if (ids?.some((id) => users.includes(id)) !== true) return "skip";
    const identity = await procIdentity(pid, readFile);
    if ("failure" in identity) {
      return identity.code !== "ENOENT" && identity.code !== "ESRCH" ? "possible" : "skip";
    }
    // A process that ends while the scan runs has released its memory (`vsize` 0) or is a zombie; its environment
    // can no longer be read, and it runs no code.
    if (identity.state === "Z" || identity.state === "X" || identity.vsize === "0") return "skip";
    if (
      BigInt(identity.start) >= ownStart &&
      (await tracedToRun(pid, identity.parent, match, readFile))
    )
      return "possible";
    return "skip";
  }
  return environ.split("\0").some((entry) => memberEntry(entry, match)) ? "confirmed" : "skip";
}

/** The work of `scanRun`: the `ps` list `listing` and the reads of each process, which stop at `cutoff`. */
async function scanWork(
  listing: Promise<BoundedResult>,
  match: RunMatch,
  cutoff: number,
  linux: boolean,
  readFile: ProcReader,
  concreteFailure: { value?: { readonly failure: string } },
): Promise<ScanResult> {
  const late: ScanResult = { failure: LATE_SCAN };
  const listed = await listing;
  if (!listed.ok) return { failure: `ps ${listed.failure}` };
  if (listed.code !== 0)
    return {
      failure:
        `ps failed: exit ${String(listed.code ?? listed.signal)} ${listed.stderr.trim()}`.trim(),
    };
  const lines = listed.stdout.split("\n").filter((line) => line.trim() !== "");
  // The list holds at least the `ps` process itself.
  if (lines.length === 0) return { failure: "ps listed no process" };
  const confirmed: number[] = [];
  const possible: number[] = [];
  const own = linux ? await procIdentity(process.pid, readFile) : undefined;
  if (own !== undefined && "failure" in own) return { failure: own.failure };
  const users = [process.getuid?.(), process.geteuid?.()];
  const pids: number[] = [];
  for (const line of lines) {
    // The scan stops at its cutoff between processes; `scanRun` also settles it while a read is slow.
    if (Date.now() > cutoff) return late;
    const parsed = (linux ? PS_SHORT_LINE : PS_LINE).exec(line);
    if (parsed === null) return { failure: "ps printed a line without a process id" };
    const pid = Number(parsed[1]);
    if (pid === process.pid || pid === listed.pid || parsed[2].startsWith("Z")) continue;
    if (!linux) {
      if (namesRun(parsed[3] ?? "", match)) possible.push(pid);
      continue;
    }
    pids.push(pid);
  }
  if (!linux || own === undefined) return Date.now() > cutoff ? late : { confirmed, possible };
  const ownStart = BigInt(own.start);
  const outcomes: Array<PidScanOutcome | undefined> = Array.from({ length: pids.length });
  let next = 0;
  let stopEarly = false;
  let earliestFailure = pids.length;
  let resolvedPrefix = 0;
  const earlyDone = Promise.withResolvers<ScanResult>();
  const advancePrefix = (): void => {
    while (resolvedPrefix < pids.length) {
      const outcome = outcomes[resolvedPrefix];
      if (outcome === undefined) return;
      if (typeof outcome === "object") {
        earlyDone.resolve(outcome);
        return;
      }
      resolvedPrefix += 1;
    }
  };
  const worker = async (): Promise<void> => {
    while (!stopEarly && next < pids.length) {
      if (Date.now() > cutoff) {
        stopEarly = true;
        return;
      }
      const index = next++;
      const outcome = await inspectLinuxPid(pids[index], match, ownStart, users, readFile);
      outcomes[index] = outcome;
      if (typeof outcome === "object") {
        if (index < earliestFailure) {
          earliestFailure = index;
          concreteFailure.value = outcome;
        }
        stopEarly = true;
      }
      advancePrefix();
    }
  };
  const allWorkers = Promise.all(
    Array.from({ length: Math.min(PROC_SCAN_CONCURRENCY, pids.length) }, worker),
  ).then((): ScanResult => {
    if (earliestFailure < pids.length) {
      const failure = outcomes[earliestFailure];
      if (typeof failure === "object") return failure;
    }
    if (Date.now() > cutoff) return late;
    for (let index = 0; index < pids.length; index += 1) {
      const outcome = outcomes[index];
      if (outcome === undefined) return late;
      if (typeof outcome === "object") return outcome;
      if (outcome === "confirmed") confirmed.push(pids[index]);
      else if (outcome === "possible") possible.push(pids[index]);
    }
    return Date.now() > cutoff ? late : { confirmed, possible };
  });
  return Promise.race([earlyDone.promise, allWorkers]);
}

/** The problem of the processes of a scan that did not end by the sweep cutoff. */
function notEnded(scan: { readonly confirmed: number[]; readonly possible: number[] }): string {
  const problems = [
    ...(scan.confirmed.length === 0
      ? []
      : [`the process(es) ${scan.confirmed.join(", ")} of the run did not end`]),
    ...(scan.possible.length === 0
      ? []
      : [`the process(es) ${scan.possible.join(", ")}, which can belong to the run, did not end`]),
  ];
  return `${problems.join("; ")} by the sweep cutoff; the sweep sent no signal`;
}

/**
 * Waits for the processes of the run of `match` to end, and sends no signal: it scans (`scanRun`) every `POLL_MS`
 * until a scan finds no member and no possible member, or until `cutoff`. In its last `POLL_MS` before the cutoff it
 * scans back to back, without a pause, and a scan that ends by the cutoff counts, so the sweep observes exits up to
 * the cutoff. Only the stop of a `ps` list that runs late takes time after it, `LEADER_RESERVE_MS`, which the caller
 * budgets apart from the cutoff. Returns undefined after an empty scan, or the problem: a failed first scan, or the
 * processes that did not end. A later scan that fails, for example the last one, which the cutoff ends, adds its
 * failure to the processes of the last complete scan. The caller then keeps the folders of the run.
 */
export async function sweepRun(
  match: RunMatch,
  cutoff: number,
  platform: NodeJS.Platform = process.platform,
  readFile: ProcReader = readProcFile,
  spawnProcess: BoundedSpawn = spawn,
): Promise<string | undefined> {
  let last: { readonly confirmed: number[]; readonly possible: number[] } | undefined;
  for (;;) {
    const scan = await scanRun(match, cutoff, platform, readFile, spawnProcess);
    if ("failure" in scan)
      return last === undefined
        ? `the processes could not be listed: ${scan.failure}`
        : `${notEnded(last)}; the next scan failed: ${scan.failure}`;
    if (scan.confirmed.length === 0 && scan.possible.length === 0) return undefined;
    last = scan;
    if (Date.now() >= cutoff) return notEnded(scan);
    if (cutoff - Date.now() > POLL_MS) await sleep(POLL_MS);
    if (Date.now() >= cutoff) return notEnded(scan);
  }
}

/** One unit of an `omp ps list --all --json` listing: its id, its state, and its hold policy. */
export interface DaemonUnit {
  readonly id: string;
  readonly state: string;
  readonly hold: string;
}

/**
 * The units of the omp worker daemon that `<omp> ps stop` must stop (`ids`), every unit of the listing (`units`), and
 * whether the listing names a daemon; or why the listing cannot be read.
 */
export type DaemonUnits =
  | { readonly ids: string[]; readonly units: DaemonUnit[]; readonly daemon: boolean }
  | { readonly failure: string };

/**
 * The unit states of the pinned omp (`DaemonState` in `src/daemon/daemon-types.ts` of omp 19.4.1): a unit in a live
 * state keeps the daemon alive, a unit in an ended state does not.
 */
const LIVE_UNIT_STATES = ["starting", "running", "ready", "restarting", "stopping"];
const ENDED_UNIT_STATES = ["exited", "failed"];
/** The hold policies of the pinned omp (`UnitPolicy.hold`); a `detached` unit does not keep the daemon alive. */
const UNIT_HOLDS = ["leases", "persist", "detached"];
/**
 * The id of a unit as the pinned daemon issues it (`crypto.randomUUID()` in `src/daemon/units.ts`). The pinned
 * `omp ps stop <name>` has no exact-id form: it lists the units again and takes the unit with that id, else the one
 * unit with that key or label (`resolveUnit` in `src/cli/ps-data.ts`). So the cleanup stops only by an id of this
 * form, reads the unit that the stop reports (`stoppedUnitProblem`), and checks each stop against a new listing
 * (`stopProblem`).
 */
const UNIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The unit id form in any letter case, which the key or the label of a unit must not have. */
const UNIT_ID_FORM = new RegExp(UNIT_ID.source, "i");

/**
 * Decodes `omp ps list --all --json` once: each unit of `reports[].units` must have a string id, a known `state`,
 * and a known `policy.hold`, else the listing fails, so a malformed unit never authorizes a stop. A unit whose `key`
 * or `label` has the unit id form fails the listing too, as `omp ps stop <id>` can resolve that id to another unit.
 * The units to stop are those in a live state whose hold is not `detached`; the daemon exits after its idle grace
 * time once no such unit is left and no client is connected. `daemon` is true when the listing names a daemon.
 */
export function daemonUnitsToStop(listJson: string): DaemonUnits {
  const value = parseJson(listJson);
  if (value === undefined) return { failure: "omp ps list printed no JSON" };
  if (!isObject(value) || !Array.isArray(value["reports"]))
    return { failure: "omp ps list printed no reports list" };
  const ids: string[] = [];
  const units: DaemonUnit[] = [];
  for (const report of value["reports"]) {
    if (!isObject(report) || !Array.isArray(report["units"]))
      return { failure: "omp ps list printed a report without a units list" };
    for (const unit of report["units"]) {
      if (!isObject(unit) || typeof unit["id"] !== "string" || !UNIT_ID.test(unit["id"]))
        return { failure: "omp ps list printed a unit without a unit id of the pinned form" };
      const id = unit["id"];
      for (const field of ["key", "label"]) {
        const name = unit[field];
        if (typeof name === "string" && UNIT_ID_FORM.test(name.trim()))
          return {
            failure: `omp ps list printed the unit ${id} with a ${field} of the unit id form, which omp ps stop can resolve to another unit`,
          };
      }
      const state = unit["state"];
      if (typeof state !== "string" || ![...LIVE_UNIT_STATES, ...ENDED_UNIT_STATES].includes(state))
        return { failure: `omp ps list printed the unit ${id} with no known state` };
      const policy = unit["policy"];
      const hold = policy !== undefined && isObject(policy) ? policy["hold"] : undefined;
      if (typeof hold !== "string" || !UNIT_HOLDS.includes(hold))
        return { failure: `omp ps list printed the unit ${id} with no known hold policy` };
      if (!units.some((each) => each.id === id)) units.push({ id, state, hold });
      if (ENDED_UNIT_STATES.includes(state) || hold === "detached") continue;
      if (!ids.includes(id)) ids.push(id);
    }
  }
  const daemon = value["daemon"];
  return { ids, units, daemon: daemon !== null && daemon !== undefined };
}

/**
 * Whether the cleanup may run `omp ps stop <id>` now, by the most recent listing `current` (the first listing, or the
 * listing that followed the previous stop): `stop` when it shows the unit live and not `detached`; `skip` when it
 * shows the unit ended or no longer lists it (the pinned daemon drops a settled module unit from its list); a failure
 * when the unit became `detached`, which the cleanup never stops.
 */
export function stopDecision(
  current: readonly DaemonUnit[],
  id: string,
): "stop" | "skip" | { readonly failure: string } {
  const unit = current.find((each) => each.id === id);
  if (unit === undefined || ENDED_UNIT_STATES.includes(unit.state)) return "skip";
  if (unit.hold === "detached")
    return {
      failure: `the unit ${id} became detached after the first listing, and the cleanup never stops a detached unit`,
    };
  return "stop";
}

/**
 * The problem of the output of `omp ps stop <stopped> --json`, or undefined. The pinned command prints the unit that
 * the daemon stopped (`printUnitResult` in `src/cli/ps-cli.ts`), so a stop that resolved its target by key or label
 * shows another id: the output must be one unit with the id `stopped`, in an ended state, with a known hold policy
 * (`policy.hold`) that is not `detached`. A missing or unknown hold fails, and a field that is not a string fails
 * before its value is formatted.
 */
export function stoppedUnitProblem(stopJson: string, stopped: string): string | undefined {
  const unit = parseJson(stopJson);
  if (unit === undefined || !isObject(unit)) return `omp ps stop ${stopped} --json printed no unit`;
  const id = unit["id"];
  if (typeof id !== "string") return `omp ps stop ${stopped} --json reported no string unit id`;
  if (id !== stopped)
    return `omp ps stop ${stopped} --json reported the unit ${id}, not ${stopped}`;
  const state = unit["state"];
  if (typeof state !== "string") return `omp ps stop ${stopped} --json reported no string state`;
  if (!ENDED_UNIT_STATES.includes(state))
    return `omp ps stop ${stopped} --json reported the state ${state}, not an ended state`;
  const policy = unit["policy"];
  const hold = policy !== undefined && isObject(policy) ? policy["hold"] : undefined;
  if (typeof hold !== "string" || !UNIT_HOLDS.includes(hold))
    return `omp ps stop ${stopped} --json reported no known hold policy`;
  if (hold === "detached") return `omp ps stop ${stopped} --json reported a detached unit`;
  return undefined;
}

/**
 * The problem of the listing `after`, read right after `omp ps stop <stopped>`, against the first listing `before`
 * of the cleanup, or undefined. As the pinned stop can resolve its target by key or label, the cleanup proves after
 * the fact which unit it stopped: `stopped` must be ended and not `detached`, or no longer listed (the pinned daemon
 * drops a module unit, such as `predict`, from its list once it settles: `#settleModule` in `src/daemon/units.ts`);
 * each unit that was `detached` or ended in `before` must be listed with the same state; and no unit that `before`
 * did not list may be stopping or ended. Any difference fails the daemon cleanup, which keeps both folders.
 */
export function stopProblem(
  before: readonly DaemonUnit[],
  after: readonly DaemonUnit[],
  stopped: string,
): string | undefined {
  const now = new Map(after.map((unit) => [unit.id, unit]));
  const target = now.get(stopped);
  if (target !== undefined && !ENDED_UNIT_STATES.includes(target.state))
    return `after omp ps stop ${stopped}, the unit is ${target.state}, not ended`;
  if (target?.hold === "detached")
    return `after omp ps stop ${stopped}, the stopped unit is detached`;
  for (const unit of before) {
    if (unit.hold !== "detached" && !ENDED_UNIT_STATES.includes(unit.state)) continue;
    const later = now.get(unit.id);
    if (later?.state !== unit.state)
      return `after omp ps stop ${stopped}, the unit ${unit.id}, ${unit.hold === "detached" ? "detached" : "ended"} and ${unit.state} in the first listing, is ${later?.state ?? "not listed"}`;
  }
  const listed = new Set(before.map((unit) => unit.id));
  for (const unit of after)
    if (
      !listed.has(unit.id) &&
      (ENDED_UNIT_STATES.includes(unit.state) || unit.state === "stopping")
    )
      return `after omp ps stop ${stopped}, the unit ${unit.id}, which the first listing did not name, is ${unit.state}`;
  return undefined;
}
