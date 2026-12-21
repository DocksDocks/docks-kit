/**
 * A real-time watchdog for a detached child that leads its own process group.
 * It signals the group only while Node has not reported the exit of the
 * child: Node reaps a child in the libuv callback that also emits its `exit`,
 * so before that event the group ID still belongs to the child. As the stop of
 * `exec.ts` does, it sends no later signal after the first `ESRCH`.
 */
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";

import { errnoCode } from "../../src/engine-native/errorText";
import { PROCESS_STOP_GRACE_MS } from "../../src/engine-native/exec";

/** The signal call of `process.kill`, which a test can replace. */
export type Kill = (pid: number, signal: NodeJS.Signals) => void;

/** Signal the group `pid`; false when the group already ended (`ESRCH`); any other error throws. */
function signalGroup(pid: number, signal: NodeJS.Signals, kill: Kill): boolean {
  try {
    kill(-pid, signal);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ESRCH") return false;
    throw error;
  }
}

/**
 * The exit code of `child`. At `deadlineMs` its group gets SIGTERM, which lets
 * a CLI stop its own installer groups; after `graceMs` more, which covers the
 * 3 s interrupt escalation of `exec.ts`, SIGKILL. SIGKILL confirms only the
 * exit of the child itself. Each signal goes only while the child has not
 * exited, and an `ESRCH` ends the watchdog with no later signal. Any other
 * failed signal rejects this wait, so the error reaches the awaited test. The
 * call observes the child before it returns, so a caller starts it before it
 * touches a stream. A failed spawn may leave the pipes absent (EMFILE, ENFILE)
 * or set them up (ENOENT); either way its `error` rejects this wait, so a pipe
 * that exists does not mean that the spawn succeeded.
 */
export async function awaitProcessGroup(
  child: ChildProcess,
  options: { readonly deadlineMs: number; readonly graceMs?: number; readonly kill?: Kill },
): Promise<{ readonly code: number | null; readonly expired: boolean }> {
  const {
    deadlineMs,
    graceMs = PROCESS_STOP_GRACE_MS + 2_000,
    kill = process.kill.bind(process),
  } = options;
  // Observed at once: a failed spawn has no pid and emits `error`, which rejects this wait.
  const closed = once(child, "close");
  const pid = child.pid;
  if (pid === undefined) {
    await closed;
    throw new Error("the detached child has no process id");
  }
  const failed = Promise.withResolvers<never>();
  const timers: Array<NodeJS.Timeout> = [];
  let expired = false;
  /** True when the signal went to a live group. */
  const stop = (signal: NodeJS.Signals): boolean => {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    try {
      return signalGroup(pid, signal, kill);
    } catch (error) {
      failed.reject(error);
      return false;
    }
  };
  timers.push(
    setTimeout(() => {
      expired = true;
      if (!stop("SIGTERM")) return;
      timers.push(setTimeout(() => stop("SIGKILL"), graceMs));
    }, deadlineMs),
  );
  try {
    await Promise.race([closed, failed.promise]);
    return { code: child.exitCode, expired };
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}
