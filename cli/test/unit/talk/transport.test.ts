import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { type Server, Socket, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  Clock,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Predicate,
  Scheduler,
  Schema,
  type Scope,
} from "effect";
import { TestClock } from "effect/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  type Client,
  DIAL_SLOTS,
  SECONDARY_DIAL_STAGGER_MS,
  makeClient,
  processAlive,
} from "../../../talk/transport/client";
import {
  type Connection,
  MAX_BUFFERED_BYTES,
  makeConnection,
} from "../../../talk/transport/connection";
import { Endpoint } from "../../../talk/transport/endpoint";
import { Nonce, PROTOCOL_VERSION, computeHmac } from "../../../talk/transport/handshake";
import {
  HeldRequests,
  type Listener,
  type ListenerStatus,
  closeAfterDefect,
  firstUnreserved,
  makeListener,
} from "../../../talk/transport/listener";
import {
  type PublishedEntry,
  type RegistryEntry,
  TalkRegistry,
  encodeEntry,
  entryFileName,
} from "../../../talk/transport/registry";
import { type Target, newRequestTrace } from "../../../talk/transport/request";
import { TalkDpapi, sealEntries } from "../../../talk/transport/sealWindows";
import { TRANSPORT_DEFAULTS, TalkTransport } from "../../../talk/transport/transport";
import { makeAskStore } from "../../../talk/tool/asks";
import { ANSWER_WAIT_MS, makeDelivery, talkRequestHandlers } from "../../../talk/tool/delivery";
import { formatDelivery } from "../../../talk/tool/format";
import type { TalkClock, TalkHost, TalkMessage } from "../../../talk/tool/host";
import {
  DELIVER_KIND,
  type DeliverBody,
  MAX_MESSAGE_BYTES,
  messageBytes,
} from "../../../talk/tool/protocol";
import { TalkFileError, TalkPosixSystem } from "../../../talk/transport/trustPosix";
import { BUN_RUNTIME } from "../../lib/cliEntry";
import { REPO_DIR } from "../../lib/goldenResources";
import { runTalkBuildFunction } from "../../lib/talkBuild";
import { TALK_ENTRY } from "../../../scripts/build-talk";
import { endedWhileWaiting, pollUntil } from "../../lib/pollUntil";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

// The transport tests of #249 E9 and a2. In-process cases drive the listener
// with a controlled clock, so they prove the exact deadline and repair
// interval. Spawned cases start `bun` peers that import the built bundle and
// talk through a short test registry folder with a 1 s repair interval.

const WINDOWS = process.platform === "win32";
const POSIX = !WINDOWS;
const LINUX = process.platform === "linux";
const PEER_SCRIPT = join(REPO_DIR, "cli", "test", "fixtures", "talk", "peer.ts");
const REPAIR_MS = 1_000;
const MAX_UNAUTHENTICATED = 32;
const HANDSHAKE_DEADLINE_MS = 1_000;

// Peers run real timers, so `waitFor` polls the observed state. The case timeout is its only bound:
// Vitest then aborts `caseSignal`, each poll stops, and the report names the awaited condition.
const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

let caseSignal = new AbortController().signal;
const waiting = new Set<string>();
beforeEach(({ signal, annotate }) => {
  caseSignal = signal;
  waiting.clear();
  signal.addEventListener("abort", () => {
    for (const condition of waiting) {
      annotate(endedWhileWaiting(condition), "timeout").catch(() => undefined);
    }
  });
});

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const condition = String(check);
  waiting.add(condition);
  try {
    await pollUntil(check, caseSignal);
  } finally {
    waiting.delete(condition);
  }
}

const runCase = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect, { signal: caseSignal });

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");

// --- Raw frames for the listener checks ----------------------------------------

const frame = (value: unknown): Buffer => {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.byteLength);
  return Buffer.concat([header, body]);
};

/** Splits frames off a growing buffer; gives the rest. */
function takeFrames(buffered: Buffer, into: Array<{ readonly type?: string }>): Buffer {
  let rest = buffered;
  while (rest.byteLength >= 4 && rest.byteLength >= 4 + rest.readUInt32BE(0)) {
    const length = rest.readUInt32BE(0);
    into.push(JSON.parse(rest.subarray(4, 4 + length).toString("utf8")));
    rest = rest.subarray(4 + length);
  }
  return rest;
}

/** A raw connection that collects the frames that it receives and the time of its close. */
interface RawConnection {
  readonly socket: Socket;
  readonly frames: Array<{ readonly type?: string }>;
  closedAt: number | undefined;
}

function rawConnect(endpoint: Endpoint): Promise<RawConnection> {
  const { promise, resolve, reject } = Promise.withResolvers<RawConnection>();
  const socket =
    endpoint.kind === "unix"
      ? connect({ path: endpoint.path })
      : connect({ host: "127.0.0.1", port: endpoint.port });
  const raw: RawConnection = { socket, frames: [], closedAt: undefined };
  let buffered: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffered = takeFrames(Buffer.concat([buffered, chunk]), raw.frames);
  });
  socket.on("close", () => {
    raw.closedAt = Date.now();
  });
  socket.once("error", reject);
  socket.once("connect", () => resolve(raw));
  return promise;
}

/** A talk socket name of the process `processId`: `<pid>-<16 hex>.sock`. */
const socketName = (processId: number): string => `${processId}-${hex(8)}.sock`;

/**
 * Leaves a socket file that refuses connections: a Bun child binds it, listens,
 * and kills itself, so nothing removes the file. Gives the dead process id.
 */
function refusingSocket(path: string): number {
  const child = spawnSync(
    BUN_RUNTIME,
    [
      "-e",
      'require("node:net").createServer().listen(process.env.TALK_SOCKET, () => process.kill(process.pid, "SIGKILL"))',
    ],
    { env: { ...process.env, TALK_SOCKET: path }, encoding: "utf8" },
  );
  expect(child.signal).toBe("SIGKILL");
  expect(existsSync(path)).toBe(true);
  return child.pid;
}

/** The open connections of a set of fake listeners, and the most at one time. */
interface Gauge {
  open: number;
  max: number;
}

/**
 * The behavior of a fake listener: `answer` holds the secret and answers each
 * request with its label, `ended` holds the secret and reports the end after
 * the proof, `bad-proof` answers with a wrong listener proof, `silent` accepts
 * and never writes, and `hold` accepts until the test calls `release`.
 */
type FakeMode = "answer" | "ended" | "bad-proof" | "silent" | "hold";

interface FakeOptions {
  readonly mode: FakeMode;
  readonly label?: string;
  readonly secret?: Buffer;
  readonly pair?: { readonly instanceId: string; readonly sessionId: string };
  /** Holds back each challenge until it settles (the gated-challenge fixture). */
  readonly gate?: Promise<void>;
  /** Holds back each response until it settles. */
  readonly respond?: Promise<void>;
  /** The `result` of each response. Default: `ok` with the label as the body. */
  readonly result?: Readonly<Record<string, unknown>>;
  /** Destroys the connection when a request arrives, so the reply is lost after the body went out. */
  readonly dropRequest?: boolean;
  readonly gauge?: Gauge;
  /** Receives the label of each hello, in order. */
  readonly hellos?: Array<string>;
}

interface FakeListener {
  readonly server: Server;
  readonly accepted: () => number;
  readonly closed: () => number;
  readonly hellos: () => number;
  readonly requests: () => number;
  /** Destroys every open connection. */
  readonly release: () => void;
  /** The open accepted connections. */
  readonly sockets: () => ReadonlyArray<Socket>;
}

async function startFakeListener(path: string, options: FakeOptions): Promise<FakeListener> {
  let accepted = 0;
  let closed = 0;
  let hellos = 0;
  let requests = 0;
  const open = new Set<Socket>();
  const { gauge } = options;
  const server = createServer((socket) => {
    accepted += 1;
    open.add(socket);
    if (gauge !== undefined) {
      gauge.open += 1;
      gauge.max = Math.max(gauge.max, gauge.open);
    }
    socket.on("error", () => undefined);
    socket.on("close", () => {
      closed += 1;
      open.delete(socket);
      if (gauge !== undefined) gauge.open -= 1;
    });
    if (options.mode === "silent" || options.mode === "hold") {
      // Read and drop the input, so the socket sees the end of the connection.
      socket.resume();
      return;
    }
    const frames: Array<{ readonly type?: string }> = [];
    let buffered: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const before = frames.length;
      buffered = takeFrames(Buffer.concat([buffered, chunk]), frames);
      for (const received of frames.slice(before) as Array<Record<string, unknown>>) {
        if (received["type"] === "hello") {
          hellos += 1;
          options.hellos?.push(options.label ?? path);
          const clientNonce = Nonce.make(String(received["nonce"]));
          const listenerNonce = Nonce.make(hex(32));
          const hmac =
            options.mode === "bad-proof" || options.secret === undefined || !options.pair
              ? hex(32)
              : computeHmac(options.secret, {
                  role: "listener",
                  clientNonce,
                  listenerNonce,
                  ...options.pair,
                });
          void (options.gate ?? Promise.resolve()).then(() =>
            socket.write(frame({ type: "challenge", nonce: listenerNonce, hmac })),
          );
        } else if (received["type"] === "proof") {
          socket.write(frame({ type: options.mode === "ended" ? "ended" : "ready" }));
        } else if (received["type"] === "request") {
          requests += 1;
          if (options.dropRequest === true) {
            socket.destroy();
            return;
          }
          void (options.respond ?? Promise.resolve()).then(() =>
            socket.write(
              frame({
                type: "response",
                id: received["id"],
                result: options.result ?? { status: "ok", body: options.label ?? null },
              }),
            ),
          );
        }
      }
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen({ path }, () => listening.resolve());
  await listening.promise;
  return {
    server,
    accepted: () => accepted,
    closed: () => closed,
    hellos: () => hellos,
    requests: () => requests,
    release: () => {
      for (const socket of open) socket.destroy();
    },
    sockets: () => [...open],
  };
}

/**
 * Teardown of a fake listener, after the assertions of its test: it destroys
 * each accepted socket and then closes the server, so a connection that a
 * regression left open cannot keep the worker alive.
 */
function closeFake(listener: FakeListener): void {
  listener.release();
  listener.server.close();
}

/** Writes a POSIX entry file as the registry would. */
function writePosixEntry(folder: string, entry: RegistryEntry): string {
  const path = join(folder, entryFileName(entry.instanceId, entry.sessionId));
  writeFileSync(path, encodeEntry(entry), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function readPosixEntry(folder: string, fileName: string) {
  const entry: unknown = JSON.parse(readFileSync(join(folder, fileName), "utf8"));
  if (!Predicate.isObject(entry)) throw new Error("expected a registry entry");
  return entry;
}

/** Counts the reads of the socket names in the registry folder. */
interface SocketReads {
  count: number;
}

/**
 * Runs `body` with an in-process client on the POSIX registry `folder`, with
 * the default timeouts. With `reads`, it counts each read of the socket names.
 */
function withClient<A>(
  folder: string,
  body: (client: Client) => Effect.Effect<A, unknown, Scope.Scope>,
  clock: "live" | "test" = "live",
  reads?: SocketReads,
): Promise<A> {
  const posix = TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer));
  const registry =
    reads === undefined
      ? posix
      : Layer.effect(
          TalkRegistry,
          Effect.gen(function* () {
            const inner = yield* TalkRegistry;
            return TalkRegistry.of({
              ...inner,
              sockets: Effect.tap(inner.sockets, () =>
                Effect.sync(() => {
                  reads.count += 1;
                }),
              ),
            });
          }),
        ).pipe(Layer.provide(posix));
  const layer = clock === "test" ? Layer.merge(registry, TestClock.layer()) : registry;
  return runCase(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeClient({
          requestTimeoutMs: TRANSPORT_DEFAULTS.requestTimeoutMs,
          probeTimeoutMs: TRANSPORT_DEFAULTS.probeTimeoutMs,
        });
        return yield* body(client);
      }),
    ).pipe(Effect.provide(layer)),
  );
}

/** A probe batch of one target; the failure of that target is the failure. */
const probeOne = (client: Client, target: Target) =>
  Effect.flatMap(client.probeAll([target]), ([result]) =>
    result === undefined
      ? Effect.die(new Error("probeAll gave no result"))
      : Effect.fromResult(result),
  );

// --- Pure parts ----------------------------------------------------------------

describe("withdrawal fence of held requests", () => {
  it("admits ids once, lets a handler start, and gives the claim to one side only", () => {
    const held = new HeldRequests();
    expect(held.admit(1)).toBe(true);
    expect(held.admit(1)).toBe(false);
    expect(held.mayStart(1)).toBe(true);
    expect(held.claim(1)).toBe(true);
    expect(held.claim(1)).toBe(false);
    expect(held.size).toBe(0);
  });

  it("takes every held id at the end, so no handler starts and no late answer has a claim", () => {
    const held = new HeldRequests();
    held.admit(1);
    held.admit(2);
    expect(held.end()).toEqual([1, 2]);
    expect(held.mayStart(1)).toBe(false);
    expect(held.claim(2)).toBe(false);
    expect(held.admit(3)).toBe(false);
    expect(held.size).toBe(0);
  });

  const fakeConnection = (closes: Array<string>): Connection => ({
    read: Effect.never,
    write: () => Effect.void,
    finish: Effect.void,
    close: Effect.sync(() => {
      closes.push("close");
    }),
    bufferedBytes: () => 0,
  });

  it("closes the connection after a handler defect only while the request is still held", async () => {
    const closes: Array<string> = [];
    const held = new HeldRequests();
    held.admit(1);
    held.admit(2);
    await Effect.runPromise(closeAfterDefect(held, 1, fakeConnection(closes)));
    expect(closes).toEqual(["close"]);
    // A withdrawal took request 2 first: it answers `not-live` and ends the connection itself.
    held.end();
    await Effect.runPromise(closeAfterDefect(held, 2, fakeConnection(closes)));
    expect(closes).toEqual(["close"]);
  });
});

describe("generated instance ids", () => {
  /** A draw that gives `candidates` in order and counts the draws. */
  const drawing = (candidates: ReadonlyArray<string>) => {
    const drawn: Array<string> = [];
    const draw = (): string => {
      const next = candidates[drawn.length];
      if (next === undefined) throw new Error("no candidate left");
      drawn.push(next);
      return next;
    };
    return { draw, drawn };
  };

  it("draws again past each reserved id and gives the first unreserved one", () => {
    // The listener reserves the ids of live and withdrawn registrations; a withdrawn one can
    // still have a pending removal of its entry.
    const reserved = new Set(["live-id", "withdrawn-id"]);
    const { draw, drawn } = drawing(["withdrawn-id", "live-id", "fresh-id", "later-id"]);
    expect(firstUnreserved(reserved, draw)).toBe("fresh-id");
    expect(drawn).toEqual(["withdrawn-id", "live-id", "fresh-id"]);
  });

  it("takes the first draw when no id is reserved by it", () => {
    const { draw, drawn } = drawing(["fresh-id", "later-id"]);
    expect(firstUnreserved(new Set(["live-id"]), draw)).toBe("fresh-id");
    expect(drawn).toEqual(["fresh-id"]);
  });
});

describe("processAlive (E6)", () => {
  const failing = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  it("counts a process as dead only on ESRCH", () => {
    expect(processAlive(4242, () => true)).toBe(true);
    expect(processAlive(4242, failing("ESRCH"))).toBe(false);
    expect(processAlive(4242, failing("EPERM"))).toBe(true);
    expect(processAlive(4242, failing("EINVAL"))).toBe(true);
    expect(processAlive(process.pid)).toBe(true);
  });
});

describe("bounded connection input", () => {
  it("pauses only above the byte limit and resumes when the queue returns to the limit", async () => {
    const socket = new Socket();
    try {
      const connection = await Effect.runPromise(makeConnection(socket));
      const first = frame(1);
      const remainder = frame(
        "x".repeat(MAX_BUFFERED_BYTES - first.byteLength - frame("").byteLength),
      );
      socket.emit("data", first);
      socket.emit("data", remainder);
      expect(connection.bufferedBytes()).toBe(MAX_BUFFERED_BYTES);
      expect(socket.isPaused()).toBe(false);
      socket.emit("data", first);
      expect(socket.isPaused()).toBe(true);
      expect(await Effect.runPromise(connection.read)).toBe(1);
      expect(connection.bufferedBytes()).toBe(MAX_BUFFERED_BYTES);
      expect(socket.isPaused()).toBe(false);
    } finally {
      socket.destroy();
    }
  });

  it("pauses the socket above one maximum frame of unread input and resumes as reads drain it", async () => {
    const server: Server = createServer();
    const accepted = Promise.withResolvers<Socket>();
    server.on("connection", (socket) => accepted.resolve(socket));
    const listening = Promise.withResolvers<void>();
    server.listen({ host: "127.0.0.1", port: 0 }, () => listening.resolve());
    await listening.promise;
    const address = server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;
    const client = connect({ host: "127.0.0.1", port });
    try {
      const socket = await accepted.promise;
      const connection = await Effect.runPromise(makeConnection(socket));
      const body = "x".repeat(512 * 1024);
      const count = 12;
      for (let index = 0; index < count; index += 1) client.write(frame({ index, body }));
      await waitFor(() => socket.isPaused());
      // Six MiB were sent; the buffer stays near one maximum frame.
      expect(connection.bufferedBytes()).toBeGreaterThan(MAX_BUFFERED_BYTES);
      expect(connection.bufferedBytes()).toBeLessThan(2 * MAX_BUFFERED_BYTES);
      const indexes: Array<unknown> = [];
      for (let index = 0; index < count; index += 1) {
        const value = await Effect.runPromise(connection.read);
        if (!Predicate.hasProperty(value, "index")) throw new Error("expected an indexed frame");
        indexes.push(value.index);
      }
      expect(indexes).toEqual(Array.from({ length: count }, (_, index) => index));
      expect(socket.isPaused()).toBe(false);
    } finally {
      client.destroy();
      server.close();
    }
  });
});

describe("frame writes (#260 H5)", () => {
  /** The accepted end of a loopback connection, with a function that closes both ends. */
  const acceptedSocket = async (): Promise<{
    readonly socket: Socket;
    readonly close: () => void;
  }> => {
    const server: Server = createServer();
    const accepted = Promise.withResolvers<Socket>();
    server.on("connection", (socket) => accepted.resolve(socket));
    const listening = Promise.withResolvers<void>();
    server.listen({ host: "127.0.0.1", port: 0 }, () => listening.resolve());
    await listening.promise;
    const address = server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;
    const client = connect({ host: "127.0.0.1", port });
    client.resume();
    const socket = await accepted.promise;
    return {
      socket,
      close: () => {
        client.destroy();
        socket.destroy();
        server.close();
      },
    };
  };

  it("tracks a frame write as pending from the write call until its completion callback reports done", async () => {
    const { socket, close } = await acceptedSocket();
    try {
      const connection = await Effect.runPromise(makeConnection(socket));
      const states: Array<string> = [];
      Effect.runSync(
        connection.write({ type: "ping" }, (state) => {
          states.push(state);
        }),
      );
      // Node runs the completion callback in a later tick, never inside the write call.
      expect(states).toEqual(["pending"]);
      await waitFor(() => states.length === 2);
      expect(states).toEqual(["pending", "done"]);
    } finally {
      close();
    }
  });

  it("does not block or leak drain listeners when socket.write returns false, and preserves tracked write transitions", async () => {
    const { socket, close } = await acceptedSocket();
    try {
      const connection = await Effect.runPromise(makeConnection(socket));
      const originalWrite = socket.write.bind(socket);
      let callbackRef: ((error?: Error | null) => void) | undefined;
      Reflect.set(socket, "write", (chunk: Uint8Array, cb?: (error?: Error | null) => void) => {
        originalWrite(chunk);
        callbackRef = cb;
        return false;
      });
      const states: Array<string> = [];
      const drainBefore = socket.listenerCount("drain");
      await Effect.runPromise(
        connection.write({ type: "ping" }, (state) => {
          states.push(state);
        }),
      );
      expect(states).toEqual(["pending"]);
      expect(socket.listenerCount("drain")).toBe(drainBefore);
      callbackRef?.(null);
      expect(states).toEqual(["pending", "done"]);
    } finally {
      close();
    }
  });
});

// --- In-process listener with a controlled clock ---------------------------------

type RegistryService = TalkRegistry["Service"];

/** The log lines of an in-process listener, for checks of its warnings. */
const logLines: Array<string> = [];
const collectLogs = Logger.layer([
  Logger.make((options) => {
    logLines.push(String(options.message));
  }),
]);

// A refresh period that is a whole number of repair periods, so a test clock can reach it.
const IN_PROCESS_REFRESH_MS = 5 * REPAIR_MS;

/** Runs `body` with a listener on a real POSIX registry that `wrap` can change, under a test clock. */
function withListener<A>(
  folder: string,
  wrap: (real: RegistryService) => RegistryService,
  body: (listener: Listener, registry: RegistryService) => Effect.Effect<A, unknown, Scope.Scope>,
  keptEndedRegistrations?: number,
): Promise<A> {
  const registry = Layer.effect(
    TalkRegistry,
    Effect.gen(function* () {
      return wrap(yield* TalkRegistry);
    }),
  ).pipe(Layer.provide(TalkRegistry.layerPosix(folder)), Layer.provide(TalkPosixSystem.layer));
  return runCase(
    Effect.scoped(
      Effect.gen(function* () {
        const listener = yield* makeListener({
          platform: process.platform,
          repairIntervalMs: REPAIR_MS,
          refreshIntervalMs: IN_PROCESS_REFRESH_MS,
          handshakeTimeoutMs: HANDSHAKE_DEADLINE_MS,
          maxUnauthenticated: MAX_UNAUTHENTICATED,
          keptEndedRegistrations,
        });
        return yield* body(listener, yield* TalkRegistry);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(registry, collectLogs, TestClock.layer()))),
  );
}

const promised = <A>(run: () => Promise<A>) => Effect.promise(run);

/** Polls a listener status in real time, while the test clock stands still. */
const statusUntil = (
  source: { readonly status: Effect.Effect<ListenerStatus> },
  check: (status: ListenerStatus) => boolean,
) =>
  Effect.suspend(() => {
    const condition = String(check);
    waiting.add(condition);
    return Effect.gen(function* () {
      while (!check(yield* source.status)) yield* TestClock.withLive(Effect.sleep(25));
    }).pipe(Effect.ensuring(Effect.sync(() => waiting.delete(condition))));
  });

/** The phase of the one registration of a listener, as its status shows it. */
interface Phase {
  readonly live: boolean | undefined;
  readonly stale: boolean | undefined;
  readonly heldRequests: number;
}

/**
 * A scheduler that records the phase of `listener` each time a fiber schedules
 * a task, then dispatches the task with the default scheduler. A fiber that
 * runs with it and a budget of one operation (`Scheduler.MaxOpsBeforeYield`)
 * yields before each operation, so the record shows its state between any two
 * of its operations. Consecutive equal phases are recorded once.
 */
const phaseRecorder = (listener: Listener) => {
  const phases: Array<Phase> = [];
  const record = (): void => {
    const { heldRequests, registrations } = Effect.runSync(listener.status);
    const phase: Phase = {
      live: registrations[0]?.live,
      stale: registrations[0]?.stale,
      heldRequests,
    };
    const last = phases.at(-1);
    if (
      last === undefined ||
      last.live !== phase.live ||
      last.stale !== phase.stale ||
      last.heldRequests !== phase.heldRequests
    ) {
      phases.push(phase);
    }
  };
  const inner = new Scheduler.MixedScheduler();
  const scheduler: Scheduler.Scheduler = {
    executionMode: inner.executionMode,
    shouldYield: (fiber) => inner.shouldYield(fiber),
    makeDispatcher: () => {
      const dispatcher = inner.makeDispatcher();
      return {
        scheduleTask: (task, priority) => {
          record();
          dispatcher.scheduleTask(task, priority);
        },
        flush: () => dispatcher.flush(),
      };
    },
  };
  return { phases, scheduler };
};

describe.skipIf(!POSIX)("listener lifetime under a test clock (in-process)", () => {
  let base = "";
  let folder = "";

  const fresh = (): void => {
    base = mkdtempSync(join(tmpdir(), "tl-"));
    folder = join(base, "reg");
  };

  const cleanUp = (): void => {
    rmSync(base, { recursive: true, force: true });
  };

  const register = (listener: Listener, sessionId: string) =>
    listener.register({ sessionId, name: sessionId, cwd: base });

  it("closes an unauthenticated connection at exactly the handshake deadline", async () => {
    fresh();
    try {
      await withListener(
        folder,
        (real) => real,
        (listener) =>
          Effect.gen(function* () {
            yield* register(listener, "deadline");
            const { endpoint } = yield* listener.status;
            const raw = yield* promised(() => rawConnect(endpoint!));
            yield* statusUntil(listener, (s) => s.unauthenticated === 1);
            yield* TestClock.adjust(HANDSHAKE_DEADLINE_MS - 1);
            yield* promised(() => sleep(200));
            expect(raw.closedAt).toBeUndefined();
            yield* TestClock.adjust(1);
            yield* promised(() => waitFor(() => raw.closedAt !== undefined));
            expect(raw.frames).toEqual([]);
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("re-creates a deleted entry at exactly the repair interval", async () => {
    fresh();
    try {
      await withListener(
        folder,
        (real) => real,
        (listener) =>
          Effect.gen(function* () {
            const registration = yield* register(listener, "interval");
            const path = join(folder, registration.fileName);
            unlinkSync(path);
            yield* TestClock.adjust(REPAIR_MS - 1);
            yield* promised(() => sleep(200));
            expect(existsSync(path)).toBe(false);
            yield* TestClock.adjust(1);
            yield* promised(() => waitFor(() => existsSync(path)));
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("repairs each entry on its own when the check of another one fails", async () => {
    fresh();
    let failing = "";
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          check: (published) =>
            published.fileName === failing
              ? Effect.fail(
                  new TalkFileError({ path: published.path, reason: "the read is denied" }),
                )
              : real.check(published),
        }),
        (listener) =>
          Effect.gen(function* () {
            const first = yield* register(listener, "first");
            const second = yield* register(listener, "second");
            failing = first.fileName;
            unlinkSync(join(folder, second.fileName));
            yield* TestClock.adjust(REPAIR_MS);
            yield* promised(() => waitFor(() => existsSync(join(folder, second.fileName))));
            const status = yield* listener.status;
            expect(status.lastRepairFailure).toContain(first.fileName);
            expect(status.lastRepairFailure).toContain("the read is denied");
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("rebinds in the same pass when the folder goes away and comes back while the pass publishes", async () => {
    fresh();
    let armed = false;
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          // After the pass found the folder and the socket intact, another process removes the
          // folder, which takes the socket and the entry, and creates the folder again.
          check: (published) =>
            Effect.suspend(() => {
              if (armed) {
                armed = false;
                rmSync(folder, { recursive: true, force: true });
                mkdirSync(folder, { mode: 0o700 });
                chmodSync(folder, 0o700);
              }
              return real.check(published);
            }),
        }),
        (listener, registry) =>
          Effect.gen(function* () {
            const registration = yield* register(listener, "gone");
            const before = yield* listener.status;
            armed = true;
            yield* TestClock.adjust(REPAIR_MS);
            yield* statusUntil(listener, (status) => status.repairPasses > before.repairPasses);
            const after = yield* listener.status;
            expect(armed).toBe(false);
            // The pass did not leave an entry that names the removed socket.
            expect(after.endpoint).not.toEqual(before.endpoint);
            expect(after.closedListeners).toBe(before.closedListeners + 1);
            expect(after.registrations.every((served) => !served.stale)).toBe(true);
            const entry = yield* registry.read(registration.fileName);
            const named = Option.getOrUndefined(entry)?.endpoint;
            expect(named).toEqual(after.endpoint);
            expect(named?.kind === "unix" && existsSync(named.path)).toBe(true);
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("keeps the published descriptor until a replacement publishes", async () => {
    fresh();
    let failPublish = false;
    const published: Array<PublishedEntry> = [];
    const released: Array<number | undefined> = [];
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          publish: (entry) =>
            failPublish
              ? Effect.fail(new TalkFileError({ path: folder, reason: "the disk is full" }))
              : Effect.tap(real.publish(entry), (done) => Effect.sync(() => published.push(done))),
          release: (entry) =>
            Effect.andThen(
              Effect.sync(() => released.push(entry.fd)),
              real.release(entry),
            ),
        }),
        (listener) =>
          Effect.gen(function* () {
            const registration = yield* register(listener, "kept");
            const path = join(folder, registration.fileName);
            const first = published[0];
            failPublish = true;
            unlinkSync(path);
            yield* TestClock.adjust(REPAIR_MS);
            yield* statusUntil(listener, (s) => s.repairPasses === 1);
            expect(released).toEqual([]);
            expect(() => fstatSync(first.fd!)).not.toThrow();
            expect((yield* listener.status).registrations[0]?.stale).toBe(true);
            failPublish = false;
            yield* TestClock.adjust(REPAIR_MS);
            yield* promised(() => waitFor(() => existsSync(path)));
            expect(released).toEqual([first.fd]);
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("retries a failed removal of a withdrawn entry, and the entry never comes back", async () => {
    fresh();
    let blockRemoval = true;
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          remove: (fileName) =>
            blockRemoval
              ? Effect.fail(new TalkFileError({ path: fileName, reason: "the file is in use" }))
              : real.remove(fileName),
        }),
        (listener) =>
          Effect.gen(function* () {
            const registration = yield* register(listener, "withdrawn");
            const path = join(folder, registration.fileName);
            yield* listener.withdraw(registration);
            expect((yield* listener.status).pendingRemovals).toEqual([registration.fileName]);
            expect(existsSync(path)).toBe(true);
            // A registration of the same session starts while the removal is pending: its
            // generated id is another one, so the retried removal must leave its entry alone.
            const replacement = yield* register(listener, "withdrawn");
            expect(replacement.instanceId).not.toBe(registration.instanceId);
            const replacementPath = join(folder, replacement.fileName);
            expect(existsSync(replacementPath)).toBe(true);
            blockRemoval = false;
            yield* TestClock.adjust(REPAIR_MS);
            yield* promised(() => waitFor(() => !existsSync(path)));
            for (let pass = 0; pass < 2; pass += 1) {
              yield* TestClock.adjust(REPAIR_MS);
              yield* promised(() => sleep(100));
            }
            expect(existsSync(path)).toBe(false);
            expect(existsSync(replacementPath)).toBe(true);
            const status = yield* listener.status;
            expect(status.pendingRemovals).toEqual([]);
            expect(status.registrations).toMatchObject([
              { fileName: registration.fileName, live: false },
              { fileName: replacement.fileName, live: true, stale: false },
            ]);
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("drains a stale registration before releasing its descriptor and removing its entry, also when its withdrawal is interrupted", async () => {
    fresh();
    const chosen = "0123456789abcdef";
    let failPublish = false;
    const ready = Promise.withResolvers<Listener>();
    // The blockers: the held handler, and the release until the withdrawal is interrupted.
    const late = Promise.withResolvers<void>();
    const releasing = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    let published: PublishedEntry | undefined;
    /** What the release of a descriptor saw when it started. */
    interface ReleaseStart {
      readonly status: ListenerStatus;
      readonly path: string;
      readonly fd: number | undefined;
      readonly present: boolean;
    }
    let releaseStart: ReleaseStart | undefined;
    const order: Array<"release" | "remove"> = [];
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          publish: (entry) =>
            failPublish
              ? Effect.fail(new TalkFileError({ path: folder, reason: "the disk is full" }))
              : Effect.tap(real.publish(entry), (done) =>
                  Effect.sync(() => {
                    published = done;
                  }),
                ),
          release: (entry) =>
            Effect.gen(function* () {
              const listener = yield* Effect.promise(() => ready.promise);
              releaseStart = {
                status: yield* listener.status,
                path: entry.path,
                fd: entry.fd,
                present: existsSync(entry.path),
              };
              order.push("release");
              releasing.resolve();
              // The real release runs even when the wait ends by an interruption.
              yield* Effect.ensuring(
                Effect.promise(() => releaseGate.promise),
                real.release(entry),
              );
            }),
          remove: (fileName) =>
            Effect.andThen(
              Effect.sync(() => order.push("remove")),
              real.remove(fileName),
            ),
        }),
        (listener, registry) =>
          Effect.gen(function* () {
            ready.resolve(listener);
            let started = false;
            yield* listener.handle("hold", () =>
              Effect.sync(() => {
                started = true;
              }).pipe(Effect.andThen(Effect.promise(() => late.promise)), Effect.as("late")),
            );
            const input = { sessionId: "drain", instanceId: chosen, name: "drain", cwd: base };
            failPublish = true;
            const failed = yield* Effect.flip(listener.register(input));
            expect(failed.reason).toContain("the disk is full");
            // A failed first publication keeps no registration, no descriptor and no id.
            expect((yield* listener.status).registrations).toEqual([]);
            failPublish = false;
            const registration = yield* listener.register(input);
            expect(registration.instanceId).toBe(chosen);
            const kept = published!;
            failPublish = true;
            const refused = yield* Effect.flip(
              listener.update(registration, { name: "renamed", cwd: base }),
            );
            expect(refused.reason).toContain("the disk is full");
            expect((yield* listener.status).registrations).toMatchObject([
              { live: true, stale: true },
            ]);
            // The failed replacement keeps the published entry and its name.
            const entry = yield* registry.read(registration.fileName);
            expect(Option.getOrUndefined(entry)?.name).toBe("drain");
            const reply = withClient(folder, (client) =>
              Effect.flip(client.request(registration, "hold", null)),
            );
            yield* statusUntil(listener, (status) => started && status.heldRequests === 1);
            // Each operation of the withdrawal yields, so the recorder sees every phase it passes.
            const recorder = phaseRecorder(listener);
            const withdrawal = yield* Effect.forkChild(
              listener
                .withdraw(registration)
                .pipe(
                  Effect.provideService(Scheduler.Scheduler, recorder.scheduler),
                  Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
                ),
            );
            // The release entry, raced against the end of the withdrawal: a withdrawal that ends
            // without the release fails here.
            const entered = yield* Effect.raceFirst(
              Effect.as(
                Effect.promise(() => releasing.promise),
                "release",
              ),
              Effect.as(Fiber.await(withdrawal), "withdrawal end"),
            );
            expect(entered).toBe("release");
            // The interruption arrives after admission stopped: the withdrawal still ends.
            const interrupting = yield* Effect.forkChild(Fiber.interrupt(withdrawal), {
              startImmediately: true,
            });
            releaseGate.resolve();
            yield* Fiber.join(interrupting);
            expect(Exit.hasInterrupts(yield* Fiber.await(withdrawal))).toBe(true);
            // The withdrawal stopped admission and took the held request in one step, kept the
            // stale mark while it drained, and dropped it with the descriptor before the release.
            expect(recorder.phases).toEqual([
              { live: true, stale: true, heldRequests: 1 },
              { live: false, stale: true, heldRequests: 0 },
              { live: false, stale: false, heldRequests: 0 },
            ]);
            // The held set ended before the release, and the file goes only after the descriptor.
            expect(order).toEqual(["release", "remove"]);
            expect(releaseStart).toMatchObject({
              status: { heldRequests: 0, registrations: [{ live: false, stale: false }] },
              path: kept.path,
              fd: kept.fd,
              present: true,
            });
            expect((yield* promised(() => reply)).outcome).toBe("not-live");
            expect(existsSync(join(folder, registration.fileName))).toBe(false);
            expect(yield* listener.status).toMatchObject({
              registrations: [{ live: false, stale: false }],
              pendingRemovals: [],
            });
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                late.resolve();
                releaseGate.resolve();
              }),
            ),
          ),
      );
    } finally {
      cleanUp();
    }
  });

  it("withdraws promptly without blocking when a connected peer socket is stalled under backpressure", async () => {
    fresh();
    const hold = Promise.withResolvers<void>();
    try {
      await withListener(
        folder,
        (real) => real,
        (listener, registry) =>
          Effect.gen(function* () {
            let fillCount = 0;
            let heldCount = 0;
            const filler = "x".repeat(256 * 1024);
            yield* listener.handle("fill", () =>
              Effect.sync(() => {
                fillCount += 1;
                return filler;
              }),
            );
            yield* listener.handle("hold", () =>
              Effect.sync(() => {
                heldCount += 1;
              }).pipe(Effect.andThen(Effect.promise(() => hold.promise)), Effect.as("late")),
            );
            const registration = yield* register(listener, "stalled");
            const entry = Option.getOrThrow(yield* registry.read(registration.fileName));
            if (entry.endpoint.kind !== "unix") throw new Error("expected unix endpoint");
            const socketPath = entry.endpoint.path;
            const peerSocket = yield* promised(
              () =>
                new Promise<Socket>((resolve, reject) => {
                  const s = connect(socketPath, () => resolve(s));
                  s.once("error", reject);
                }),
            );
            try {
              const peerConn = yield* makeConnection(peerSocket);
              const clientNonce = Nonce.make(hex(32));
              yield* peerConn.write({
                type: "hello",
                version: PROTOCOL_VERSION,
                instanceId: entry.instanceId,
                sessionId: entry.sessionId,
                nonce: clientNonce,
              });
              const challenge = yield* peerConn.read;
              if (
                !Predicate.hasProperty(challenge, "nonce") ||
                !Predicate.isString(challenge.nonce)
              ) {
                throw new Error("expected challenge nonce");
              }
              yield* peerConn.write({
                type: "proof",
                hmac: computeHmac(Buffer.from(entry.secret, "hex"), {
                  role: "client",
                  clientNonce,
                  listenerNonce: Nonce.make(challenge.nonce),
                  instanceId: entry.instanceId,
                  sessionId: entry.sessionId,
                }),
              });
              yield* peerConn.read;
              peerSocket.pause();
              for (let id = 1; id <= 8; id += 1) {
                yield* peerConn.write({ type: "request", id, kind: "fill", body: null });
              }
              yield* promised(() => waitFor(() => fillCount === 8));
              const pendingCount = 16;
              for (let id = 9; id < 9 + pendingCount; id += 1) {
                yield* peerConn.write({ type: "request", id, kind: "hold", body: null });
              }
              yield* statusUntil(
                listener,
                (status) => heldCount === pendingCount && status.heldRequests === pendingCount,
              );
              const started = Date.now();
              yield* listener.withdraw(registration);
              expect(Date.now() - started).toBeLessThan(2_000);
              const status = yield* listener.status;
              expect(status.heldRequests).toBe(0);
              expect(status.registrations).toMatchObject([{ live: false }]);
            } finally {
              peerSocket.destroy();
              hold.resolve();
            }
          }),
      );
    } finally {
      hold.resolve();
      cleanUp();
    }
  });

  it("accepts eight exact 524,288-byte aside bodies sent with noncanonical JSON whitespace over the wire without early queuing", async () => {
    fresh();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const fastClock: TalkClock = {
      now: () => Date.now(),
      elapsed: () => performance.now(),
      schedule: (delayMs, callback) => {
        const timer = setTimeout(
          () => {
            timers.delete(timer);
            callback();
          },
          delayMs === ANSWER_WAIT_MS ? 10 : delayMs,
        );
        timer.unref();
        timers.add(timer);
        return () => {
          timers.delete(timer);
          clearTimeout(timer);
        };
      },
    };
    const rawWireFrame = (jsonText: string): Buffer => {
      const body = Buffer.from(jsonText, "utf8");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.byteLength);
      return Buffer.concat([header, body]);
    };
    try {
      await withListener(
        folder,
        (real) => real,
        (listener, registry) =>
          Effect.gen(function* () {
            const sent: Array<TalkMessage> = [];
            const registration = yield* register(listener, "wire-sizing");
            const host: TalkHost = {
              isActive: () => true,
              sessionId: () => registration.sessionId,
              sessionFile: () => "/sessions/wire-sizing.jsonl",
              entries: () => [],
              liveEntries: () => true,
              isIdle: () => false,
              hasPendingMessages: () => false,
              mode: () => "tui",
              sendMessage: (message) => {
                sent.push(message);
              },
              unseenSessionChange: () => undefined,
            };
            const delivery = makeDelivery({
              host,
              clock: fastClock,
              retain: async () => true,
            });
            delivery.attach(registration);
            const asks = makeAskStore(fastClock);
            for (const [kind, handler] of talkRequestHandlers({
              receiverFor: (target) =>
                target.instanceId === registration.instanceId ? delivery : undefined,
              asks,
            })) {
              yield* listener.handle(kind, handler);
            }
            const entry = Option.getOrThrow(yield* registry.read(registration.fileName));
            const raw = yield* promised(() => rawConnect(entry.endpoint));
            try {
              const clientNonce = Nonce.make(hex(32));
              raw.socket.write(
                frame({
                  type: "hello",
                  version: PROTOCOL_VERSION,
                  instanceId: entry.instanceId,
                  sessionId: entry.sessionId,
                  nonce: clientNonce,
                }),
              );
              yield* promised(() => waitFor(() => raw.frames.length >= 1));
              const challenge = raw.frames[0];
              if (
                !Predicate.hasProperty(challenge, "nonce") ||
                !Predicate.isString(challenge.nonce)
              ) {
                throw new Error("expected challenge nonce");
              }
              raw.socket.write(
                frame({
                  type: "proof",
                  hmac: computeHmac(Buffer.from(entry.secret, "hex"), {
                    role: "client",
                    clientNonce,
                    listenerNonce: Nonce.make(challenge.nonce),
                    instanceId: entry.instanceId,
                    sessionId: entry.sessionId,
                  }),
                }),
              );
              yield* promised(() => waitFor(() => raw.frames.length >= 2));
              expect(raw.frames[1]).toEqual({ type: "ready" });

              const exactMaxBody = (index: number): DeliverBody => {
                const candidate: DeliverBody = {
                  messageId: index.toString(16).padStart(16, "0"),
                  from: { name: "a", cwd: "/w", sessionId: "sender" },
                  text: "",
                  attachments: [],
                  sentAt: 1_700_000_000_000,
                  noWake: false,
                };
                const pad = MAX_MESSAGE_BYTES - messageBytes(candidate);
                return { ...candidate, text: "a".repeat(pad) };
              };

              for (let index = 1; index <= 8; index += 1) {
                const body = exactMaxBody(index);
                expect(messageBytes(body)).toBe(MAX_MESSAGE_BYTES);
                expect(Buffer.byteLength(formatDelivery(body).content, "utf8")).toBeLessThan(
                  MAX_MESSAGE_BYTES,
                );
                const wireJson = `{"type": "request", "id": ${index}, "kind": "${DELIVER_KIND}", "body": ${" ".repeat(64)}${JSON.stringify(body)}}`;
                expect(Buffer.byteLength(wireJson, "utf8")).toBeGreaterThan(MAX_MESSAGE_BYTES);
                raw.socket.write(rawWireFrame(wireJson));
                const expectedCount = 2 + index;
                yield* promised(() => waitFor(() => raw.frames.length >= expectedCount));
                expect(raw.frames[expectedCount - 1]).toEqual({
                  type: "response",
                  id: index,
                  result: {
                    status: "ok",
                    body: {
                      outcome: "submitted",
                      messageId: body.messageId,
                      instanceId: registration.instanceId,
                    },
                  },
                });
              }
              expect(delivery.reservationCount).toBe(8);
              expect(sent).toHaveLength(8);

              const ninth = exactMaxBody(9);
              const ninthJson = `{"type": "request", "id": 9, "kind": "${DELIVER_KIND}", "body": ${" ".repeat(64)}${JSON.stringify(ninth)}}`;
              raw.socket.write(rawWireFrame(ninthJson));
              yield* promised(() => waitFor(() => raw.frames.length >= 11));
              expect(raw.frames[10]).toEqual({
                type: "response",
                id: 9,
                result: {
                  status: "ok",
                  body: {
                    outcome: "queued",
                    messageId: ninth.messageId,
                    instanceId: registration.instanceId,
                  },
                },
              });
            } finally {
              delivery.detach();
              raw.socket.destroy();
            }
          }),
      );
    } finally {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      cleanUp();
    }
  });

  it("rejects a wire frame whose raw JSON fits MAX_MESSAGE_BYTES but whose decoded body expands past MAX_MESSAGE_BYTES", async () => {
    fresh();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const fastClock: TalkClock = {
      now: () => Date.now(),
      elapsed: () => performance.now(),
      schedule: (delayMs, callback) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          callback();
        }, delayMs);
        timer.unref();
        timers.add(timer);
        return () => {
          timers.delete(timer);
          clearTimeout(timer);
        };
      },
    };
    const rawWireFrame = (jsonText: string): Buffer => {
      const body = Buffer.from(jsonText, "utf8");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.byteLength);
      return Buffer.concat([header, body]);
    };
    try {
      await withListener(
        folder,
        (real) => real,
        (listener, registry) =>
          Effect.gen(function* () {
            const sent: Array<TalkMessage> = [];
            const registration = yield* register(listener, "wire-expand");
            const host: TalkHost = {
              isActive: () => true,
              sessionId: () => registration.sessionId,
              sessionFile: () => "/sessions/wire-expand.jsonl",
              entries: () => [],
              liveEntries: () => true,
              isIdle: () => true,
              hasPendingMessages: () => false,
              mode: () => "tui",
              sendMessage: (message) => {
                sent.push(message);
              },
              unseenSessionChange: () => undefined,
            };
            const delivery = makeDelivery({
              host,
              clock: fastClock,
              retain: async () => true,
            });
            delivery.attach(registration);
            const asks = makeAskStore(fastClock);
            for (const [kind, handler] of talkRequestHandlers({
              receiverFor: (target) =>
                target.instanceId === registration.instanceId ? delivery : undefined,
              asks,
            })) {
              yield* listener.handle(kind, handler);
            }
            const entry = Option.getOrThrow(yield* registry.read(registration.fileName));
            const raw = yield* promised(() => rawConnect(entry.endpoint));
            try {
              const clientNonce = Nonce.make(hex(32));
              raw.socket.write(
                frame({
                  type: "hello",
                  version: PROTOCOL_VERSION,
                  instanceId: entry.instanceId,
                  sessionId: entry.sessionId,
                  nonce: clientNonce,
                }),
              );
              yield* promised(() => waitFor(() => raw.frames.length >= 1));
              const challenge = raw.frames[0];
              if (
                !Predicate.hasProperty(challenge, "nonce") ||
                !Predicate.isString(challenge.nonce)
              ) {
                throw new Error("expected challenge nonce");
              }
              raw.socket.write(
                frame({
                  type: "proof",
                  hmac: computeHmac(Buffer.from(entry.secret, "hex"), {
                    role: "client",
                    clientNonce,
                    listenerNonce: Nonce.make(challenge.nonce),
                    instanceId: entry.instanceId,
                    sessionId: entry.sessionId,
                  }),
                }),
              );
              yield* promised(() => waitFor(() => raw.frames.length >= 2));
              expect(raw.frames[1]).toEqual({ type: "ready" });

              const baseBody: DeliverBody = {
                messageId: "00000000000000ff",
                from: { name: "a", cwd: "/w", sessionId: "sender" },
                text: "",
                attachments: [],
                sentAt: 1_700_000_000_000,
                noWake: false,
              };
              const pad = MAX_MESSAGE_BYTES - 256 - messageBytes(baseBody);
              const paddedJson = JSON.stringify({ ...baseBody, text: "a".repeat(pad) });
              const compactNumbers = `[${Array.from({ length: 16 }, () => "1e20").join(",")}]`;
              const rawBodyJson = `${paddedJson.slice(0, -1)},"extra":${compactNumbers}}`;
              const wireJson = `{"type":"request","id":1,"kind":"${DELIVER_KIND}","body":${rawBodyJson}}`;
              expect(Buffer.byteLength(wireJson, "utf8")).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
              expect(messageBytes(JSON.parse(rawBodyJson))).toBeGreaterThan(MAX_MESSAGE_BYTES);

              raw.socket.write(rawWireFrame(wireJson));
              yield* promised(() => waitFor(() => raw.closedAt !== undefined));
              expect(raw.frames.filter((received) => received.type === "response")).toEqual([]);
              expect(sent).toHaveLength(0);
            } finally {
              delivery.detach();
              raw.socket.destroy();
            }
          }),
      );
    } finally {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      cleanUp();
    }
  });

  it("keeps the name and folder that register and update read before their publication", async () => {
    fresh();
    // Runs once after the next publication, while its caller still waits for it.
    let afterPublish: (() => void) | undefined;
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          publish: (entry) =>
            Effect.tap(real.publish(entry), () =>
              Effect.sync(() => {
                const run = afterPublish;
                afterPublish = undefined;
                run?.();
              }),
            ),
        }),
        (listener, registry) =>
          Effect.gen(function* () {
            /** Deletes the entry and gives the name and folder that the repair pass publishes. */
            const republished = (fileName: string) =>
              Effect.gen(function* () {
                const before = (yield* listener.status).repairPasses;
                unlinkSync(join(folder, fileName));
                yield* TestClock.adjust(REPAIR_MS);
                yield* statusUntil(listener, (s) => s.repairPasses > before);
                const entry = Option.getOrUndefined(yield* registry.read(fileName));
                return { name: entry?.name, cwd: entry?.cwd };
              });
            const input = { sessionId: "snapshot", name: "first", cwd: base };
            afterPublish = () => {
              input.name = "unpublished";
              input.cwd = folder;
            };
            const registration = yield* listener.register(input);
            expect(yield* republished(registration.fileName)).toEqual({ name: "first", cwd: base });
            const change = { name: "second", cwd: base };
            afterPublish = () => {
              change.name = "unpublished";
              change.cwd = folder;
            };
            yield* listener.update(registration, change);
            expect(yield* republished(registration.fileName)).toEqual({
              name: "second",
              cwd: base,
            });
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("refuses a chosen instance id that a live or a withdrawn registration holds, from an index of served ids", async () => {
    fresh();
    const chosen = "0123456789abcdef";
    const input = (sessionId: string, instanceId = chosen) => ({
      sessionId,
      instanceId,
      name: sessionId,
      cwd: base,
    });
    /** Runs `effect` and gives the maps whose iteration started in it. */
    const iteratedMaps = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const maps = new Set<unknown>();
        const restore: Array<() => void> = [];
        yield* Effect.sync(() => {
          for (const key of ["values", "keys", "entries", "forEach", Symbol.iterator] as const) {
            const original: unknown = Reflect.get(Map.prototype, key);
            if (!Predicate.isFunction(original)) continue;
            Reflect.set(Map.prototype, key, function (this: unknown, ...args: Array<unknown>) {
              maps.add(this);
              return Reflect.apply(original, this, args);
            });
            restore.push(() => Reflect.set(Map.prototype, key, original));
          }
        });
        const result = yield* Effect.ensuring(
          effect,
          Effect.sync(() => {
            for (const undo of restore) undo();
          }),
        );
        return { result, maps: [...maps] };
      });
    /** A served registration of the listener: it holds a secret and an entry file name. */
    const holdsServed = (map: unknown): boolean =>
      map instanceof Map &&
      [...map.values()].some(
        (value) =>
          Predicate.hasProperty(value, "secret") && Predicate.hasProperty(value, "fileName"),
      );
    try {
      await withListener(
        folder,
        (real) => real,
        (listener) =>
          Effect.gen(function* () {
            const first = yield* listener.register(input("first"));
            for (let index = 0; index < 20; index += 1) yield* register(listener, `other-${index}`);
            const live = yield* Effect.flip(listener.register(input("second")));
            expect(live.reason).toBe("the instance id is in use");
            yield* listener.withdraw(first);
            const withdrawn = yield* iteratedMaps(Effect.flip(listener.register(input("third"))));
            expect(withdrawn.result.reason).toBe("the instance id is in use");
            const accepted = yield* iteratedMaps(
              listener.register(input("fourth", "fedcba9876543210")),
            );
            expect(accepted.result.instanceId).toBe("fedcba9876543210");
            // Neither check read the registrations, which keep the withdrawn ones.
            expect([...withdrawn.maps, ...accepted.maps].filter(holdsServed)).toEqual([]);
            expect((yield* listener.status).registrations).toHaveLength(22);
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("forgets the oldest ended registrations beyond its bound, keeps each live one, and frees a forgotten id", async () => {
    fresh();
    try {
      await withListener(
        folder,
        (real) => real,
        (listener) =>
          Effect.gen(function* () {
            const live = yield* register(listener, "live");
            const ended: Array<string> = [];
            for (let index = 0; index < 3; index += 1) {
              const registration = yield* register(listener, `ended-${index}`);
              yield* listener.withdraw(registration);
              ended.push(registration.instanceId);
            }
            const oldest = ended.shift();
            const kept = (yield* listener.status).registrations.map((item) => item.instanceId);
            expect(kept).toEqual([live.instanceId, ...ended]);
            const reused = yield* listener.register({
              sessionId: "reused",
              instanceId: oldest,
              name: "reused",
              cwd: base,
            });
            expect(reused.instanceId).toBe(oldest);
          }),
        2,
      );
    } finally {
      cleanUp();
    }
  });

  it.skipIf(!LINUX)("publishes the start token of its own process in each entry", async () => {
    fresh();
    try {
      await withListener(
        folder,
        (real) => real,
        (listener, registry) =>
          Effect.gen(function* () {
            const registration = yield* register(listener, "token");
            const own = yield* registry.processStart(process.pid);
            const entry = readPosixEntry(folder, registration.fileName);
            expect(own).toBeDefined();
            expect(entry.processStart).toBe(own);
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("forgets the ended registration that ended first, not the one that registered first", async () => {
    fresh();
    try {
      await withListener(
        folder,
        (real) => real,
        (listener) =>
          Effect.gen(function* () {
            const first = yield* register(listener, "registered-first");
            const second = yield* register(listener, "registered-second");
            yield* listener.withdraw(second);
            yield* listener.withdraw(first);
            const kept = (yield* listener.status).registrations.map((item) => item.instanceId);
            expect(kept).toEqual([first.instanceId]);
          }),
        1,
      );
    } finally {
      cleanUp();
    }
  });

  it("trims the ended registrations to the bound once a repair pass removes their pending entries", async () => {
    fresh();
    let blockRemoval = true;
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          remove: (fileName) =>
            blockRemoval
              ? Effect.fail(new TalkFileError({ path: fileName, reason: "the file is in use" }))
              : real.remove(fileName),
        }),
        (listener) =>
          Effect.gen(function* () {
            const first = yield* register(listener, "pending-first");
            const second = yield* register(listener, "pending-second");
            yield* listener.withdraw(first);
            yield* listener.withdraw(second);
            expect((yield* listener.status).registrations).toHaveLength(2);
            blockRemoval = false;
            yield* TestClock.adjust(REPAIR_MS);
            yield* statusUntil(listener, (status) => status.pendingRemovals.length === 0);
            const kept = (yield* listener.status).registrations.map((item) => item.instanceId);
            expect(kept).toEqual([second.instanceId]);
          }),
        1,
      );
    } finally {
      cleanUp();
    }
  });

  it("logs a failed refresh with its path and reason and refreshes the other entries", async () => {
    fresh();
    let failing = "";
    const refreshed: Array<string> = [];
    try {
      await withListener(
        folder,
        (real) => ({
          ...real,
          refresh: (published) =>
            published.fileName === failing
              ? Effect.fail(
                  new TalkFileError({ path: published.path, reason: "futimes is denied" }),
                )
              : Effect.andThen(
                  Effect.sync(() => refreshed.push(published.fileName)),
                  real.refresh(published),
                ),
        }),
        (listener) =>
          Effect.gen(function* () {
            const first = yield* register(listener, "first");
            const second = yield* register(listener, "second");
            failing = first.fileName;
            yield* TestClock.adjust(IN_PROCESS_REFRESH_MS);
            yield* promised(() => waitFor(() => refreshed.includes(second.fileName)));
            const line = logLines.find((item) => item.includes("refresh of"));
            expect(line).toContain(join(folder, first.fileName));
            expect(line).toContain("futimes is denied");
          }),
      );
    } finally {
      cleanUp();
    }
  });

  it("keeps the current listener when a rebind candidate fails the post-bind check", async () => {
    fresh();
    const held = join(base, "held.sock");
    try {
      await withListener(
        folder,
        (real) => real,
        (listener) =>
          Effect.gen(function* () {
            const heldPath = join(base, "held.sock");
            yield* register(listener, "rebind");
            const before = yield* listener.status;
            const oldPath = before.endpoint?.kind === "unix" ? before.endpoint.path : "";
            if (LINUX) linkSync(oldPath, heldPath);
            unlinkSync(oldPath);
            const previous = process.umask(0o277);
            yield* Effect.andThen(
              TestClock.adjust(REPAIR_MS),
              statusUntil(listener, (s) => s.repairPasses === 1),
            ).pipe(Effect.ensuring(Effect.sync(() => process.umask(previous))));
            const failed = yield* listener.status;
            expect(failed.lastRepairFailure).toMatch(/owner write/);
            expect(failed.endpoint).toEqual(before.endpoint);
            expect(failed.closedListeners).toBe(0);
            if (LINUX) {
              const raw = yield* promised(() => rawConnect({ kind: "unix", path: heldPath }));
              raw.socket.destroy();
            }
            yield* TestClock.adjust(REPAIR_MS);
            yield* statusUntil(listener, (s) => s.closedListeners === 1);
            expect((yield* listener.status).endpoint).not.toEqual(before.endpoint);
            if (LINUX) {
              const refused = yield* promised(() =>
                rawConnect({ kind: "unix", path: heldPath }).then(
                  (raw) => {
                    raw.socket.destroy();
                    return "";
                  },
                  (error: NodeJS.ErrnoException) => error.code ?? "",
                ),
              );
              expect(refused).toBe("ECONNREFUSED");
            }
          }),
      );
    } finally {
      rmSync(held, { force: true });
      cleanUp();
    }
  });

  it("closes an unauthenticated connection at the production default deadline of 1 s", async () => {
    fresh();
    try {
      await runCase(
        Effect.gen(function* () {
          const transport = yield* TalkTransport;
          yield* transport.register({ sessionId: "default", name: "default", cwd: base });
          const { endpoint } = yield* transport.status;
          const raw = yield* promised(() => rawConnect(endpoint!));
          yield* statusUntil(transport, (s) => s.unauthenticated === 1);
          yield* TestClock.adjust(999);
          yield* promised(() => sleep(200));
          expect(raw.closedAt).toBeUndefined();
          yield* TestClock.adjust(1);
          yield* promised(() => waitFor(() => raw.closedAt !== undefined));
        }).pipe(
          // No handshake option: the layer uses its default.
          Effect.provide(
            TalkTransport.layer({ folder }).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      );
    } finally {
      cleanUp();
    }
  });

  it("keeps a newer kept entry when a late proof of an older attempt arrives, and sends one body per call", async () => {
    fresh();
    const listeners: Array<FakeListener> = [];
    const secret = randomBytes(32);
    const instanceId = hex(8);
    const sessionId = "late";
    const target = { instanceId, sessionId };
    try {
      mkdirSync(folder, { mode: 0o700 });
      chmodSync(folder, 0o700);
      const entryPath = join(folder, entryFileName(instanceId, sessionId));
      // A rebind keeps the start time of a registration and changes only its endpoint.
      const startTime = 1_700_000_000_000;
      const writeEntryAt = (path: string): void => {
        writePosixEntry(folder, {
          version: PROTOCOL_VERSION,
          instanceId,
          sessionId,
          name: sessionId,
          cwd: base,
          processId: process.pid,
          endpoint: { kind: "unix", path },
          startTime,
          secret: secret.toString("hex"),
        });
      };
      // Two sockets of one process id that both hold the secret; the gate holds back the first challenge.
      const gate = Promise.withResolvers<void>();
      const hellos: Array<string> = [];
      const firstPath = join(folder, socketName(process.pid));
      const secondPath = join(folder, socketName(process.pid));
      const fake = { secret, pair: target, hellos } as const;
      const first = await startFakeListener(firstPath, {
        ...fake,
        mode: "answer",
        label: "first",
        gate: gate.promise,
      });
      const second = await startFakeListener(secondPath, {
        ...fake,
        mode: "answer",
        label: "second",
      });
      listeners.push(first, second);
      writeEntryAt(firstPath);
      const later = await runCase(
        Effect.gen(function* () {
          const client = yield* makeClient({ requestTimeoutMs: 5_000, probeTimeoutMs: 500 });
          const early = yield* Effect.forkChild(client.request(target, "echo", null));
          yield* promised(() => waitFor(() => first.hellos() === 1));
          // A listing observes the rebound endpoint before the first attempt proves the secret.
          writeEntryAt(secondPath);
          yield* client.list;
          gate.resolve();
          // Either socket can win the handshake; the label of the answer does not matter here.
          yield* Fiber.join(early);
          unlinkSync(entryPath);
          const mark = hellos.length;
          yield* client.request(target, "echo", null);
          return hellos.slice(mark);
        }).pipe(
          Effect.provide(
            TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer)),
          ),
        ),
      );
      // The late proof did not roll the kept entry back: the later call dials the second endpoint first.
      expect(later[0]).toBe("second");
      // One request body per call, whatever the count of routes.
      expect(first.requests() + second.requests()).toBe(2);
    } finally {
      for (const listener of listeners) closeFake(listener);
      cleanUp();
    }
  });

  it("writes no body and closes the connection when the guard refuses after the handshake, and sends when it allows (R1, R11)", async () => {
    fresh();
    const listeners: Array<FakeListener> = [];
    const secret = randomBytes(32);
    const target = { instanceId: hex(8), sessionId: "guarded" };
    try {
      mkdirSync(folder, { mode: 0o700 });
      chmodSync(folder, 0o700);
      const path = join(folder, socketName(process.pid));
      const gate = Promise.withResolvers<void>();
      const listener = await startFakeListener(path, {
        mode: "answer",
        label: "guarded",
        secret,
        pair: target,
        gate: gate.promise,
      });
      listeners.push(listener);
      writePosixEntry(folder, {
        version: PROTOCOL_VERSION,
        ...target,
        name: "guarded",
        cwd: base,
        processId: process.pid,
        endpoint: { kind: "unix", path },
        startTime: 1_700_000_000_000,
        secret: secret.toString("hex"),
      });
      // The source session of the caller; it changes with no event while the handshake waits.
      let session = "s-1";
      const guard = (): boolean => session === "s-1";
      const outcome = await runCase(
        Effect.gen(function* () {
          const client = yield* makeClient({ requestTimeoutMs: 5_000, probeTimeoutMs: 500 });
          const call = yield* Effect.forkChild(
            client.request(target, "echo", null, undefined, guard),
          );
          yield* promised(() => waitFor(() => listener.hellos() === 1));
          session = "s-2";
          gate.resolve();
          const refused = yield* Fiber.await(call);
          // The refused connection, the only one so far, closes before the next call opens one (L4).
          yield* promised(() => waitFor(() => listener.closed() === 1));
          const refusedRequests = listener.requests();
          // The same client sends once the guard allows it.
          session = "s-1";
          const sent = yield* client.request(target, "echo", null, undefined, guard);
          return { refused, refusedRequests, sent };
        }).pipe(
          Effect.provide(
            TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer)),
          ),
        ),
      );
      expect(Exit.hasInterrupts(outcome.refused)).toBe(true);
      expect(outcome.sent).toBe("guarded");
      expect(outcome.refusedRequests).toBe(0);
      // Only the allowed call wrote a body.
      expect(listener.requests()).toBe(1);
      expect(listener.accepted()).toBe(2);
    } finally {
      for (const fake of listeners) closeFake(fake);
      cleanUp();
    }
  });
});

describe.skipIf(!POSIX)("dispatch record of a request (#260 H5)", () => {
  let base = "";
  let folder = "";
  const opened: Array<FakeListener> = [];
  const secret = randomBytes(32);
  const target = { instanceId: hex(8), sessionId: "traced" };

  /** A registry folder whose one entry names a fake listener of `options`. */
  const fresh = async (options: FakeOptions): Promise<FakeListener> => {
    base = mkdtempSync(join(tmpdir(), "tl-"));
    folder = join(base, "reg");
    mkdirSync(folder, { mode: 0o700 });
    chmodSync(folder, 0o700);
    const path = join(folder, socketName(process.pid));
    const listener = await startFakeListener(path, { secret, pair: target, ...options });
    opened.push(listener);
    writePosixEntry(folder, {
      version: PROTOCOL_VERSION,
      ...target,
      name: "traced",
      cwd: base,
      processId: process.pid,
      endpoint: { kind: "unix", path },
      startTime: 1_700_000_000_000,
      secret: secret.toString("hex"),
    });
    return listener;
  };

  const cleanUp = (): void => {
    for (const listener of opened.splice(0)) closeFake(listener);
    rmSync(base, { recursive: true, force: true });
  };

  /** One request with a fresh record; gives the record, the exit, and the failure outcome. */
  const traced = (beforeBody?: () => boolean) =>
    withClient(folder, (client) =>
      Effect.gen(function* () {
        const trace = newRequestTrace();
        const exit = yield* Effect.exit(
          client.request(target, "echo", null, undefined, beforeBody, trace),
        );
        const outcome = Option.getOrUndefined(Exit.findErrorOption(exit))?.outcome;
        return { trace, exit, outcome };
      }),
    );

  it("records the body write as done and the answer that the listener gave", async () => {
    try {
      await fresh({ mode: "answer", label: "echoed" });
      const { trace, exit } = await traced();
      expect(trace).toEqual({ write: "done", answer: { status: "ok", body: "echoed" } });
      expect(Exit.isSuccess(exit)).toBe(true);
    } finally {
      cleanUp();
    }
  });

  it("records a not-live answer after the body write as an answer, not as a lost reply", async () => {
    try {
      await fresh({ mode: "answer", result: { status: "not-live" } });
      const { trace, outcome } = await traced();
      expect(trace).toEqual({ write: "done", answer: { status: "not-live" } });
      expect(outcome).toBe("not-live");
    } finally {
      cleanUp();
    }
  });

  it("records the body write as done and no answer when the reply is lost after the body went out", async () => {
    try {
      const listener = await fresh({ mode: "answer", dropRequest: true });
      const { trace, outcome } = await traced();
      expect(listener.requests()).toBe(1);
      expect(trace).toEqual({ write: "done", answer: undefined });
      expect(outcome).toBe("unreachable");
    } finally {
      cleanUp();
    }
  });

  it("records the body write as failed when the peer closed its Unix socket right before the write", async () => {
    try {
      const listener = await fresh({ mode: "answer" });
      // The guard runs in the tick of the body write, so the peer is gone before the write call.
      const { trace, outcome } = await traced(() => {
        for (const socket of listener.sockets()) socket.destroy();
        return true;
      });
      expect(trace).toEqual({ write: "failed", answer: undefined });
      expect(outcome).toBe("unreachable");
      expect(listener.requests()).toBe(0);
    } finally {
      cleanUp();
    }
  });

  it("leaves the body write at none when the guard keeps the body back", async () => {
    try {
      const listener = await fresh({ mode: "answer" });
      const { trace, exit } = await traced(() => false);
      expect(trace).toEqual({ write: "none", answer: undefined });
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(listener.requests()).toBe(0);
    } finally {
      cleanUp();
    }
  });
});

describe.skipIf(!POSIX)("rebind route and dial slots (in-process client)", () => {
  let base = "";
  let folder = "";
  const opened: Array<FakeListener> = [];
  const secret = randomBytes(32);
  const target = { instanceId: hex(8), sessionId: "route" };

  const fresh = (): void => {
    base = mkdtempSync(join(tmpdir(), "tl-"));
    folder = join(base, "reg");
    mkdirSync(folder, { mode: 0o700 });
    chmodSync(folder, 0o700);
  };

  const cleanUp = (): void => {
    for (const listener of opened.splice(0)) closeFake(listener);
    rmSync(base, { recursive: true, force: true });
  };

  const entryAt = (path: string, pair: typeof target = target): RegistryEntry => ({
    version: PROTOCOL_VERSION,
    ...pair,
    name: pair.sessionId,
    cwd: base,
    processId: process.pid,
    endpoint: { kind: "unix", path },
    startTime: 1_700_000_000_000,
    secret: secret.toString("hex"),
  });

  const fake = async (options: FakeOptions): Promise<{ path: string; fake: FakeListener }> => {
    const path = join(folder, socketName(process.pid));
    const started = await startFakeListener(path, { secret, pair: target, ...options });
    opened.push(started);
    return { path, fake: started };
  };

  /** Forks `call` and tells whether it ended; the test clock holds its deadline meanwhile. */
  const track = <A, E>(call: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const state = { ended: false };
      const fiber = yield* Effect.forkChild(
        Effect.ensuring(
          call,
          Effect.sync(() => {
            state.ended = true;
          }),
        ),
      );
      return { fiber, ended: () => state.ended };
    });

  /** Runs `call` under the test clock and gives its failure once it ended without a clock step. */
  const failsAtOnce = <A, E>(call: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const running = yield* track(Effect.flip(call));
      yield* promised(() => waitFor(running.ended));
      return yield* Fiber.join(running.fiber);
    });

  it("delivers with the kept entry while the entry file is absent, after a first request that timed out once its body went out", async () => {
    fresh();
    try {
      const respond = Promise.withResolvers<void>();
      const held = await fake({ mode: "answer", label: "kept", respond: respond.promise });
      const entryPath = writePosixEntry(folder, entryAt(held.path));
      const [first, second] = await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            // The client never listed this target, so its first request reads the entry.
            const request = yield* track(Effect.flip(client.request(target, "echo", null)));
            yield* promised(() => waitFor(() => held.fake.requests() === 1));
            yield* TestClock.adjust(TRANSPORT_DEFAULTS.requestTimeoutMs);
            const timedOut = yield* Fiber.join(request.fiber);
            unlinkSync(entryPath);
            respond.resolve();
            return [timedOut.outcome, yield* client.request(target, "echo", null)] as const;
          }),
        "test",
      );
      expect(first).toBe("timeout");
      expect(second).toBe("kept");
    } finally {
      cleanUp();
    }
  });

  it("answers a probe whose cached challenge is held 300 ms of the 500 ms deadline beside a same-process socket that refuses", async () => {
    fresh();
    try {
      const gate = Promise.withResolvers<void>();
      const cached = await fake({ mode: "answer", gate: gate.promise });
      refusingSocket(join(folder, socketName(process.pid)));
      writePosixEntry(folder, entryAt(cached.path));
      await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            const probing = yield* track(probeOne(client, target));
            // The listener holds its challenge while the test clock runs 300 ms of the probe deadline.
            yield* promised(() => waitFor(() => cached.fake.hellos() === 1));
            yield* TestClock.adjust(300);
            expect(probing.ended()).toBe(false);
            gate.resolve();
            yield* Fiber.join(probing.fiber);
          }),
        "test",
      );
      expect(cached.fake.hellos()).toBe(1);
    } finally {
      cleanUp();
    }
  });

  it.skipIf(!LINUX)(
    "reads not-live for a missing endpoint only when another process holds its process id, by the process start token",
    async () => {
      fresh();
      try {
        const missing = join(folder, socketName(process.pid));
        const pairs = {
          owner: { instanceId: hex(8), sessionId: "owner" },
          other: { instanceId: hex(8), sessionId: "other" },
          untokened: { instanceId: hex(8), sessionId: "untokened" },
        };
        const ownToken = await runCase(
          Effect.gen(function* () {
            return yield* (yield* TalkRegistry).processStart(process.pid);
          }).pipe(
            Effect.provide(
              TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer)),
            ),
          ),
        );
        expect(ownToken).toMatch(/^linux:[0-9a-f-]+:\d+$/u);
        writePosixEntry(folder, {
          ...entryAt(missing, pairs.owner),
          ...(ownToken === undefined ? {} : { processStart: ownToken }),
        });
        writePosixEntry(folder, {
          ...entryAt(missing, pairs.other),
          processStart: `${ownToken ?? ""}0`,
        });
        writePosixEntry(folder, entryAt(missing, pairs.untokened));
        const failures = await withClient(folder, (client) =>
          Effect.forEach(Object.values(pairs), (pair) =>
            Effect.flip(client.request(pair, "echo", null)),
          ),
        );
        expect(failures.map((failure) => failure.outcome)).toEqual([
          "unreachable",
          "not-live",
          "unreachable",
        ]);
        expect(failures[1]?.reason).toMatch(/another process than the one that registered/);
      } finally {
        cleanUp();
      }
    },
  );

  it("keeps unreachable when the start token of the process that holds the process id cannot be read", async () => {
    fresh();
    try {
      const pair = { instanceId: hex(8), sessionId: "unreadable" };
      writePosixEntry(folder, {
        ...entryAt(join(folder, socketName(process.pid)), pair),
        processStart: "linux:another-boot:1",
      });
      const unreadable = Layer.effect(
        TalkRegistry,
        Effect.gen(function* () {
          const inner = yield* TalkRegistry;
          return TalkRegistry.of({ ...inner, processStart: () => Effect.succeed(undefined) });
        }),
      ).pipe(
        Layer.provide(TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer))),
      );
      const failure = await runCase(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeClient({
              requestTimeoutMs: TRANSPORT_DEFAULTS.requestTimeoutMs,
              probeTimeoutMs: TRANSPORT_DEFAULTS.probeTimeoutMs,
            });
            return yield* Effect.flip(client.request(pair, "echo", null));
          }),
        ).pipe(Effect.provide(unreadable)),
      );
      expect(failure.outcome).toBe("unreachable");
    } finally {
      cleanUp();
    }
  });

  it("keeps the entries of the targets that it reached last, up to its bound", async () => {
    fresh();
    try {
      const first = { instanceId: hex(8), sessionId: "first" };
      const second = { instanceId: hex(8), sessionId: "second" };
      const third = { instanceId: hex(8), sessionId: "third" };
      const pairs = [first, second, third];
      for (const pair of pairs)
        writePosixEntry(folder, entryAt(join(folder, socketName(process.pid)), pair));
      const known = await runCase(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeClient({
              requestTimeoutMs: TRANSPORT_DEFAULTS.requestTimeoutMs,
              probeTimeoutMs: TRANSPORT_DEFAULTS.probeTimeoutMs,
              keptEntries: 2,
            });
            for (const pair of [first, second, first, third]) yield* client.retain(pair);
            return yield* Effect.forEach(pairs, (pair) => client.known(pair.instanceId));
          }),
        ).pipe(
          Effect.provide(
            TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer)),
          ),
        ),
      );
      expect(known.map(Option.getOrUndefined)).toEqual([first, undefined, third]);
    } finally {
      cleanUp();
    }
  });

  it("reads unreachable before the deadline when every route fails at once, for a request and for a probe", async () => {
    fresh();
    try {
      // The cached socket is missing, the process id is alive, and its other socket refuses.
      writePosixEntry(folder, entryAt(join(folder, socketName(process.pid))));
      refusingSocket(join(folder, socketName(process.pid)));
      // The test clock never moves, so each call ends before its deadline or not at all.
      const [requested, probed] = await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            const request = yield* failsAtOnce(client.request(target, "echo", null));
            const probe = yield* failsAtOnce(probeOne(client, target));
            return [request, probe] as const;
          }),
        "test",
      );
      expect(requested.outcome).toBe("unreachable");
      expect(requested.reason).toMatch(/is in use/);
      expect(probed.outcome).toBe("unreachable");
      expect(probed.reason).toMatch(/is in use/);
    } finally {
      cleanUp();
    }
  });

  for (const variant of [
    "a cached endpoint with a bad proof",
    "a refused cached socket whose fresh entry gives a bad proof",
    "a deleted cached socket whose fresh entry gives a bad proof",
  ] as const) {
    for (const call of ["request", "probe"] as const) {
      it(`reads auth-failed for ${variant} after the process-id dial settles (${call})`, async () => {
        fresh();
        try {
          const bad = await fake({ mode: "bad-proof" });
          const held = await fake({ mode: "hold" });
          let cachedPath = bad.path;
          // The #249 path dials the bad proof; with a fresh entry, the process-id route dials it too.
          let badDials = 1;
          if (variant !== "a cached endpoint with a bad proof") {
            cachedPath = join(folder, socketName(process.pid));
            if (variant === "a refused cached socket whose fresh entry gives a bad proof") {
              refusingSocket(cachedPath);
            }
            badDials = 2;
          }
          writePosixEntry(folder, entryAt(cachedPath));
          // The test clock holds the deadline, so only the release of the held dial ends the call.
          const failure = await withClient(
            folder,
            (client) =>
              Effect.gen(function* () {
                yield* client.list;
                writePosixEntry(folder, entryAt(bad.path));
                const running = yield* track(
                  Effect.flip(
                    call === "request"
                      ? Effect.asVoid(client.request(target, "echo", null))
                      : probeOne(client, target),
                  ),
                );
                yield* promised(() =>
                  waitFor(
                    () =>
                      bad.fake.closed() === badDials &&
                      held.fake.accepted() === 1 &&
                      held.fake.closed() === 0,
                  ),
                );
                // The #249 path failed; the call still waits for the process-id dial.
                expect(running.ended()).toBe(false);
                held.fake.release();
                return yield* Fiber.join(running.fiber);
              }),
            "test",
          );
          expect(failure.outcome).toBe("auth-failed");
        } finally {
          cleanUp();
        }
      });
    }
  }

  it("opens at most 8 connections to one target process while two probes each try five candidate sockets", async () => {
    fresh();
    const gauge: Gauge = { open: 0, max: 0 };
    try {
      const sockets: Array<{ path: string; fake: FakeListener }> = [];
      for (let index = 0; index < 5; index += 1)
        sockets.push(await fake({ mode: "silent", gauge }));
      const other = { instanceId: hex(8), sessionId: "route-2" };
      writePosixEntry(folder, entryAt(sockets[0].path));
      writePosixEntry(folder, entryAt(sockets[1].path, other));
      await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            // The test clock holds the deadlines, so the slots stay taken while the test looks.
            const probes = yield* Effect.forkChild(client.probeAll([target, other]));
            yield* promised(() => waitFor(() => gauge.open === 2));
            yield* TestClock.adjust(SECONDARY_DIAL_STAGGER_MS);
            yield* promised(() => waitFor(() => gauge.open === DIAL_SLOTS));
            yield* promised(() => sleep(200));
            expect(gauge.max).toBe(DIAL_SLOTS);
            expect(sockets.reduce((sum, item) => sum + item.fake.accepted(), 0)).toBe(DIAL_SLOTS);
            yield* Fiber.interrupt(probes);
            yield* promised(() => waitFor(() => gauge.open === 0));
          }),
        "test",
      );
      expect(gauge.max).toBe(DIAL_SLOTS);
    } finally {
      cleanUp();
    }
  });

  it("reads the socket names once for a probe batch, and again for a request alone, which finds a socket that a rebind made", async () => {
    fresh();
    const reads: SocketReads = { count: 0 };
    try {
      const pairs = [
        target,
        { instanceId: hex(8), sessionId: "route-2" },
        { instanceId: hex(8), sessionId: "route-3" },
      ];
      const listeners: Array<{ path: string; fake: FakeListener }> = [];
      for (const pair of pairs) {
        const started = await fake({ mode: "answer", pair });
        listeners.push(started);
        writePosixEntry(folder, entryAt(started.path, pair));
      }
      const [probed, batchReads, answer] = await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            reads.count = 0;
            const results = yield* client.probeAll(pairs);
            const counted = reads.count;
            // The listener of the target rebinds: its old socket and its entry go away.
            const old = listeners[0];
            old.fake.server.close();
            rmSync(old.path, { force: true });
            rmSync(join(folder, entryFileName(target.instanceId, target.sessionId)));
            yield* promised(() => fake({ mode: "answer", label: "rebound" }));
            const body = yield* client.request(target, "echo", null);
            return [results, counted, body] as const;
          }),
        "test",
        reads,
      );
      expect(probed.map((result) => result._tag)).toEqual(["Success", "Success", "Success"]);
      expect(batchReads).toBe(1);
      expect(answer).toBe("rebound");
      expect(reads.count).toBe(2);
    } finally {
      cleanUp();
    }
  });

  it("ends the losing routes and their slot waits at the first completed proof, so a probe of the same process gets a slot", async () => {
    fresh();
    const gauge: Gauge = { open: 0, max: 0 };
    try {
      const challenge = Promise.withResolvers<void>();
      const response = Promise.withResolvers<void>();
      // The winner holds its challenge until the other routes fill the slots, then holds its answer.
      const winner = await fake({
        mode: "answer",
        label: "winner",
        gate: challenge.promise,
        respond: response.promise,
        gauge,
      });
      // Seven silent sockets take the free slots in the handshake; seven more routes wait for a slot.
      for (let index = 0; index < 2 * (DIAL_SLOTS - 1); index += 1)
        await fake({ mode: "silent", gauge });
      const other = { instanceId: hex(8), sessionId: "route-2" };
      const second = await fake({ mode: "answer", label: "second", pair: other });
      writePosixEntry(folder, entryAt(winner.path));
      writePosixEntry(folder, entryAt(second.path, other));
      const [probed, answer] = await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            const requesting = yield* track(client.request(target, "echo", null));
            yield* promised(() => waitFor(() => winner.fake.hellos() === 1));
            yield* TestClock.adjust(SECONDARY_DIAL_STAGGER_MS);
            yield* promised(() =>
              waitFor(() => gauge.open === DIAL_SLOTS && winner.fake.hellos() === 1),
            );
            challenge.resolve();
            yield* promised(() => waitFor(() => winner.fake.requests() === 1));
            // The winner holds its answer; the probe of another pair of the process needs a slot.
            const probing = yield* track(client.probeAll([other]));
            yield* promised(() => waitFor(probing.ended));
            const results = yield* Fiber.join(probing.fiber);
            yield* promised(() => waitFor(() => gauge.open === 1));
            // The route that won still runs.
            expect(requesting.ended()).toBe(false);
            response.resolve();
            return [results, yield* Fiber.join(requesting.fiber)] as const;
          }),
        "test",
      );
      expect(probed.map((result) => result._tag)).toEqual(["Success"]);
      expect(answer).toBe("winner");
      expect(winner.fake.requests()).toBe(1);
    } finally {
      cleanUp();
    }
  });

  it("staggers secondary same-PID sockets when primary connects and dials immediately when primary connect fails", async () => {
    fresh();
    try {
      const primary = await fake({ mode: "answer", label: "primary" });
      const secondary = await fake({ mode: "answer", label: "secondary" });
      writePosixEntry(folder, entryAt(primary.path));
      const fastAnswer = await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            return yield* client.request(target, "echo", null);
          }),
        "test",
      );
      expect(fastAnswer).toBe("primary");
      expect(secondary.fake.accepted()).toBe(0);

      closeFake(primary.fake);
      const missingPrimary = join(folder, socketName(process.pid));
      writePosixEntry(folder, entryAt(missingPrimary));
      const fallbackAnswer = await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            return yield* client.request(target, "echo", null);
          }),
        "test",
      );
      expect(fallbackAnswer).toBe("secondary");
      expect(secondary.fake.accepted()).toBeGreaterThanOrEqual(1);
    } finally {
      cleanUp();
    }
  });

  it("dials secondary sockets immediately under tight deadlines when primary stalls and keeps stagger under generous deadlines", async () => {
    fresh();
    try {
      const stalled = await fake({ mode: "silent" });
      const secondary = await fake({ mode: "answer", label: "secondary" });
      writePosixEntry(folder, entryAt(stalled.path));

      const shortDeadlineAnswer = await runCase(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeClient({
              requestTimeoutMs: 5_000,
              probeTimeoutMs: 500,
              secondaryDialStaggerMs: 2_000,
            });
            yield* client.list;
            return yield* client.request(target, "echo", null, 1_500);
          }),
        ).pipe(
          Effect.provide(
            TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer)),
          ),
        ),
      );
      expect(shortDeadlineAnswer).toBe("secondary");
      expect(stalled.fake.accepted()).toBeGreaterThanOrEqual(1);
      expect(secondary.fake.accepted()).toBe(1);

      const boundaryAnswer = await withClient(
        folder,
        (client) =>
          Effect.gen(function* () {
            yield* client.list;
            return yield* client.request(target, "echo", null, SECONDARY_DIAL_STAGGER_MS * 2);
          }),
        "test",
      );
      expect(boundaryAnswer).toBe("secondary");
      expect(secondary.fake.accepted()).toBe(2);

      closeFake(stalled.fake);
      rmSync(stalled.path, { force: true });
      const fastPrimary = await fake({ mode: "answer", label: "primary" });
      writePosixEntry(folder, entryAt(fastPrimary.path));
      const beforeGenerous = secondary.fake.accepted();
      const generousAnswer = await runCase(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeClient({
              requestTimeoutMs: 5_000,
              probeTimeoutMs: 500,
              secondaryDialStaggerMs: 2_000,
            });
            yield* client.list;
            return yield* client.request(target, "echo", null, 5_000);
          }),
        ).pipe(
          Effect.provide(
            TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer)),
          ),
        ),
      );
      expect(generousAnswer).toBe("primary");
      expect(secondary.fake.accepted()).toBe(beforeGenerous);
    } finally {
      cleanUp();
    }
  });

  it("ignores wall-clock rollback when computing remaining budget for secondary dial stagger", async () => {
    fresh();
    try {
      const stalled = await fake({ mode: "silent" });
      const secondary = await fake({ mode: "answer", label: "secondary" });
      writePosixEntry(folder, entryAt(stalled.path));
      const liveClock = Clock.Clock.defaultValue();
      let wallClockReads = 0;
      let deliverStarted = false;
      let monotonicReads = 0;
      const currentWallMillis = (): number => {
        const now = liveClock.currentTimeMillisUnsafe();
        if (!deliverStarted) return now;
        wallClockReads += 1;
        return wallClockReads === 1 && stalled.fake.accepted() === 0 ? now : now - 1_000;
      };
      const rollbackClock: Clock.Clock = {
        currentTimeMillis: Effect.sync(currentWallMillis),
        currentTimeMillisUnsafe: currentWallMillis,
        currentTimeNanos: Effect.sync(() => BigInt(currentWallMillis()) * 1_000_000n),
        currentTimeNanosUnsafe: () => BigInt(currentWallMillis()) * 1_000_000n,
        monotonicTimeNanos: Effect.sync(() => {
          if (deliverStarted) monotonicReads += 1;
          return liveClock.monotonicTimeNanosUnsafe();
        }),
        monotonicTimeNanosUnsafe: () => {
          if (deliverStarted) monotonicReads += 1;
          return liveClock.monotonicTimeNanosUnsafe();
        },
        sleep: (duration) => liveClock.sleep(duration),
      };

      const answer = await runCase(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeClient({
              requestTimeoutMs: 5_000,
              probeTimeoutMs: 500,
              secondaryDialStaggerMs: 400,
            });
            yield* client.list;
            deliverStarted = true;
            return yield* client.request(target, "echo", null, 250);
          }),
        ).pipe(
          Effect.provide(
            TalkRegistry.layerPosix(folder).pipe(Layer.provide(TalkPosixSystem.layer)),
          ),
          Effect.provideService(Clock.Clock, rollbackClock),
        ),
      );
      expect(answer).toBe("secondary");
      expect(stalled.fake.accepted()).toBeGreaterThanOrEqual(1);
      expect(secondary.fake.accepted()).toBe(1);
      expect(monotonicReads).toBeGreaterThanOrEqual(2);
    } finally {
      cleanUp();
    }
  });
});

// --- Spawned peers ---------------------------------------------------------------

const Reply = Schema.Struct({
  id: Schema.Number,
  ok: Schema.Boolean,
  value: Schema.optionalKey(Schema.Unknown),
  tag: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});
type Reply = typeof Reply.Type;
const isReply = Schema.is(Reply);

const Ready = Schema.Struct({
  ready: Schema.Literal(true),
  pid: Schema.Number,
  folder: Schema.String,
});
type Ready = typeof Ready.Type;
const isReady = Schema.is(Ready);

const Registration = Schema.Struct({
  instanceId: Schema.String,
  sessionId: Schema.String,
  fileName: Schema.String,
});
type Registration = typeof Registration.Type;
const isRegistration = Schema.is(Registration);

const Status = Schema.Struct({
  folder: Schema.String,
  endpoint: Schema.optionalKey(Endpoint),
  closedListeners: Schema.Number,
  unauthenticated: Schema.Number,
  heldRequests: Schema.Number,
  registrations: Schema.Array(
    Schema.Struct({
      instanceId: Schema.String,
      sessionId: Schema.String,
      live: Schema.Boolean,
      stale: Schema.Boolean,
    }),
  ),
});
type Status = typeof Status.Type;
const isStatus = Schema.is(Status);

const Listing = Schema.Struct({
  peers: Schema.Array(
    Schema.Struct({
      instanceId: Schema.String,
      sessionId: Schema.String,
      name: Schema.String,
      cwd: Schema.String,
    }),
  ),
  rejected: Schema.Array(Schema.Struct({ fileName: Schema.String, reason: Schema.String })),
  pruned: Schema.Array(Schema.String),
});
type Listing = typeof Listing.Type;
const isListing = Schema.is(Listing);

const targetOf = (registration: Registration) => ({
  instanceId: registration.instanceId,
  sessionId: registration.sessionId,
});

/** One spawned peer, driven by JSON lines. */
class Peer {
  private nextId = 0;
  private readonly waiting = new Map<
    number,
    {
      readonly op: string;
      readonly resolve: (reply: Reply) => void;
      readonly reject: (error: Error) => void;
    }
  >();
  private end: string | undefined;
  readonly stderr: Array<string> = [];
  readonly ready: Promise<Ready>;
  readonly exited: Promise<number | null>;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    const ready = Promise.withResolvers<Ready>();
    this.ready = ready.promise;
    const exited = Promise.withResolvers<number | null>();
    this.exited = exited.promise;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.stderr.push(chunk));
    child.stdin.on("error", () => undefined);
    child.on("close", (code, signal) => {
      this.end = `peer ${child.pid} exited with ${signal ?? `code ${code}`}`;
      ready.reject(new Error(`${this.end}: ${this.stderr.join("")}`));
      for (const { op, reject } of this.waiting.values()) {
        reject(new Error(`${this.end} before it answered ${op}`));
      }
      this.waiting.clear();
      exited.resolve(code);
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      // Effect log lines of the transport go to standard output too; replies are JSON objects.
      if (!line.startsWith("{")) {
        this.stderr.push(`${line}\n`);
        return;
      }
      const message: unknown = JSON.parse(line);
      if (Predicate.hasProperty(message, "ready") && message.ready === true) {
        if (isReady(message)) ready.resolve(message);
        else ready.reject(new Error("invalid peer ready message"));
        return;
      }
      if (!Predicate.hasProperty(message, "id") || !Predicate.isNumber(message.id)) return;
      const pending = this.waiting.get(message.id);
      if (pending === undefined) return;
      if (isReply(message)) pending.resolve(message);
      else pending.reject(new Error(`invalid peer reply to ${pending.op}`));
      this.waiting.delete(message.id);
    });
  }

  static start(bundle: string, env: NodeJS.ProcessEnv): Peer {
    return new Peer(
      spawn(BUN_RUNTIME, [PEER_SCRIPT, bundle], { cwd: REPO_DIR, env, stdio: "pipe" }),
    );
  }

  send(op: string, args: Record<string, unknown> = {}): Promise<Reply> {
    if (this.end !== undefined) return Promise.reject(new Error(`${this.end} before ${op}`));
    const id = this.nextId++;
    const reply = Promise.withResolvers<Reply>();
    this.waiting.set(id, { op, resolve: reply.resolve, reject: reply.reject });
    this.child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    return reply.promise;
  }

  call(op: "register", args: Record<string, unknown>): Promise<Registration>;
  call(op: "status"): Promise<Status>;
  call(op: "list"): Promise<Listing>;
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
  async call(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const reply = await this.send(op, args);
    if (!reply.ok) {
      throw new Error(`${op} failed: ${reply.tag} ${reply.outcome} ${reply.reason}`);
    }
    if (
      (op === "register" && !isRegistration(reply.value)) ||
      (op === "status" && !isStatus(reply.value)) ||
      (op === "list" && !isListing(reply.value))
    ) {
      throw new Error(`invalid peer result for ${op}`);
    }
    return reply.value;
  }

  kill(): void {
    this.child.kill("SIGKILL");
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const timer = setTimeout(() => this.kill(), 5_000);
    this.send("exit").catch(() => undefined);
    await this.exited;
    clearTimeout(timer);
  }
}

describe("talk transport between spawned Bun peers", () => {
  let outDir = "";
  let base = "";
  let folder = "";
  let bundle = "";
  let env: NodeJS.ProcessEnv = {};
  let a: Peer;
  let b: Peer;
  const extraPeers: Array<Peer> = [];
  let aRegistration: Registration;
  let bRegistration: Registration;
  let removesFolder = false;

  const foreignNames = ["foreign.txt", "token", "daemon.sock", "units"];
  const garbageEntry = entryFileName("cccccccccccccccc", "garbage");

  const status = (peer: Peer): Promise<Status> => peer.call("status");
  const unixPath = (endpoint: Endpoint | undefined): string =>
    endpoint?.kind === "unix" ? endpoint.path : "";
  const startPeer = async (extraEnv: NodeJS.ProcessEnv = {}): Promise<Peer> => {
    const peer = Peer.start(bundle, { ...env, ...extraEnv });
    extraPeers.push(peer);
    await peer.ready;
    return peer;
  };

  /** Writes an entry file as the registry would; sealed on Windows. */
  const writeEntry = async (entry: RegistryEntry): Promise<string> => {
    const path = join(folder, entryFileName(entry.instanceId, entry.sessionId));
    if (WINDOWS) {
      const [blob] = await Effect.runPromise(
        sealEntries([encodeEntry(entry)]).pipe(Effect.provide(TalkDpapi.layer)),
      );
      writeFileSync(path, blob);
    } else {
      writeFileSync(path, encodeEntry(entry), { mode: 0o600 });
      chmodSync(path, 0o600);
    }
    return path;
  };

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), "tb-"));
    const build = runTalkBuildFunction("buildTalk", [{ entry: TALK_ENTRY, outDir }]);
    expect(build.stderr).toBe("");
    expect(build.status).toBe(0);
    bundle = join(outDir, "talk.js");
  }, SPAWN_TIMEOUT_MS);

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    removesFolder = false;
    base = mkdtempSync(join(tmpdir(), "tt-"));
    folder = join(base, "reg");
    mkdirSync(folder, { mode: 0o700 });
    if (!WINDOWS) chmodSync(folder, 0o700);
    // Names that talk does not own; they must survive every step.
    writeFileSync(join(folder, "foreign.txt"), "keep");
    writeFileSync(join(folder, "token"), "keep");
    writeFileSync(join(folder, "daemon.sock"), "keep");
    mkdirSync(join(folder, "units"));
    writeFileSync(join(folder, garbageEntry), "garbage", { mode: 0o600 });

    env = { ...process.env, DOCKS_KIT_TALK_DIR: folder, TALK_PEER_REPAIR_MS: String(REPAIR_MS) };
    a = Peer.start(bundle, env);
    b = Peer.start(bundle, env);
    const [readyA] = await Promise.all([a.ready, b.ready]);
    expect(readyA.folder).toBe(folder);
    aRegistration = await a.call("register", { sessionId: "session-a", name: "a" });
    bRegistration = await b.call("register", { sessionId: "session-b", name: "b" });
    expect(aRegistration.instanceId).toMatch(/^[0-9a-f]{16}$/);
  }, SPAWN_TIMEOUT_MS);

  afterEach(async () => {
    await Promise.all([a, b, ...extraPeers.splice(0)].filter(Boolean).map((peer) => peer.stop()));
    try {
      if (!removesFolder) {
        for (const name of foreignNames) expect(existsSync(join(folder, name)), name).toBe(true);
        expect(readFileSync(join(folder, garbageEntry), "utf8")).toBe("garbage");
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, SPAWN_TIMEOUT_MS);

  it(
    "lists both peers and carries a request in each direction",
    async () => {
      const listing = await b.call("list");
      expect(listing.peers.map((peer) => peer.sessionId).sort()).toEqual([
        "session-a",
        "session-b",
      ]);
      expect(
        await b.call("request", { target: targetOf(aRegistration), kind: "echo", body: { n: 1 } }),
      ).toEqual({ echo: { n: 1 }, by: "session-a" });
      expect(
        await a.call("request", { target: targetOf(bRegistration), kind: "echo", body: "x" }),
      ).toEqual({ echo: "x", by: "session-b" });
      expect((await a.send("probe", { target: targetOf(bRegistration) })).ok).toBe(true);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gives not-found for a target that no entry names",
    async () => {
      const reply = await b.send("request", {
        target: { instanceId: "ffffffffffffffff", sessionId: "nobody" },
        kind: "echo",
      });
      expect(reply).toMatchObject({ ok: false, outcome: "not-found" });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "rejects an empty session id before it binds or publishes",
    async () => {
      const reply = await a.send("register", { sessionId: "" });
      expect(reply).toMatchObject({
        ok: false,
        tag: "TalkRegisterError",
        reason: expect.stringMatching(/session id is not valid/),
      });
      expect((await status(a)).registrations.map((item) => item.sessionId)).toEqual(["session-a"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gives auth-failed for a listener without the secret, and the client sends it only hello",
    async () => {
      const received: Array<{ readonly type?: string }> = [];
      const closed = Promise.withResolvers<void>();
      const fake: Server = createServer((socket) => {
        socket.on("error", () => undefined);
        let buffered: Buffer = Buffer.alloc(0);
        let answered = false;
        socket.on("data", (chunk: Buffer) => {
          buffered = takeFrames(Buffer.concat([buffered, chunk]), received);
          if (!answered && received.length > 0) {
            answered = true;
            socket.write(frame({ type: "challenge", nonce: hex(32), hmac: hex(32) }));
            // A listener without the secret also claims the end; the client must not believe it.
            socket.write(frame({ type: "ended" }));
          }
        });
        socket.on("close", () => closed.resolve());
      });
      const endpoint: Endpoint = WINDOWS
        ? { kind: "tcp", port: 0 }
        : { kind: "unix", path: join(folder, socketName(process.pid)) };
      const listening = Promise.withResolvers<void>();
      fake.listen(
        endpoint.kind === "unix" ? { path: endpoint.path } : { host: "127.0.0.1", port: 0 },
        () => listening.resolve(),
      );
      await listening.promise;
      const address = fake.address();
      const forgedEndpoint: Endpoint =
        endpoint.kind === "tcp" && address !== null && typeof address === "object"
          ? { kind: "tcp", port: address.port }
          : endpoint;
      const forged = await writeEntry({
        version: PROTOCOL_VERSION,
        instanceId: "aaaaaaaaaaaaaaaa",
        sessionId: "forged",
        name: "forged",
        cwd: base,
        processId: process.pid,
        endpoint: forgedEndpoint,
        startTime: Date.now(),
        secret: hex(32),
      });
      try {
        const reply = await b.send("request", {
          target: { instanceId: "aaaaaaaaaaaaaaaa", sessionId: "forged" },
          kind: "echo",
        });
        expect(reply).toMatchObject({ ok: false, outcome: "auth-failed" });
        await closed.promise;
        expect(received.map((item) => item.type)).toEqual(["hello"]);
      } finally {
        fake.close();
        rmSync(forged, { force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "closes a connection whose client proof does not match, before any ready",
    async () => {
      const { endpoint } = await status(a);
      const raw = await rawConnect(endpoint!);
      raw.socket.write(
        frame({
          type: "hello",
          version: PROTOCOL_VERSION,
          ...targetOf(aRegistration),
          nonce: hex(32),
        }),
      );
      await waitFor(() => raw.frames.length > 0);
      expect(raw.frames[0]).toMatchObject({ type: "challenge" });
      raw.socket.write(frame({ type: "proof", hmac: hex(32) }));
      await waitFor(() => raw.closedAt !== undefined);
      expect(raw.frames.map((received) => received.type)).toEqual(["challenge"]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "delivers with the kept entry of a listing and of a reached target while the entry file is absent",
    async () => {
      // A long repair interval keeps the entry absent during the sends.
      const slow = await startPeer({ TALK_PEER_REPAIR_MS: "600000" });
      const registration = await slow.call("register", { sessionId: "slow" });
      await b.call("list");
      // A never listed this target; its first request reads the entry and keeps it.
      expect(
        await a.call("request", { target: targetOf(registration), kind: "echo", body: "first" }),
      ).toEqual({ echo: "first", by: "slow" });
      const path = join(folder, registration.fileName);
      unlinkSync(path);
      expect(
        await b.call("request", { target: targetOf(registration), kind: "echo", body: "kept" }),
      ).toEqual({ echo: "kept", by: "slow" });
      expect(
        await a.call("request", { target: targetOf(registration), kind: "echo", body: "reached" }),
      ).toEqual({ echo: "reached", by: "slow" });
      expect(existsSync(path)).toBe(false);
      await slow.stop();
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "re-creates a deleted entry file (integration)",
    async () => {
      const path = join(folder, aRegistration.fileName);
      unlinkSync(path);
      // The exact interval is proven in-process with a test clock.
      await waitFor(() => existsSync(path));
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(WINDOWS)(
    "rebinds after the socket file is deleted, closes the old listener, and the kept entry reaches the new endpoint",
    async () => {
      await b.call("list");
      const before = await status(a);
      const oldPath = unixPath(before.endpoint);
      const held = join(base, "held.sock");
      // A hard link keeps the old socket reachable while its listener is open.
      if (LINUX) {
        linkSync(oldPath, held);
        const probe = await rawConnect({ kind: "unix", path: held });
        probe.socket.destroy();
      }
      unlinkSync(oldPath);
      let after = before;
      await waitFor(async () => {
        after = await status(a);
        return (
          unixPath(after.endpoint) !== oldPath &&
          after.registrations.every((registration) => !registration.stale)
        );
      });
      expect(after.closedListeners).toBe(before.closedListeners + 1);
      const entry = readPosixEntry(folder, aRegistration.fileName);
      expect(entry.endpoint).toEqual(after.endpoint);
      if (LINUX) {
        const refused = await rawConnect({ kind: "unix", path: held }).then(
          (raw) => {
            raw.socket.destroy();
            return "";
          },
          (error: NodeJS.ErrnoException) => error.code ?? "",
        );
        expect(refused).toBe("ECONNREFUSED");
        rmSync(held, { force: true });
      }
      // B still holds the old endpoint; its re-read finds the new one.
      expect(
        await b.call("request", { target: targetOf(aRegistration), kind: "echo", body: "moved" }),
      ).toEqual({ echo: "moved", by: "session-a" });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gives unreachable with the reason when the entry lookup fails a trust check",
    async () => {
      // A target that A never listed or reached, so A must read its entry.
      const fresh = await b.call("register", { sessionId: "lookup" });
      if (!WINDOWS) chmodSync(folder, 0o755);
      try {
        const reply = await a.send("request", { target: targetOf(fresh), kind: "echo" });
        if (WINDOWS) {
          expect(reply).toMatchObject({ ok: true });
        } else {
          expect(reply).toMatchObject({
            ok: false,
            outcome: "unreachable",
            reason: expect.stringMatching(/entry lookup failed.*0755/),
          });
        }
      } finally {
        if (!WINDOWS) chmodSync(folder, 0o700);
      }
      expect(await a.call("request", { target: targetOf(fresh), kind: "echo", body: 1 })).toEqual({
        echo: 1,
        by: "lookup",
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "rejects an entry whose socket path breaks the name rules and leaves it in place",
    async () => {
      const endpoint: Endpoint = WINDOWS
        ? { kind: "unix", path: "C:\\outside.sock" }
        : { kind: "unix", path: join(base, "fedcba9876543210.sock") };
      const path = await writeEntry({
        version: PROTOCOL_VERSION,
        instanceId: "bbbbbbbbbbbbbbbb",
        sessionId: "bad-path",
        name: "bad",
        cwd: base,
        processId: 999_999_999,
        endpoint,
        startTime: Date.now(),
        secret: hex(32),
      });
      try {
        const listing = await b.call("list");
        const rejected = listing.rejected.find(
          (item) => item.fileName === entryFileName("bbbbbbbbbbbbbbbb", "bad-path"),
        );
        expect(rejected?.reason).toMatch(WINDOWS ? /endpoint/ : /socket path/);
        expect(listing.peers.some((peer) => peer.sessionId === "bad-path")).toBe(false);
        expect(existsSync(path)).toBe(true);
      } finally {
        rmSync(path, { force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "admits 32 unauthenticated connections and closes the 33rd at once",
    async () => {
      const capped = await startPeer({ TALK_PEER_HANDSHAKE_MS: String(SPAWN_TIMEOUT_MS) });
      const registration = await capped.call("register", { sessionId: "capped" });
      const { endpoint } = await status(capped);
      const pending = await Promise.all(
        Array.from({ length: MAX_UNAUTHENTICATED }, () => rawConnect(endpoint!)),
      );
      await waitFor(async () => (await status(capped)).unauthenticated === MAX_UNAUTHENTICATED);
      const extra = await rawConnect(endpoint!);
      await waitFor(
        async () =>
          extra.closedAt !== undefined ||
          (await status(capped)).unauthenticated > MAX_UNAUTHENTICATED,
      );
      expect((await status(capped)).unauthenticated).toBe(MAX_UNAUTHENTICATED);
      await waitFor(() => extra.closedAt !== undefined);
      // The handshake deadline of this peer outlasts the case, so only the cap closed a connection.
      expect(pending.every((raw) => raw.closedAt === undefined)).toBe(true);
      for (const raw of pending) raw.socket.destroy();
      await waitFor(async () => (await status(capped)).unauthenticated === 0);
      expect(
        await b.call("request", { target: targetOf(registration), kind: "echo", body: "after" }),
      ).toEqual({ echo: "after", by: "capped" });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "closes each unauthenticated connection at the handshake deadline before any frame",
    async () => {
      const { endpoint } = await status(a);
      const pending = await Promise.all(
        Array.from({ length: MAX_UNAUTHENTICATED }, () => rawConnect(endpoint!)),
      );
      // The exact deadline is proven in-process with a test clock.
      await waitFor(() => pending.every((raw) => raw.closedAt !== undefined));
      expect(pending.every((raw) => raw.frames.length === 0)).toBe(true);
      expect((await status(a)).unauthenticated).toBe(0);
      expect(
        await b.call("request", { target: targetOf(aRegistration), kind: "echo", body: "after" }),
      ).toEqual({ echo: "after", by: "session-a" });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "closes a connection that announces a frame above 1 MiB",
    async () => {
      // The handshake deadline of this peer outlasts the case, so only the frame size can close it.
      const capped = await startPeer({ TALK_PEER_HANDSHAKE_MS: String(SPAWN_TIMEOUT_MS) });
      await capped.call("register", { sessionId: "capped" });
      const { endpoint } = await status(capped);
      const raw = await rawConnect(endpoint!);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(1_048_577);
      raw.socket.write(Buffer.concat([header, Buffer.from("{}")]));
      await waitFor(() => raw.closedAt !== undefined);
      expect(raw.frames).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "closes the connection when the response is above the frame cap or the handler fails",
    async () => {
      // The request fits in one frame; the echo response with its wrapper does not. The request
      // timeout outlasts the case, so `unreachable` shows that each request failed at once.
      const body = "x".repeat(1_048_576 - 60);
      expect(
        await b.send("request", {
          target: targetOf(aRegistration),
          kind: "echo",
          body,
          timeoutMs: SPAWN_TIMEOUT_MS,
        }),
      ).toMatchObject({ ok: false, outcome: "unreachable" });
      expect(
        await b.send("request", {
          target: targetOf(aRegistration),
          kind: "die",
          timeoutMs: SPAWN_TIMEOUT_MS,
        }),
      ).toMatchObject({ ok: false, outcome: "unreachable" });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "answers a held request with not-live at withdrawal, then ended for the old target before and after a listing",
    async () => {
      const oldTarget = targetOf(aRegistration);
      const held = b.send("request", {
        target: oldTarget,
        kind: "wait",
        body: null,
        timeoutMs: SPAWN_TIMEOUT_MS,
      });
      await waitFor(async () => (await status(a)).heldRequests === 1);
      await a.call("withdraw", { target: oldTarget });
      expect(await held).toMatchObject({
        ok: false,
        outcome: "not-live",
        reason: expect.stringMatching(/held/),
      });
      expect(existsSync(join(folder, aRegistration.fileName))).toBe(false);
      // The same session id registers again: a new target on the same listener.
      const resumed = await a.call("register", { sessionId: "session-a" });
      expect(resumed.instanceId).not.toBe(oldTarget.instanceId);
      const ended = {
        ok: false,
        outcome: "not-live",
        reason: expect.stringMatching(/ended/),
      };
      expect(await b.send("request", { target: oldTarget, kind: "echo" })).toMatchObject(ended);
      const listing = await b.call("list");
      expect(listing.peers.map((peer) => peer.instanceId)).toContain(resumed.instanceId);
      expect(listing.peers.map((peer) => peer.instanceId)).not.toContain(oldTarget.instanceId);
      expect(await b.send("request", { target: oldTarget, kind: "echo" })).toMatchObject(ended);
      expect(await b.call("request", { target: targetOf(resumed), kind: "echo", body: 2 })).toEqual(
        { echo: 2, by: "session-a" },
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "prunes a killed peer: a client that knew it gets not-live, a fresh client not-found",
    async () => {
      const c = await startPeer();
      const registration = await c.call("register", { sessionId: "session-c" });
      const cStatus = await status(c);
      const listed = await b.call("list");
      expect(listed.peers.some((peer) => peer.sessionId === "session-c")).toBe(true);
      c.kill();
      await c.exited;
      const listing = await b.call("list");
      expect(listing.pruned).toEqual([registration.fileName]);
      expect(listing.peers.some((peer) => peer.sessionId === "session-c")).toBe(false);
      expect(existsSync(join(folder, registration.fileName))).toBe(false);
      if (cStatus.endpoint?.kind === "unix") expect(existsSync(cStatus.endpoint.path)).toBe(false);
      expect(
        await b.send("request", { target: targetOf(registration), kind: "echo" }),
      ).toMatchObject({ ok: false, outcome: "not-live" });
      // A never listed or reached C.
      expect(
        await a.send("request", { target: targetOf(registration), kind: "echo" }),
      ).toMatchObject({ ok: false, outcome: "not-found" });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "destroys connections in the handshake when the transport ends",
    async () => {
      // The handshake deadline of this peer outlasts the case, so only the end of the transport
      // can close the connection.
      const d = await startPeer({ TALK_PEER_HANDSHAKE_MS: String(SPAWN_TIMEOUT_MS) });
      await d.call("register", { sessionId: "session-d" });
      const { endpoint } = await status(d);
      const raw = await rawConnect(endpoint!);
      await waitFor(async () => (await status(d)).unauthenticated === 1);
      await d.call("dispose");
      await waitFor(() => raw.closedAt !== undefined);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "leaves every name that talk does not own in place",
    async () => {
      for (const name of foreignNames) expect(existsSync(join(folder, name)), name).toBe(true);
      expect(readFileSync(join(folder, garbageEntry), "utf8")).toBe("garbage");
      const listing = await b.call("list");
      expect(listing.rejected.map((item) => item.fileName)).toContain(garbageEntry);
      expect(listing.pruned).toEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "re-creates a removed registry folder, rebinds on POSIX, and republishes",
    async () => {
      const own = await a.call("register", { sessionId: "folder-a" });
      const other = await b.call("register", { sessionId: "folder-b" });
      const before = await status(a);
      removesFolder = true;
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
      let after = before;
      await waitFor(async () => {
        after = await status(a);
        return (
          existsSync(join(folder, own.fileName)) &&
          existsSync(join(folder, other.fileName)) &&
          after.registrations.every((registration) => !registration.stale)
        );
      });
      if (WINDOWS) {
        // Windows keeps its port and only republishes.
        expect(after.endpoint).toEqual(before.endpoint);
      } else {
        expect(statSync(folder).mode & 0o777).toBe(0o700);
        expect(unixPath(after.endpoint)).not.toBe(unixPath(before.endpoint));
        expect(after.closedListeners).toBe(before.closedListeners + 1);
      }
      const listing = await b.call("list");
      expect(listing.peers.map((peer) => peer.sessionId)).toEqual(
        expect.arrayContaining(["folder-a", "folder-b"]),
      );
      expect(
        await b.call("request", { target: targetOf(own), kind: "echo", body: "again" }),
      ).toEqual({ echo: "again", by: "folder-a" });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "updates the name and folder of a registration under the same identity",
    async () => {
      const registration = await a.call("register", {
        sessionId: "update-a",
        name: "before",
      });
      const target = targetOf(registration);
      await b.call("list");
      await a.call("update", { target, name: "after", cwd: base });
      // The entry that B kept before the update still sends.
      expect(await b.call("request", { target, kind: "echo", body: "kept" })).toEqual({
        echo: "kept",
        by: "update-a",
      });
      const listing = await b.call("list");
      expect(
        listing.peers.find((peer) => peer.instanceId === registration.instanceId),
      ).toMatchObject({ sessionId: "update-a", name: "after", cwd: base });
      await a.call("withdraw", { target });
      expect(await a.send("update", { target, name: "late" })).toMatchObject({
        ok: false,
        tag: "TalkUpdateError",
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "retains a listed pair that still routes after its entry file is removed, and fails not-found for an unknown pair",
    async () => {
      // A long repair interval keeps the entry absent during the send.
      const slow = await startPeer({ TALK_PEER_REPAIR_MS: "600000" });
      const registration = await slow.call("register", { sessionId: "retained" });
      const target = targetOf(registration);
      const listing = await b.call("list");
      expect(listing.peers.map((peer) => peer.instanceId)).toContain(registration.instanceId);
      // A peer that never listed or reached the pair.
      const keeper = await startPeer();
      await keeper.call("retain", { target });
      unlinkSync(join(folder, registration.fileName));
      expect(await keeper.call("request", { target, kind: "echo", body: "retained" })).toEqual({
        echo: "retained",
        by: "retained",
      });
      expect(
        await keeper.send("retain", {
          target: { instanceId: "eeeeeeeeeeeeeeee", sessionId: "nobody" },
        }),
      ).toMatchObject({ ok: false, outcome: "not-found" });
      await keeper.stop();
      await slow.stop();
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "finds the old pair of a session that registered again, whose request reads not-live, and nothing for an id never seen",
    async () => {
      const old = await a.call("register", { sessionId: "known-a" });
      await b.call("list");
      await a.call("withdraw", { target: targetOf(old) });
      const renewed = await a.call("register", { sessionId: "known-a" });
      expect(renewed.instanceId).not.toBe(old.instanceId);
      const pair = await b.call("known", { instanceId: old.instanceId });
      expect(pair).toEqual(targetOf(old));
      expect(await b.send("request", { target: pair, kind: "echo" })).toMatchObject({
        ok: false,
        outcome: "not-live",
      });
      expect(await b.call("known", { instanceId: "dddddddddddddddd" })).toBeNull();
      await a.call("withdraw", { target: targetOf(renewed) });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "withdraws a registration whose admission the hook refuses: a request and a probe read not-live and the listing drops it",
    async () => {
      const requested = await a.call("register", { sessionId: "refused-r" });
      const probed = await a.call("register", { sessionId: "refused-p" });
      await b.call("list");
      for (const registration of [requested, probed]) {
        await a.call("refuse", { target: targetOf(registration) });
      }
      const notLive = { ok: false, outcome: "not-live" };
      // The first call of each target meets the hook: a request for one, a ping for the other.
      expect(await b.send("request", { target: targetOf(requested), kind: "echo" })).toMatchObject(
        notLive,
      );
      expect(await b.send("probe", { target: targetOf(requested) })).toMatchObject(notLive);
      expect(await b.send("probe", { target: targetOf(probed) })).toMatchObject(notLive);
      expect(await b.send("request", { target: targetOf(probed), kind: "echo" })).toMatchObject(
        notLive,
      );
      const listing = await b.call("list");
      const listed = listing.peers.map((peer) => peer.instanceId);
      expect(listed).not.toContain(requested.instanceId);
      expect(listed).not.toContain(probed.instanceId);
      const registrations = (await status(a)).registrations;
      for (const registration of [requested, probed]) {
        expect(
          registrations.find((item) => item.instanceId === registration.instanceId)?.live,
        ).toBe(false);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "keeps two live registrations of one session id apart: each is reachable and withdraws alone",
    async () => {
      const first = await a.call("register", { sessionId: "twin" });
      const second = await a.call("register", { sessionId: "twin" });
      expect(second.instanceId).not.toBe(first.instanceId);
      expect(second.fileName).not.toBe(first.fileName);
      for (const registration of [first, second]) {
        expect(await b.call("request", { target: targetOf(registration), kind: "whoami" })).toEqual(
          targetOf(registration),
        );
      }
      await a.call("withdraw", { target: targetOf(first) });
      expect(await b.send("request", { target: targetOf(first), kind: "whoami" })).toMatchObject({
        ok: false,
        outcome: "not-live",
      });
      expect(await b.call("request", { target: targetOf(second), kind: "whoami" })).toEqual(
        targetOf(second),
      );
      expect(existsSync(join(folder, first.fileName))).toBe(false);
      expect(existsSync(join(folder, second.fileName))).toBe(true);
      await a.call("withdraw", { target: targetOf(second) });
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(WINDOWS)(
    "reads not-live through the rebound listener beside a silent old socket, but probes time out while all dial slots are held",
    async () => {
      const r = await startPeer();
      const registration = await r.call("register", { sessionId: "rebind-x" });
      const target = targetOf(registration);
      const oldPath = unixPath((await status(r)).endpoint);
      await b.call("list");
      const silentListeners: Array<FakeListener> = [];
      const reads: SocketReads = { count: 0 };
      try {
        await withClient(
          folder,
          (client) =>
            Effect.gen(function* () {
              yield* client.list;
              yield* promised(() => r.call("withdraw", { target }));
              unlinkSync(oldPath);
              yield* promised(() => waitFor(async () => (await status(r)).closedListeners === 1));
              const ended = {
                ok: false,
                outcome: "not-live",
                reason: expect.stringMatching(/ended/),
              };
              // B's default request and default probe find the rebound listener by its process id.
              expect(
                yield* promised(() => b.send("request", { target, kind: "echo" })),
              ).toMatchObject(ended);
              expect(yield* promised(() => b.send("probe", { target }))).toMatchObject(ended);
              const silent = yield* promised(() => startFakeListener(oldPath, { mode: "silent" }));
              silentListeners.push(silent);
              expect(
                yield* promised(() => b.send("request", { target, kind: "echo" })),
              ).toMatchObject(ended);
              expect(yield* promised(() => b.send("probe", { target }))).toMatchObject(ended);
              // Hold the slots with requests whose deadlines outlast the probes. If the probes
              // held their own slots, one timeout could let a sibling reach the rebound listener.
              const holder = targetOf(
                yield* promised(() => r.call("register", { sessionId: "holder" })),
              );
              yield* client.retain(holder);
              const targets = Array.from({ length: DIAL_SLOTS }, () => target);
              const holders = yield* Effect.forkChild(
                Effect.forEach(targets, () => client.request(holder, "wait", null), {
                  concurrency: "unbounded",
                  discard: true,
                }),
              );
              yield* promised(() =>
                waitFor(async () => (await status(r)).heldRequests === DIAL_SLOTS),
              );
              const accepted = silent.accepted();
              const readsBeforeBatch = reads.count;
              const probes = yield* Effect.forkChild(client.probeAll(targets));
              yield* promised(() => waitFor(() => reads.count > readsBeforeBatch));
              yield* TestClock.adjust(TRANSPORT_DEFAULTS.probeTimeoutMs);
              const results = yield* Fiber.join(probes);
              expect(
                results.map((result) =>
                  result._tag === "Failure" ? result.failure.outcome : "answered",
                ),
              ).toEqual(Array.from({ length: DIAL_SLOTS }, () => "timeout"));
              expect(silent.accepted()).toBe(accepted);
              expect((yield* promised(() => status(r))).heldRequests).toBe(DIAL_SLOTS);
              yield* Fiber.interrupt(holders);
              const afterFree = yield* Effect.forkChild(Effect.flip(probeOne(client, target)));
              yield* promised(() => waitFor(() => silent.accepted() > accepted));
              yield* TestClock.adjust(SECONDARY_DIAL_STAGGER_MS);
              expect((yield* Fiber.join(afterFree)).outcome).toBe("not-live");
            }),
          "test",
          reads,
        );
      } finally {
        for (const listener of silentListeners) closeFake(listener);
        await r.stop();
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it.skipIf(WINDOWS)(
    "removes the socket of a killed peer that no entry names, and keeps a refusing socket of a live process or one that an entry names",
    async () => {
      const k = await startPeer();
      const { pid: deadPid } = await k.ready;
      const registration = await k.call("register", { sessionId: "orphan-k" });
      const orphan = unixPath((await status(k)).endpoint);
      expect(orphan.slice(folder.length + 1)).toMatch(
        new RegExp(`^${deadPid}-[0-9a-f]{16}\\.sock$`),
      );
      // The withdrawal removes the entry; the listener and its socket stay until the kill.
      await k.call("withdraw", { target: targetOf(registration) });
      k.kill();
      await k.exited;
      expect(existsSync(orphan)).toBe(true);
      // A live process between its bind and its listen: the socket refuses, the process id is in use.
      const starting = join(folder, socketName(process.pid));
      refusingSocket(starting);
      // A refusing socket of a dead process id that the entry of a live process names.
      const named = join(folder, socketName(deadPid));
      refusingSocket(named);
      const entryPath = await writeEntry({
        version: PROTOCOL_VERSION,
        instanceId: "9999999999999999",
        sessionId: "names-socket",
        name: "names-socket",
        cwd: base,
        processId: process.pid,
        endpoint: { kind: "unix", path: named },
        startTime: Date.now(),
        secret: hex(32),
      });
      try {
        const listing = await b.call("list");
        expect(existsSync(orphan)).toBe(false);
        expect(existsSync(starting)).toBe(true);
        expect(existsSync(named)).toBe(true);
        expect(listing.peers.map((peer) => peer.sessionId)).toContain("names-socket");
      } finally {
        rmSync(entryPath, { force: true });
        rmSync(starting, { force: true });
        rmSync(named, { force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  /**
   * A Bun client for the closed-socket case of #260 H5: it imports the built
   * bundle, sends one traced request, and in the guard right before the body
   * write prints `guard` and blocks until the test writes a line, so the
   * test closes the peer's socket while the client's event loop waits. It
   * exits when its standard input ends, so a test that stopped never leaves
   * it waiting.
   */
  const CLOSED_SOCKET_CLIENT = `
import { readSync } from "node:fs";
import { Effect, ManagedRuntime } from "effect";
// The bundle path comes from the environment, so a static import cannot name it.
const talk = await import(process.env.TALK_BUNDLE_URL);
const runtime = ManagedRuntime.make(talk.TalkTransport.layer({}));
const target = JSON.parse(process.env.TALK_TARGET);
const trace = { write: "none", answer: undefined };
const guard = () => {
  process.stdout.write("guard\\n");
  const buffer = Buffer.alloc(1);
  for (;;) {
    try {
      const read = readSync(0, buffer, 0, 1, null);
      if (read === 1) return true;
      if (read === 0) process.exit(3);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
      Bun.sleepSync(5);
    }
  }
};
const outcome = await runtime.runPromise(
  talk.TalkTransport.use((transport) =>
    transport.request(target, "echo", null, undefined, guard, trace),
  ).pipe(Effect.match({ onFailure: (error) => error.outcome, onSuccess: () => "ok" })),
);
process.stdout.write(JSON.stringify({ trace, outcome }) + "\\n");
await runtime.dispose();
process.exit(0);
`;

  it.skipIf(WINDOWS)(
    "records the body write as failed under Bun when the peer closed its socket right before the write (#260 H5)",
    async () => {
      const secret = randomBytes(32);
      const pair = { instanceId: hex(8), sessionId: "closed-peer" };
      const path = join(folder, socketName(process.pid));
      const listener = await startFakeListener(path, { mode: "answer", secret, pair });
      const result = Promise.withResolvers<unknown>();
      // The child is another process with real timers, so a fake clock cannot bound it. The
      // deadline settles the result inside the cleanup scope, so `finally` always kills the child.
      const deadline = setTimeout(() => {
        result.reject(new Error("the Bun client gave no result in time"));
      }, SPAWN_TIMEOUT_MS / 2);
      let child: ChildProcessWithoutNullStreams | undefined;
      let entryPath = "";
      try {
        entryPath = await writeEntry({
          version: PROTOCOL_VERSION,
          ...pair,
          name: "closed-peer",
          cwd: base,
          processId: process.pid,
          endpoint: { kind: "unix", path },
          startTime: 1_700_000_000_000,
          secret: secret.toString("hex"),
        });
        const spawned = spawn(BUN_RUNTIME, ["-e", CLOSED_SOCKET_CLIENT], {
          cwd: REPO_DIR,
          env: {
            ...env,
            TALK_BUNDLE_URL: pathToFileURL(bundle).href,
            TALK_TARGET: JSON.stringify(pair),
          },
          stdio: "pipe",
        });
        child = spawned;
        const errors: Array<string> = [];
        spawned.stderr.on("data", (chunk: Buffer) => errors.push(chunk.toString("utf8")));
        spawned.once("error", result.reject);
        spawned.stdin.once("error", result.reject);
        // `close` follows the last line of standard output, so a result that came first wins.
        spawned.once("close", (code, signal) => {
          result.reject(
            new Error(
              `the Bun client exited (${code ?? signal}) without a result: ${errors.join("")}`,
            ),
          );
        });
        createInterface({ input: spawned.stdout }).on("line", (line) => {
          if (line === "guard") {
            // The client waits in its guard: close the peer's end, then let the client write.
            for (const socket of listener.sockets()) socket.destroy();
            waitFor(() => listener.sockets().length === 0).then(
              () => spawned.stdin.write("go\n"),
              result.reject,
            );
          } else if (line.startsWith("{")) result.resolve(JSON.parse(line));
        });
        expect(await result.promise).toEqual({
          trace: { write: "failed" },
          outcome: "unreachable",
        });
        expect(listener.requests()).toBe(0);
      } finally {
        clearTimeout(deadline);
        child?.kill("SIGKILL");
        closeFake(listener);
        if (entryPath !== "") rmSync(entryPath, { force: true });
        rmSync(path, { force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );
});

/** The folder of E4 for this system, without the override. */
function defaultFolder(): string {
  if (process.platform === "linux") return `/tmp/docks-kit-talk-${process.getuid?.()}`;
  if (process.platform === "darwin") {
    const temp = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" });
    return join(temp.stdout.trim(), "docks-kit-talk");
  }
  return join(process.env["LOCALAPPDATA"] ?? "", "docks-kit", "talk");
}

describe.runIf(process.env["CI"] !== undefined && process.env["CI"] !== "")(
  "talk transport in the default folder (CI only)",
  () => {
    it(
      "uses the folder of the system and carries a request between two peers",
      async () => {
        const outDir = mkdtempSync(join(tmpdir(), "tb-"));
        const env: NodeJS.ProcessEnv = { ...process.env, TALK_PEER_REPAIR_MS: String(REPAIR_MS) };
        delete env["DOCKS_KIT_TALK_DIR"];
        const peers: Array<Peer> = [];
        // The case leaves the system as it found it: it removes the default folder only when it made it.
        const folderExisted = existsSync(defaultFolder());
        try {
          const build = runTalkBuildFunction("buildTalk", [{ entry: TALK_ENTRY, outDir }]);
          expect(build.status).toBe(0);
          const bundle = join(outDir, "talk.js");
          const x = Peer.start(bundle, env);
          const y = Peer.start(bundle, env);
          peers.push(x, y);
          const [readyX, readyY] = await Promise.all([x.ready, y.ready]);
          expect(readyX.folder).toBe(defaultFolder());
          expect(readyY.folder).toBe(defaultFolder());
          const session = `ci-${hex(4)}`;
          const registration = await y.call("register", { sessionId: session });
          expect(
            await x.call("request", { target: targetOf(registration), kind: "echo", body: "ci" }),
          ).toEqual({ echo: "ci", by: session });
        } finally {
          await Promise.all(peers.map((peer) => peer.stop()));
          rmSync(outDir, { recursive: true, force: true });
          // `rmdir` fails on a folder that is not empty, so a folder in use stays.
          if (!folderExisted) {
            try {
              rmdirSync(defaultFolder());
            } catch {
              // The folder holds files of another talk process.
            }
          }
        }
      },
      SPAWN_TIMEOUT_MS,
    );
  },
);
