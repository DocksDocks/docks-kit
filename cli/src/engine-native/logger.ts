import { Context, Effect, Schema, Semaphore, type Scope } from "effect";

/**
 * Leveled stderr logger, one run-scoped terminal lease, and stdout data
 * writer — the Output Policy contract in DESIGN.md. Filtering is explicit and
 * synchronous: engine code is imperative, so fiber-scoped Effect log levels
 * cannot see these writes. Transient progress is active only through an
 * injected progress sink or an interactive stderr. The prefixes and ANSI codes
 * are stable golden surface; the level controls visibility only.
 */
export interface TerminalLease {
  /** Replace the coordinator-owned transient line. */
  readonly update: (message: string) => void;
  /**
   * Run `action` as a terminal-exclusive section, one section of this lease
   * at a time. After release, a new section runs at once, outside the queue.
   * A section that starts another section of the same logger fails with
   * `LeaseReentered` before it waits, so it cannot wait on itself.
   */
  readonly withExclusive: <A, E, R>(
    action: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LeaseReentered, R>;
  /** Restore ordinary progress without waiting for sections already admitted by this lease. */
  readonly release: () => void;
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

export interface Logger {
  /** `[ok]` green — an operation actually mutated something. Always visible. */
  readonly change: (msg: string) => void;
  /** Dim, transient single-line status for blocking work. */
  readonly progress: (msg: string) => void;
  /** Erase a pending transient status line. */
  readonly clearProgress: () => void;
  /** `[ok]` green — status-quo confirmation; visible only with verbosity on. */
  readonly verbose: (msg: string) => void;
  readonly warn: (msg: string) => void;
  readonly err: (msg: string) => void;
  /** stdout data line (dry-run report, summary, usage) — never filtered. */
  readonly echo: (line: string) => void;
  /**
   * Hold the run-scoped coordinator lease for terminal progress and input
   * until the scope closes. Fails with `LeaseHeld` while another lease is held.
   */
  readonly acquireTerminal: (
    message: string,
  ) => Effect.Effect<TerminalLease, LeaseHeld, Scope.Scope>;
}

export interface LoggerSinks {
  readonly stderr?: (chunk: string) => void;
  readonly progress?: (chunk: string) => void;
  readonly stdout?: (chunk: string) => void;
}

interface WritableStreamLike {
  write: (chunk: string) => unknown;
  on?: (event: "error", listener: (error: unknown) => void) => unknown;
}

const epipeGuarded = new WeakSet<WritableStreamLike>();

/**
 * A downstream reader may close the pipe early (`docks-kit toolchain check |
 * head`). That is a normal end of consumption, not a CLI failure, so both the
 * synchronous throw and the asynchronous error event are ignored for EPIPE.
 */
export function writeIgnoringEpipe(stream: WritableStreamLike, chunk: string): void {
  if (!epipeGuarded.has(stream)) {
    epipeGuarded.add(stream);
    stream.on?.("error", (error) => {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EPIPE") throw error;
    });
  }
  try {
    stream.write(chunk);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "EPIPE") throw error;
  }
}

export function makeLogger(sinks: LoggerSinks): Logger {
  const errWrite = sinks.stderr ?? ((chunk: string) => writeIgnoringEpipe(process.stderr, chunk));
  const outWrite = sinks.stdout ?? ((chunk: string) => writeIgnoringEpipe(process.stdout, chunk));
  const progressWrite =
    sinks.progress ??
    (sinks.stderr === undefined && process.stderr.isTTY === true
      ? (chunk: string) => writeIgnoringEpipe(process.stderr, chunk)
      : undefined);
  let progressPending = false;
  let activeLease: TerminalLease | undefined;
  let bufferedWrites: Array<() => void> | undefined;
  // Identifies the sections of this logger in `ExclusiveSections`.
  const exclusiveOwner = {};

  const eraseProgress = (): void => {
    if (!progressPending || progressWrite === undefined) return;
    progressWrite("\r\x1b[2K");
    progressPending = false;
  };
  const drawProgress = (message: string): void => {
    if (progressWrite === undefined) return;
    progressWrite(`\r\x1b[2K\x1b[2m${message}\x1b[0m`);
    progressPending = true;
  };
  const clearProgress = (): void => {
    if (activeLease !== undefined) return;
    eraseProgress();
  };
  const writeDurable = (write: () => void): void => {
    if (bufferedWrites !== undefined) {
      bufferedWrites.push(write);
      return;
    }
    eraseProgress();
    write();
  };
  const flushDurable = (writes: Array<() => void>): void => {
    // A sink can throw any value, `undefined` included, so the flag records the throw.
    let failed = false;
    let firstError: unknown;
    // Drain in batches: sinks can append more writes while the current batch runs.
    while (writes.length > 0) {
      for (const write of writes.splice(0)) {
        try {
          write();
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
        }
      }
    }
    if (failed) throw firstError;
  };
  const ok = (msg: string): void => {
    writeDurable(() => errWrite(`\x1b[1;32m[ok]\x1b[0m ${msg}\n`));
  };

  const openLease = (message: string, permit: Semaphore.Semaphore): TerminalLease => {
    let coordinatorMessage = message;
    let exclusivePending = 0;
    // The section holds the permit from its first buffered write to its flush.
    const section = <A, E, R>(action: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      permit.withPermits(1)(
        Effect.acquireUseRelease(
          Effect.sync((): ExclusiveSection => {
            eraseProgress();
            bufferedWrites ??= [];
            return { owner: exclusiveOwner, active: true };
          }),
          (entered) =>
            Effect.flatMap(ExclusiveSections, (sections) =>
              Effect.provideService(action, ExclusiveSections, [...sections, entered]),
            ),
          (entered) =>
            Effect.sync(() => {
              entered.active = false;
              try {
                if (bufferedWrites !== undefined) flushDurable(bufferedWrites);
              } finally {
                bufferedWrites = undefined;
              }
            }),
        ),
      );
    const lease: TerminalLease = {
      update: (nextMessage) => {
        if (activeLease !== lease) return;
        coordinatorMessage = nextMessage;
        if (exclusivePending === 0) drawProgress(coordinatorMessage);
      },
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
              Effect.sync(() => {
                exclusivePending -= 1;
                if (activeLease === lease && exclusivePending === 0) {
                  drawProgress(coordinatorMessage);
                }
              }),
          );
        }),
      release: () => {
        if (activeLease !== lease) return;
        activeLease = undefined;
        eraseProgress();
      },
    };
    activeLease = lease;
    return lease;
  };

  const acquireTerminal = (message: string): Effect.Effect<TerminalLease, LeaseHeld, Scope.Scope> =>
    Effect.acquireRelease(
      // The check and the reservation run in one synchronous step, so two
      // acquires cannot both pass, and a sink that acquires again during the
      // first draw gets LeaseHeld. A draw that throws gives the reservation back.
      Effect.suspend(() => {
        if (activeLease !== undefined) {
          return Effect.fail(new LeaseHeld({ message: "terminal lease already acquired" }));
        }
        const lease = openLease(message, Semaphore.makeUnsafe(1));
        return Effect.sync(() => drawProgress(message)).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (activeLease === lease) activeLease = undefined;
            }),
          ),
          Effect.as(lease),
        );
      }),
      (lease) => Effect.sync(() => lease.release()),
    );

  return {
    change: ok,
    verbose: ok,
    progress: (msg) => {
      if (activeLease !== undefined) return;
      drawProgress(msg);
    },
    clearProgress,
    warn: (msg) => {
      writeDurable(() => errWrite(`\x1b[1;33m[warn]\x1b[0m ${msg}\n`));
    },
    err: (msg) => {
      eraseProgress();
      errWrite(`\x1b[1;31m[err]\x1b[0m ${msg}\n`);
    },
    echo: (line) => {
      writeDurable(() => outWrite(`${line}\n`));
    },
    acquireTerminal,
  };
}
