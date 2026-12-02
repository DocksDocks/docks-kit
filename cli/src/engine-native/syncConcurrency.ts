/**
 * EngineNative bounded-concurrency runner, which tidy and the tidy report use
 * for their parallel probes. index.ts re-exports it so existing import paths
 * keep working.
 */
import { Cause, Effect, Exit } from "effect";

export type SyncConcurrency = 1 | 2 | 3;
export type SyncTask<A, E = never, R = never> = Effect.Effect<A, E, R>;

type PoolState<E> =
  | { readonly kind: "accepting"; nextIndex: number }
  | { readonly kind: "draining"; readonly index: number; readonly cause: Cause.Cause<E> };

function drainAfterFailure<E>(
  state: PoolState<E>,
  index: number,
  cause: Cause.Cause<E>,
): PoolState<E> {
  return state.kind === "draining" && state.index < index
    ? state
    : { kind: "draining", index, cause };
}

/**
 * Run input-ordered tasks with bounded overlap. Each worker fiber takes the
 * next queued task while the pool accepts and cannot fail itself: a failed
 * task (a typed failure or a defect) stops the pool from accepting, and the
 * tasks that already started run to their end, uninterrupted. The failure
 * with the lowest input index is then propagated; otherwise the results come
 * back in input order. An interrupt of the caller interrupts every worker.
 * `Effect.forEach` with `concurrency` would interrupt the started tasks at
 * the first failure instead.
 */
export const runBounded = <A, E, R>(
  tasks: ReadonlyArray<SyncTask<A, E, R>>,
  concurrency: SyncConcurrency,
): Effect.Effect<Array<A>, E, R> =>
  Effect.suspend(() => {
    const results = new Array<A>(tasks.length);
    const pool: { state: PoolState<E> } = { state: { kind: "accepting", nextIndex: 0 } };
    const worker = Effect.gen(function* () {
      while (pool.state.kind === "accepting" && pool.state.nextIndex < tasks.length) {
        const index = pool.state.nextIndex++;
        // The exit callback records the outcome before it returns, so no
        // scheduler yield lets a sibling take a queued task after a failure.
        yield* tasks[index]!.pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) results[index] = exit.value;
            else pool.state = drainAfterFailure(pool.state, index, exit.cause);
            return Effect.void;
          }),
          Effect.exit,
        );
      }
    });
    const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker);
    return Effect.all(workers, { concurrency: "unbounded", discard: true }).pipe(
      Effect.andThen(() =>
        pool.state.kind === "draining"
          ? Effect.failCause(pool.state.cause)
          : Effect.succeed(results),
      ),
    );
  });
