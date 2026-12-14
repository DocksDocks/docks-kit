import { Cause, Deferred, Effect, Exit, Fiber, Scheduler } from "effect";
import { describe, expect, it } from "vitest";

import { runBounded, type PoolTask } from "../../src/engine-native/boundedPool";

/**
 * A task that records its start, waits for its gate, and then fails with
 * `reason`. A worker fiber starts on a later turn of the scheduler, so a test
 * awaits `started` before it releases a gate that would end the pool.
 */
function gatedFailure<E>(reason: E) {
  return Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const start = yield* Deferred.make<void>();
    const task: PoolTask<never, E> = Deferred.succeed(start, undefined).pipe(
      Effect.andThen(Deferred.await(gate)),
      Effect.andThen(Effect.fail(reason)),
    );
    return { release: Deferred.succeed(gate, undefined), started: Deferred.await(start), task };
  });
}

/**
 * Let every fiber that is ready take its turns, so that a run that could
 * settle now has settled. The gates of the tasks are the synchronization; this
 * only gives the runner the turns to record a failure.
 */
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
  discard: true,
});

describe("runBounded", () => {
  it("caps overlap and returns results in selection order", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const names = ["first", "second", "third"] as const;
        const controls = yield* Effect.forEach(names, () => Deferred.make<string>());
        const starts = yield* Effect.forEach(names, () => Deferred.make<void>());
        const started: Array<string> = [];
        let active = 0;
        let maxActive = 0;
        const run = yield* Effect.forkChild(
          runBounded(
            names.map((name, index) =>
              Effect.gen(function* () {
                started.push(name);
                active += 1;
                maxActive = Math.max(maxActive, active);
                yield* Deferred.succeed(starts[index]!, undefined);
                const result = yield* Deferred.await(controls[index]!);
                active -= 1;
                return result;
              }),
            ),
            2,
          ),
        );
        yield* Deferred.await(starts[0]!);
        yield* Deferred.await(starts[1]!);
        expect(started).toEqual(["first", "second"]);
        yield* Deferred.succeed(controls[1]!, "second-result");
        yield* Deferred.await(starts[2]!);
        expect(active).toBe(2);
        yield* Deferred.succeed(controls[0]!, "first-result");
        yield* Deferred.succeed(controls[2]!, "third-result");
        expect(yield* Fiber.join(run)).toEqual(["first-result", "second-result", "third-result"]);
        expect(maxActive).toBe(2);
      }),
    );
  });

  it("runs the next pipeline only after the prior one settles at cap one", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Deferred.make<number>();
        const firstStarted = yield* Deferred.make<void>();
        const started: Array<string> = [];
        const run = yield* Effect.forkChild(
          runBounded(
            [
              Effect.gen(function* () {
                started.push("first");
                yield* Deferred.succeed(firstStarted, undefined);
                return yield* Deferred.await(first);
              }),
              Effect.sync(() => {
                started.push("second");
                return 2;
              }),
            ],
            1,
          ),
        );
        yield* Deferred.await(firstStarted);
        yield* settle;
        expect(started).toEqual(["first"]);
        yield* Deferred.succeed(first, 1);
        expect(yield* Fiber.join(run)).toEqual([1, 2]);
        expect(started).toEqual(["first", "second"]);
      }),
    );
  });

  it("drains started pipelines, stops queued work, and reports the first input failure", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const firstFailure = new Error("first failed");
        const first = yield* gatedFailure(firstFailure);
        const second = yield* gatedFailure(new Error("second failed"));
        let queued = false;
        const run = yield* Effect.forkChild(
          runBounded(
            [
              first.task,
              second.task,
              Effect.sync(() => {
                queued = true;
                return "should not run";
              }),
            ],
            2,
          ),
        );
        yield* first.started;
        yield* second.started;
        yield* second.release;
        yield* first.release;
        expect(yield* Effect.flip(Fiber.join(run))).toBe(firstFailure);
        expect(queued).toBe(false);
      }),
    );
  });

  it("keeps an undefined rejection when a later input fails during drain", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const failing = yield* gatedFailure(undefined);
        const active = yield* gatedFailure(new Error("later input failed"));
        const events: Array<string> = [];
        const run = yield* Effect.forkChild(
          runBounded(
            [
              failing.task,
              active.task,
              Effect.sync(() => {
                events.push("queued task started");
              }),
            ],
            2,
          ),
        );
        const observer = yield* Effect.forkChild(
          Fiber.await(run).pipe(
            Effect.tap((exit) =>
              Effect.sync(() => events.push(Exit.isSuccess(exit) ? "fulfilled" : "failed")),
            ),
          ),
        );
        yield* failing.started;
        yield* active.started;
        yield* failing.release;
        yield* settle;
        expect(events).toEqual([]);
        yield* active.release;
        yield* Fiber.join(observer);
        expect(yield* Effect.flip(Fiber.join(run))).toBeUndefined();
        expect(events).toEqual(["failed"]);
      }),
    );
  });

  /**
   * The error order of the first comment of #290: with concurrency 2, tasks 0
   * and 1 start and task 2 stays queued. Task 1 fails first; task 2 never
   * starts, task 0 is not interrupted, and the run stays pending until task 0
   * ends. `Effect.forEach` with `concurrency` fails both cases: it interrupts
   * task 0 at the failure of task 1.
   */
  for (const zero of ["fails", "succeeds"] as const) {
    it(`reports the lowest-index failure when task 1 fails first and task 0 then ${zero}`, async () => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const zeroFailure = new Error("task 0 failed");
          const oneFailure = new Error("task 1 failed");
          const gates = { zero: yield* Deferred.make<void>(), one: yield* Deferred.make<void>() };
          const starts = { zero: yield* Deferred.make<void>(), one: yield* Deferred.make<void>() };
          const oneEnded = yield* Deferred.make<void>();
          const events: Array<string> = [];
          const task0: PoolTask<string, Error> = Effect.gen(function* () {
            yield* Deferred.succeed(starts.zero, undefined);
            yield* Deferred.await(gates.zero);
            events.push("task 0 ended");
            return zero === "fails" ? yield* Effect.fail(zeroFailure) : "task 0 result";
          }).pipe(Effect.onInterrupt(() => Effect.sync(() => events.push("task 0 interrupted"))));
          const task1: PoolTask<string, Error> = Effect.gen(function* () {
            yield* Deferred.succeed(starts.one, undefined);
            yield* Deferred.await(gates.one);
            return yield* Effect.fail(oneFailure);
          }).pipe(Effect.ensuring(Deferred.succeed(oneEnded, undefined)));
          const task2: PoolTask<string, Error> = Effect.sync(() => {
            events.push("task 2 started");
            return "task 2 result";
          });
          const run = yield* Effect.forkChild(runBounded([task0, task1, task2], 2));

          yield* Deferred.await(starts.zero);
          yield* Deferred.await(starts.one);
          yield* Deferred.succeed(gates.one, undefined);
          yield* Deferred.await(oneEnded);
          yield* settle;
          expect(events).toEqual([]);
          expect(run.pollUnsafe()).toBeUndefined();

          yield* Deferred.succeed(gates.zero, undefined);
          const failure = yield* Effect.flip(Fiber.join(run));
          expect(failure).toBe(zero === "fails" ? zeroFailure : oneFailure);
          expect(events).toEqual(["task 0 ended"]);
        }),
      );
    });
  }

  it("drains the started task after a defect and keeps the defect in its cause", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const defect = new Error("task 0 died");
        const gates = { zero: yield* Deferred.make<void>(), one: yield* Deferred.make<void>() };
        const starts = { zero: yield* Deferred.make<void>(), one: yield* Deferred.make<void>() };
        const zeroEnded = yield* Deferred.make<void>();
        const events: Array<string> = [];
        const task0: PoolTask<string> = Deferred.succeed(starts.zero, undefined).pipe(
          Effect.andThen(Deferred.await(gates.zero)),
          Effect.andThen(Effect.die(defect)),
          Effect.ensuring(Deferred.succeed(zeroEnded, undefined)),
        );
        const task1: PoolTask<string> = Deferred.succeed(starts.one, undefined).pipe(
          Effect.andThen(Deferred.await(gates.one)),
          Effect.andThen(Effect.sync(() => events.push("task 1 ended"))),
          Effect.as("task 1 result"),
          Effect.onInterrupt(() => Effect.sync(() => events.push("task 1 interrupted"))),
        );
        const task2: PoolTask<string> = Effect.sync(() => {
          events.push("task 2 started");
          return "task 2 result";
        });
        const run = yield* Effect.forkChild(runBounded([task0, task1, task2], 2));

        yield* Deferred.await(starts.zero);
        yield* Deferred.await(starts.one);
        yield* Deferred.succeed(gates.zero, undefined);
        yield* Deferred.await(zeroEnded);
        yield* settle;
        // The defect neither interrupts task 1 nor ends the run before it.
        expect(events).toEqual([]);
        expect(run.pollUnsafe()).toBeUndefined();

        yield* Deferred.succeed(gates.one, undefined);
        const exit = yield* Fiber.await(run);
        expect(events).toEqual(["task 1 ended"]);
        expect(Exit.isFailure(exit)).toBe(true);
        const reasons = Exit.isFailure(exit) ? exit.cause.reasons : [];
        expect(reasons.filter(Cause.isDieReason).map((reason) => reason.defect)).toEqual([defect]);
      }),
    );
  });

  it("interrupts both started tasks and starts no queued task when its caller is interrupted", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const starts = { zero: yield* Deferred.make<void>(), one: yield* Deferred.make<void>() };
        const events: Array<string> = [];
        const waiting = (name: string, start: Deferred.Deferred<void>): PoolTask<string> =>
          Deferred.succeed(start, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => events.push(`${name} interrupted`))),
          );
        const task2: PoolTask<string> = Effect.sync(() => {
          events.push("task 2 started");
          return "task 2 result";
        });
        const run = yield* Effect.forkChild(
          runBounded([waiting("task 0", starts.zero), waiting("task 1", starts.one), task2], 2),
        );

        yield* Deferred.await(starts.zero);
        yield* Deferred.await(starts.one);
        yield* Fiber.interrupt(run);
        yield* settle;

        expect([...events].sort()).toEqual(["task 0 interrupted", "task 1 interrupted"]);
      }),
    );
  });

  /**
   * The operation budget of a fiber ends its slice at the first check that
   * reaches it, and every 32nd inline continuation returns to that check. Task
   * 0 fails after `padding` operations; task 1 becomes ready in the same step.
   * The sweep moves the failure across the budget, so in one run the failure
   * evaluates at the last operation of the slice and its handling reaches the
   * budget. Recording the failure after `yield* Effect.exit(task)` yields there
   * first, and the worker of task 1 then takes queued task 2.
   */
  it("starts no queued task when a failure meets the end of the operation budget", async () => {
    const budget = 64;
    const boundaryHits: Array<number> = [];
    for (let padding = 0; padding < budget; padding += 1) {
      let queuedStarted = false;
      let failedAt = -1;
      let resumedAt = -1;
      await Effect.runPromise(
        Effect.gen(function* () {
          const gates = { zero: yield* Deferred.make<void>(), one: yield* Deferred.make<void>() };
          const starts = { zero: yield* Deferred.make<void>(), one: yield* Deferred.make<void>() };
          let pad: Effect.Effect<void> = Effect.sync(() => {
            resumedAt = Fiber.getCurrent()?.currentOpCount ?? -1;
          });
          for (let step = 0; step < padding >> 1; step += 1)
            pad = pad.pipe(Effect.andThen(Effect.void));
          // An odd padding adds one operation that is not an inline continuation.
          if (padding % 2 === 1) pad = pad.pipe(Effect.andThen(Effect.suspend(() => Effect.void)));
          const task0: PoolTask<string, string> = Deferred.succeed(starts.zero, undefined).pipe(
            Effect.andThen(Deferred.await(gates.zero)),
            Effect.andThen(pad),
            Effect.andThen(
              Effect.suspend(() => {
                failedAt = Fiber.getCurrent()?.currentOpCount ?? -1;
                Deferred.doneUnsafe(gates.one, Effect.void);
                return Effect.fail("task 0 failed");
              }),
            ),
          );
          const task1: PoolTask<string, string> = Deferred.succeed(starts.one, undefined).pipe(
            Effect.andThen(Deferred.await(gates.one)),
            Effect.as("task 1 result"),
          );
          const task2: PoolTask<string, string> = Effect.sync(() => {
            queuedStarted = true;
            return "task 2 result";
          });
          const run = yield* Effect.forkChild(
            runBounded([task0, task1, task2], 2).pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, budget),
            ),
          );
          yield* Deferred.await(starts.zero);
          yield* Deferred.await(starts.one);
          yield* Deferred.succeed(gates.zero, undefined);
          expect(yield* Effect.flip(Fiber.join(run))).toBe("task 0 failed");
        }),
      );
      // The slice ended before the failure (the count restarted, or the next check reaches the
      // budget): task 1 may run before task 0 fails, so its worker may take task 2.
      if (failedAt < resumedAt || failedAt + 1 >= budget) continue;
      expect({ padding, failedAt, queuedStarted }).toEqual({
        padding,
        failedAt,
        queuedStarted: false,
      });
      if (failedAt + 1 === budget - 1) boundaryHits.push(padding);
    }
    // The sweep reached the run whose failure evaluates at the last operation of the slice.
    expect(boundaryHits.length).toBeGreaterThan(0);
  });
});
