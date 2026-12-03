import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import { BUN_RUNTIME } from "../lib/cliEntry";
import { awaitProcessGroup, type Kill } from "../lib/processGroup";
import { TEST_TIMEOUT_MS } from "../lib/spawnTimeout";

// Real signals of a real process: a fake clock cannot drive their delivery.

/**
 * One absolute fixture deadline per case covers the readiness of the child,
 * each signal stage, and the watchdog wait; the close of the child keeps its
 * own budget after it. Both end before the case timeout (15 s on POSIX), with
 * a margin for the report: 8 s + 4 s + 3 s.
 */
const FIXTURE_BUDGET_MS = 8_000;
const CLOSE_BUDGET_MS = 4_000;
if (FIXTURE_BUDGET_MS + CLOSE_BUDGET_MS > TEST_TIMEOUT_MS - 3_000) {
  throw new Error("the fixture and close budgets of the watchdog cases exceed the case timeout");
}
/** The grace of the watchdog in these cases; case (a) waits past it before it lets the child exit. */
const GRACE_MS = 50;
/**
 * The lifetime of a fixture child: past the case timeout, so a worker that
 * Vitest kills before the teardown leaves no child that runs on.
 */
const FIXTURE_LIFETIME_MS = 2 * TEST_TIMEOUT_MS;

/** A failure of the errno `code`, as `process.kill` throws it. */
const killError = (code: string) => Object.assign(new Error(`kill ${code}`), { code });

/** `promise`, or a rejection that names `what` at the absolute `deadline` (`performance.now()` time). */
async function bounded<T>(promise: Promise<T>, what: string, deadline: number): Promise<T> {
  const timer = new AbortController();
  const timeout = sleep(Math.max(0, deadline - performance.now()), undefined, {
    signal: timer.signal,
  }).then(
    (): never => {
      throw new Error(`${what} did not settle by the fixture deadline`);
    },
    // The settled wait cancelled the timer.
    () => promise,
  );
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    timer.abort();
  }
}

/**
 * Start a detached Bun child that ignores SIGTERM, exits 0 on SIGUSR2, and
 * exits 1 after `FIXTURE_LIFETIME_MS`, and wait by `deadline` until it printed
 * that its handlers are set. A failed spawn or an early exit ends the wait
 * with its error.
 * `stop` is its teardown: SIGKILL to its own group while it runs, then its
 * close within `CLOSE_BUDGET_MS`.
 */
async function startChild(deadline: number) {
  const child = spawn(
    BUN_RUNTIME,
    [
      "--no-env-file",
      "-e",
      `process.on("SIGTERM", () => {}); process.on("SIGUSR2", () => process.exit(0)); setTimeout(() => process.exit(1), ${FIXTURE_LIFETIME_MS}); console.log("ready")`,
    ],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  // Observed at once: a failed spawn emits `error`, which rejects this wait.
  const closed = once(child, "close");
  const stop = async (): Promise<void> => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid, "SIGKILL");
    }
    await bounded(
      closed.then(
        () => undefined,
        () => undefined,
      ),
      "the close of the fixture child",
      performance.now() + CLOSE_BUDGET_MS,
    );
  };
  try {
    // A failed spawn emits `error`, which rejects `closed`, with or without its
    // pipes: on EMFILE or ENFILE Node leaves `stdout` unset, on ENOENT it sets
    // it up. Without a pipe the case awaits that error, not a missing-stream error.
    const stdout: Readable | null | undefined = child.stdout;
    if (stdout === null || stdout === undefined) {
      await bounded(closed, "the spawn error of the fixture child", deadline);
      throw new Error("the fixture child has no stdout pipe");
    }
    const ended = closed.then(() => {
      throw new Error("the fixture child ended before its readiness line");
    });
    await bounded(
      Promise.race([once(stdout, "data"), ended]),
      "the readiness line of the fixture child",
      deadline,
    );
  } catch (error) {
    await stop();
    throw error;
  }
  return { child, stop };
}

describe.skipIf(process.platform === "win32")("process group watchdog", () => {
  it("ends the watchdog without SIGKILL when the group is gone at its SIGTERM", async () => {
    const deadline = performance.now() + FIXTURE_BUDGET_MS;
    const { child, stop } = await startChild(deadline);
    const signals: Array<NodeJS.Signals> = [];
    const term = Promise.withResolvers<void>();
    try {
      // SIGTERM reports ESRCH and leaves the child alive; a SIGKILL would only be recorded.
      const kill: Kill = (_pid, signal) => {
        signals.push(signal);
        if (signal !== "SIGTERM") return;
        term.resolve();
        throw killError("ESRCH");
      };
      // The outcome is observed from the start, so an early rejection is no unhandled one.
      const outcome = awaitProcessGroup(child, { deadlineMs: 1, graceMs: GRACE_MS, kill }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await bounded(term.promise, "the SIGTERM stage", deadline);
      // A real-time wait past the grace boundary: the escalation would run there.
      await bounded(sleep(GRACE_MS * 10), "the grace observation", deadline);
      expect(signals).toEqual(["SIGTERM"]);
      // The test, not the watchdog, ends the child.
      process.kill(child.pid!, "SIGUSR2");
      expect(await bounded(outcome, "the watchdog wait", deadline)).toEqual({
        value: { code: 0, expired: true },
      });
    } finally {
      await stop();
    }
  });

  it("completes the wait when the group is gone at its SIGKILL", async () => {
    const deadline = performance.now() + FIXTURE_BUDGET_MS;
    const { child, stop } = await startChild(deadline);
    const signals: Array<NodeJS.Signals> = [];
    try {
      // SIGTERM reaches the group, which ignores it; SIGKILL ends the child and then reports ESRCH.
      const kill: Kill = (pid, signal) => {
        signals.push(signal);
        process.kill(pid, signal);
        if (signal === "SIGKILL") throw killError("ESRCH");
      };
      const result = await bounded(
        awaitProcessGroup(child, { deadlineMs: 1, graceMs: GRACE_MS, kill }),
        "the watchdog wait",
        deadline,
      );
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(result).toEqual({ code: null, expired: true });
    } finally {
      await stop();
    }
  });

  it("rejects the wait with any other kill error", async () => {
    const deadline = performance.now() + FIXTURE_BUDGET_MS;
    const { child, stop } = await startChild(deadline);
    try {
      const kill: Kill = () => {
        throw killError("EPERM");
      };
      await expect(
        bounded(awaitProcessGroup(child, { deadlineMs: 1, kill }), "the watchdog wait", deadline),
      ).rejects.toThrow("kill EPERM");
    } finally {
      await stop();
    }
  });
});
