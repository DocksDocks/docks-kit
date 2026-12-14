const POLL_INTERVAL_MS = 25;

type Sleep = (ms: number) => Promise<void>;

const delay: Sleep = (ms) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

export const endedWhileWaiting = (condition: string): string =>
  `the case ended while it waited for ${condition}`;

export async function pollUntil(
  check: () => boolean | Promise<boolean>,
  signal: AbortSignal,
  sleep: Sleep = delay,
): Promise<void> {
  const ended = (): Error => new Error(endedWhileWaiting(String(check)));
  const aborted = Promise.withResolvers<never>();
  aborted.promise.catch(() => undefined);
  const onAbort = (): void => aborted.reject(ended());
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw ended();
      if (await Promise.race([check(), aborted.promise])) return;
      await Promise.race([sleep(POLL_INTERVAL_MS), aborted.promise]);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
