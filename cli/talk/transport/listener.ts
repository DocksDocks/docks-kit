/**
 * The process listener of the talk transport (#248 D2 Process scope, #249 E7,
 * E8): one endpoint per process, opened at the first registration and kept
 * until the process ends; registrations and their entries; the handshake, the
 * requests, withdrawal, and the repair and refresh passes. Each registration
 * has its own random instance id, so a later registration of the same session
 * id is another target, and several live registrations of one session id can
 * share the listener (#250 E7). The admission hook can refuse a request for a
 * registration; the refusal withdraws it.
 */
import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";

import { Clock, Effect, Fiber, FiberSet, Option, Result, Schema, Semaphore } from "effect";

import { type Connection, makeConnection } from "./connection";
import {
  type BoundEndpoint,
  type Endpoint,
  bindEndpoint,
  closeEndpoint,
  endpointState,
} from "./endpoint";
import { evictOldest } from "./evict";
import {
  InstanceId,
  KEY_BYTES,
  PROTOCOL_VERSION,
  type RequestFrame,
  SessionId,
  computeHmac,
  decodeHello,
  decodeProof,
  decodeRequest,
  makeNonce,
  verifyHmac,
} from "./handshake";
import {
  type PublishedEntry,
  type RegistryEntry,
  TalkRegistry,
  describeFailure,
  entryFileName,
} from "./registry";
import { PING_KIND, type RequestHandler, type ResponseResult, type Target } from "./request";
import { newId } from "../shared";

const KEPT_ENDED_REGISTRATIONS = 1_024;

const decodeSessionId = Schema.decodeUnknownEffect(SessionId);
const decodeInstanceId = Schema.decodeUnknownEffect(InstanceId);

export interface ListenerOptions {
  readonly platform: NodeJS.Platform;
  /** The period of the repair pass (E8 Lifetime). */
  readonly repairIntervalMs: number;
  /** POSIX: the period of the `futimes` refresh of the kept entry files. */
  readonly refreshIntervalMs: number;
  /** The deadline of a handshake, from accept. */
  readonly handshakeTimeoutMs: number;
  /** The most connections that the listener admits before `ready`. */
  readonly maxUnauthenticated: number;
  readonly keptEndedRegistrations?: number | undefined;
  /** Asked in the tick that the listener admits a request; `undefined` admits every request. */
  readonly admit?: AdmissionCheck | undefined;
}

/**
 * The admission hook (#250 E7): true admits a request for the registration.
 * The listener asks it in the tick that it admits a request, `ping` included.
 * False, or a throw, answers `not-live` and withdraws the registration.
 */
export type AdmissionCheck = (registration: Target) => boolean;

export interface RegistrationInput {
  readonly sessionId: string;
  readonly name: string;
  readonly cwd: string;
  /**
   * The instance id of the new registration (16 lowercase hex digits), so the
   * caller knows the exact pair before the entry is published (#250 E7).
   * Default: a random one. An id that this listener already served fails.
   */
  readonly instanceId?: string | undefined;
}

/** The new name and folder of a live registration (#250 E7, E8). */
export interface RegistrationUpdate {
  readonly name: string;
  readonly cwd: string;
}

/** A registration: its own instance id, its session id, and its entry file name. */
export interface Registration {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly fileName: string;
}

/** A registration could not start. */
export class TalkRegisterError extends Schema.TaggedError<
  TalkRegisterError,
  { readonly brand: unique symbol }
>()("TalkRegisterError", {
  sessionId: Schema.String,
  reason: Schema.String,
}) {}

const invalidId = (
  field: "session" | "instance",
  sessionId: unknown,
  issue: Schema.SchemaError,
): TalkRegisterError => {
  const id = typeof sessionId === "string" ? sessionId : String(sessionId);
  return new TalkRegisterError({
    sessionId: id,
    reason: `the ${field} id is not valid: ${issue.message}`,
  });
};

/** A registration could not be updated: it is not live, or its entry could not be published. */
export class TalkUpdateError extends Schema.TaggedError<
  TalkUpdateError,
  { readonly brand: unique symbol }
>()("TalkUpdateError", {
  instanceId: Schema.String,
  reason: Schema.String,
}) {}

class TalkHandshakeFailed extends Schema.TaggedError<
  TalkHandshakeFailed,
  { readonly brand: unique symbol }
>()("TalkHandshakeFailed", {
  reason: Schema.String,
}) {}

interface RegistrationStatus {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly fileName: string;
  readonly live: boolean;
  /** The entry waits for a publication. */
  readonly stale: boolean;
}

export interface ListenerStatus {
  readonly endpoint: Endpoint | undefined;
  /** Listeners that a rebind closed. */
  readonly closedListeners: number;
  readonly unauthenticated: number;
  readonly heldRequests: number;
  readonly registrations: ReadonlyArray<RegistrationStatus>;
  /** Entry files of ended registrations whose removal failed and is retried. */
  readonly pendingRemovals: ReadonlyArray<string>;
  /** Repair passes that ran to their end or failed. */
  readonly repairPasses: number;
  /** The failure of the last repair pass, or of one of its entries; empty when the pass had none. */
  readonly lastRepairFailure: string;
}

/**
 * One connection owns its admitted request IDs. Withdrawal takes the IDs to send the final replies.
 * Connection cleanup discards them instead. After either transition, no handler can start or claim
 * a reply through this set.
 */
export class HeldRequests {
  #ids: Set<number> | undefined = new Set();

  get size(): number {
    return this.#ids?.size ?? 0;
  }

  /** Admits a request id; false after the end and for an id that the set holds. */
  admit(id: number): boolean {
    const ids = this.#ids;
    if (ids === undefined || ids.has(id)) return false;
    ids.add(id);
    return true;
  }

  /** True while the set holds the id: the handler may start. The end takes every id. */
  mayStart(id: number): boolean {
    return this.#ids?.has(id) ?? false;
  }

  /** Takes the right to answer the request; false when the end took it first. */
  claim(id: number): boolean {
    return this.#ids?.delete(id) ?? false;
  }

  /** Ends the set: gives every held id and admits no more. */
  end(): ReadonlyArray<number> {
    const ids = this.#ids;
    this.discard();
    return ids === undefined ? [] : [...ids];
  }

  /** A closed connection cannot send replies. Drop its claims without copying request IDs. */
  discard(): void {
    this.#ids = undefined;
  }
}

/** An authenticated connection and the requests that it waits for. */
interface ServedConnection {
  readonly connection: Connection;
  readonly held: HeldRequests;
}

/**
 * The end of a request whose handler failed with a defect: the request gets no
 * answer, so the connection closes and the client fails at once. When a
 * withdrawal took the request first, the withdrawal answers `not-live` and
 * ends the connection, so this leaves the connection alone.
 */
export const closeAfterDefect = (
  held: HeldRequests,
  id: number,
  connection: Connection,
): Effect.Effect<void> => Effect.suspend(() => (held.claim(id) ? connection.close : Effect.void));

/** The identity of a registration that its entry names; it never changes. */
interface ServedIdentity {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly startTime: number;
  readonly secret: Buffer;
}

/**
 * The entry that a registration owns (E8). A registration exists only after its
 * first publication. Live: it admits requests and keeps the descriptor of its
 * last successful publication; `stale` marks that the entry waits for a
 * publication (replaced, or its endpoint changed), and a failed one keeps that
 * descriptor. Withdrawing: admission has stopped; the descriptor and its stale
 * mark stay while the withdrawal answers the held requests. Ended: the
 * registration no longer holds the descriptor; the withdrawal then closes it
 * and removes the entry.
 */
type Publication =
  | { readonly _tag: "Live"; readonly entry: PublishedEntry; readonly stale: boolean }
  | { readonly _tag: "Withdrawing"; readonly entry: PublishedEntry; readonly stale: boolean }
  | { readonly _tag: "Ended" };

type LivePublication = Extract<Publication, { readonly _tag: "Live" }>;

interface Served extends ServedIdentity {
  /** `update` changes the name and the folder; the identity stays. */
  name: string;
  cwd: string;
  readonly fileName: string;
  publication: Publication;
  readonly connections: Set<ServedConnection>;
}

type LiveServed = Served & { publication: LivePublication };

const isLive = (served: Served): served is LiveServed => served.publication._tag === "Live";

/** Marks the entry of a live registration as waiting for a publication; its descriptor stays. */
const markStale = (served: LiveServed): void => {
  if (!served.publication.stale) served.publication = { ...served.publication, stale: true };
};

type HandshakeEnd =
  | { readonly _tag: "Ready"; readonly served: Served }
  | { readonly _tag: "Ended" };

const targetKey = (instanceId: string, sessionId: string): string =>
  `${instanceId}\u0000${sessionId}`;

/**
 * The first candidate of `draw` that `reserved` does not hold. The listener draws
 * each generated instance id with it from the served ids under the registration
 * lock, so a generated id never names a live or withdrawn registration, nor the
 * entry of a pending removal.
 */
export const firstUnreserved = (reserved: ReadonlySet<string>, draw: () => string): string => {
  for (;;) {
    const candidate = draw();
    if (!reserved.has(candidate)) return candidate;
  }
};

export interface Listener {
  /** Registers a session; one listener can hold several live registrations of one session id. */
  readonly register: (input: RegistrationInput) => Effect.Effect<Registration, TalkRegisterError>;
  /** Publishes a live registration again with a new name and folder, under the same identity. */
  readonly update: (
    registration: Target,
    input: RegistrationUpdate,
  ) => Effect.Effect<void, TalkUpdateError>;
  /** Ends a registration (E8 Withdrawal). An unknown or ended registration is no failure. */
  readonly withdraw: (registration: Target) => Effect.Effect<void>;
  /** Sets the handler of a request kind. */
  readonly handle: (kind: string, handler: RequestHandler) => Effect.Effect<void>;
  readonly status: Effect.Effect<ListenerStatus>;
}

/** Makes the listener of this process. Its scope ends every live registration and closes the endpoint. */
export const makeListener = Effect.fnUntraced(function* (options: ListenerOptions) {
  const registry = yield* TalkRegistry;
  const lock = yield* Semaphore.make(1);
  const locked = lock.withPermits(1);
  const runFork = yield* FiberSet.makeRuntime<never, void, never>();
  const registrations = new Map<string, Served>();
  /** The instance id of every registration that `registrations` keeps, withdrawn ones included. */
  const servedIds = new Set<string>();
  const endedInEndOrder = new Map<string, Served>();
  const keptEndedRegistrations = options.keptEndedRegistrations ?? KEPT_ENDED_REGISTRATIONS;
  const ownProcessStart = yield* registry.processStart(process.pid);
  const handlers = new Map<string, RequestHandler>([[PING_KIND, () => Effect.succeed("pong")]]);
  const pendingRemovals = new Set<string>();
  // Accepted sockets whose handshake has not ended; disposal destroys them.
  const handshaking = new Set<Socket>();
  let bound: BoundEndpoint | undefined;
  let closedListeners = 0;
  let repairPasses = 0;
  let lastRepairFailure = "";

  /** The entry of a registration with `metadata` as its name and folder. */
  const entryOf = (
    identity: ServedIdentity,
    endpoint: Endpoint,
    metadata: RegistrationUpdate,
  ): RegistryEntry => ({
    version: PROTOCOL_VERSION,
    instanceId: identity.instanceId,
    sessionId: identity.sessionId,
    name: metadata.name,
    cwd: metadata.cwd,
    processId: process.pid,
    endpoint,
    startTime: identity.startTime,
    ...(ownProcessStart === undefined ? {} : { processStart: ownProcessStart }),
    secret: identity.secret.toString("hex"),
  });

  const forgetOldestEnded = (): void => {
    const forgotten = evictOldest(
      endedInEndOrder,
      keptEndedRegistrations,
      (ended) => !pendingRemovals.has(ended.fileName),
    );
    for (const { instanceId, sessionId } of forgotten) {
      registrations.delete(targetKey(instanceId, sessionId));
      servedIds.delete(instanceId);
    }
  };

  // --- Handshake and requests ---------------------------------------------------

  const handshake = Effect.fnUntraced(function* (connection: Connection) {
    const hello = yield* Effect.flatMap(connection.read, decodeHello);
    const served = registrations.get(targetKey(hello.instanceId, hello.sessionId));
    if (served === undefined) {
      return yield* new TalkHandshakeFailed({ reason: "no registration of this listener matches" });
    }
    const listenerNonce = yield* makeNonce;
    const fields = {
      clientNonce: hello.nonce,
      listenerNonce,
      instanceId: hello.instanceId,
      sessionId: hello.sessionId,
    };
    yield* connection.write({
      type: "challenge",
      nonce: listenerNonce,
      hmac: computeHmac(served.secret, { ...fields, role: "listener" }),
    });
    const proof = yield* Effect.flatMap(connection.read, decodeProof);
    if (!verifyHmac(served.secret, { ...fields, role: "client" }, proof.hmac)) {
      return yield* new TalkHandshakeFailed({ reason: "the client proof does not match" });
    }
    // The client accepts `ended` only after the listener proof, so only the secret holder can report the end.
    if (!isLive(served)) {
      yield* connection.write({ type: "ended" });
      const ended: HandshakeEnd = { _tag: "Ended" };
      return ended;
    }
    yield* connection.write({ type: "ready" });
    const ready: HandshakeEnd = { _tag: "Ready", served };
    return ready;
  });

  const answer = Effect.fnUntraced(function* (
    link: ServedConnection,
    served: Served,
    request: RequestFrame,
    frameBytes: number,
  ) {
    // A withdrawal that came first ended the set and took the request: the handler does not start.
    if (!link.held.mayStart(request.id)) return;
    const handler = handlers.get(request.kind);
    const result: ResponseResult =
      handler === undefined
        ? { status: "unknown-kind" }
        : {
            status: "ok",
            body: yield* handler(request.body, {
              registration: { instanceId: served.instanceId, sessionId: served.sessionId },
              kind: request.kind,
              frameBytes,
            }),
          };
    // A withdrawal answers a held request with `not-live` and takes its claim.
    if (!link.held.claim(request.id)) return;
    const written = yield* Effect.result(
      link.connection.write({ type: "response", id: request.id, result }),
    );
    if (Result.isFailure(written)) {
      // A response that cannot go out (for example above the frame cap) closes the connection,
      // so the client fails at once.
      yield* Effect.logWarning(
        `the response to ${request.kind} failed: ${describeFailure(written.failure)}`,
      );
      yield* link.connection.close;
    }
  });

  // #250 E7: a refusal, or a throw, of the admission hook counts as an inactive registration.
  const admitted = (served: Served): boolean => {
    if (options.admit === undefined) return true;
    try {
      return options.admit({ instanceId: served.instanceId, sessionId: served.sessionId });
    } catch {
      return false;
    }
  };

  const serveRequests = Effect.fnUntraced(function* (connection: Connection, served: Served) {
    if (!isLive(served)) return yield* connection.finish;
    const link: ServedConnection = { connection, held: new HeldRequests() };
    served.connections.add(link);
    return yield* Effect.gen(function* () {
      for (;;) {
        const frame = yield* connection.readSized;
        const request = yield* decodeRequest(frame.value);
        // A withdrawal ended the set: it admits no more requests.
        if (!link.held.admit(request.id)) continue;
        if (!admitted(served)) {
          // The withdrawal answers the held request with `not-live` and ends the connection.
          yield* withdraw(served);
          continue;
        }
        yield* Effect.forkChild(
          answer(link, served, request, frame.bytes).pipe(
            Effect.catchDefect((defect) =>
              Effect.andThen(
                Effect.logWarning(`the handler of ${request.kind} failed`, defect),
                closeAfterDefect(link.held, request.id, connection),
              ),
            ),
          ),
        );
      }
    }).pipe(
      Effect.ignore,
      Effect.ensuring(
        Effect.andThen(
          Effect.sync(() => {
            link.held.discard();
            served.connections.delete(link);
          }),
          connection.finish,
        ),
      ),
    );
  });

  const serveSocket = Effect.fnUntraced(function* (socket: Socket) {
    const connection = yield* makeConnection(socket);
    // The deadline counts from accept; a failure or a timeout closes the connection before any payload.
    const end = yield* handshake(connection).pipe(
      Effect.timeoutOption(options.handshakeTimeoutMs),
      Effect.result,
      Effect.onInterrupt(() => connection.close),
      Effect.ensuring(Effect.sync(() => handshaking.delete(socket))),
    );
    if (Result.isFailure(end) || Option.isNone(end.success)) return yield* connection.close;
    const outcome = end.success.value;
    if (outcome._tag === "Ended") return yield* connection.finish;
    return yield* serveRequests(connection, outcome.served);
  });

  const onConnection = (socket: Socket): void => {
    socket.on("error", () => undefined);
    if (handshaking.size >= options.maxUnauthenticated) {
      socket.destroy();
      return;
    }
    handshaking.add(socket);
    runFork(serveSocket(socket));
  };

  // --- Registration ---------------------------------------------------------------

  const bind = bindEndpoint({ folder: registry.folder, platform: options.platform, onConnection });

  /**
   * Publishes the entry of a live registration with `endpoint`, and with
   * `metadata` as its name and folder. The kept descriptor of the last
   * publication stays until the new one succeeds, and the served name and
   * folder change only then; a failure leaves the entry stale with the old
   * descriptor, name and folder, and passes up.
   */
  const publishServed = Effect.fnUntraced(function* (
    served: LiveServed,
    endpoint: Endpoint,
    metadata: RegistrationUpdate = served,
  ) {
    // One reading of the name and folder: the entry and the served registration get the same ones.
    const { name, cwd } = metadata;
    markStale(served);
    const entry = yield* registry.publish(entryOf(served, endpoint, { name, cwd }));
    const previous = served.publication.entry;
    served.publication = { _tag: "Live", entry, stale: false };
    served.name = name;
    served.cwd = cwd;
    // A replacement of that name is published: a pending removal of the name must not remove it.
    pendingRemovals.delete(served.fileName);
    yield* registry.release(previous);
  });

  const register = Effect.fn("TalkListener.register")(function* (input: RegistrationInput) {
    const sessionId = yield* decodeSessionId(input.sessionId).pipe(
      Effect.mapError((issue) => invalidId("session", input.sessionId, issue)),
    );
    const chosen =
      input.instanceId === undefined
        ? undefined
        : yield* decodeInstanceId(input.instanceId).pipe(
            Effect.mapError((issue) => invalidId("instance", sessionId, issue)),
          );
    return yield* locked(
      Effect.gen(function* () {
        if (chosen !== undefined && servedIds.has(chosen))
          return yield* new TalkRegisterError({ sessionId, reason: "the instance id is in use" });
        yield* registry.prepare;
        if (bound === undefined) bound = yield* bind;
        // A generated id is never a reserved one, so no pending removal names its entry.
        const instanceId = chosen ?? firstUnreserved(servedIds, newId);
        const identity: ServedIdentity = {
          instanceId,
          sessionId,
          startTime: yield* Clock.currentTimeMillis,
          secret: randomBytes(KEY_BYTES),
        };
        // One reading of the name and folder: the entry and the registration get the same ones.
        const { name, cwd } = input;
        // A failed first publication leaves no registration, no descriptor and no reserved id.
        const entry = yield* registry.publish(entryOf(identity, bound.endpoint, { name, cwd }));
        const fileName = entryFileName(instanceId, sessionId);
        registrations.set(targetKey(instanceId, sessionId), {
          ...identity,
          name,
          cwd,
          fileName,
          publication: { _tag: "Live", entry, stale: false },
          connections: new Set(),
        });
        servedIds.add(instanceId);
        const registration: Registration = { instanceId, sessionId, fileName };
        return registration;
      }),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "TalkRegisterError"
          ? error
          : new TalkRegisterError({ sessionId, reason: describeFailure(error) }),
      ),
    );
  });

  const update = Effect.fn("TalkListener.update")(function* (
    registration: Target,
    input: RegistrationUpdate,
  ) {
    const { instanceId } = registration;
    yield* locked(
      Effect.gen(function* () {
        const served = registrations.get(targetKey(instanceId, registration.sessionId));
        if (served === undefined || !isLive(served) || bound === undefined) {
          return yield* new TalkUpdateError({
            instanceId,
            reason: "no live registration of this listener matches",
          });
        }
        // The publication commits the new name and folder only when it succeeds, so a failed
        // one leaves the old ones, and the repair pass publishes those again.
        return yield* publishServed(served, bound.endpoint, input);
      }),
    ).pipe(
      Effect.mapError((error) =>
        error._tag === "TalkUpdateError"
          ? error
          : new TalkUpdateError({ instanceId, reason: describeFailure(error) }),
      ),
    );
  });

  /**
   * E8 Withdrawal of a live registration: stop admission and take the held
   * requests, answer them with not-live, finish the connections, then release
   * the descriptor and remove the entry. An ended registration is left alone.
   * Once admission stops, the withdrawal runs to its end even when its caller
   * is interrupted: no later withdrawal or shutdown ends a registration that is
   * no longer live, so an interrupted one would keep its descriptor and entry.
   * Only the wait for the lock before it stays interruptible.
   */
  const endServed = Effect.fnUntraced(function* (served: Served) {
    const live = served.publication;
    if (live._tag !== "Live") return;
    // One step: admission stops and every held set ends before any other fiber runs.
    served.publication = { _tag: "Withdrawing", entry: live.entry, stale: live.stale };
    const claims = [...served.connections].map((link) => ({ link, ids: link.held.end() }));
    for (const { link, ids } of claims) {
      for (const id of ids) {
        yield* Effect.ignore(
          link.connection.write({ type: "response", id, result: { status: "not-live" } }),
        );
      }
      yield* link.connection.finish;
    }
    served.connections.clear();
    // The registration drops the descriptor and its stale mark; the release then closes it.
    served.publication = { _tag: "Ended" };
    endedInEndOrder.set(served.fileName, served);
    yield* registry.release(live.entry);
    const removed = yield* Effect.result(registry.remove(served.fileName));
    if (Result.isFailure(removed)) {
      pendingRemovals.add(served.fileName);
      yield* Effect.logWarning(
        `removal of ${served.fileName} failed and is retried: ${describeFailure(removed.failure)}`,
      );
    }
    forgetOldestEnded();
  }, Effect.uninterruptible);

  const withdraw = Effect.fn("TalkListener.withdraw")(function* (registration: Target) {
    yield* locked(
      Effect.suspend(() => {
        const served = registrations.get(
          targetKey(registration.instanceId, registration.sessionId),
        );
        return served === undefined ? Effect.void : endServed(served);
      }),
    );
  });

  // --- Lifetime (E8) ----------------------------------------------------------------

  const liveServed = (): Array<LiveServed> => [...registrations.values()].filter(isLive);

  const noteRepairFailure = (subject: string, error: unknown) => {
    lastRepairFailure = `${subject}: ${describeFailure(error)}`;
    return Effect.logWarning(`repair of ${lastRepairFailure}`);
  };

  // One entry: check it, and publish it again when it is stale or replaced.
  const repairEntry = Effect.fnUntraced(function* (served: LiveServed, endpoint: Endpoint) {
    const { publication } = served;
    if (!publication.stale && (yield* registry.check(publication.entry, true)) === "intact") return;
    yield* publishServed(served, endpoint);
  });

  /**
   * One round of the repair pass: it re-creates a missing folder, rebinds a
   * POSIX socket that a missing folder took or that went away, and publishes
   * each stale or changed entry with the current endpoint.
   */
  const repairRound = Effect.gen(function* () {
    const current = bound;
    if (current === undefined) return;
    const live = liveServed();
    let rebind = false;
    // A folder that fails its trust check stops the pass here.
    if (!(yield* registry.folderPresent)) {
      // The entries went with the folder; on POSIX the socket went too. Windows keeps its port.
      yield* registry.prepare;
      for (const served of live) markStale(served);
      rebind = registry.endpointKind === "unix";
    } else if (endpointState(current) === "replaced") {
      rebind = true;
    }
    let endpoint = current.endpoint;
    if (rebind) {
      // A failed candidate leaves the current listener as it is; the next pass tries again.
      const candidate = yield* bind;
      bound = candidate;
      endpoint = candidate.endpoint;
      yield* closeEndpoint(current);
      closedListeners += 1;
      for (const served of live) markStale(served);
    }
    // Each entry on its own: a failure of one entry does not stop the others.
    for (const served of live) {
      const repaired = yield* Effect.result(repairEntry(served, endpoint));
      if (Result.isFailure(repaired)) yield* noteRepairFailure(served.fileName, repaired.failure);
    }
  });

  const repairPass = locked(
    Effect.gen(function* () {
      lastRepairFailure = "";
      if (bound === undefined) return;
      for (const fileName of Array.from(pendingRemovals)) {
        const removed = yield* Effect.result(registry.remove(fileName));
        if (Result.isSuccess(removed)) pendingRemovals.delete(fileName);
      }
      forgetOldestEnded();
      yield* repairRound;
      // The socket can go away between the check and the publication, for example when another
      // process removes the folder and creates it again. Then the entries name a socket that is
      // gone: a second round rebinds and publishes them again at once.
      if (bound !== undefined && endpointState(bound) === "replaced") yield* repairRound;
    }),
  ).pipe(
    Effect.catch((error) => noteRepairFailure("the pass", error)),
    Effect.ensuring(
      Effect.sync(() => {
        repairPasses += 1;
      }),
    ),
  );

  const refreshPass = locked(
    Effect.suspend(() =>
      Effect.forEach(
        liveServed(),
        (served) => {
          const published = served.publication.entry;
          return registry
            .refresh(published)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning(`refresh of ${published.path} failed: ${describeFailure(error)}`),
              ),
            );
        },
        { discard: true },
      ),
    ),
  );

  const every = (intervalMs: number, pass: Effect.Effect<void>) =>
    Effect.forever(Effect.andThen(Effect.sleep(intervalMs), pass));

  const repairFiber = yield* Effect.forkScoped(every(options.repairIntervalMs, repairPass));
  const refreshFiber =
    registry.endpointKind === "unix"
      ? yield* Effect.forkScoped(every(options.refreshIntervalMs, refreshPass))
      : undefined;

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      // Stop the passes first, so the shutdown never waits for a pass that holds the lock.
      yield* Fiber.interrupt(repairFiber);
      if (refreshFiber !== undefined) yield* Fiber.interrupt(refreshFiber);
      yield* locked(Effect.forEach(liveServed(), endServed, { discard: true }));
      if (bound !== undefined) yield* closeEndpoint(bound);
      // Accepted sockets in the handshake: their fibers stop with the scope, so close them here.
      for (const socket of handshaking) socket.destroy();
      handshaking.clear();
    }),
  );

  const status = Effect.sync((): ListenerStatus => {
    let heldRequests = 0;
    for (const served of registrations.values()) {
      for (const link of served.connections) heldRequests += link.held.size;
    }
    return {
      endpoint: bound?.endpoint,
      closedListeners,
      unauthenticated: handshaking.size,
      heldRequests,
      registrations: [...registrations.values()].map(
        ({ instanceId, sessionId, fileName, publication }) => ({
          instanceId,
          sessionId,
          fileName,
          live: publication._tag === "Live",
          // Withdrawal keeps the stale mark while it drains; `Ended` clears it before the close.
          stale: publication._tag !== "Ended" && publication.stale,
        }),
      ),
      pendingRemovals: [...pendingRemovals],
      repairPasses,
      lastRepairFailure,
    };
  });

  const listener: Listener = {
    register,
    update,
    withdraw,
    handle: (kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    status,
  };
  return listener;
});
