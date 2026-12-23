import { Predicate, Schema } from "effect";

import type { AgentRef } from "../tool/asks";
import type { SendOptions, SessionMode, TalkMessage } from "../tool/host";
import { TYPE_BUILDER_MEMBERS, type TypeBuilder } from "../tool/schema";
import type { TalkCardRenderer } from "../ui/card";
import type { FlowUi } from "../ui/command";
import { TALK_SHORTCUT } from "../ui/views";

export const MARKER_TOOL_NAME = "talk_active";
export const MARKER_TOOL_LABEL = "Talk marker";
export const MARKER_TOOL_DESCRIPTION =
  "Internal marker of the talk extension. It does nothing; do not call it.";
export const MARKER_ANSWER = "talk_active is internal to the talk extension. It does nothing.";
export const OMP_VERSION_NEEDED = "19.2.0";
export const PLACEHOLDER_PATH = /^<[^>]*>$/u;

type Method = (...args: ReadonlyArray<unknown>) => unknown;

export const method = (owner: unknown, key: string): Method | undefined => {
  if (!Predicate.hasProperty(owner, key)) return undefined;
  const found = owner[key];
  return Predicate.isFunction(found)
    ? (...args: ReadonlyArray<unknown>): unknown => Reflect.apply(found, owner, args)
    : undefined;
};

export type EventHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

export interface PiApi {
  readonly registerTool: (definition: object) => void;
  readonly sendMessage: (message: TalkMessage, options: SendOptions) => void;
  readonly on: (event: string, handler: EventHandler) => void;
  readonly getAllTools: () => unknown;
  readonly getSessionName: () => string | undefined;
  readonly Type: TypeBuilder;
  readonly registerCommand: (name: string, options: object) => void;
  readonly registerShortcut: (key: string, options: object) => void;
  readonly getShortcutConflict: (key: string) => unknown;
  readonly registerMessageRenderer: (customType: string, renderer: TalkCardRenderer) => void;
}

type ApiProbe =
  | { readonly _tag: "Ready"; readonly api: PiApi }
  | {
      readonly _tag: "Missing";
      readonly missing: ReadonlyArray<string>;
      readonly on: PiApi["on"] | undefined;
    };

export const probeApi = (pi: unknown): ApiProbe => {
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

export const capabilityNotice = (missing: ReadonlyArray<string>): string =>
  `talk: this omp has no ${missing.join(", ")}. talk needs omp ${OMP_VERSION_NEEDED} or later, so the talk tool is off.`;

export const notifyUser = (
  ctx: unknown,
  text: string,
  writeError: (text: string) => void,
): void => {
  const notify = method(Predicate.hasProperty(ctx, "ui") ? ctx.ui : undefined, "notify");
  if (Predicate.hasProperty(ctx, "hasUI") && ctx.hasUI === true && notify !== undefined)
    notify(text, "warning");
  else writeError(`${text}\n`);
};

export const flowUi = (ctx: unknown): FlowUi | undefined => {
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

export const NO_FLOW_UI = `talk: this omp gives no ctx.ui.custom or ctx.ui.notify, so /talk has no views. talk needs omp ${OMP_VERSION_NEEDED} or later.`;

export const HANDOVER_NEEDS_TUI =
  "talk: the handover action needs an interactive omp session in a terminal or in Tern, because the user reviews and confirms the summary in a talk view there. Nothing was sent. The user can start the handover with /talk handover <session> in such a session.";
export const HANDOVER_IN_SUBAGENT =
  "talk: a subagent session cannot start a handover. Nothing was sent. The user can start it in the main session with /talk handover <session>.";
export const HANDOVER_FLOW_OPEN =
  "talk: a /talk view is open in this session, and the handover action does not close it. Nothing was sent. The user can finish or close that view, then ask for the handover again.";
export const HANDOVER_NEEDS_SIDE_TURN = `talk: this omp gives no ctx.runEphemeralTurn, so talk cannot write a handover. Nothing was sent. The user can update omp to ${OMP_VERSION_NEEDED} or later.`;
export const HANDOVER_HOST_ERROR =
  "talk: the agent asked for a handover, but talk could not check its target, so nothing was sent. Error: ";

export const conflictNotice = (conflict: unknown): string => {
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
export type AgentIdentity = typeof AgentIdentity.Type;
const isAgentIdentity = Schema.is(AgentIdentity);
const isSessionMode = Schema.is(Schema.Literals(["tui", "rpc", "print", "json"]));

export interface SessionContext {
  readonly sessionId: () => string;
  readonly sessionFile: () => string | undefined;
  readonly entries: () => ReadonlyArray<unknown>;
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

export const readContext = (ctx: unknown, needs: ReadonlyArray<ContextMember>): SessionContext => {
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

export const MAIN_NEEDS: ReadonlyArray<ContextMember> = [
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

export const TOOL_NEEDS: ReadonlyArray<ContextMember> = ["agent", "sessionId", "cwd"];

export const agentRef = (scope: string, bindingKey: string, identity: AgentIdentity): AgentRef =>
  identity.kind === "main"
    ? { id: bindingKey, parentId: undefined, main: true }
    : {
        id: `${scope}/${identity.id}`,
        parentId: identity.parentId === undefined ? undefined : `${scope}/${identity.parentId}`,
        main: false,
      };

export const stringField = (event: unknown, key: string): string | undefined =>
  Predicate.hasProperty(event, key) && Predicate.isString(event[key]) ? event[key] : undefined;
