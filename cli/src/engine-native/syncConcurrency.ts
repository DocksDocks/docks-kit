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

export const runBounded = <A, E, R>(
  tasks: ReadonlyArray<SyncTask<A, E, R>>,
  concurrency: SyncConcurrency,
): Effect.Effect<Array<A>, E, R> =>
  Effect.suspend(() => {
    const results = Array.from<A>({ length: tasks.length });
    const pool: { state: PoolState<E> } = { state: { kind: "accepting", nextIndex: 0 } };
    const worker = Effect.gen(function* () {
      while (pool.state.kind === "accepting" && pool.state.nextIndex < tasks.length) {
        const index = pool.state.nextIndex++;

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
