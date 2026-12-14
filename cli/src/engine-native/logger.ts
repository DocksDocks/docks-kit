import { Context, Effect, Schema, Semaphore } from "effect";

import { failureText } from "./errorText";

export class LoggerWriteFailed extends Schema.TaggedError<
  LoggerWriteFailed,
  { readonly brand: unique symbol }
>()("LoggerWriteFailed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface TerminalLease {
  readonly update: (message: string) => Effect.Effect<void, LoggerWriteFailed>;

  readonly withExclusive: <A, E, R>(
    action: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LeaseReentered | LoggerWriteFailed, R>;

  readonly release: () => Effect.Effect<void, LoggerWriteFailed>;
}

export class LeaseHeld extends Schema.TaggedError<LeaseHeld, { readonly brand: unique symbol }>()(
  "LeaseHeld",
  { message: Schema.String },
) {}

class LeaseReentered extends Schema.TaggedError<
  LeaseReentered,
  { readonly brand: unique symbol }
>()("LeaseReentered", { message: Schema.String }) {}

interface ExclusiveSection {
  readonly owner: object;
  active: boolean;
}

const ExclusiveSections = Context.Reference<ReadonlyArray<ExclusiveSection>>(
  "docks-kit/engine-native/logger/ExclusiveSections",
  { defaultValue: () => [] },
);

type Write = Effect.Effect<void, LoggerWriteFailed>;

export interface Logger {
  readonly change: (msg: string) => Write;

  readonly progress: (msg: string) => Write;

  readonly clearProgress: () => Write;

  readonly verbose: (msg: string) => Write;
  readonly warn: (msg: string) => Write;
  readonly err: (msg: string) => Write;

  readonly echo: (line: string) => Write;

  readonly withTerminal: <A, E, R>(
    message: string,
    use: (lease: TerminalLease) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LeaseHeld | LoggerWriteFailed, R>;

  readonly settle: Write;
}

interface WritableStreamLike {
  write: (chunk: string, callback?: (error?: Error | null) => void) => unknown;
  on?: (event: "error", listener: (error: unknown) => void) => unknown;
}

type LoggerSink = ((chunk: string) => void) | WritableStreamLike;

export interface LoggerSinks {
  readonly stderr?: LoggerSink;
  readonly progress?: LoggerSink;
  readonly stdout?: LoggerSink;
}

const isEpipe = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";

interface RecordedError {
  readonly error: unknown;
  readonly sequence: number;
}

interface StreamState {
  failure: RecordedError | undefined;
  pending: number;
  readonly idle: Set<() => void>;
}

const streamStates = new WeakMap<WritableStreamLike, StreamState>();

let errorSequence = 0;

const recordStreamError = (state: StreamState, error: unknown): void => {
  if (isEpipe(error) || state.failure !== undefined) return;
  errorSequence += 1;
  state.failure = { error, sequence: errorSequence };
};

function streamState(stream: WritableStreamLike): StreamState {
  const known = streamStates.get(stream);
  if (known !== undefined) return known;
  const state: StreamState = { failure: undefined, pending: 0, idle: new Set() };
  streamStates.set(stream, state);

  stream.on?.("error", (error) => recordStreamError(state, error));
  return state;
}

function writeToStream(
  stream: WritableStreamLike,
  state: StreamState,
  chunk: string,
  failed: (error: unknown) => void,
): boolean {
  state.pending += 1;
  const settled = (error?: Error | null): void => {
    state.pending -= 1;
    if (error !== undefined && error !== null) recordStreamError(state, error);
    if (state.pending === 0) for (const idle of Array.from(state.idle)) idle();
  };
  try {
    stream.write(chunk, settled);
    return true;
  } catch (error) {
    state.pending -= 1;
    if (isEpipe(error)) return true;
    failed(error);
    return false;
  }
}

type SinkWriter = (chunk: string) => boolean;

export function makeLogger(sinks: LoggerSinks): Logger {
  const streams: Array<{ readonly stream: WritableStreamLike; readonly state: StreamState }> = [];

  let syncFailure: { readonly error: unknown } | undefined;
  const takeSyncFailure = (): { readonly error: unknown } | undefined => {
    const failure = syncFailure;
    syncFailure = undefined;
    return failure;
  };
  const writerOf = (sink: LoggerSink): SinkWriter => {
    if (typeof sink === "function") {
      return (chunk) => {
        sink(chunk);
        return true;
      };
    }
    const state = streamState(sink);
    if (!streams.some((entry) => entry.stream === sink)) streams.push({ stream: sink, state });
    return (chunk) =>
      writeToStream(sink, state, chunk, (error) => {
        syncFailure ??= { error };
      });
  };
  const errWrite = writerOf(sinks.stderr ?? process.stderr);
  const outWrite = writerOf(sinks.stdout ?? process.stdout);
  const progressSink =
    sinks.progress ??
    (sinks.stderr === undefined && process.stderr.isTTY === true ? process.stderr : undefined);
  const progressWrite = progressSink === undefined ? undefined : writerOf(progressSink);
  let progressPending = false;
  let activeLease: TerminalLease | undefined;
  let bufferedWrites: Array<() => void> | undefined;

  const exclusiveOwner = {};
  let recorded: LoggerWriteFailed | undefined;

  const recordedFailure = (): LoggerWriteFailed | undefined => {
    if (recorded !== undefined) return recorded;
    let first: RecordedError | undefined;
    for (const { state } of streams) {
      const failure = state.failure;
      if (failure !== undefined && (first === undefined || failure.sequence < first.sequence)) {
        first = failure;
      }
    }
    if (first === undefined) return undefined;
    recorded = new LoggerWriteFailed({ message: failureText(first.error), cause: first.error });
    return recorded;
  };

  const runWrites = (body: () => void): Write =>
    Effect.try({
      try: body,
      catch: (cause) => new LoggerWriteFailed({ message: failureText(cause), cause }),
    }).pipe(
      Effect.andThen(() => {
        const failure = takeSyncFailure();
        return failure === undefined
          ? Effect.void
          : Effect.fail(
              new LoggerWriteFailed({ message: failureText(failure.error), cause: failure.error }),
            );
      }),
    );

  const write = (body: () => void): Write =>
    Effect.suspend(() => {
      const failed = recordedFailure();
      return failed !== undefined ? Effect.fail(failed) : runWrites(body);
    });

  const eraseProgress = (): boolean => {
    if (!progressPending || progressWrite === undefined) return true;
    if (!progressWrite("\r\x1b[2K")) return false;
    progressPending = false;
    return true;
  };
  const drawProgress = (message: string): void => {
    if (progressWrite === undefined) return;
    if (progressWrite(`\r\x1b[2K\x1b[2m${message}\x1b[0m`)) progressPending = true;
  };
  const writeDurable = (durable: () => void): void => {
    if (bufferedWrites !== undefined) {
      bufferedWrites.push(durable);
      return;
    }
    if (eraseProgress()) durable();
  };

  const flushDurable = (writes: Array<() => void>): Write =>
    Effect.suspend(() => {
      let failed = false;
      let firstError: unknown;

      while (writes.length > 0) {
        for (const durable of writes.splice(0)) {
          try {
            durable();
          } catch (error) {
            if (!failed) firstError = error;
            failed = true;
          }
          const streamFailure = takeSyncFailure();
          if (streamFailure !== undefined && !failed) {
            firstError = streamFailure.error;
            failed = true;
          }
        }
      }
      return failed
        ? Effect.fail(
            new LoggerWriteFailed({ message: failureText(firstError), cause: firstError }),
          )
        : Effect.void;
    });
  const ok = (msg: string): Write =>
    write(() => writeDurable(() => errWrite(`\x1b[1;32m[ok]\x1b[0m ${msg}\n`)));

  const openLease = (message: string, permit: Semaphore.Semaphore): TerminalLease => {
    let coordinatorMessage = message;
    let exclusivePending = 0;

    const section = <A, E, R>(
      action: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | LoggerWriteFailed, R> =>
      permit.withPermits(1)(
        Effect.acquireUseRelease(
          write(() => {
            if (eraseProgress()) bufferedWrites ??= [];
          }).pipe(Effect.as<ExclusiveSection>({ owner: exclusiveOwner, active: true })),
          (entered) =>
            Effect.flatMap(ExclusiveSections, (sections) =>
              Effect.provideService(action, ExclusiveSections, [...sections, entered]),
            ),
          (entered) =>
            Effect.suspend(() => {
              entered.active = false;

              const writes = bufferedWrites;
              if (writes === undefined) return Effect.void;
              return flushDurable(writes).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    bufferedWrites = undefined;
                  }),
                ),
              );
            }),
        ),
      );
    const lease: TerminalLease = {
      update: (nextMessage) =>
        write(() => {
          if (activeLease !== lease) return;
          coordinatorMessage = nextMessage;
          if (exclusivePending === 0) drawProgress(coordinatorMessage);
        }),
      withExclusive: (action) =>
        Effect.gen(function* () {
          const sections = yield* ExclusiveSections;
          if (sections.some((entered) => entered.owner === exclusiveOwner && entered.active)) {
            return yield* new LeaseReentered({
              message: "terminal lease withExclusive cannot be re-entered",
            });
          }
          if (activeLease !== lease) return yield* action;

          return yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              exclusivePending += 1;
            }),
            () => section(action),
            () =>
              Effect.suspend(() => {
                exclusivePending -= 1;
                return activeLease === lease && exclusivePending === 0
                  ? write(() => drawProgress(coordinatorMessage))
                  : Effect.void;
              }),
          );
        }),

      release: () =>
        Effect.suspend(() => {
          if (activeLease !== lease) return Effect.void;
          activeLease = undefined;

          return Effect.exit(
            runWrites(() => {
              eraseProgress();
            }),
          ).pipe(
            Effect.flatMap((erased) => {
              const failed = recordedFailure();
              return failed === undefined ? erased : Effect.fail(failed);
            }),
          );
        }),
    };
    activeLease = lease;
    return lease;
  };

  const withTerminal = <A, E, R>(
    message: string,
    use: (lease: TerminalLease) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | LeaseHeld | LoggerWriteFailed, R> =>
    Effect.acquireUseRelease(
      Effect.suspend((): Effect.Effect<TerminalLease, LeaseHeld | LoggerWriteFailed> => {
        if (activeLease !== undefined) {
          return Effect.fail(new LeaseHeld({ message: "terminal lease already acquired" }));
        }
        const lease = openLease(message, Semaphore.makeUnsafe(1));
        return write(() => drawProgress(message)).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (activeLease === lease) activeLease = undefined;
            }),
          ),
          Effect.as(lease),
        );
      }),
      use,
      (lease) => lease.release(),
    );

  const settle: Write = Effect.callback<void, LoggerWriteFailed>((resume) => {
    const done = (): void => {
      const failed = recordedFailure();
      resume(failed === undefined ? Effect.void : Effect.fail(failed));
    };
    if (!streams.some((entry) => entry.state.pending > 0)) {
      done();
      return;
    }

    const unsubscribe = (): void => {
      for (const entry of streams) entry.state.idle.delete(idle);
    };
    const idle = (): void => {
      if (streams.some((entry) => entry.state.pending > 0)) return;
      unsubscribe();
      done();
    };
    for (const entry of streams) entry.state.idle.add(idle);
    return Effect.sync(unsubscribe);
  });

  return {
    change: ok,
    verbose: ok,
    progress: (msg) =>
      write(() => {
        if (activeLease !== undefined) return;
        drawProgress(msg);
      }),
    clearProgress: () =>
      write(() => {
        if (activeLease !== undefined) return;
        eraseProgress();
      }),
    warn: (msg) => write(() => writeDurable(() => errWrite(`\x1b[1;33m[warn]\x1b[0m ${msg}\n`))),
    err: (msg) =>
      write(() => {
        if (eraseProgress()) errWrite(`\x1b[1;31m[err]\x1b[0m ${msg}\n`);
      }),
    echo: (line) => write(() => writeDurable(() => outWrite(`${line}\n`))),
    withTerminal,
    settle,
  };
}
