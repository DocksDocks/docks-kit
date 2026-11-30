/**
 * EngineNative bounded-concurrency runner, which tidy and the tidy report use
 * for their parallel probes. index.ts re-exports it so existing import paths
 * keep working.
 */

export type SyncConcurrency = 1 | 2 | 3;
export type SyncTask<T> = () => Promise<T>;

type PoolState =
  | { readonly kind: "accepting"; nextIndex: number }
  | { readonly kind: "draining"; readonly index: number; readonly reason: unknown };

function drainAfterFailure(state: PoolState, index: number, reason: unknown): PoolState {
  return state.kind === "draining" && state.index < index
    ? state
    : { kind: "draining", index, reason };
}

/**
 * Run input-ordered tasks with bounded overlap. Once one task rejects, queued
 * tasks stay queued while already-started tasks drain; the earliest rejection
 * in input order is then propagated.
 */
export async function runBounded<T>(
  tasks: ReadonlyArray<SyncTask<T>>,
  concurrency: SyncConcurrency,
): Promise<Array<T>> {
  const results = new Array<T>(tasks.length);
  const pool: { state: PoolState } = { state: { kind: "accepting", nextIndex: 0 } };

  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (pool.state.kind === "accepting" && pool.state.nextIndex < tasks.length) {
      const index = pool.state.nextIndex++;
      try {
        results[index] = await tasks[index]!();
      } catch (reason) {
        pool.state = drainAfterFailure(pool.state, index, reason);
      }
    }
  });
  await Promise.all(workers);

  if (pool.state.kind === "draining") throw pool.state.reason;
  return results;
}
