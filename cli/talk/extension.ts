import { isMainThread } from "node:worker_threads";

import { Effect, Predicate } from "effect";

import {
  type AgentIdentity,
  type EventHandler,
  HANDOVER_FLOW_OPEN,
  HANDOVER_HOST_ERROR,
  HANDOVER_IN_SUBAGENT,
  HANDOVER_NEEDS_SIDE_TURN,
  HANDOVER_NEEDS_TUI,
  MAIN_NEEDS,
  MARKER_ANSWER,
  MARKER_TOOL_DESCRIPTION,
  MARKER_TOOL_LABEL,
  MARKER_TOOL_NAME,
  NO_FLOW_UI,
  PLACEHOLDER_PATH,
  type PiApi,
  type SessionContext,
  TOOL_NEEDS,
  agentRef,
  capabilityNotice,
  conflictNotice,
  flowUi,
  method,
  notifyUser,
  probeApi,
  readContext,
  stringField,
} from "./host/apiProbe";
import {
  type RegisterAnswer,
  SWEEP_INTERVAL_MS,
  type TalkProcess,
  type TransportFacade,
  type TransportHooks,
  VERSION_NOTICE,
  VERSION_NOTICE_KEY,
  makeTalkTransport,
  processSingleton,
} from "./host/singleton";
import { causeText, holdsUnlessThrows, newId, sameTarget } from "./shared";
import type { LiveRegistration } from "./tool/asks";
import type { HandoverFlow } from "./tool/contracts";
import { makeDelivery } from "./tool/delivery";
import {
  STAYS_OPEN,
  TALK_MESSAGE_TYPE,
  type TalkClock,
  type TalkHost,
  type TransitionKind,
  systemClock,
} from "./tool/host";
import { sessionName } from "./tool/targets";
import {
  HANDOVER_OWN_TARGET,
  type ListingSnapshot,
  type PeerTransport,
  TALK_TOOL_DESCRIPTION,
  TALK_TOOL_LABEL,
  TALK_TOOL_NAME,
  type TalkSelf,
  type ToolContext,
  listSessions,
  resolveTarget,
  runTalkTool,
  sendToPair,
  talkParameters,
} from "./tool/tool";
import type { RegistrationUpdate } from "./transport/listener";
import type { Target } from "./transport/request";
import { makeTalkCardRenderer } from "./ui/card";
import {
  type FlowLife,
  type FlowServices,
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
import { safeDiagnostic } from "./ui/handover";
import { type HostModuleLoader, type HostUi, hostModuleLoader, probeHost } from "./ui/host";
import { TALK_SHORTCUT } from "./ui/views";

export {
  HANDOVER_FLOW_OPEN,
  HANDOVER_HOST_ERROR,
  HANDOVER_IN_SUBAGENT,
  HANDOVER_NEEDS_SIDE_TURN,
  HANDOVER_NEEDS_TUI,
  MARKER_TOOL_NAME,
  OMP_VERSION_NEEDED,
} from "./host/apiProbe";
export {
  type RegisterAnswer,
  SWEEP_INTERVAL_MS,
  TALK_SINGLETON_KEY,
  type TalkProcess,
  type TalkRuntimeOptions,
  type TalkTransportRuntime,
  type TransportFacade,
  type TransportHooks,
  makeTalkTransport,
} from "./host/singleton";

declare const __TALK_BUILD_ID__: string | undefined;
export const TALK_BUILD_ID: string =
  typeof __TALK_BUILD_ID__ === "undefined" ? import.meta.url : __TALK_BUILD_ID__;

export const REPAIR_INTERVAL_MS = 1_000;

interface BindingEnv {
  readonly scope: string;
  readonly clock: TalkClock;
  readonly writeError: (text: string) => void;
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

const bindSession = (api: PiApi, talk: TalkProcess, env: BindingEnv): void => {
  const markerParameters = api.Type.Object({});
  api.registerTool({
    name: MARKER_TOOL_NAME,
    label: MARKER_TOOL_LABEL,
    description: MARKER_TOOL_DESCRIPTION,
    parameters: markerParameters,
    hidden: true,
    execute: async () => ({ content: [{ type: "text", text: MARKER_ANSWER }] }),
  });
  api.registerMessageRenderer(TALK_MESSAGE_TYPE, makeTalkCardRenderer(env.ui));
  const flows = makeFlowSlot(env.ui);
  let listedNames: ReadonlyArray<string> = [];
  let listings = 0;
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
  const bindingKey = `${env.scope}#${newId()}`;
  let markerPath: string | undefined;
  let timer: unknown;
  let beatTimer: { readonly context: SessionContext; readonly timer: unknown } | undefined;
  let closed = false;
  let publishing: Target | undefined;
  let updating = false;
  let published: RegistrationUpdate | undefined;
  let lastWarning: string | undefined;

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

  const readMarkerPath = (): void => {
    if (markerPath !== undefined) return;
    try {
      const path = rowPath(toolRows().find(ownRow));
      if (path !== undefined && path !== "" && !PLACEHOLDER_PATH.test(path)) markerPath = path;
    } catch {
      return;
    }
  };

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

  const replyKeys = (): ReadonlyArray<string> =>
    identity === undefined ? [] : [bindingKey, `${env.scope}/${identity.id}`];

  const drop = (registration: Target): void => {
    if (!sameTarget(delivery.registration, registration)) return;
    delivery.detach();
    published = undefined;
    for (const key of replyKeys()) talk.asks.clearRegistration(key, registration);
  };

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

  const ensureRegistered = async (): Promise<void> => {
    const context = session;
    if (closed || publishing !== undefined || identity?.kind !== "main" || context === undefined)
      return;
    if (delivery.registration !== undefined) return;
    readMarkerPath();
    if (!active() || !delivery.gateOpen) return;
    const sessionId = context.sessionId();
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
    repair();
  };

  const replaceRegistration = (registration: Target): void => {
    if (!sameTarget(delivery.registration, registration)) return;
    withdraw(registration).catch(report);
    later(ensureRegistered);
  };

  const admitRequest = (registration: Target): boolean => {
    if (!isActive()) return false;
    if (requireSession().sessionId() === registration.sessionId || !delivery.gateOpen) return true;
    later(ensureRegistered);
    return false;
  };

  const repair = (): void => {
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
    if (agent.parentId !== undefined && beatTimer === undefined) {
      const context = readContext(ctx, ["setInterval", "clearTimer"]);
      beatTimer = {
        context,
        timer: context.setInterval(() => {
          talk.asks.beat(agent.id);
        }, SWEEP_INTERVAL_MS),
      };
    }
    if (identity.kind !== "main") return;
    const nextSession = readContext(ctx, MAIN_NEEDS);
    if (timer !== undefined) {
      session?.clearTimer(timer);
      timer = undefined;
    }
    session = nextSession;
    readMarkerPath();
    timer = session.setInterval(repair, REPAIR_INTERVAL_MS);
    await ensureRegistered();
  });

  const before =
    (kind: TransitionKind): EventHandler =>
    async (event) => {
      flows.end();
      if (session === undefined || identity?.kind !== "main") return undefined;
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
    if (identity !== undefined) talk.asks.forgetAgent(agentRef(env.scope, bindingKey, identity).id);
    const registration = delivery.registration;
    try {
      if (registration !== undefined) await withdraw(registration);
    } finally {
      delivery.dispose();
    }
    return undefined;
  });

  api.registerTool({
    name: TALK_TOOL_NAME,
    label: TALK_TOOL_LABEL,
    description: TALK_TOOL_DESCRIPTION,
    parameters: talkParameters(api.Type),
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
      if (outcome.details.action === "handover")
        return { content, details: outcome.details, isError: true };
      throw new Error(outcome.text);
    },
  });

  const flowTransport = (life: FlowLife): PeerTransport => makeFlowTransport(talk.transport, life);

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
      sideTurn:
        runEphemeralTurn === undefined ? undefined : async (request) => runEphemeralTurn(request),
    };
  };

  const handoverFlow = (
    ctx: unknown,
    context: SessionContext,
    startRegistration: Target | undefined,
  ): HandoverFlow => {
    const refusal = (): string | undefined => {
      const hasUi = Predicate.hasProperty(ctx, "hasUI") && ctx.hasUI === true;
      if (readContext(ctx, ["mode"]).mode() !== "tui" || !hasUi || flowUi(ctx) === undefined)
        return HANDOVER_NEEDS_TUI;
      if (context.agent().kind !== "main") return HANDOVER_IN_SUBAGENT;
      if (flows.isOpen()) return HANDOVER_FLOW_OPEN;
      if (method(ctx, "runEphemeralTurn") === undefined) return HANDOVER_NEEDS_SIDE_TURN;
      return undefined;
    };
    const isOwnPair = (pair: Target): boolean =>
      sameTarget(startRegistration, pair) ||
      sameTarget(delivery.registration, pair) ||
      sameTarget(publishing, pair);
    return {
      refusal,
      isOwn: isOwnPair,
      start: async (target, note, signal) => {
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
      await flows.run(ui, flowServices(ctx, readContext(ctx, TOOL_NEEDS)), command);
    } catch (error) {
      notifyUser(ctx, talkErrorText(error), env.writeError);
    }
  };

  api.registerCommand(TALK_COMMAND, {
    description: TALK_COMMAND_DESCRIPTION,
    getArgumentCompletions: (prefix: unknown) =>
      talkCompletions(Predicate.isString(prefix) ? prefix : "", listedNames),
    handler: async (args: unknown, ctx: unknown) => {
      await startFlow(ctx, parseTalkArgs(Predicate.isString(args) ? args : ""));
    },
  });
  api.registerShortcut(TALK_SHORTCUT, {
    description: TALK_SHORTCUT_DESCRIPTION,
    handler: (ctx: unknown) => {
      startFlow(ctx, { _tag: "List" }).catch((error: unknown) => {
        notifyUser(ctx, talkErrorText(error), env.writeError);
      });
    },
  });
};

export interface TalkExtensionOptions {
  readonly makeTransport?: ((hooks: TransportHooks) => TransportFacade) | undefined;
  readonly isMainThread?: boolean | undefined;
  readonly writeError?: ((text: string) => void) | undefined;
  readonly clock?: TalkClock | undefined;
  readonly hostModules?: HostModuleLoader | undefined;
}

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
    if (!(options.isMainThread ?? isMainThread)) return;
    const probe = probeApi(pi);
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
    const talk = processSingleton(TALK_BUILD_ID, { makeTransport, clock, report });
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

const talkExtension = makeTalkExtension();
export default talkExtension;
