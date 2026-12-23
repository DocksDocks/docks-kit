import { randomBytes } from "node:crypto";

import { Effect, Layer, Logger, ManagedRuntime, Option, Predicate, Result } from "effect";

import { causeText, holdsUnlessThrows, sameTarget } from "../shared";
import { type AskStore, makeAskStore } from "../tool/asks";
import type { ListAnswer, PeerTransport, RequestAnswer } from "../tool/context";
import { type TalkDelivery, talkRequestHandlers } from "../tool/delivery";
import type { TalkClock } from "../tool/host";
import { cancelKeyFor } from "../tool/protocol";
import type { ProbeResult } from "../tool/targets";
import { KEY_BYTES } from "../transport/handshake";
import type { AdmissionCheck, RegistrationInput, RegistrationUpdate } from "../transport/listener";
import type { RequestHandler, Target } from "../transport/request";
import { TalkTransport, type TalkTransportOptions } from "../transport/transport";

declare const __TALK_BUILD_ID__: string | undefined;
const TALK_BUILD_ID: string =
  typeof __TALK_BUILD_ID__ === "undefined" ? import.meta.url : __TALK_BUILD_ID__;

export const TALK_SINGLETON_KEY = Symbol.for("docks-kit.talk");
export const VERSION_NOTICE_KEY = Symbol.for("docks-kit.talk.version-notice");
export const SWEEP_INTERVAL_MS = 1_000;
export const VERSION_NOTICE =
  "talk: another version of talk runs in this omp process, so this one is off until omp restarts.";

export type RegisterAnswer =
  | { readonly _tag: "Registered"; readonly registration: Target }
  | { readonly _tag: "RegisterFailed"; readonly reason: string };

export interface TransportFacade extends PeerTransport {
  readonly register: (input: RegistrationInput) => Promise<RegisterAnswer>;
  readonly update: (registration: Target, input: RegistrationUpdate) => Promise<boolean>;
  readonly withdraw: (registration: Target) => Promise<void>;
  readonly retain: (pair: Target) => Promise<boolean>;
}

export interface TransportHooks {
  readonly admit: AdmissionCheck;
  readonly handlers: ReadonlyArray<readonly [kind: string, handler: RequestHandler]>;
  readonly report: (error: unknown) => void;
}

interface TalkTransportRuntime {
  readonly facade: TransportFacade;
  readonly dispose: () => Promise<void>;
}

interface TalkRuntimeOptions extends Omit<TalkTransportOptions, "admit"> {
  readonly services?: Layer.Layer<never> | undefined;
}

export const makeTalkTransport = (
  hooks: TransportHooks,
  { services, ...options }: TalkRuntimeOptions = {},
): TalkTransportRuntime => {
  const reportLogs = Logger.layer([
    Logger.make(({ message }) => {
      hooks.report((Array.isArray(message) ? message : [message]).map(causeText).join(": "));
    }),
  ]);
  const layer = TalkTransport.layer({ ...options, admit: hooks.admit }).pipe(
    Layer.provideMerge(reportLogs),
  );
  const runtime = ManagedRuntime.make(
    services === undefined ? layer : layer.pipe(Layer.provideMerge(services)),
  );
  const install = TalkTransport.use((transport) =>
    Effect.forEach(hooks.handlers, ([kind, handler]) => transport.handle(kind, handler), {
      discard: true,
    }),
  );
  let installed: Promise<void> | undefined;
  const run = async <A>(
    effect: Effect.Effect<A, never, TalkTransport>,
    signal?: AbortSignal,
  ): Promise<A> => {
    installed ??= runtime.runPromise(install).catch((error: unknown) => {
      installed = undefined;
      throw error;
    });
    await installed;
    signal?.throwIfAborted();
    return runtime.runPromise(effect, signal === undefined ? undefined : { signal });
  };
  const facade: TransportFacade = {
    register: (input) =>
      run(
        TalkTransport.use((transport) => transport.register(input)).pipe(
          Effect.map((registration): RegisterAnswer => ({
            _tag: "Registered",
            registration: {
              instanceId: registration.instanceId,
              sessionId: registration.sessionId,
            },
          })),
          Effect.catch((error) =>
            Effect.succeed<RegisterAnswer>({ _tag: "RegisterFailed", reason: error.reason }),
          ),
        ),
      ),
    update: (registration, input) =>
      run(
        TalkTransport.use((transport) => transport.update(registration, input)).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      ),
    withdraw: (registration) =>
      run(TalkTransport.use((transport) => transport.withdraw(registration))),
    retain: (pair) =>
      run(
        TalkTransport.use((transport) => transport.retain(pair)).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      ),
    known: (instanceId, signal) =>
      run(
        TalkTransport.use((transport) => transport.known(instanceId)).pipe(
          Effect.map(Option.getOrUndefined),
        ),
        signal,
      ),
    list: (signal) =>
      run(
        TalkTransport.use((transport) => transport.list).pipe(
          Effect.map((listing): ListAnswer => ({
            _tag: "Listed",
            peers: listing.peers.map(({ instanceId, sessionId, name, cwd }) => ({
              instanceId,
              sessionId,
              name,
              cwd,
            })),
          })),
          Effect.catch((error) =>
            Effect.succeed<ListAnswer>({ _tag: "ListFailed", reason: error.reason }),
          ),
        ),
        signal,
      ),
    probeAll: (targets, signal, hostError) =>
      run(
        TalkTransport.use((transport) => transport.probeAll(targets)).pipe(
          Effect.map((results) =>
            results.map((result, index): ProbeResult => {
              if (Result.isSuccess(result)) return "ok";
              const { failure } = result;
              const target = targets[index];
              if (failure.lookupFailed === true && target !== undefined)
                hostError?.(target, failure.reason);
              return failure.outcome;
            }),
          ),
        ),
        signal,
      ),
    request: (target, kind, body, signal, beforeBody, trace) =>
      run(
        TalkTransport.use((transport) =>
          transport.request(target, kind, body, undefined, beforeBody, trace),
        ).pipe(
          Effect.map((answer): RequestAnswer => ({ _tag: "Answered", body: answer })),
          Effect.catch((error) =>
            Effect.succeed<RequestAnswer>({
              _tag: "Failed",
              outcome: error.outcome,
              reason: error.reason,
            }),
          ),
        ),
        signal,
      ),
  };
  return { facade, dispose: () => runtime.dispose() };
};

interface RegistrationOwner {
  readonly registration: Target;
  readonly receiver: TalkDelivery;
  readonly isActive: () => boolean;
  readonly admit: () => boolean;
  readonly ended: () => void;
}

interface StartingRegistration {
  readonly registration: Target;
  readonly isActive: () => boolean;
}

interface RegistrationDispatch {
  readonly claim: (owner: RegistrationOwner) => void;
  readonly release: (registration: Target) => void;
  readonly starting: (registration: StartingRegistration) => () => void;
}

export interface TalkProcess {
  readonly buildId: string;
  readonly transport: TransportFacade;
  readonly asks: AskStore;
  readonly registrations: RegistrationDispatch;
  readonly cancelKey: (sessionId: string, receiver: string, messageId: string) => string;
}

interface ProcessOptions {
  readonly makeTransport: (hooks: TransportHooks) => TransportFacade;
  readonly clock: TalkClock;
  readonly report: (error: unknown) => void;
}

const createProcess = ({ makeTransport, clock, report }: ProcessOptions): TalkProcess => {
  const owners = new Map<string, RegistrationOwner>();
  const starting = new Set<StartingRegistration>();
  const asks = makeAskStore(clock);

  const ownerOf = (registration: Target): RegistrationOwner | undefined => {
    const owner = owners.get(registration.instanceId);
    return owner?.registration.sessionId === registration.sessionId ? owner : undefined;
  };

  const end = (owner: RegistrationOwner): void => {
    if (owners.get(owner.registration.instanceId) === owner)
      owners.delete(owner.registration.instanceId);
    owner.ended();
  };

  const admit: AdmissionCheck = (registration) => {
    const owner = ownerOf(registration);
    if (owner === undefined)
      return [...starting].some(
        (pending) =>
          sameTarget(pending.registration, registration) && holdsUnlessThrows(pending.isActive),
      );
    if (holdsUnlessThrows(owner.admit)) return true;
    end(owner);
    return false;
  };

  const transport = makeTransport({
    admit,
    handlers: talkRequestHandlers({
      receiverFor: (registration) => ownerOf(registration)?.receiver,
      asks,
    }),
    report,
  });

  const sweep = setInterval(() => {
    try {
      for (const owner of Array.from(owners.values())) {
        if (holdsUnlessThrows(owner.isActive)) continue;
        end(owner);
        transport.withdraw(owner.registration).catch(report);
      }
      asks.sweepAgents();
    } catch (error) {
      report(error);
    }
  }, SWEEP_INTERVAL_MS);
  sweep.unref();
  const cancelSecret = randomBytes(KEY_BYTES);

  return {
    buildId: TALK_BUILD_ID,
    transport,
    asks,
    cancelKey: (sessionId, receiver, messageId) =>
      cancelKeyFor(cancelSecret, sessionId, receiver, messageId),
    registrations: {
      claim: (owner) => {
        owners.set(owner.registration.instanceId, owner);
      },
      release: (registration) => {
        if (ownerOf(registration) !== undefined) owners.delete(registration.instanceId);
      },
      starting: (registration) => {
        starting.add(registration);
        return () => {
          starting.delete(registration);
        };
      },
    },
  };
};

const sameBuild = (value: unknown): value is TalkProcess =>
  Predicate.hasProperty(value, "buildId") && value.buildId === TALK_BUILD_ID;

export const processSingleton = (options: ProcessOptions): TalkProcess | undefined => {
  const existing: unknown = Reflect.get(globalThis, TALK_SINGLETON_KEY);
  if (existing === undefined) {
    const created = createProcess(options);
    Reflect.set(globalThis, TALK_SINGLETON_KEY, created);
    return created;
  }
  return sameBuild(existing) ? existing : undefined;
};
