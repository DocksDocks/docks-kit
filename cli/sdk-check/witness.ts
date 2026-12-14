/**
 * The compile-time contract of the kit plugin's omp extensions with the pinned omp SDK.
 * `bun run check:sdk` type-checks this file.
 *
 * 1. Each default export of an adapter must be an `ExtensionFactory`.
 * 2. Each field of a built-in omp event that an adapter reads must keep the type that the adapter
 *    decodes. The event unions of the SDK also hold a custom-tool member whose `toolName` is any
 *    string, so a narrowing by `toolName` in an adapter does not reach these declarations; this
 *    list does. The list binds the write result too, by its union member and its tool name; only
 *    its `details` payload stays out: the SDK declares `details` as `undefined` for it, so
 *    `context-tree-nudge.ts` decodes that payload as unknown data.
 * 3. `Same` (`typeEquality.ts`) rejects `any` on either side, so a field that turns into `any` fails.
 */
import type {
  AgentEndEvent,
  BashToolCallEvent,
  BashToolResultEvent,
  BeforeAgentStartEvent,
  BeforeSubagentSpawnEvent,
  EditToolResultEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  SessionStopEvent,
  ToolCallEvent,
  ToolExecutionEndEvent,
  ToolResultEvent,
  WriteToolCallEvent,
  WriteToolResultEvent,
} from "@oh-my-pi/pi-coding-agent";
import type * as Tui from "@oh-my-pi/pi-tui";
import type * as Width from "@oh-my-pi/pi-tui/text/width";
import type * as DeclaredTui from "../talk/types/pi-tui.d.ts";
import type * as DeclaredWidth from "../talk/types/pi-tui/text/width.d.ts";
import contextTreeNudge from "../../SoT/.omp/plugin/extensions/context-tree-nudge.ts";
import hygiene from "../../SoT/.omp/plugin/extensions/hygiene.ts";
import reviewTelemetry from "../../SoT/.omp/plugin/extensions/review-telemetry.ts";
import talk from "../talk/index.ts";
import type { Holds, Same, StandsIn } from "./typeEquality.ts";

export const factories: ReadonlyArray<ExtensionFactory> = [
  hygiene,
  contextTreeNudge,
  reviewTelemetry,
  talk,
];

type WithDeclaredNode<T> = T extends Tui.UiNode
  ? DeclaredTui.UiNode
  : T extends readonly (infer Item)[]
    ? readonly WithDeclaredNode<Item>[]
    : T extends () => infer Result
      ? () => WithDeclaredNode<Result>
      : T;

type GuardedType<Guard> = Guard extends ((value: unknown) => value is infer Guarded)
  ? Guarded
  : never;

export type TalkHostDeclarations = [
  Holds<Same<typeof Width.visibleWidth, typeof DeclaredWidth.visibleWidth>>,
  Holds<Same<typeof Width.truncate, typeof DeclaredWidth.truncate>>,
  Holds<Same<typeof Width.wrap, typeof DeclaredWidth.wrap>>,
  Holds<Same<typeof Tui.signal, typeof DeclaredTui.signal>>,
  Holds<Same<Tui.Signal<unknown>, DeclaredTui.Signal<unknown>>>,
  Holds<Same<Parameters<typeof Tui.jsx>, Parameters<typeof DeclaredTui.jsx>>>,
  Holds<Same<WithDeclaredNode<ReturnType<typeof Tui.jsx>>, ReturnType<typeof DeclaredTui.jsx>>>,
  Holds<Same<Parameters<typeof Tui.isUiNode>, Parameters<typeof DeclaredTui.isUiNode>>>,
  Holds<
    Same<
      WithDeclaredNode<GuardedType<typeof Tui.isUiNode>>,
      GuardedType<typeof DeclaredTui.isUiNode>
    >
  >,
  Holds<
    Same<
      Pick<Tui.UiNode, keyof DeclaredTui.UiNode>,
      Pick<DeclaredTui.UiNode, keyof DeclaredTui.UiNode>
    >
  >,
  Holds<StandsIn<Tui.UiNode, DeclaredTui.UiNode>>,
  Holds<Same<WithDeclaredNode<Tui.JSXNode>, DeclaredTui.JSXNode>>,
];

type EditDetails = NonNullable<EditToolResultEvent["details"]>;
type EditFileResult = NonNullable<EditDetails["perFileResults"]>[number];
type TextBlock = Extract<ToolResultEvent["content"][number], { type: "text" }>;

/**
 * The member of an event union that the tool name `Name` selects. The custom-tool member has any
 * string as its name, so it never matches one literal name.
 */
type Member<Union, Name extends string> = Extract<Union, { toolName: Name }>;

/** The fields of built-in omp events and of the context that the adapters read. */
export type ConsumedEventFields = [
  // Each adapter narrows by `toolName`: each built-in event keeps its own literal name in its union.
  Holds<Same<Member<ToolCallEvent, "bash">, BashToolCallEvent>>,
  Holds<Same<Member<ToolCallEvent, "write">, WriteToolCallEvent>>,
  Holds<Same<Member<ToolResultEvent, "bash">, BashToolResultEvent>>,
  Holds<Same<Member<ToolResultEvent, "edit">, EditToolResultEvent>>,
  Holds<Same<Member<ToolResultEvent, "write">, WriteToolResultEvent>>,
  Holds<Same<BashToolResultEvent["toolName"], "bash">>,
  Holds<Same<WriteToolResultEvent["toolName"], "write">>,
  // hygiene.ts: the bash call.
  Holds<Same<BashToolCallEvent["toolName"], "bash">>,
  Holds<Same<BashToolCallEvent["toolCallId"], string>>,
  Holds<Same<BashToolCallEvent["input"]["command"], string>>,
  Holds<Same<BashToolCallEvent["input"]["name"], string | undefined>>,
  // The bash call has no folder input, so each command starts in the session folder.
  Holds<Same<"cwd" extends keyof BashToolCallEvent["input"] ? true : false, false>>,
  // hygiene.ts: the bash result, its output text, and its error flag.
  Holds<Same<ToolResultEvent["toolCallId"], string>>,
  Holds<Same<ToolResultEvent["input"], Record<string, unknown>>>,
  Holds<Same<ToolResultEvent["isError"], boolean>>,
  Holds<Same<TextBlock["text"], string>>,
  // hygiene.ts: the end of a call, the stop, and the kind of the agent.
  Holds<Same<ToolExecutionEndEvent["toolCallId"], string>>,
  Holds<Same<SessionStopEvent["stop_hook_active"], boolean>>,
  Holds<Same<ExtensionContext["agent"]["kind"], "main" | "sub">>,
  // The session folder; review-telemetry.ts: the session id.
  Holds<Same<ExtensionContext["cwd"], string>>,
  Holds<Same<ReturnType<ExtensionContext["sessionManager"]["getSessionId"]>, string>>,
  // context-tree-nudge.ts: the paths of an edit result and the target of a write call.
  Holds<Same<EditToolResultEvent["toolName"], "edit">>,
  Holds<Same<EditDetails["perFileResults"], Array<EditFileResult> | undefined>>,
  Holds<Same<EditFileResult["path"], string>>,
  Holds<Same<EditFileResult["sourcePath"], string | undefined>>,
  Holds<Same<EditDetails["path"], string | undefined>>,
  Holds<Same<WriteToolCallEvent["input"]["path"], string>>,
  Holds<Same<BeforeSubagentSpawnEvent["agent"], string>>,
  Holds<Same<BeforeSubagentSpawnEvent["patterns"], string[]>>,
  Holds<Same<BeforeAgentStartEvent["reason"], "prompt" | "revive">>,
  Holds<Same<BeforeAgentStartEvent["prompt"], string>>,
  Holds<Same<AgentEndEvent["willContinue"], boolean | undefined>>,
  Holds<Same<ExtensionContext["agent"]["id"], string>>,
  Holds<Same<ExtensionContext["agent"]["name"], string>>,
  Holds<Same<ExtensionContext["agent"]["parentId"], string | undefined>>,
  Holds<Same<ExtensionAPI["pi"]["VERSION"], string>>,
];
