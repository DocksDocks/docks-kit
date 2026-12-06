import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import { BUN_RUNTIME } from "../lib/cliEntry";
import { awaitProcessGroup, type Kill } from "../lib/processGroup";
import { TEST_TIMEOUT_MS } from "../lib/spawnTimeout";
import { registerSuiteCleanup } from "../lib/suiteCleanup";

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

/** The code of the default fixture child: it ignores SIGTERM, exits 0 on SIGUSR2, and exits 1 after `FIXTURE_LIFETIME_MS`. */
const SIGNAL_CHILD = `process.on("SIGTERM", () => {}); process.on("SIGUSR2", () => process.exit(0)); setTimeout(() => process.exit(1), ${FIXTURE_LIFETIME_MS}); console.log("ready")`;

/** The close-owned cleanup of a fixture child, and its failure while no `stop` has reported it. */
interface CloseCleanup {
  readonly cleaned: Promise<void>;
  readonly unreported: () => { readonly error: unknown } | undefined;
}

/** The close-owned cleanup of each fixture child of the file, which the suite cleanup awaits. */
const CLOSE_CLEANUPS = new Set<CloseCleanup>();

/**
 * A fixture child, and each member that it starts, exits by itself within
 * `FIXTURE_LIFETIME_MS`, so its close and the cleanup that the close owns come
 * by then, also for a case whose `stop` ran out of its close budget. The hook
 * limit adds a margin for the report.
 */
registerSuiteCleanup(async () => {
  const cleanups = [...CLOSE_CLEANUPS];
  await bounded(
    Promise.all(cleanups.map(({ cleaned }) => cleaned)),
    "the close-owned cleanup of the fixture children",
    performance.now() + FIXTURE_LIFETIME_MS,
  );
  const failures = cleanups.flatMap(({ unreported }) => {
    const failure = unreported();
    return failure === undefined ? [] : [failure.error];
  });
  if (failures.length > 0) {
    throw new AggregateError(failures, "the close-owned cleanup of a fixture child failed");
  }
}, FIXTURE_LIFETIME_MS + 5_000);

/**
 * Start a detached Bun child that runs `code` (by default `SIGNAL_CHILD`), and
 * wait by `deadline` until it printed its readiness line. A failed spawn or an
 * early exit ends the wait with its error.
 * `onClose` runs once: at the close of the child or at its spawn error, ahead
 * of the close wait of `stop`, or at once when `spawn` throws, since no close
 * comes then. A failure of `onClose` is kept: `stop` throws it once its close
 * wait ends, the suite cleanup throws it when no `stop` did, and a spawn that
 * throws reports it beside its own error. The returned `release` runs the
 * `release` of the caller only while the child has not closed, so nothing
 * writes after the close, and only `onClose` removes what it wrote, also after
 * the close budget of `stop` ran out: the suite cleanup awaits that close.
 * `stop` is its teardown: that `release`, then SIGKILL to its own group while
 * it runs, then its close within `CLOSE_BUDGET_MS`.
 */
async function startChild(
  deadline: number,
  {
    code = SIGNAL_CHILD,
    release,
    onClose,
  }: {
    readonly code?: string;
    readonly release?: () => void;
    readonly onClose?: () => void;
  } = {},
) {
  let cleanupFailure: { readonly error: unknown } | undefined;
  const cleanUp = () => {
    try {
      onClose?.();
    } catch (error) {
      cleanupFailure = { error };
    }
  };
  let child: ChildProcess;
  try {
    child = spawn(BUN_RUNTIME, ["--no-env-file", "-e", code], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    cleanUp();
    throw cleanupFailure === undefined
      ? error
      : new AggregateError(
          [error, cleanupFailure.error],
          "the fixture child did not spawn, and its cleanup failed",
        );
  }
  // Observed at once: a failed spawn emits `error`, which rejects this wait.
  const closed = once(child, "close");
  let ended = false;
  const end = () => {
    ended = true;
    cleanUp();
  };
  void closed.then(end, end);
  // Registered after `end`, so it settles once the cleanup of the close has run.
  let reported = false;
  CLOSE_CLEANUPS.add({
    cleaned: closed.then(
      () => undefined,
      () => undefined,
    ),
    unreported: () => (reported ? undefined : cleanupFailure),
  });
  const releaseMember = () => {
    if (!ended) release?.();
  };
  const stop = async (): Promise<void> => {
    releaseMember();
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
    // `end` reacted to the close before this wait did, so the cleanup has finished here.
    if (cleanupFailure !== undefined) {
      reported = true;
      throw cleanupFailure.error;
    }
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
    const endedEarly = closed.then(() => {
      throw new Error("the fixture child ended before its readiness line");
    });
    await bounded(
      Promise.race([once(stdout, "data"), endedEarly]),
      "the readiness line of the fixture child",
      deadline,
    );
  } catch (error) {
    try {
      await stop();
    } catch (teardownError) {
      throw new AggregateError(
        [error, teardownError],
        "the fixture child did not get ready, and its teardown failed",
        { cause: teardownError },
      );
    }
    throw error;
  }
  return { child, stop, release: releaseMember };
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

  it("sends no signal between the exit of the leader and its close", async () => {
    const deadline = performance.now() + FIXTURE_BUDGET_MS;
    const dir = mkdtempSync(join(tmpdir(), "process-group-"));
    const releaseFile = join(dir, "release");
    // The member inherits the stdout pipe, so the close of the leader waits for it; it exits once
    // the release file exists, or by itself after FIXTURE_LIFETIME_MS.
    const member = `const { existsSync } = require("node:fs"); setInterval(() => { if (existsSync(${JSON.stringify(releaseFile)})) process.exit(0); }, 20); setTimeout(() => process.exit(1), ${FIXTURE_LIFETIME_MS});`;
    const leader = `require("node:child_process").spawn(process.execPath, ["--no-env-file", "-e", ${JSON.stringify(member)}], { stdio: ["ignore", "inherit", "ignore"] }).unref(); console.log("ready");`;
    // The release file stays until the close of the leader, which waits for the member, and the
    // folder goes once, at that close or at a spawn that throws; `stop` reports a failed removal.
    const { child, stop, release } = await startChild(deadline, {
      code: leader,
      release: () => writeFileSync(releaseFile, ""),
      onClose: () => rmSync(dir, { recursive: true, force: true }),
    });
    try {
      if (child.exitCode === null && child.signalCode === null) {
        await bounded(once(child, "exit"), "the exit of the leader", deadline);
      }
      expect(child.exitCode).toBe(0);
      const calls: Array<[number, NodeJS.Signals]> = [];
      const kill: Kill = (pid, signal) => {
        calls.push([pid, signal]);
      };
      let closed = false;
      child.once("close", () => {
        closed = true;
      });
      // The outcome is observed from the start, so an early rejection is no unhandled one.
      const outcome = awaitProcessGroup(child, { deadlineMs: 1, graceMs: GRACE_MS, kill }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      // A real-time wait past the deadline and the grace boundary: each signal stage would run there.
      await bounded(sleep(GRACE_MS * 10), "the grace observation", deadline);
      expect(calls).toEqual([]);
      expect(closed, "the leader closed before its member exited").toBe(false);
      release();
      expect(await bounded(outcome, "the watchdog wait", deadline)).toEqual({
        value: { code: 0, expired: true },
      });
    } finally {
      await stop();
    }
  });
});
