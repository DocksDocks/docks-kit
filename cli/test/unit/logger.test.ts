import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Result } from "effect";
import { describe, expect, it } from "vitest";

import { engineFailureDetail } from "../../src/engine";
import { makeLogger, type TerminalLease } from "../../src/engine-native/logger";

/** Run a logger write, or any Effect that cannot wait, at once. */
const now = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

describe("logger progress channel", () => {
  it("keeps only one transient line visible", () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    now(logger.clearProgress());

    now(logger.progress("Claude"));
    now(logger.progress("Codex"));
    now(logger.clearProgress());
    now(logger.clearProgress());

    expect(chunks).toEqual([
      "\r\x1b[2K\x1b[2mClaude\x1b[0m",
      "\r\x1b[2K\x1b[2mCodex\x1b[0m",
      "\r\x1b[2K",
    ]);
  });

  it("clears a transient status before writing a durable change", () => {
    const writes: Array<string> = [];
    const logger = makeLogger({
      progress: (chunk) => void writes.push(`progress:${chunk}`),
      stderr: (chunk) => void writes.push(`stderr:${chunk}`),
    });

    now(logger.progress("Refreshing plugins..."));
    now(logger.change("Plugins synced"));

    expect(writes).toEqual([
      "progress:\r\x1b[2K\x1b[2mRefreshing plugins...\x1b[0m",
      "progress:\r\x1b[2K",
      "stderr:\x1b[1;32m[ok]\x1b[0m Plugins synced\n",
    ]);
  });

  it("keeps progress silent when only a durable stderr sink is injected", () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ stderr: (chunk) => void chunks.push(chunk) });

    now(logger.progress("Refreshing plugins..."));

    expect(chunks).toEqual([]);
  });
});

describe("logger terminal lease", () => {
  it("serializes terminal-exclusive sections and suspends progress redraw", async () => {
    const chunks: Array<string> = [];
    const events: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    await Effect.runPromise(
      logger.withTerminal("Syncing Claude, Codex...", (lease) =>
        Effect.gen(function* () {
          const firstEntered = yield* Deferred.make<void>();
          const firstGate = yield* Deferred.make<void>();
          const first = yield* Effect.forkChild(
            lease.withExclusive(
              Effect.gen(function* () {
                events.push("first:start");
                yield* Deferred.succeed(firstEntered, undefined);
                yield* Deferred.await(firstGate);
                events.push("first:finish");
              }),
            ),
            { startImmediately: true },
          );
          const second = yield* Effect.forkChild(
            lease.withExclusive(
              Effect.sync(() => {
                events.push("second:start");
                events.push("second:finish");
              }),
            ),
            { startImmediately: true },
          );
          yield* Deferred.await(firstEntered);
          yield* lease.update("Syncing Codex...");
          yield* logger.progress("pipeline-owned progress");

          expect(chunks).toEqual(["\r\x1b[2K\x1b[2mSyncing Claude, Codex...\x1b[0m", "\r\x1b[2K"]);
          expect(events).toEqual(["first:start"]);

          yield* Deferred.succeed(firstGate, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
          expect(events).toEqual(["first:start", "first:finish", "second:start", "second:finish"]);
          expect(chunks).toEqual([
            "\r\x1b[2K\x1b[2mSyncing Claude, Codex...\x1b[0m",
            "\r\x1b[2K",
            "\r\x1b[2K\x1b[2mSyncing Codex...\x1b[0m",
          ]);

          yield* lease.release();
          expect(chunks.at(-1)).toBe("\r\x1b[2K");
        }),
      ),
    );
  });

  it("fails a nested terminal-exclusive section before it waits and accepts the next section", async () => {
    const logger = makeLogger({});

    await Effect.runPromise(
      logger.withTerminal("Syncing...", (lease) =>
        Effect.gen(function* () {
          const nested = yield* Effect.flip(lease.withExclusive(lease.withExclusive(Effect.void)));
          expect(nested).toMatchObject({
            _tag: "LeaseReentered",
            message: "terminal lease withExclusive cannot be re-entered",
          });
          expect(yield* lease.withExclusive(Effect.succeed("continued"))).toBe("continued");
        }),
      ),
    );
  });

  it("buffers durable output during an exclusive section and flushes it in call order", async () => {
    const writes: Array<string> = [];
    const logger = makeLogger({
      progress: (chunk) => void writes.push(`progress:${chunk}`),
      stderr: (chunk) => void writes.push(`stderr:${chunk}`),
      stdout: (chunk) => void writes.push(`stdout:${chunk}`),
    });

    await Effect.runPromise(
      logger.withTerminal("Syncing Claude, Codex...", (lease) =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const gate = yield* Deferred.make<void>();
          const exclusive = yield* Effect.forkChild(
            lease.withExclusive(
              Effect.gen(function* () {
                yield* logger.change("Claude changed");
                yield* logger.echo("Codex summary");
                yield* logger.warn("skills warning");
                yield* logger.verbose("Claude steady");
                yield* logger.err("failure now");
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(gate);
              }),
            ),
          );
          yield* Deferred.await(entered);

          expect(writes).toEqual([
            "progress:\r\x1b[2K\x1b[2mSyncing Claude, Codex...\x1b[0m",
            "progress:\r\x1b[2K",
            "stderr:\x1b[1;31m[err]\x1b[0m failure now\n",
          ]);

          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(exclusive);
          expect(writes).toEqual([
            "progress:\r\x1b[2K\x1b[2mSyncing Claude, Codex...\x1b[0m",
            "progress:\r\x1b[2K",
            "stderr:\x1b[1;31m[err]\x1b[0m failure now\n",
            "stderr:\x1b[1;32m[ok]\x1b[0m Claude changed\n",
            "stdout:Codex summary\n",
            "stderr:\x1b[1;33m[warn]\x1b[0m skills warning\n",
            "stderr:\x1b[1;32m[ok]\x1b[0m Claude steady\n",
            "progress:\r\x1b[2K\x1b[2mSyncing Claude, Codex...\x1b[0m",
          ]);
        }),
      ),
    );
  });

  it("flushes durable output and restores progress when exclusive work fails", async () => {
    const writes: Array<string> = [];
    const logger = makeLogger({
      progress: (chunk) => void writes.push(`progress:${chunk}`),
      stderr: (chunk) => void writes.push(`stderr:${chunk}`),
    });

    await Effect.runPromise(
      logger.withTerminal("Syncing...", (lease) =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(
            lease.withExclusive(
              logger.change("Saved").pipe(Effect.andThen(Effect.fail("install failed"))),
            ),
          );
          expect(failure).toBe("install failed");
          expect(writes).toEqual([
            "progress:\r\x1b[2K\x1b[2mSyncing...\x1b[0m",
            "progress:\r\x1b[2K",
            "stderr:\x1b[1;32m[ok]\x1b[0m Saved\n",
            "progress:\r\x1b[2K\x1b[2mSyncing...\x1b[0m",
          ]);
        }),
      ),
    );
  });

  it("finishes admitted work without restoring a released lease over its successor", async () => {
    const progress: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void progress.push(chunk) });

    await Effect.runPromise(
      logger.withTerminal("first", (first) =>
        Effect.gen(function* () {
          const blockerEntered = yield* Deferred.make<void>();
          const gate = yield* Deferred.make<void>();
          const blocker = yield* Effect.forkChild(
            first.withExclusive(
              Deferred.succeed(blockerEntered, undefined).pipe(
                Effect.andThen(Deferred.await(gate)),
              ),
            ),
            { startImmediately: true },
          );
          yield* Deferred.await(blockerEntered);
          // Admitted while the lease is active; it waits behind the blocker.
          const admitted = yield* Effect.forkChild(
            first.withExclusive(Effect.succeed("admitted")),
            { startImmediately: true },
          );
          yield* first.release();
          yield* logger.withTerminal("second", (second) =>
            Effect.gen(function* () {
              yield* first.update("stale");
              yield* first.release();
              expect(progress).toEqual([
                "\r\x1b[2K\x1b[2mfirst\x1b[0m",
                "\r\x1b[2K",
                "\r\x1b[2K\x1b[2msecond\x1b[0m",
              ]);

              yield* Deferred.succeed(gate, undefined);
              yield* Fiber.join(blocker);
              expect(yield* Fiber.join(admitted)).toBe("admitted");
              expect(progress.at(-1)).toBe("\r\x1b[2K");
              yield* second.update("current");
              expect(yield* first.withExclusive(Effect.succeed("direct"))).toBe("direct");
              expect(progress.at(-1)).toBe("\r\x1b[2K\x1b[2mcurrent\x1b[0m");
            }),
          );
        }),
      ),
    );
  });

  it("flushes pending and reentrant writes even when a sink throws", async () => {
    const lines: Array<string> = [];
    const failure = new Error("output failed");
    const logger = makeLogger({
      stdout: (line) => {
        lines.push(line);
        if (line === "first\n") {
          now(logger.echo("last"));
          throw failure;
        }
      },
    });

    const exit = await Effect.runPromise(
      logger.withTerminal("sync", (lease) =>
        Effect.exit(
          lease.withExclusive(Effect.andThen(logger.echo("first"), logger.echo("second"))),
        ),
      ),
    );
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "LoggerWriteFailed",
      message: "output failed",
      cause: failure,
    });
    expect(lines).toEqual(["first\n", "second\n", "last\n"]);
  });

  it("returns transient progress control after the terminal lease is released", async () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    await Effect.runPromise(
      logger.withTerminal("Syncing...", (lease) =>
        Effect.gen(function* () {
          yield* logger.progress("ignored");
          yield* logger.clearProgress();
          const held = yield* Effect.flip(logger.withTerminal("Another sync", () => Effect.void));
          expect(held).toMatchObject({
            _tag: "LeaseHeld",
            message: "terminal lease already acquired",
          });
          expect(chunks).toEqual(["\r\x1b[2K\x1b[2mSyncing...\x1b[0m"]);

          yield* lease.release();
          yield* logger.progress("Done");
          yield* logger.clearProgress();
          expect(chunks).toEqual([
            "\r\x1b[2K\x1b[2mSyncing...\x1b[0m",
            "\r\x1b[2K",
            "\r\x1b[2K\x1b[2mDone\x1b[0m",
            "\r\x1b[2K",
          ]);
        }),
      ),
    );
  });

  it("releases the terminal lease when its scope closes, also after a failure", async () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    const failure = await Effect.runPromise(
      Effect.flip(logger.withTerminal("Syncing...", () => Effect.fail("pass failed"))),
    );
    expect(failure).toBe("pass failed");
    expect(chunks).toEqual(["\r\x1b[2K\x1b[2mSyncing...\x1b[0m", "\r\x1b[2K"]);

    await Effect.runPromise(logger.withTerminal("Next sync", () => Effect.void));
    expect(chunks.at(-1)).toBe("\r\x1b[2K");
  });

  it("refuses an acquire that a sink starts during the first draw with LeaseHeld", async () => {
    let reacquired = false;
    let nested: Exit.Exit<unknown, unknown> | undefined;
    const logger = makeLogger({
      progress: () => {
        if (reacquired) return;
        // Set before the nested acquire, so its own draw, if it got one, cannot recurse.
        reacquired = true;
        nested = Effect.runSyncExit(logger.withTerminal("nested", () => Effect.void));
      },
    });

    const outer = await Effect.runPromiseExit(logger.withTerminal("Syncing...", () => Effect.void));

    expect(Exit.isSuccess(outer)).toBe(true);
    expect(
      nested !== undefined && Exit.isFailure(nested) && Cause.squash(nested.cause),
    ).toMatchObject({ _tag: "LeaseHeld" });
  });

  it("leaves no lease behind when its first draw throws", async () => {
    const drawFailure = new Error("progress closed");
    let failDraw = true;
    const logger = makeLogger({
      progress: () => {
        if (failDraw) throw drawFailure;
      },
    });

    const exit = await Effect.runPromiseExit(logger.withTerminal("Syncing...", () => Effect.void));
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "LoggerWriteFailed",
      cause: drawFailure,
    });

    failDraw = false;
    const next = await Effect.runPromiseExit(logger.withTerminal("Next sync", () => Effect.void));
    expect(Exit.isSuccess(next)).toBe(true);
  });

  it("grants one of two concurrent acquires and refuses the other with LeaseHeld", async () => {
    const logger = makeLogger({});
    const gate = Deferred.makeUnsafe<void>();

    const results = await Effect.runPromise(
      Effect.all(
        [
          Effect.result(logger.withTerminal("first", () => Deferred.await(gate))),
          Effect.result(logger.withTerminal("second", () => Deferred.await(gate))),
          Deferred.succeed(gate, undefined).pipe(Effect.as(Result.succeed(undefined))),
        ],
        { concurrency: "unbounded" },
      ),
    );

    expect(results.slice(0, 2).filter(Result.isSuccess)).toHaveLength(1);
    expect(
      results
        .slice(0, 2)
        .filter(Result.isFailure)
        .map((result) => result.failure._tag),
    ).toEqual(["LeaseHeld"]);
  });

  it("fails a section of a logger nested through a section of another logger", async () => {
    const first = makeLogger({});
    const second = makeLogger({});

    const nested = await Effect.runPromise(
      first.withTerminal("first", (a) =>
        second.withTerminal("second", (b) =>
          Effect.flip(a.withExclusive(b.withExclusive(a.withExclusive(Effect.void)))),
        ),
      ),
    );

    expect(nested).toMatchObject({ _tag: "LeaseReentered" });
  });

  it("admits a section of a fiber that a section forked and that outlives it", async () => {
    const logger = makeLogger({});

    const later = await Effect.runPromise(
      logger.withTerminal("Syncing...", (lease: TerminalLease) =>
        Effect.gen(function* () {
          const go = yield* Deferred.make<void>();
          const child = yield* lease.withExclusive(
            Effect.forkDetach(
              Deferred.await(go).pipe(
                Effect.andThen(lease.withExclusive(Effect.succeed("after the section"))),
              ),
            ),
          );
          yield* Deferred.succeed(go, undefined);
          return yield* Fiber.join(child);
        }),
      ),
    );

    expect(later).toBe("after the section");
  });

  it("keeps an undefined throw of a buffered write as a failure of the section", async () => {
    const logger = makeLogger({
      stdout: () => {
        // A sink can throw any value; `undefined` must still fail the section.
        throw undefined;
      },
    });

    const exit = await Effect.runPromise(
      logger.withTerminal("sync", (lease) =>
        Effect.exit(lease.withExclusive(logger.echo("summary"))),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("reports the flush error at the seam when the section failed before its flush", async () => {
    const flushFailure = new Error("flush failed");
    const logger = makeLogger({
      stdout: () => {
        throw flushFailure;
      },
    });

    const exit = await Effect.runPromise(
      logger.withTerminal("sync", (lease) =>
        Effect.exit(
          lease
            .withExclusive(
              // A failing Effect pass that printed a line before it failed.
              Effect.andThen(logger.echo("installing"), Effect.die(new Error("install failed"))),
            )
            .pipe(Effect.catchTag("LeaseReentered", (error) => Effect.die(error))),
        ),
      ),
    );

    expect(Exit.isFailure(exit) && engineFailureDetail(exit.cause)).toBe("flush failed");
  });

  it("fails the run with the erase error of the lease release", async () => {
    const eraseFailure = new Error("progress closed");
    const logger = makeLogger({
      progress: (chunk) => {
        if (chunk === "\r\x1b[2K") throw eraseFailure;
      },
    });

    const exit = await Effect.runPromiseExit(logger.withTerminal("Syncing...", () => Effect.void));

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "LoggerWriteFailed",
      message: "progress closed",
    });
  });

  it("ends an interrupted run while the lease draws on a stalled sink, with no wait for the sink", async () => {
    // A stream whose write calls back only in the teardown, as a stalled terminal.
    const callbacks: Array<() => void> = [];
    let draining = false;
    const stalled = {
      write: (_chunk: string, callback?: (error?: Error | null) => void) => {
        if (callback === undefined) return true;
        if (draining) queueMicrotask(() => callback(null));
        else callbacks.push(() => callback(null));
        return true;
      },
    };
    const logger = makeLogger({ progress: stalled, stderr: stalled, stdout: stalled });
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();

    const fiber = Effect.runFork(
      logger.withTerminal("Syncing...", () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Effect.die(new Error("released by the case teardown"))),
        ),
      ),
    );
    let caseError: unknown;
    try {
      const reached = await Effect.runPromise(
        Deferred.await(entered).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(Option.isSome(reached), "fake reached").toBe(true);
      const interrupted = await Effect.runPromise(
        Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds")),
      );
      expect(Option.isSome(interrupted), "interrupt bound").toBe(true);

      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } catch (error) {
      caseError = error;
    }
    // The teardown runs also after a failed assertion: it releases the body and the sink.
    await Effect.runPromise(Deferred.succeed(release, undefined));
    draining = true;
    for (const done of callbacks.splice(0)) done();
    const settled = await Effect.runPromise(
      Fiber.interrupt(fiber).pipe(Effect.timeoutOption("2 seconds")),
    );
    if (Option.isNone(settled)) {
      throw new Error("the lease run did not settle by the teardown deadline", {
        cause: caseError,
      });
    }
    if (caseError !== undefined) throw caseError;
  });
});

describe("closed downstream reader", () => {
  const epipe = (): NodeJS.ErrnoException =>
    Object.assign(new Error("broken pipe"), { code: "EPIPE" });

  /** A stream that calls back each write at once, with `error` when it gives one. */
  const stream = (write: (chunk: string) => Error | undefined) =>
    Object.assign(new EventEmitter(), {
      write: (chunk: string, callback?: (error?: Error | null) => void) => {
        const error = write(chunk);
        queueMicrotask(() => callback?.(error ?? null));
        return true;
      },
    });

  it("continues writing after a synchronous EPIPE", async () => {
    const writes: Array<string> = [];
    let closed = true;
    const stdout = Object.assign(new EventEmitter(), {
      write: (chunk: string, callback?: (error?: Error | null) => void) => {
        if (closed) throw epipe();
        writes.push(chunk);
        queueMicrotask(() => callback?.(null));
        return true;
      },
    });
    const logger = makeLogger({ stdout, stderr: () => {} });

    now(logger.echo("skipped"));
    closed = false;
    now(logger.echo("retained"));
    await Effect.runPromise(logger.settle);

    expect(writes).toEqual(["retained\n"]);
  });

  it("keeps the stream usable after an asynchronous EPIPE", async () => {
    const writes: Array<string> = [];
    const stdout = stream((chunk) => {
      writes.push(chunk);
      return chunk === "before\n" ? epipe() : undefined;
    });
    const logger = makeLogger({ stdout, stderr: () => {} });

    now(logger.echo("before"));
    stdout.emit("error", epipe());
    await Effect.runPromise(logger.settle);
    now(logger.echo("after"));
    await Effect.runPromise(logger.settle);

    expect(writes).toEqual(["before\n", "after\n"]);
  });

  it("propagates a synchronous write failure other than EPIPE", () => {
    const failure = new Error("disk full");
    const stdout = {
      write: () => {
        throw failure;
      },
    };
    const logger = makeLogger({ stdout, stderr: () => {} });

    expect(Effect.runSync(Effect.flip(logger.echo("row")))).toMatchObject({
      _tag: "LoggerWriteFailed",
      message: "disk full",
      cause: failure,
    });
  });

  it("propagates an asynchronous stream failure other than EPIPE", async () => {
    const failure = new Error("disk full");
    const stdout = stream((chunk) => (chunk === "row\n" ? failure : undefined));
    const logger = makeLogger({ stdout, stderr: () => {} });

    now(logger.echo("row"));
    const settled = await Effect.runPromise(Effect.flip(logger.settle));

    expect(settled).toMatchObject({ _tag: "LoggerWriteFailed", message: "disk full" });
    // Every later call fails with the recorded error.
    expect(Effect.runSync(Effect.flip(logger.echo("later")))).toBe(settled);
  });

  it("gives an asynchronous error event to the typed error channel of the run", async () => {
    const failure = new Error("EIO: stream closed");
    const stdout = stream(() => undefined);
    const logger = makeLogger({ stdout, stderr: () => {} });

    now(logger.echo("first"));
    // An error event is recorded, not thrown, so it cannot end the process as an uncaught error.
    expect(() => stdout.emit("error", failure)).not.toThrow();

    expect(await Effect.runPromise(Effect.flip(logger.settle))).toMatchObject({
      _tag: "LoggerWriteFailed",
      message: "EIO: stream closed",
      cause: failure,
    });
  });
});

describe("logger stream failures", () => {
  /** A stream that keeps each write callback until the test calls it. */
  const gated = () => {
    const callbacks: Array<(error?: Error | null) => void> = [];
    const writes: Array<string> = [];
    const stream = Object.assign(new EventEmitter(), {
      write: (chunk: string, callback?: (error?: Error | null) => void) => {
        writes.push(chunk);
        if (callback !== undefined) callbacks.push(callback);
        return true;
      },
    });
    return { stream, callbacks, writes };
  };

  it("stops a durable write at a synchronous erase error, before the line", () => {
    const eraseFailure = new Error("progress closed");
    const lines: Array<string> = [];
    const progress = {
      write: (chunk: string) => {
        if (chunk === "\r\x1b[2K") throw eraseFailure;
        return true;
      },
    };
    const logger = makeLogger({ progress, stderr: (chunk) => lines.push(chunk) });

    now(logger.progress("working"));
    expect(Effect.runSync(Effect.flip(logger.warn("after")))).toMatchObject({
      _tag: "LoggerWriteFailed",
      message: "progress closed",
    });
    expect(lines).toEqual([]);
  });

  it("opens no section buffer when the erase of withExclusive fails", async () => {
    let failOnce = true;
    const lines: Array<string> = [];
    const progress = {
      write: (chunk: string) => {
        if (chunk === "\r\x1b[2K" && failOnce) {
          failOnce = false;
          throw new Error("progress closed");
        }
        return true;
      },
    };
    const logger = makeLogger({ progress, stderr: (chunk) => lines.push(chunk) });
    let ran = false;

    const exit = await Effect.runPromise(
      logger.withTerminal("Syncing...", (lease) =>
        Effect.exit(
          lease.withExclusive(
            Effect.sync(() => {
              ran = true;
            }),
          ),
        ),
      ),
    );
    expect(ran).toBe(false);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "LoggerWriteFailed",
      message: "progress closed",
    });

    // A later durable write goes to its sink, not into a buffer that nobody flushes.
    now(logger.warn("printed"));
    expect(lines).toEqual(["\x1b[1;33m[warn]\x1b[0m printed\n"]);
  });

  it("reports the earliest asynchronous error of all streams", async () => {
    const stdout = gated();
    const stderr = gated();
    // stderr is the first stream of the logger; stdout fails first.
    const logger = makeLogger({ stderr: stderr.stream, stdout: stdout.stream });
    now(logger.warn("w"));
    now(logger.echo("e"));

    stdout.callbacks.shift()?.(new Error("stdout failed"));
    stderr.callbacks.shift()?.(new Error("stderr failed"));

    expect(await Effect.runPromise(Effect.flip(logger.settle))).toMatchObject({
      message: "stdout failed",
    });
  });

  it("keeps the recorded error of another stream when the erase of the release also fails", async () => {
    const stdout = gated();
    let eraseFails = false;
    const logger = makeLogger({
      stdout: stdout.stream,
      stderr: () => {},
      progress: (chunk) => {
        if (eraseFails && chunk === "\r\x1b[2K") throw new Error("progress closed");
      },
    });

    const exit = await Effect.runPromiseExit(
      logger.withTerminal("Syncing...", (lease) =>
        logger.echo("row").pipe(
          // The redraw leaves a progress line that the release must erase.
          Effect.andThen(lease.update("Syncing again...")),
          Effect.andThen(
            Effect.sync(() => {
              eraseFails = true;
              stdout.callbacks.shift()?.(new Error("stdout failed"));
            }),
          ),
        ),
      ),
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      message: "stdout failed",
    });
  });

  it("ends the lease and erases the progress line after a recorded error of another stream", async () => {
    const stdout = gated();
    const progressWrites: Array<string> = [];
    const logger = makeLogger({
      stdout: stdout.stream,
      stderr: () => {},
      progress: (chunk) => progressWrites.push(chunk),
    });

    const exit = await Effect.runPromiseExit(
      logger.withTerminal("Syncing...", () =>
        Effect.andThen(
          logger.echo("row"),
          Effect.sync(() => stdout.callbacks.shift()?.(new Error("stdout failed"))),
        ),
      ),
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      message: "stdout failed",
    });
    expect(progressWrites.at(-1)).toBe("\r\x1b[2K");
    // The lease is gone: a new acquire does not get LeaseHeld, only the recorded error.
    const again = await Effect.runPromiseExit(logger.withTerminal("again", () => Effect.void));
    expect(Exit.isFailure(again) && Cause.squash(again.cause)).toMatchObject({
      _tag: "LoggerWriteFailed",
    });
  });

  it("settles after a stream that starts a write while settle waits on another", async () => {
    const stdout = gated();
    const stderr = gated();
    const logger = makeLogger({ stderr: stderr.stream, stdout: stdout.stream });
    now(logger.echo("first"));

    const settling = Effect.runPromise(logger.settle);
    now(logger.warn("second"));
    stdout.callbacks.shift()?.(null);
    stderr.callbacks.shift()?.(null);

    const outcome = await Promise.race([settling.then(() => "settled"), sleep(1_000, "waiting")]);
    expect(outcome).toBe("settled");
  });
});
