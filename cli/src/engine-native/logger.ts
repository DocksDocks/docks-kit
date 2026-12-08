import { Context, Effect, Schema, Semaphore } from "effect";

import { failureText } from "./errorText";

/**
 * Leveled stderr logger, one run-scoped terminal lease, and stdout data
 * writer: the output policy of the CLI. A default run reads like a change
 * report. `err` and `warn` always show on stderr. `change` prints `[ok]` only
 * after an operation mutated something; `verbose` prints the no-op
 * confirmations and skips only under `--verbose`. Only `echo` writes to stdout:
 * dry-run lines, the summary block, and usage text. Every mutating operation
 * reports `changed`, and a missing tool gets one `warn` per run with the
 * install command of `deps.ts`. `index.ts runEngineNative` holds the only
 * verbosity gate. Filtering is explicit: fiber-scoped Effect log levels cannot
 * see these writes. Transient progress is active only through an injected
 * progress sink or an interactive stderr. The prefixes and ANSI codes are
 * stable golden surface; the level controls visibility only.
 *
 * Each method is an Effect that fails with `LoggerWriteFailed`: a sink that
 * throws fails the call at once; a stream write error that comes later, in
 * the write callback or as an `error` event, is recorded, and every later
 * call and `settle` fail with the first recorded error. `EPIPE` is ignored.
 * No method waits for a write callback, so a signal never waits on a stalled
 * sink; only `settle` waits.
 */

/** A write of the logger failed; `message` is the text of the error, which `cause` keeps. */
export class LoggerWriteFailed extends Schema.TaggedError<
  LoggerWriteFailed,
  { readonly brand: unique symbol }
>()("LoggerWriteFailed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface TerminalLease {
  /** Replace the coordinator-owned transient line. */
  readonly update: (message: string) => Effect.Effect<void, LoggerWriteFailed>;
  /**
   * Run `action` as a terminal-exclusive section, one section of this lease
   * at a time. After release, a new section runs at once, outside the queue.
   * A section that starts another section of the same logger fails with
   * `LeaseReentered` before it waits, so it cannot wait on itself. The
   * release of the section flushes its buffered writes and fails with
   * `LoggerWriteFailed` when a buffered write fails.
   */
  readonly withExclusive: <A, E, R>(
    action: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LeaseReentered | LoggerWriteFailed, R>;
  /** Restore ordinary progress without waiting for sections already admitted by this lease. */
  readonly release: () => Effect.Effect<void, LoggerWriteFailed>;
}

/** A second terminal lease of a logger while the first is held. */
export class LeaseHeld extends Schema.TaggedError<LeaseHeld, { readonly brand: unique symbol }>()(
  "LeaseHeld",
  { message: Schema.String },
) {}

/** A terminal-exclusive section started another section of the same logger. */
export class LeaseReentered extends Schema.TaggedError<
  LeaseReentered,
  { readonly brand: unique symbol }
>()("LeaseReentered", { message: Schema.String }) {}

/** One terminal-exclusive section: the logger that runs it, and whether it still runs. */
interface ExclusiveSection {
  readonly owner: object;
  active: boolean;
}

/**
 * The terminal-exclusive sections that the current fiber runs in, of any
 * logger. A fiber forked inside a section inherits the list, and the section
 * ends its own entry when it ends, so a fiber that outlives it is not refused.
 */
const ExclusiveSections = Context.Reference<ReadonlyArray<ExclusiveSection>>(
  "docks-kit/engine-native/logger/ExclusiveSections",
  { defaultValue: () => [] },
);

type Write = Effect.Effect<void, LoggerWriteFailed>;

export interface Logger {
  /** `[ok]` green — an operation actually mutated something. Always visible. */
  readonly change: (msg: string) => Write;
  /** Dim, transient single-line status for blocking work. */
  readonly progress: (msg: string) => Write;
  /** Erase a pending transient status line. */
  readonly clearProgress: () => Write;
  /** `[ok]` green — status-quo confirmation; visible only with verbosity on. */
  readonly verbose: (msg: string) => Write;
  readonly warn: (msg: string) => Write;
  readonly err: (msg: string) => Write;
  /** stdout data line (dry-run report, summary, usage) — never filtered. */
  readonly echo: (line: string) => Write;
  /**
   * Hold the run-scoped coordinator lease for terminal progress and input
   * while `use` runs. Fails with `LeaseHeld` while another lease is held. The
   * release erases the progress line and fails with `LoggerWriteFailed` when
   * that write fails.
   */
  readonly withTerminal: <A, E, R>(
    message: string,
    use: (lease: TerminalLease) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LeaseHeld | LoggerWriteFailed, R>;
  /**
   * Wait, interruptibly, until no stream write of this logger is pending, then
   * fail with the first recorded write error, if one exists.
   */
  readonly settle: Write;
}

/** A stream that the logger writes to: the CLI's stdout or stderr, or a test stream. */
export interface WritableStreamLike {
  write: (chunk: string, callback?: (error?: Error | null) => void) => unknown;
  on?: (event: "error", listener: (error: unknown) => void) => unknown;
}

/** A sink of the logger: a function that writes a chunk, or a stream. */
export type LoggerSink = ((chunk: string) => void) | WritableStreamLike;

export interface LoggerSinks {
  readonly stderr?: LoggerSink;
  readonly progress?: LoggerSink;
  readonly stdout?: LoggerSink;
}

const isEpipe = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";

/** A recorded write error, with its place in the order of all recorded errors. */
interface RecordedError {
  readonly error: unknown;
  readonly sequence: number;
}

/**
 * The write state of one stream: the first asynchronous error that is not
 * EPIPE, and the pending writes.
 */
interface StreamState {
  failure: RecordedError | undefined;
  pending: number;
  readonly idle: Set<() => void>;
}

/** One state per stream, so each stream gets one `error` listener for every logger. */
const streamStates = new WeakMap<WritableStreamLike, StreamState>();

/** The order of the recorded asynchronous errors of all streams. */
let errorSequence = 0;

/** Record `error` as the failure of `state`, unless it is EPIPE or the state has one. */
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
  // A downstream reader may close the pipe early (`docks-kit toolchain check |
  // head`). That is a normal end of consumption, not a CLI failure.
  stream.on?.("error", (error) => recordStreamError(state, error));
  return state;
}

/**
 * Write `chunk` to `stream`. A synchronous EPIPE is ignored, and another
 * synchronous error goes to `failed` and gives false, so the caller stops
 * before its next write or state change; the write stays pending until its
 * callback runs, which records an error that is not EPIPE.
 */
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
    if (state.pending === 0) for (const idle of [...state.idle]) idle();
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

/** A writer of one sink: false after a synchronous stream error that fails the call. */
type SinkWriter = (chunk: string) => boolean;

export function makeLogger(sinks: LoggerSinks): Logger {
  const streams: Array<{ readonly stream: WritableStreamLike; readonly state: StreamState }> = [];
  // The synchronous error of the last stream write, which fails the current call.
  let syncFailure: { readonly error: unknown } | undefined;
  const takeSyncFailure = (): { readonly error: unknown } | undefined => {
    const failure = syncFailure;
    syncFailure = undefined;
    return failure;
  };
  const writerOf = (sink: LoggerSink): SinkWriter => {
    // A function sink that throws ends the call at once (`write`).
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
  // Identifies the sections of this logger in `ExclusiveSections`.
  const exclusiveOwner = {};
  let recorded: LoggerWriteFailed | undefined;

  /**
   * The first recorded write error of this logger, as one `LoggerWriteFailed`:
   * the earliest asynchronous error of all its streams.
   */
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
  /** Run the sink writes of `body`; a synchronous sink error fails the call at once. */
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
  /** `runWrites`, after a check for a recorded write error, which fails the call first. */
  const write = (body: () => void): Write =>
    Effect.suspend(() => {
      const failed = recordedFailure();
      return failed !== undefined ? Effect.fail(failed) : runWrites(body);
    });

  /** Erase the progress line; false when the sink failed, with no state change. */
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
  /** Run every buffered write; fail with the first sink error after all of them ran. */
  const flushDurable = (writes: Array<() => void>): Write =>
    Effect.suspend(() => {
      // A sink can throw any value, `undefined` included, so the flag records the throw.
      let failed = false;
      let firstError: unknown;
      // Drain in batches: sinks can append more writes while the current batch runs.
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
    // The section holds the permit from its first buffered write to its flush.
    const section = <A, E, R>(
      action: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | LoggerWriteFailed, R> =>
      permit.withPermits(1)(
        Effect.acquireUseRelease(
          // The buffer opens only after the erase succeeded.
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
              // The buffer stays open during the flush, so a write that a sink makes joins it.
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
          // Counted from admission, so `update` draws nothing while a section waits or runs.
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
      // The release ends the lease and tries the erase also after a recorded
      // write error of another stream, then fails with that error.
      release: () =>
        Effect.suspend(() => {
          if (activeLease !== lease) return Effect.void;
          activeLease = undefined;
          // A recorded asynchronous error comes first, also when the erase fails too.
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
      // The check and the reservation run in one synchronous step, so two
      // acquires cannot both pass, and a sink that acquires again during the
      // first draw gets LeaseHeld. A draw that fails gives the reservation back.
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
    // Every stream of the logger, also one that starts a write while settle waits.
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
