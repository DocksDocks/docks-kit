/**
 * The omp extension factory of `talk` (#250 E3, E7, E10 to E12).
 *
 * omp binds the factory once for each session of a module evaluation: the
 * main session and each subagent session. One process can evaluate the module
 * several times (F16), so the transport runtime, the registration dispatch,
 * the ask waiters, and the agent map live in one process singleton under
 * `globalThis[Symbol.for("docks-kit.talk")]` as a plain facade (E12). Each
 * binding of a main session owns at most one registration (E7).
 *
 * This is the only file of `cli/talk/` that runs effects.
 */
import { randomBytes } from "node:crypto";
import { isMainThread } from "node:worker_threads";

import { Effect, Layer, Logger, ManagedRuntime, Option, Predicate, Result, Schema } from "effect";

import { causeText, holdsUnlessThrows, newId } from "./shared";
import { type AgentRef, type AskStore, type LiveRegistration, makeAskStore } from "./tool/asks";
import { type TalkDelivery, makeDelivery, talkRequestHandlers } from "./tool/delivery";
import {
  type SendOptions,
  STAYS_OPEN,
  type SessionMode,
  TALK_MESSAGE_TYPE,
  type TalkClock,
  type TalkHost,
  type TalkMessage,
  type TransitionKind,
  systemClock,
} from "./tool/host";
import { cancelKeyFor } from "./tool/protocol";
import { type ProbeResult, sessionName } from "./tool/targets";
import {
  HANDOVER_OWN_TARGET,
  type HandoverFlow,
  type ListAnswer,
  type ListingSnapshot,
  type PeerTransport,
  type RequestAnswer,
  TALK_TOOL_DESCRIPTION,
  TALK_TOOL_LABEL,
  TALK_TOOL_NAME,
  TYPE_BUILDER_MEMBERS,
  type TalkSelf,
  type ToolContext,
  type TypeBuilder,
  listSessions,
  resolveTarget,
  runTalkTool,
  sendToPair,
  talkParameters,
} from "./tool/tool";
import { KEY_BYTES } from "./transport/handshake";
import type { AdmissionCheck, RegistrationInput, RegistrationUpdate } from "./transport/listener";
import type { RequestHandler, Target } from "./transport/request";
import { TalkTransport, type TalkTransportOptions } from "./transport/transport";
import { type TalkCardRenderer, makeTalkCardRenderer } from "./ui/card";
import {
  type FlowLife,
  type FlowServices,
  type FlowUi,
  type ListingAnswer,
  type SendAnswer,
  TALK_COMMAND,
  TALK_COMMAND_DESCRIPTION,
  TALK_SHORTCUT_DESCRIPTION,
  type TalkCommand,
  type TargetAnswer,
  VIEWS_NEED_TUI,
  makeFlowSlot,
  parseTalkArgs,
  talkCompletions,
  talkErrorText,
} from "./ui/command";
import { type HostModuleLoader, type HostUi, hostModuleLoader, probeHost } from "./ui/host";
import { safeDiagnostic } from "./ui/handover";
import { TALK_SHORTCUT } from "./ui/views";

declare const __TALK_BUILD_ID__: string | undefined;
/** The identity of this build of the module, which the build writes; a run from source has its module URL. */
export const TALK_BUILD_ID: string =
  typeof __TALK_BUILD_ID__ === "undefined" ? import.meta.url : __TALK_BUILD_ID__;
/** The process singleton of E12. */
export const TALK_SINGLETON_KEY = Symbol.for("docks-kit.talk");
/** Set once the version notice of E12 was written, so the process shows it once. */
const VERSION_NOTICE_KEY = Symbol.for("docks-kit.talk.version-notice");

/** The hidden marker tool of E3: a fixed name and definition. */
export const MARKER_TOOL_NAME = "talk_active";
const MARKER_TOOL_LABEL = "Talk marker";
const MARKER_TOOL_DESCRIPTION =
  "Internal marker of the talk extension. It does nothing; do not call it.";
const MARKER_ANSWER = "talk_active is internal to the talk extension. It does nothing.";

/** The period of the repair timer of each binding (E7). */
export const REPAIR_INTERVAL_MS = 1_000;
/** The period of the process sweep (E7, E12). */
export const SWEEP_INTERVAL_MS = 1_000;
/** The omp version that the capability notice names (E11). */
export const OMP_VERSION_NEEDED = "19.2.0";

/**
 * omp shows `<source:name>` as the source path of a tool row whose extension
 * runner does not resolve it, for example a suspended extension (F18).
 */
const PLACEHOLDER_PATH = /^<[^>]*>$/u;

// ── Transport facade (E12) ──

export type RegisterAnswer =
  | { readonly _tag: "Registered"; readonly registration: Target }
  | { readonly _tag: "RegisterFailed"; readonly reason: string };

/**
 * The transport of the process as plain functions that return promises,
 * without Effect service tags, which differ per module evaluation (E12).
 */
export interface TransportFacade extends PeerTransport {
  readonly register: (input: RegistrationInput) => Promise<RegisterAnswer>;
  /** True when the registration was published again with the new name and folder. */
  readonly update: (registration: Target, input: RegistrationUpdate) => Promise<boolean>;
  readonly withdraw: (registration: Target) => Promise<void>;
  /** The `retain` of E6: true when the route of the pair is kept. */
  readonly retain: (pair: Target) => Promise<boolean>;
}

/** What the process singleton gives the transport that it builds. */
export interface TransportHooks {
  readonly admit: AdmissionCheck;
  readonly handlers: ReadonlyArray<readonly [kind: string, handler: RequestHandler]>;
  readonly report: (error: unknown) => void;
}

export interface TalkTransportRuntime {
  readonly facade: TransportFacade;
  /** Ends the runtime. The extension never calls it: the runtime stays until the process exits (E12). */
  readonly dispose: () => Promise<void>;
}

/** The settings of `makeTalkTransport`. */
export interface TalkRuntimeOptions extends Omit<TalkTransportOptions, "admit"> {
  /**
   * Services that the runtime adds for the transport and for each call, in
   * place of the defaults; a test gives `TestClock.layer()`. Default: none.
   */
  readonly services?: Layer.Layer<never> | undefined;
}

/**
 * The transport of E12: one `ManagedRuntime` of `TalkTransport.layer` with
 * the admission hook, and the request handlers that it installs before the
 * first call.
 */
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
  /** Runs one call; an abort of `signal` interrupts it (#251 G3). */
  const run = async <A>(
    effect: Effect.Effect<A, never, TalkTransport>,
    signal?: AbortSignal,
  ): Promise<A> => {
    installed ??= runtime.runPromise(install).catch((error: unknown) => {
      installed = undefined;
      throw error;
    });
    await installed;
    // A fiber runs its synchronous part before it reads the signal, so an aborted call starts nothing.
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
              // #260 H4: a lookup that failed in this process is no answer of the peer; its reason goes to the caller.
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

// ── Process singleton (E12) ──

/** A registration and the binding that owns it (E7). */
interface RegistrationOwner {
  readonly registration: Target;
  readonly receiver: TalkDelivery;
  /** The activity check of E3; a throw counts as inactive. */
  readonly isActive: () => boolean;
  /** The admission rule of E7, in the tick of the request. */
  readonly admit: () => boolean;
  /** The process ended the registration: a refused admission or the sweep. */
  readonly ended: () => void;
}

/**
 * A registration that a binding starts and that the listener can see before
 * it is claimed (T2): the binding chose its instance id, so the record names
 * the exact pair before the entry is published.
 */
interface StartingRegistration {
  readonly registration: Target;
  readonly isActive: () => boolean;
}

interface RegistrationDispatch {
  readonly claim: (owner: RegistrationOwner) => void;
  readonly release: (registration: Target) => void;
  /** Marks a registration as starting; the returned function ends the mark. */
  readonly starting: (registration: StartingRegistration) => () => void;
}

/** The plain facade under `TALK_SINGLETON_KEY`, shared by each module evaluation of the same build. */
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

  /** E7: the listener asks this hook in the tick that it admits a request, `ping` included. */
  const admit: AdmissionCheck = (registration) => {
    const owner = ownerOf(registration);
    // An unowned pair is admitted only while its own binding starts it.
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

  // E7, E12: the sweep withdraws each registration whose binding fails its
  // activity check, also when that binding no longer runs, and releases the
  // agent map rows of bindings that omp closed without a `session_shutdown`.
  // A throw from a raw timer ends the omp session, so the callback catches
  // every error.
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

/** Another evaluation stores a facade of its own build; only the same build shares it (E12). */
const sameBuild = (value: unknown): value is TalkProcess =>
  Predicate.hasProperty(value, "buildId") && value.buildId === TALK_BUILD_ID;

/** The process singleton; undefined when another build holds it. */
const processSingleton = (options: ProcessOptions): TalkProcess | undefined => {
  const existing: unknown = Reflect.get(globalThis, TALK_SINGLETON_KEY);
  if (existing === undefined) {
    const created = createProcess(options);
    Reflect.set(globalThis, TALK_SINGLETON_KEY, created);
    return created;
  }
  return sameBuild(existing) ? existing : undefined;
};

// ── omp API access (E11) ──

type Method = (...args: ReadonlyArray<unknown>) => unknown;

/** A method of an omp object, bound to it; undefined when the member is no function. */
const method = (owner: unknown, key: string): Method | undefined => {
  if (!Predicate.hasProperty(owner, key)) return undefined;
  const found = owner[key];
  return Predicate.isFunction(found)
    ? (...args: ReadonlyArray<unknown>): unknown => Reflect.apply(found, owner, args)
    : undefined;
};

type EventHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** The parts of `pi` that talk uses, after the capability probe. */
interface PiApi {
  readonly registerTool: (definition: object) => void;
  readonly sendMessage: (message: TalkMessage, options: SendOptions) => void;
  readonly on: (event: string, handler: EventHandler) => void;
  readonly getAllTools: () => unknown;
  readonly getSessionName: () => string | undefined;
  readonly Type: TypeBuilder;
  /** `pi.registerCommand(name, options)` of the `/talk` command (#251 G2). */
  readonly registerCommand: (name: string, options: object) => void;
  /** `pi.registerShortcut(key, options)` of `alt+t` (#251 G4). */
  readonly registerShortcut: (key: string, options: object) => void;
  /** `pi.getShortcutConflict(key)`: undefined, or the kind of the conflict (#251 G4). */
  readonly getShortcutConflict: (key: string) => unknown;
  /** `pi.registerMessageRenderer(customType, renderer)` of the message cards (#251 G5). */
  readonly registerMessageRenderer: (customType: string, renderer: TalkCardRenderer) => void;
}

type ApiProbe =
  | { readonly _tag: "Ready"; readonly api: PiApi }
  | {
      readonly _tag: "Missing";
      readonly missing: ReadonlyArray<string>;
      readonly on: PiApi["on"] | undefined;
    };

/**
 * E11 and #251 G7: checks by type each `pi` member that talk calls. The plan
 * names `pi.typebox.Type.Object`; the probe also checks the other builders
 * that the tool parameters call, so a missing one gives the notice instead of
 * a throw.
 */
const probeApi = (pi: unknown): ApiProbe => {
  const registerTool = method(pi, "registerTool");
  const sendMessage = method(pi, "sendMessage");
  const on = method(pi, "on");
  const getAllTools = method(pi, "getAllTools");
  const getSessionName = method(pi, "getSessionName");
  const registerCommand = method(pi, "registerCommand");
  const registerShortcut = method(pi, "registerShortcut");
  const getShortcutConflict = method(pi, "getShortcutConflict");
  const registerMessageRenderer = method(pi, "registerMessageRenderer");
  const typebox = Predicate.hasProperty(pi, "typebox") ? pi.typebox : undefined;
  const type = Predicate.hasProperty(typebox, "Type") ? typebox.Type : undefined;
  const builders = new Map(TYPE_BUILDER_MEMBERS.map((name) => [name, method(type, name)]));
  const onHandler =
    on === undefined
      ? undefined
      : (event: string, handler: EventHandler): void => {
          on(event, handler);
        };
  const missing = [
    ...(registerTool === undefined ? ["pi.registerTool"] : []),
    ...(sendMessage === undefined ? ["pi.sendMessage"] : []),
    ...(on === undefined ? ["pi.on"] : []),
    ...(getAllTools === undefined ? ["pi.getAllTools"] : []),
    ...(getSessionName === undefined ? ["pi.getSessionName"] : []),
    ...(registerCommand === undefined ? ["pi.registerCommand"] : []),
    ...(registerShortcut === undefined ? ["pi.registerShortcut"] : []),
    ...(getShortcutConflict === undefined ? ["pi.getShortcutConflict"] : []),
    ...(registerMessageRenderer === undefined ? ["pi.registerMessageRenderer"] : []),
    ...TYPE_BUILDER_MEMBERS.filter((name) => builders.get(name) === undefined).map(
      (name) => `pi.typebox.Type.${name}`,
    ),
  ];
  const build = (name: (typeof TYPE_BUILDER_MEMBERS)[number]): Method => {
    const builder = builders.get(name);
    if (builder === undefined) throw new Error(`talk: pi.typebox.Type.${name} is missing.`);
    return builder;
  };
  if (
    missing.length > 0 ||
    registerTool === undefined ||
    sendMessage === undefined ||
    onHandler === undefined ||
    getAllTools === undefined ||
    getSessionName === undefined ||
    registerCommand === undefined ||
    registerShortcut === undefined ||
    getShortcutConflict === undefined ||
    registerMessageRenderer === undefined
  )
    return { _tag: "Missing", missing, on: onHandler };
  const Type: TypeBuilder = {
    Object: build("Object"),
    String: build("String"),
    Boolean: build("Boolean"),
    Literal: build("Literal"),
    Union: build("Union"),
    Array: build("Array"),
    Optional: build("Optional"),
  };
  return {
    _tag: "Ready",
    api: {
      registerTool: (definition) => {
        registerTool(definition);
      },
      sendMessage: (message, options) => {
        sendMessage(message, options);
      },
      on: onHandler,
      getAllTools: () => getAllTools(),
      getSessionName: () => {
        const name = getSessionName();
        return Predicate.isString(name) ? name : undefined;
      },
      Type,
      registerCommand: (name, options) => {
        registerCommand(name, options);
      },
      registerShortcut: (key, options) => {
        registerShortcut(key, options);
      },
      getShortcutConflict: (key) => getShortcutConflict(key),
      registerMessageRenderer: (customType, renderer) => {
        registerMessageRenderer(customType, renderer);
      },
    },
  };
};

const capabilityNotice = (missing: ReadonlyArray<string>): string =>
  `talk: this omp has no ${missing.join(", ")}. talk needs omp ${OMP_VERSION_NEEDED} or later, so the talk tool is off.`;

const VERSION_NOTICE =
  "talk: another version of talk runs in this omp process, so this one is off until omp restarts.";

/** `ctx.ui.notify` in a session with a UI, else standard error (E11). */
const notifyUser = (ctx: unknown, text: string, writeError: (text: string) => void): void => {
  const notify = method(Predicate.hasProperty(ctx, "ui") ? ctx.ui : undefined, "notify");
  if (Predicate.hasProperty(ctx, "hasUI") && ctx.hasUI === true && notify !== undefined)
    notify(text, "warning");
  else writeError(`${text}\n`);
};

/** `ctx.ui.custom` and `ctx.ui.notify` of a flow; undefined when one is missing (#251 G3). */
const flowUi = (ctx: unknown): FlowUi | undefined => {
  const ui = Predicate.hasProperty(ctx, "ui") ? ctx.ui : undefined;
  const custom = method(ui, "custom");
  const notify = method(ui, "notify");
  if (custom === undefined || notify === undefined) return undefined;
  return {
    custom: (factory, options) => Promise.resolve(custom(factory, options)),
    notify: (text, level) => {
      notify(text, level);
    },
  };
};

const NO_FLOW_UI = `talk: this omp gives no ctx.ui.custom or ctx.ui.notify, so /talk has no views. talk needs omp ${OMP_VERSION_NEEDED} or later.`;

// #260 H3: the refusals of the `handover` action before its side turn; each says what the user can do.
export const HANDOVER_NEEDS_TUI =
  "talk: the handover action needs an interactive omp session in a terminal or in Tern, because the user reviews and confirms the summary in a talk view there. Nothing was sent. The user can start the handover with /talk handover <session> in such a session.";
export const HANDOVER_IN_SUBAGENT =
  "talk: a subagent session cannot start a handover. Nothing was sent. The user can start it in the main session with /talk handover <session>.";
export const HANDOVER_FLOW_OPEN =
  "talk: a /talk view is open in this session, and the handover action does not close it. Nothing was sent. The user can finish or close that view, then ask for the handover again.";
export const HANDOVER_NEEDS_SIDE_TURN = `talk: this omp gives no ctx.runEphemeralTurn, so talk cannot write a handover. Nothing was sent. The user can update omp to ${OMP_VERSION_NEEDED} or later.`;
/** #260 H4: the start of the local notice of a failed listing, lookup, or probe of the `handover` action; the cleaned host error follows. */
export const HANDOVER_HOST_ERROR =
  "talk: the agent asked for a handover, but talk could not check its target, so nothing was sent. Error: ";

/** #251 G4: the warning of a key that already holds `alt+t`. */
const conflictNotice = (conflict: unknown): string => {
  const kind =
    Predicate.hasProperty(conflict, "kind") && Predicate.isString(conflict.kind)
      ? conflict.kind
      : "unknown";
  return `talk: the shortcut ${TALK_SHORTCUT} is taken (${kind}), so it may not open the talk list. /talk still works.`;
};

const AgentIdentity = Schema.Struct({
  kind: Schema.Literals(["main", "sub"]),
  id: Schema.String,
  parentId: Schema.optional(Schema.String),
});
type AgentIdentity = typeof AgentIdentity.Type;
const isAgentIdentity = Schema.is(AgentIdentity);
const isSessionMode = Schema.is(Schema.Literals(["tui", "rpc", "print", "json"]));

/** The `ctx` members that talk reads; each handler names the ones that it uses (E11). */
interface SessionContext {
  readonly sessionId: () => string;
  readonly sessionFile: () => string | undefined;
  readonly entries: () => ReadonlyArray<unknown>;
  /** True when `entries` reads omp's live `getEntriesView()`, not the copy of `getEntries()`. */
  readonly liveEntries: () => boolean;
  readonly cwd: () => string;
  readonly isIdle: () => boolean;
  readonly hasPendingMessages: () => boolean;
  readonly mode: () => SessionMode;
  readonly agent: () => AgentIdentity;
  readonly setInterval: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer: (timer: unknown) => void;
}
type ContextMember = Exclude<keyof SessionContext, "liveEntries">;

const MEMBER_NAMES: Record<ContextMember, string> = {
  sessionId: "ctx.sessionManager.getSessionId",
  sessionFile: "ctx.sessionManager.getSessionFile",
  entries: "ctx.sessionManager.getEntries",
  cwd: "ctx.sessionManager.getCwd",
  isIdle: "ctx.isIdle",
  hasPendingMessages: "ctx.hasPendingMessages",
  mode: "ctx.mode",
  agent: "ctx.agent",
  setInterval: "ctx.setInterval",
  clearTimer: "ctx.clearTimer",
};

const contextError = (members: ReadonlyArray<ContextMember>): Error =>
  new Error(
    `talk: this omp gives no valid ${members.map((member) => MEMBER_NAMES[member]).join(", ")}. talk needs omp ${OMP_VERSION_NEEDED} or later.`,
  );

/**
 * Reads `ctx` and fails with a clear error when one of `needs` is missing
 * (E11). Each accessor checks its value again when it runs.
 */
const readContext = (ctx: unknown, needs: ReadonlyArray<ContextMember>): SessionContext => {
  const manager = Predicate.hasProperty(ctx, "sessionManager") ? ctx.sessionManager : undefined;
  const methods = {
    sessionId: method(manager, "getSessionId"),
    sessionFile: method(manager, "getSessionFile"),
    entries: method(manager, "getEntries"),
    cwd: method(manager, "getCwd"),
    isIdle: method(ctx, "isIdle"),
    hasPendingMessages: method(ctx, "hasPendingMessages"),
    setInterval: method(ctx, "setInterval"),
    clearTimer: method(ctx, "clearTimer"),
  };
  /** omp 19.2.1 also has a live read-only view of the entries beside the copy of `getEntries()`. */
  const entriesView = method(manager, "getEntriesView");
  const readMode = (): unknown => (Predicate.hasProperty(ctx, "mode") ? ctx.mode : undefined);
  const readAgent = (): unknown => (Predicate.hasProperty(ctx, "agent") ? ctx.agent : undefined);
  const present: Record<ContextMember, boolean> = {
    sessionId: methods.sessionId !== undefined,
    sessionFile: methods.sessionFile !== undefined,
    entries: methods.entries !== undefined,
    cwd: methods.cwd !== undefined,
    isIdle: methods.isIdle !== undefined,
    hasPendingMessages: methods.hasPendingMessages !== undefined,
    setInterval: methods.setInterval !== undefined,
    clearTimer: methods.clearTimer !== undefined,
    mode: isSessionMode(readMode()),
    agent: isAgentIdentity(readAgent()),
  };
  const missing = needs.filter((member) => !present[member]);
  if (missing.length > 0) throw contextError(missing);
  const call = (member: keyof typeof methods, ...args: ReadonlyArray<unknown>): unknown => {
    const found = methods[member];
    if (found === undefined) throw contextError([member]);
    return found(...args);
  };
  const text = (member: "sessionId" | "cwd"): string => {
    const value = call(member);
    if (!Predicate.isString(value)) throw contextError([member]);
    return value;
  };
  /** A value that is no boolean fails the call instead of a guess (E5). */
  const flag = (member: "isIdle" | "hasPendingMessages"): boolean => {
    const value = call(member);
    if (!Predicate.isBoolean(value)) throw contextError([member]);
    return value;
  };
  return {
    sessionId: () => text("sessionId"),
    cwd: () => text("cwd"),
    sessionFile: () => {
      const file = call("sessionFile");
      return Predicate.isString(file) ? file : undefined;
    },
    // omp's live view where it exists: `getEntries()` copies every entry on each call (E4).
    entries: () => {
      const entries = entriesView === undefined ? call("entries") : entriesView();
      if (!Array.isArray(entries)) throw contextError(["entries"]);
      return entries;
    },
    liveEntries: () => entriesView !== undefined,
    isIdle: () => flag("isIdle"),
    hasPendingMessages: () => flag("hasPendingMessages"),
    mode: () => {
      const mode = readMode();
      if (!isSessionMode(mode)) throw contextError(["mode"]);
      return mode;
    },
    agent: () => {
      const agent = readAgent();
      if (!isAgentIdentity(agent)) throw contextError(["agent"]);
      return agent;
    },
    setInterval: (callback, delayMs) => call("setInterval", callback, delayMs),
    clearTimer: (timer) => {
      call("clearTimer", timer);
    },
  };
};

/** What a main binding reads at `session_start` and from its timer. */
const MAIN_NEEDS: ReadonlyArray<ContextMember> = [
  "agent",
  "sessionId",
  "sessionFile",
  "entries",
  "cwd",
  "isIdle",
  "hasPendingMessages",
  "mode",
  "setInterval",
  "clearTimer",
];
const TOOL_NEEDS: ReadonlyArray<ContextMember> = ["agent", "sessionId", "cwd"];

/**
 * E6: the ask store keys agents. omp gives every main session the same agent
 * id, so a main session uses a key of its own binding. A subagent id is scoped
 * to the module evaluation, whose main session is its ancestor (F16).
 */
const agentRef = (scope: string, bindingKey: string, identity: AgentIdentity): AgentRef =>
  identity.kind === "main"
    ? { id: bindingKey, parentId: undefined, main: true }
    : {
        id: `${scope}/${identity.id}`,
        parentId: identity.parentId === undefined ? undefined : `${scope}/${identity.parentId}`,
        main: false,
      };

const stringField = (event: unknown, key: string): string | undefined =>
  Predicate.hasProperty(event, key) && Predicate.isString(event[key]) ? event[key] : undefined;

const sameTarget = (left: Target | undefined, right: Target): boolean =>
  left !== undefined && left.instanceId === right.instanceId && left.sessionId === right.sessionId;

interface BindingEnv {
  readonly scope: string;
  readonly clock: TalkClock;
  readonly writeError: (text: string) => void;
  /** The checked host exports of the views, cards, and handover (#251 G7). */
  readonly ui: HostUi;
}

export const makeFlowTransport = (transport: PeerTransport, life: FlowLife): PeerTransport => {
  const whileLive = <A>(call: () => Promise<A>): Promise<A> =>
    life.live() ? call() : Promise.reject(new Error("the /talk flow ended. Nothing was sent."));
  return {
    list: () => whileLive(() => transport.list(life.signal)),
    probeAll: (targets, _signal, hostError) =>
      whileLive(() => transport.probeAll(targets, life.signal, hostError)),
    request: (target, kind, body, _signal, beforeBody, trace) =>
      whileLive(() =>
        transport.request(
          target,
          kind,
          body,
          life.signal,
          beforeBody === undefined ? life.live : () => life.live() && beforeBody(),
          trace,
        ),
      ),
    known: (instanceId) => whileLive(() => transport.known(instanceId, life.signal)),
  };
};

// ── One factory binding (E3, E7, E10) ──

const bindSession = (api: PiApi, talk: TalkProcess, env: BindingEnv): void => {
  // E3: the marker's own parameters object identifies this binding's row.
  const markerParameters = api.Type.Object({});
  api.registerTool({
    name: MARKER_TOOL_NAME,
    label: MARKER_TOOL_LABEL,
    description: MARKER_TOOL_DESCRIPTION,
    parameters: markerParameters,
    hidden: true,
    execute: async () => ({ content: [{ type: "text", text: MARKER_ANSWER }] }),
  });
  // #251 G5: the card of each talk message in this session's transcript.
  api.registerMessageRenderer(TALK_MESSAGE_TYPE, makeTalkCardRenderer(env.ui));
  // #251 G3: the one `/talk` flow of this binding.
  const flows = makeFlowSlot(env.ui);
  /** The names of the last listing of this binding, for the synchronous completion (F1, G2). */
  let listedNames: ReadonlyArray<string> = [];
  /** The number of listings that this binding started; only the latest one may publish. */
  let listings = 0;
  /**
   * G2: each `listSessions` call of this binding, by the `list` action or a
   * list view, refreshes the completion snapshot with its probed rows. A
   * listing that a later listing overtook publishes nothing (C5, S7).
   */
  const snapshot: ListingSnapshot = () => {
    listings += 1;
    const generation = listings;
    return (rows) => {
      if (generation === listings) listedNames = rows.map((row) => row.name);
    };
  };
  let conflictWarned = false;

  let rawContext: unknown;
  let session: SessionContext | undefined;
  let identity: AgentIdentity | undefined;
  /** The ask store key of this binding's main session (E6). */
  const bindingKey = `${env.scope}#${newId()}`;
  let markerPath: string | undefined;
  let timer: unknown;
  /** S6: the managed timer whose beats show the sweep that this subagent binding is not closed. */
  let beatTimer: { readonly context: SessionContext; readonly timer: unknown } | undefined;
  let closed = false;
  /** The pair that this binding publishes and has not attached yet (#260 H3). */
  let publishing: Target | undefined;
  let updating = false;
  let published: RegistrationUpdate | undefined;
  let lastWarning: string | undefined;

  /** One notice per distinct text, so a failure that the timer meets each second shows once. */
  const warn = (text: string): void => {
    if (text === lastWarning) return;
    lastWarning = text;
    notifyUser(rawContext, text, env.writeError);
  };
  const report = (error: unknown): void => {
    warn(`talk: ${causeText(error)}`);
  };

  const ownRow = (row: unknown): boolean =>
    Predicate.hasProperty(row, "name") &&
    row.name === MARKER_TOOL_NAME &&
    Predicate.hasProperty(row, "parameters") &&
    row.parameters === markerParameters;
  const rowPath = (row: unknown): string | undefined =>
    Predicate.hasProperty(row, "sourceInfo") &&
    Predicate.hasProperty(row.sourceInfo, "path") &&
    Predicate.isString(row.sourceInfo.path)
      ? row.sourceInfo.path
      : undefined;
  const toolRows = (): ReadonlyArray<unknown> => {
    const rows = api.getAllTools();
    return Array.isArray(rows) ? rows : [];
  };

  /**
   * E3: `getAllTools()` throws while omp loads the factory, so the path is
   * read from `session_start` on; a placeholder path leaves it unread until
   * the timer finds a real one.
   */
  const readMarkerPath = (): void => {
    if (markerPath !== undefined) return;
    try {
      const path = rowPath(toolRows().find(ownRow));
      if (path !== undefined && path !== "" && !PLACEHOLDER_PATH.test(path)) markerPath = path;
    } catch {
      // A failed read leaves the path unread; the timer reads it again.
    }
  };

  /** E3: the row of this binding's marker, with its own parameters object and its source path. */
  const isActive = (): boolean =>
    markerPath !== undefined &&
    toolRows().some((row) => ownRow(row) && rowPath(row) === markerPath);
  const active = (): boolean => holdsUnlessThrows(isActive);

  const requireSession = (): SessionContext => {
    if (session === undefined) throw new Error("talk: the session has not started yet.");
    return session;
  };

  const later = (task: () => Promise<void>): void => {
    env.clock.schedule(0, () => {
      task().catch(report);
    });
  };

  const host: TalkHost = {
    isActive,
    sessionId: () => requireSession().sessionId(),
    sessionFile: () => requireSession().sessionFile(),
    entries: () => requireSession().entries(),
    liveEntries: () => requireSession().liveEntries(),
    isIdle: () => requireSession().isIdle(),
    hasPendingMessages: () => requireSession().hasPendingMessages(),
    mode: () => requireSession().mode(),
    sendMessage: (message, options) => {
      api.sendMessage(message, options);
    },
    unseenSessionChange: (registration) => {
      replaceRegistration(registration);
    },
  };
  const delivery = makeDelivery({
    host,
    clock: env.clock,
    retain: (pair) => talk.transport.retain(pair),
  });

  const currentName = (sessionId: string): string => sessionName(api.getSessionName(), sessionId);

  /** The calling session as the tool and the `/talk` flows see it. */
  const toolSelf = (context: SessionContext): TalkSelf => {
    const sessionId = context.sessionId();
    return {
      agent: agentRef(env.scope, bindingKey, context.agent()),
      sessionId,
      cancelKey: (receiver, messageId) => talk.cancelKey(sessionId, receiver, messageId),
      name: currentName(sessionId),
      cwd: context.cwd(),
      registration: delivery.registration,
      get staysOpen() {
        return STAYS_OPEN[context.mode()];
      },
      pending: delivery.pending,
      get queued() {
        return delivery.queued;
      },
      get reservationCount() {
        return delivery.reservationCount;
      },
    };
  };

  /** The keys under which the ask store finds this binding's registration: its own, and its subagents' ancestor. */
  const replyKeys = (): ReadonlyArray<string> =>
    identity === undefined ? [] : [bindingKey, `${env.scope}/${identity.id}`];

  /** Ends this binding's hold on a registration: its queue reads `not-live` and its pending asks end (E5, E6). */
  const drop = (registration: Target): void => {
    if (!sameTarget(delivery.registration, registration)) return;
    delivery.detach();
    published = undefined;
    for (const key of replyKeys()) talk.asks.clearRegistration(key, registration);
  };

  /**
   * E6: a reply address stays valid while it is this binding's registration,
   * the extension is active, and the session id equals the registered one or
   * a transition is pending, as admission requires.
   */
  const replyRoute = (registration: Target): LiveRegistration => ({
    registration,
    isCurrent: () =>
      sameTarget(delivery.registration, registration) &&
      isActive() &&
      (requireSession().sessionId() === registration.sessionId || !delivery.gateOpen),
  });

  const withdraw = async (registration: Target): Promise<void> => {
    drop(registration);
    talk.registrations.release(registration);
    await talk.transport.withdraw(registration);
  };

  /**
   * E7: registers the current session id while the extension is active, the
   * binding has no registration, and the gate is open.
   */
  const ensureRegistered = async (): Promise<void> => {
    const context = session;
    if (closed || publishing !== undefined || identity?.kind !== "main" || context === undefined)
      return;
    if (delivery.registration !== undefined) return;
    readMarkerPath();
    if (!active() || !delivery.gateOpen) return;
    const sessionId = context.sessionId();
    // T2: the binding chooses the instance id, so admission knows the exact pair before publication.
    const pair: Target = { instanceId: newId(), sessionId };
    const input = {
      sessionId,
      instanceId: pair.instanceId,
      name: currentName(sessionId),
      cwd: context.cwd(),
    };
    publishing = pair;
    const done = talk.registrations.starting({ registration: pair, isActive: active });
    let answer: RegisterAnswer;
    try {
      answer = await talk.transport.register(input);
    } finally {
      done();
      publishing = undefined;
    }
    if (answer._tag === "RegisterFailed") {
      warn(`talk: this session could not register: ${answer.reason}`);
      return;
    }
    const { registration } = answer;
    if (closed || delivery.registration !== undefined || !active()) {
      await talk.transport.withdraw(registration);
      return;
    }
    delivery.attach(registration);
    published = { name: input.name, cwd: input.cwd };
    for (const key of replyKeys()) talk.asks.setRegistration(key, replyRoute(registration));
    talk.registrations.claim({
      registration,
      receiver: delivery,
      isActive,
      admit: () => admitRequest(registration),
      ended: () => {
        drop(registration);
      },
    });
    lastWarning = undefined;
    // The session can change while the registration starts.
    repair();
  };

  /** E7: withdraws a registration whose session id changed unseen, and registers the current id. */
  const replaceRegistration = (registration: Target): void => {
    if (!sameTarget(delivery.registration, registration)) return;
    withdraw(registration).catch(report);
    later(ensureRegistered);
  };

  /**
   * E7 admission, in the tick of the request: the extension is active, and
   * the session id equals the registered one or a transition is pending. A
   * refusal ends the registration; an unseen id change registers anew.
   */
  const admitRequest = (registration: Target): boolean => {
    if (!isActive()) return false;
    if (requireSession().sessionId() === registration.sessionId || !delivery.gateOpen) return true;
    later(ensureRegistered);
    return false;
  };

  /** The repair timer of E7: activity, the session id, and the name and folder. */
  const repair = (): void => {
    // #251 G3: a session id change ends the open flow.
    flows.check();
    const context = session;
    if (closed || context === undefined || identity?.kind !== "main") return;
    readMarkerPath();
    const registration = delivery.registration;
    if (!active()) {
      if (registration !== undefined) withdraw(registration).catch(report);
      return;
    }
    if (registration === undefined) {
      ensureRegistered().catch(report);
      return;
    }
    const sessionId = context.sessionId();
    if (sessionId !== registration.sessionId) {
      // While a transition is pending, a differing id keeps the registration (E7).
      if (delivery.gateOpen) replaceRegistration(registration);
      return;
    }
    const wanted: RegistrationUpdate = { name: currentName(sessionId), cwd: context.cwd() };
    if (updating || published === undefined) return;
    if (published.name === wanted.name && published.cwd === wanted.cwd) return;
    updating = true;
    talk.transport
      .update(registration, wanted)
      .then((updated) => {
        if (updated && sameTarget(delivery.registration, registration)) published = wanted;
      })
      .catch(report)
      .finally(() => {
        updating = false;
      });
  };

  api.on("session_start", async (_event, ctx) => {
    rawContext = ctx;
    // #251 G4: one warning per binding when another key holds the shortcut.
    if (!conflictWarned) {
      const conflict = api.getShortcutConflict(TALK_SHORTCUT);
      if (conflict !== undefined) {
        conflictWarned = true;
        notifyUser(ctx, conflictNotice(conflict), env.writeError);
      }
    }
    identity = readContext(ctx, ["agent"]).agent();
    const agent = agentRef(env.scope, bindingKey, identity);
    talk.asks.noteAgent(agent);
    // S6: omp keeps the managed timers of a suspended extension running (F13) and
    // clears those of a closed binding (F16), so the beats tell the sweep that the
    // binding is not closed. Only an agent with a parent has a row to keep.
    if (agent.parentId !== undefined && beatTimer === undefined) {
      const context = readContext(ctx, ["setInterval", "clearTimer"]);
      beatTimer = {
        context,
        timer: context.setInterval(() => {
          talk.asks.beat(agent.id);
        }, SWEEP_INTERVAL_MS),
      };
    }
    // A subagent session is no target (#248 D2): it has no registration and no
    // registration-repair timer. The beat timer above keeps the ancestry row of a
    // suspended binding; a `talk` call of an active binding refreshes it too.
    if (identity.kind !== "main") return;
    session = readContext(ctx, MAIN_NEEDS);
    readMarkerPath();
    timer ??= session.setInterval(repair, REPAIR_INTERVAL_MS);
    await ensureRegistered();
  });

  const before =
    (kind: TransitionKind): EventHandler =>
    async (event) => {
      // #251 G3: a transition ends the open flow, in every binding.
      flows.end();
      // A subagent session has no registration, so it holds nothing.
      if (session === undefined || identity?.kind !== "main") return undefined;
      // E2: the hold never cancels the transition.
      await delivery.beforeTransition({ kind, reason: stringField(event, "reason") });
      return undefined;
    };

  const after =
    (kind: TransitionKind): EventHandler =>
    async (event) => {
      if (session === undefined || identity?.kind !== "main") return undefined;
      delivery.afterTransition({
        kind,
        reason: stringField(event, "reason"),
        previousSessionFile: stringField(event, "previousSessionFile"),
      });
      // E7: a tree move keeps the session id; a switch or branch that changes it
      // withdraws the old registration and registers the new id from a fresh task.
      if (kind === "tree") return undefined;
      const registration = delivery.registration;
      if (registration !== undefined) {
        if (session.sessionId() === registration.sessionId) return undefined;
        withdraw(registration).catch(report);
      }
      later(ensureRegistered);
      return undefined;
    };

  api.on("session_before_switch", before("switch"));
  api.on("session_before_branch", before("branch"));
  api.on("session_before_tree", before("tree"));
  api.on("session_switch", after("switch"));
  api.on("session_branch", after("branch"));
  api.on("session_tree", after("tree"));
  // #251 G3: an in-place reset keeps the session id and ends the open flow.
  api.on("session_clear", async () => {
    flows.end();
    return undefined;
  });

  api.on("session_shutdown", async () => {
    closed = true;
    flows.end();
    if (timer !== undefined) session?.clearTimer(timer);
    timer = undefined;
    if (beatTimer !== undefined) beatTimer.context.clearTimer(beatTimer.timer);
    beatTimer = undefined;
    // C13: the agent map keeps this binding's entry only while a live subagent names it.
    if (identity !== undefined) talk.asks.forgetAgent(agentRef(env.scope, bindingKey, identity).id);
    const registration = delivery.registration;
    // Only this binding's registration ends; the listener stays until the process exits (E12).
    if (registration !== undefined) await withdraw(registration);
    return undefined;
  });

  api.registerTool({
    name: TALK_TOOL_NAME,
    label: TALK_TOOL_LABEL,
    description: TALK_TOOL_DESCRIPTION,
    parameters: talkParameters(api.Type),
    // A waiting ask lasts up to 10 minutes. omp mounts a tool with no load mode
    // under Bash, whose background deadline can end it.
    loadMode: "essential",
    execute: async (
      _toolCallId: unknown,
      params: unknown,
      signal: unknown,
      _onUpdate: unknown,
      ctx: unknown,
    ) => {
      const context = readContext(ctx, TOOL_NEEDS);
      const self = toolSelf(context);
      // A note is also a beat; it restores a row that the sweep released.
      talk.asks.noteAgent(self.agent);
      const outcome = await Effect.runPromise(
        runTalkTool(
          {
            transport: talk.transport,
            asks: talk.asks,
            self,
            clock: env.clock,
            signal: signal instanceof AbortSignal ? signal : undefined,
            snapshot,
            handover: handoverFlow(ctx, context, self.registration),
          },
          params,
        ),
      );
      const content = [{ type: "text", text: outcome.text }];
      if (outcome.ok) return { content, details: outcome.details };
      // #260 H4: a failed handover keeps its details; omp shows a result with `isError` as an error.
      if (outcome.details.action === "handover")
        return { content, details: outcome.details, isError: true };
      throw new Error(outcome.text);
    },
  });

  /**
   * The transport of one flow (#251 G3): each call runs with the flow's
   * signal, so the end of the flow interrupts it, and no call starts after
   * the flow ended or its session changed. The check also runs right before
   * the request of a send, after its lookups.
   */
  // The client asks `live` again after the handshake, right before the body
  // goes out: a session id that changed with no event stops the body (R1, R11).
  const flowTransport = (life: FlowLife): PeerTransport => makeFlowTransport(talk.transport, life);

  /**
   * The listing, the resolver, the pair send, and the side turn of one flow,
   * bound to its context (#251 G3, G6).
   */
  const flowServices = (ctx: unknown, context: SessionContext): FlowServices => {
    const runEphemeralTurn = method(ctx, "runEphemeralTurn");
    const toolContext = (life: FlowLife): ToolContext => ({
      transport: flowTransport(life),
      asks: talk.asks,
      self: toolSelf(context),
      clock: env.clock,
      signal: undefined,
      snapshot,
    });
    return {
      sessionId: () => context.sessionId(),
      list: (life) =>
        Effect.runPromise(
          listSessions(toolContext(life)).pipe(
            Effect.match({
              onFailure: (error): ListingAnswer => ({ _tag: "Failed", text: error.message }),
              onSuccess: (rows): ListingAnswer => ({ _tag: "Listed", rows }),
            }),
          ),
        ),
      resolve: (target, life) =>
        Effect.runPromise(
          resolveTarget(toolContext(life), { _tag: "To", to: target }).pipe(
            Effect.match({
              onFailure: (error): TargetAnswer => ({ _tag: "Failed", text: error.message }),
              onSuccess: (resolved): TargetAnswer => ({
                _tag: "Resolved",
                destination: { ...resolved.target, name: resolved.name, cwd: resolved.cwd },
              }),
            }),
          ),
        ),
      send: (pair, text, kind, life, record) =>
        Effect.runPromise(
          sendToPair(toolContext(life), pair, {
            text,
            attachments: [],
            noWake: false,
            kind,
            record,
          }).pipe(
            Effect.match({
              onFailure: (error): SendAnswer => ({
                ok: false,
                text:
                  error._tag === "TalkToolFailed" &&
                  error.cleanMessage === true &&
                  error.diagnostic !== undefined
                    ? `${error.message} Error: ${safeDiagnostic(error.diagnostic)}`
                    : error.message,
              }),
              onSuccess: (outcome): SendAnswer => ({ ok: true, text: outcome.text }),
            }),
          ),
        ),
      // G6: called with the flow's signal and without `maxTokens` or `tools`.
      sideTurn:
        runEphemeralTurn === undefined ? undefined : async (request) => runEphemeralTurn(request),
    };
  };

  /**
   * The `handover` action of the tool, bound to the context of its call
   * (#260 H2, H3): the refusals before the side turn, then the `/talk`
   * handover flow for the one exact pair, with the signal of the call.
   * `startRegistration` is this binding's registration when the call
   * started. The pair must differ from it, from the current one, and from
   * the one that the binding publishes and has not attached yet: in the
   * checks before the side turn, right before the side turn, right before
   * the send, and at the body write.
   */
  const handoverFlow = (
    ctx: unknown,
    context: SessionContext,
    startRegistration: Target | undefined,
  ): HandoverFlow => {
    const refusal = (): string | undefined => {
      // omp's no-op UI has both methods, but `custom` never calls the factory, so `hasUI` must hold too.
      const hasUi = Predicate.hasProperty(ctx, "hasUI") && ctx.hasUI === true;
      if (readContext(ctx, ["mode"]).mode() !== "tui" || !hasUi || flowUi(ctx) === undefined)
        return HANDOVER_NEEDS_TUI;
      if (context.agent().kind !== "main") return HANDOVER_IN_SUBAGENT;
      if (flows.isOpen()) return HANDOVER_FLOW_OPEN;
      if (method(ctx, "runEphemeralTurn") === undefined) return HANDOVER_NEEDS_SIDE_TURN;
      return undefined;
    };
    /** The exact pair is this binding's registration now, at the start of the call, or the one it publishes; a session id alone proves nothing. */
    const isOwnPair = (pair: Target): boolean =>
      sameTarget(startRegistration, pair) ||
      sameTarget(delivery.registration, pair) ||
      sameTarget(publishing, pair);
    return {
      refusal,
      isOwn: isOwnPair,
      start: async (target, note, signal) => {
        // The checks and the start of the flow run in one tick, so a `/talk` flow that
        // opened while the target resolved refuses the action and stays open.
        const refused = refusal();
        const ui = flowUi(ctx);
        if (refused !== undefined || ui === undefined)
          return { _tag: "Refused", text: refused ?? HANDOVER_NEEDS_TUI };
        const pair = target.target;
        if (isOwnPair(pair)) return { _tag: "Refused", text: HANDOVER_OWN_TARGET };
        const destination = { ...pair, name: target.name, cwd: target.cwd };
        return flows.run(
          ui,
          flowServices(ctx, context),
          { _tag: "AgentHandover", destination, note, isOwn: () => isOwnPair(pair) },
          signal,
        );
      },
      hostError: (diagnostic) => {
        notifyUser(ctx, `${HANDOVER_HOST_ERROR}${safeDiagnostic(diagnostic)}`, env.writeError);
      },
    };
  };

  /** G1: a flow in a TUI session; in `rpc`, `print`, and `json`, the one notice. */
  const startFlow = async (ctx: unknown, command: TalkCommand): Promise<void> => {
    try {
      if (readContext(ctx, ["mode"]).mode() !== "tui") {
        notifyUser(ctx, VIEWS_NEED_TUI, env.writeError);
        return;
      }
      const ui = flowUi(ctx);
      if (ui === undefined) {
        notifyUser(ctx, NO_FLOW_UI, env.writeError);
        return;
      }
      // `/talk` and `alt+t` show the end of their flow in its notices, so they drop it.
      await flows.run(ui, flowServices(ctx, readContext(ctx, TOOL_NEEDS)), command);
    } catch (error) {
      notifyUser(ctx, talkErrorText(error), env.writeError);
    }
  };

  api.registerCommand(TALK_COMMAND, {
    description: TALK_COMMAND_DESCRIPTION,
    getArgumentCompletions: (prefix: unknown) =>
      talkCompletions(Predicate.isString(prefix) ? prefix : "", listedNames),
    // G3: omp awaits a command handler with no deadline, so the command awaits its flow.
    handler: async (args: unknown, ctx: unknown) => {
      await startFlow(ctx, parseTalkArgs(Predicate.isString(args) ? args : ""));
    },
  });
  api.registerShortcut(TALK_SHORTCUT, {
    description: TALK_SHORTCUT_DESCRIPTION,
    // G3: no source states the deadline of a shortcut handler, so it starts the flow and returns.
    handler: (ctx: unknown) => {
      startFlow(ctx, { _tag: "List" }).catch((error: unknown) => {
        notifyUser(ctx, talkErrorText(error), env.writeError);
      });
    },
  });
};

// ── Factory ──

export interface TalkExtensionOptions {
  /** Builds the transport of a new process singleton. Default: `makeTalkTransport`. */
  readonly makeTransport?: ((hooks: TransportHooks) => TransportFacade) | undefined;
  /** Default: `isMainThread` of `node:worker_threads`. */
  readonly isMainThread?: boolean | undefined;
  /** Default: standard error. */
  readonly writeError?: ((text: string) => void) | undefined;
  /** Default: the system clock. */
  readonly clock?: TalkClock | undefined;
  /** Loads the omp host modules of the UI. Default: the literal dynamic imports of `ui/host.ts`. */
  readonly hostModules?: HostModuleLoader | undefined;
}

/**
 * The factory of one module evaluation. omp calls it for each session that
 * the evaluation serves and awaits it.
 */
export const makeTalkExtension = (
  options: TalkExtensionOptions = {},
): ((pi: unknown) => Promise<void>) => {
  const scope = newId();
  const writeError =
    options.writeError ??
    ((text: string): void => {
      process.stderr.write(text);
    });
  const report = (error: unknown): void => {
    writeError(`talk: ${causeText(error)}\n`);
  };
  const clock = options.clock ?? systemClock(report);
  const makeTransport =
    options.makeTransport ?? ((hooks: TransportHooks) => makeTalkTransport(hooks).facade);
  const hostModules = options.hostModules ?? hostModuleLoader;

  return async (pi) => {
    // E12: a worker thread has its own globalThis, so a binding there registers nothing.
    if (!(options.isMainThread ?? isMainThread)) return;
    const probe = probeApi(pi);
    // #251 G7: the host modules load before anything registers.
    const host = await probeHost(hostModules);
    if (probe._tag === "Missing" || host._tag === "Missing") {
      const notice = capabilityNotice([
        ...(probe._tag === "Missing" ? probe.missing : []),
        ...(host._tag === "Missing" ? host.missing : []),
      ]);
      const on = probe._tag === "Missing" ? probe.on : probe.api.on;
      if (on === undefined) {
        writeError(`${notice}\n`);
        return;
      }
      on("session_start", async (_event, ctx) => {
        notifyUser(ctx, notice, writeError);
        return undefined;
      });
      return;
    }
    const talk = processSingleton({ makeTransport, clock, report });
    if (talk === undefined) {
      if (Reflect.get(globalThis, VERSION_NOTICE_KEY) !== true) {
        Reflect.set(globalThis, VERSION_NOTICE_KEY, true);
        writeError(`${VERSION_NOTICE}\n`);
      }
      return;
    }
    bindSession(probe.api, talk, { scope, clock, writeError, ui: host.ui });
  };
};

/** The factory that omp loads from `talk.js`. */
const talkExtension = makeTalkExtension();
export default talkExtension;
