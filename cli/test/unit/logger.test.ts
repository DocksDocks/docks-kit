import { EventEmitter } from "node:events";
import { Cause, Deferred, Effect, Exit, Fiber, Result, type Scope } from "effect";
import { describe, expect, it } from "vitest";

import { engineFailureDetail } from "../../src/engine";
import { bridgeSync } from "../../src/engine-native/bridge";
import { makeLogger, writeIgnoringEpipe } from "../../src/engine-native/logger";

describe("logger progress channel", () => {
  it("keeps only one transient line visible", () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    logger.clearProgress();

    logger.progress("Claude");
    logger.progress("Codex");
    logger.clearProgress();
    logger.clearProgress();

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

    logger.progress("Refreshing plugins...");
    logger.change("Plugins synced");

    expect(writes).toEqual([
      "progress:\r\x1b[2K\x1b[2mRefreshing plugins...\x1b[0m",
      "progress:\r\x1b[2K",
      "stderr:\x1b[1;32m[ok]\x1b[0m Plugins synced\n",
    ]);
  });

  it("keeps progress silent when only a durable stderr sink is injected", () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ stderr: (chunk) => void chunks.push(chunk) });

    logger.progress("Refreshing plugins...");

    expect(chunks).toEqual([]);
  });
});

describe("logger terminal lease", () => {
  /** Run `body` with a scope for the leases that it takes. */
  const scoped = <A, E>(body: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
    Effect.runPromise(Effect.scoped(body));

  it("serializes terminal-exclusive sections and suspends progress redraw", async () => {
    const chunks: Array<string> = [];
    const events: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("Syncing Claude, Codex...");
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
        lease.update("Syncing Codex...");
        logger.progress("pipeline-owned progress");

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

        lease.release();
        expect(chunks.at(-1)).toBe("\r\x1b[2K");
      }),
    );
  });

  it("fails a nested terminal-exclusive section before it waits and accepts the next section", async () => {
    const logger = makeLogger({});

    await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("Syncing...");

        const nested = yield* Effect.flip(lease.withExclusive(lease.withExclusive(Effect.void)));
        expect(nested).toMatchObject({
          _tag: "LeaseReentered",
          message: "terminal lease withExclusive cannot be re-entered",
        });
        expect(yield* lease.withExclusive(Effect.succeed("continued"))).toBe("continued");
      }),
    );
  });

  it("buffers durable output during an exclusive section and flushes it in call order", async () => {
    const writes: Array<string> = [];
    const logger = makeLogger({
      progress: (chunk) => void writes.push(`progress:${chunk}`),
      stderr: (chunk) => void writes.push(`stderr:${chunk}`),
      stdout: (chunk) => void writes.push(`stdout:${chunk}`),
    });

    await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("Syncing Claude, Codex...");
        const entered = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const exclusive = yield* Effect.forkChild(
          lease.withExclusive(
            Effect.gen(function* () {
              logger.change("Claude changed");
              logger.echo("Codex summary");
              logger.warn("skills warning");
              logger.verbose("Claude steady");
              logger.err("failure now");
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
    );
  });

  it("flushes durable output and restores progress when exclusive work fails", async () => {
    const writes: Array<string> = [];
    const logger = makeLogger({
      progress: (chunk) => void writes.push(`progress:${chunk}`),
      stderr: (chunk) => void writes.push(`stderr:${chunk}`),
    });

    await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("Syncing...");

        const failure = yield* Effect.flip(
          lease.withExclusive(
            Effect.sync(() => logger.change("Saved")).pipe(
              Effect.andThen(Effect.fail("install failed")),
            ),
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
    );
  });

  it("finishes admitted work without restoring a released lease over its successor", async () => {
    const progress: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void progress.push(chunk) });

    await scoped(
      Effect.gen(function* () {
        const first = yield* logger.acquireTerminal("first");
        const blockerEntered = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const blocker = yield* Effect.forkChild(
          first.withExclusive(
            Deferred.succeed(blockerEntered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
          ),
          { startImmediately: true },
        );
        yield* Deferred.await(blockerEntered);
        // Admitted while the lease is active; it waits behind the blocker.
        const admitted = yield* Effect.forkChild(first.withExclusive(Effect.succeed("admitted")), {
          startImmediately: true,
        });
        first.release();
        const second = yield* logger.acquireTerminal("second");
        first.update("stale");
        first.release();
        expect(progress).toEqual([
          "\r\x1b[2K\x1b[2mfirst\x1b[0m",
          "\r\x1b[2K",
          "\r\x1b[2K\x1b[2msecond\x1b[0m",
        ]);

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(blocker);
        expect(yield* Fiber.join(admitted)).toBe("admitted");
        expect(progress.at(-1)).toBe("\r\x1b[2K");
        second.update("current");
        expect(yield* first.withExclusive(Effect.succeed("direct"))).toBe("direct");
        expect(progress.at(-1)).toBe("\r\x1b[2K\x1b[2mcurrent\x1b[0m");
      }),
    );
  });

  it("flushes pending and reentrant writes even when a sink throws", async () => {
    const lines: Array<string> = [];
    const failure = new Error("output failed");
    const logger = makeLogger({
      stdout: (line) => {
        lines.push(line);
        if (line === "first\n") {
          logger.echo("last");
          throw failure;
        }
      },
    });

    await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("sync");
        const exit = yield* Effect.exit(
          lease.withExclusive(
            Effect.sync(() => {
              logger.echo("first");
              logger.echo("second");
            }),
          ),
        );
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure);
      }),
    );
    expect(lines).toEqual(["first\n", "second\n", "last\n"]);
  });

  it("returns transient progress control after the terminal lease is released", async () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("Syncing...");

        logger.progress("ignored");
        logger.clearProgress();
        const held = yield* Effect.flip(logger.acquireTerminal("Another sync"));
        expect(held).toMatchObject({
          _tag: "LeaseHeld",
          message: "terminal lease already acquired",
        });
        expect(chunks).toEqual(["\r\x1b[2K\x1b[2mSyncing...\x1b[0m"]);

        lease.release();
        logger.progress("Done");
        logger.clearProgress();
        expect(chunks).toEqual([
          "\r\x1b[2K\x1b[2mSyncing...\x1b[0m",
          "\r\x1b[2K",
          "\r\x1b[2K\x1b[2mDone\x1b[0m",
          "\r\x1b[2K",
        ]);
      }),
    );
  });

  it("releases the terminal lease when its scope closes, also after a failure", async () => {
    const chunks: Array<string> = [];
    const logger = makeLogger({ progress: (chunk) => void chunks.push(chunk) });

    const failure = await Effect.runPromise(
      Effect.flip(
        Effect.scoped(
          logger.acquireTerminal("Syncing...").pipe(Effect.andThen(Effect.fail("pass failed"))),
        ),
      ),
    );
    expect(failure).toBe("pass failed");
    expect(chunks).toEqual(["\r\x1b[2K\x1b[2mSyncing...\x1b[0m", "\r\x1b[2K"]);

    await scoped(logger.acquireTerminal("Next sync"));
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
        nested = Effect.runSyncExit(Effect.scoped(logger.acquireTerminal("nested")));
      },
    });

    const outer = await Effect.runPromiseExit(Effect.scoped(logger.acquireTerminal("Syncing...")));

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

    const exit = await Effect.runPromiseExit(Effect.scoped(logger.acquireTerminal("Syncing...")));
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(drawFailure);

    failDraw = false;
    const next = await Effect.runPromiseExit(Effect.scoped(logger.acquireTerminal("Next sync")));
    expect(Exit.isSuccess(next)).toBe(true);
  });

  it("grants one of two concurrent acquires and refuses the other with LeaseHeld", async () => {
    const logger = makeLogger({});

    const results = await scoped(
      Effect.all(
        [
          Effect.result(logger.acquireTerminal("first")),
          Effect.result(logger.acquireTerminal("second")),
        ],
        { concurrency: "unbounded" },
      ),
    );

    expect(results.filter(Result.isSuccess)).toHaveLength(1);
    expect(results.filter(Result.isFailure).map((result) => result.failure._tag)).toEqual([
      "LeaseHeld",
    ]);
  });

  it("fails a section of a logger nested through a section of another logger", async () => {
    const first = makeLogger({});
    const second = makeLogger({});

    const nested = await scoped(
      Effect.gen(function* () {
        const a = yield* first.acquireTerminal("first");
        const b = yield* second.acquireTerminal("second");
        return yield* Effect.flip(a.withExclusive(b.withExclusive(a.withExclusive(Effect.void))));
      }),
    );

    expect(nested).toMatchObject({ _tag: "LeaseReentered" });
  });

  it("admits a section of a fiber that a section forked and that outlives it", async () => {
    const logger = makeLogger({});

    const later = await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("Syncing...");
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

    const exit = await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("sync");
        return yield* Effect.exit(lease.withExclusive(Effect.sync(() => logger.echo("summary"))));
      }),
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

    const exit = await scoped(
      Effect.gen(function* () {
        const lease = yield* logger.acquireTerminal("sync");
        return yield* Effect.exit(
          lease
            .withExclusive(
              bridgeSync("install", () => {
                logger.echo("installing");
                throw new Error("install failed");
              }),
            )
            .pipe(Effect.catchTag("LeaseReentered", (error) => Effect.die(error))),
        );
      }),
    );

    expect(Exit.isFailure(exit) && engineFailureDetail(exit.cause)).toBe("flush failed");
  });
});

describe("closed downstream reader", () => {
  const epipe = (): NodeJS.ErrnoException =>
    Object.assign(new Error("broken pipe"), { code: "EPIPE" });

  it("continues writing after a synchronous EPIPE", () => {
    const writes: Array<string> = [];
    let closed = true;
    const stream = {
      write: (chunk: string) => {
        if (closed) throw epipe();
        writes.push(chunk);
      },
    };

    writeIgnoringEpipe(stream, "skipped\n");
    closed = false;
    writeIgnoringEpipe(stream, "retained\n");

    expect(writes).toEqual(["retained\n"]);
  });

  it("keeps the stream usable after an asynchronous EPIPE", () => {
    const writes: Array<string> = [];
    const stream = Object.assign(new EventEmitter(), {
      write: (chunk: string) => void writes.push(chunk),
    });

    writeIgnoringEpipe(stream, "before\n");
    stream.emit("error", epipe());
    writeIgnoringEpipe(stream, "after\n");

    expect(writes).toEqual(["before\n", "after\n"]);
  });

  it("propagates a synchronous write failure other than EPIPE", () => {
    const failure = new Error("disk full");
    const stream = {
      write: () => {
        throw failure;
      },
    };

    expect(() => writeIgnoringEpipe(stream, "row\n")).toThrow(failure);
  });

  it("propagates an asynchronous stream failure other than EPIPE", () => {
    const stream = Object.assign(new EventEmitter(), { write: () => true });
    writeIgnoringEpipe(stream, "before\n");
    const failure = new Error("disk full");

    expect(() => stream.emit("error", failure)).toThrow(failure);
  });
});
