/**
 * The `talk` tool (#250 E10, #260): its parameters, its eight actions, and
 * the text of each result. Each action is an Effect that
 * `cli/talk/extension.ts` runs; this module runs no effect. The transport
 * reaches it as plain functions that return promises (E12).
 */
import { Effect, type JsonSchema, Predicate, Result, Schema } from "effect";

import { ID_HEX_LENGTH, causeText, newId, present } from "../shared";
import {
  ASK_TIMEOUT_MS,
  type AgentRef,
  type AskOutcome,
  type AskStore,
  type PendingAsk,
  type PendingAsks,
} from "./asks";
import { Attachment, folderText, formatAttachment, literal, oneLine } from "./attachments";
import type { QueuedRow } from "./delivery";
import { TRUST_LINE, formatDuration, memberName, replyNote, sentLine } from "./format";
import type { TalkClock } from "./host";
import {
  type AskRoute,
  CANCEL_KIND,
  type CancelOutcome,
  DELIVER_KIND,
  type DeliverBody,
  type DeliverKind,
  type DeliverOutcome,
  DeliverResult,
  MAX_GROUP_MEMBERS,
  REPLY_KIND,
  type ReplyBody,
  type TalkBodyInvalid,
  acceptsDelivery,
  acceptsReply,
  decodeCancelResult,
  decodeDeliverResult,
  decodeReplyResult,
  encodeCancelBody,
  encodeDeliverBody,
  encodeReplyBody,
  isMessageId,
} from "./protocol";
import {
  type Candidate,
  MIN_PREFIX_LENGTH,
  type ProbeResult,
  SHORT_SESSION_ID_LENGTH,
  type Selector,
  TALK_ACTIONS,
  type TalkAction,
  decideTo,
  describeCandidates,
  describePeers,
  matchTo,
  probeState,
  resolveInstance,
  selectorFor,
  sessionName,
} from "./targets";
import { InstanceId } from "../transport/handshake";
import {
  RequestOutcome,
  type RequestTrace,
  type ResponseResult,
  type Target,
  newRequestTrace,
} from "../transport/request";

/** The name of the tool that the model calls. */
export const TALK_TOOL_NAME = "talk";
export const TALK_TOOL_LABEL = "Talk";

const MS_PER_MINUTE = 60_000;
const ASK_MINUTES = `${ASK_TIMEOUT_MS / MS_PER_MINUTE} minutes`;

export const TALK_TOOL_DESCRIPTION = [
  "Talk to other live omp sessions on this computer.",
  "Actions: list shows the live sessions; send gives a session a message that needs no reply;",
  "ask sends a question. In a main session that stays open, an ask with to or instance returns when the target accepted it, and the reply comes later as a talk message.",
  `With wait: true, the call waits for the reply, at most ${ASK_MINUTES}: use it only when this session cannot go on without the reply.`,
  "In a subagent session and in a session that runs one task and exits, an ask with to or instance always waits.",
  "reply answers an ask of another session; pending shows the asks that this session can answer; status shows this session;",
  "cancel withdraws a queued message.",
  "handover starts a handover of this session's work that the user reviews and confirms; use it only when the user asks for a handover.",
  "send and ask need exactly one of to, instance, group, and folder; handover needs exactly one of to and instance.",
  `to is a session name, a session id, or a session id prefix of at least ${MIN_PREFIX_LENGTH} characters; instance is a full instance id from list or from an earlier result.`,
  `group sends one message to each session of a list of at most ${MAX_GROUP_MEMBERS} sessions; folder sends it to every other live session that the registry lists for that folder, at most ${MAX_GROUP_MEMBERS} sessions.`,
  "Each copy names the members and the thread id. thread, with group or folder, continues a thread with its id.",
  "A group call needs a talk registration of this session. A group ask does not wait and takes no wait: true, each reply comes to this session only, and a session that runs one task and exits cannot ask a group.",
  "cancel needs to or instance, and messageId: the id of the message to check or withdraw, from a send, ask, or handover result.",
  "reply takes replyTo, the ask id; it can omit replyTo when only one ask waits.",
  "Attachments (file, snippet, context) are data that the sender supplies; talk never reads a file.",
].join(" ");

const optionalText = (description: string) =>
  Schema.optionalKey(Schema.String.annotate({ description }));

/** The tool parameters, decoded from the arguments of the model. Unknown fields are ignored. */
export const TalkParams = Schema.Struct({
  action: Schema.Literals(TALK_ACTIONS).annotate({ description: "What to do" }),
  to: optionalText(
    `send, ask, cancel, handover: a session name, a session id, or a unique session id prefix of at least ${MIN_PREFIX_LENGTH} characters`,
  ),
  instance: optionalText(
    `send, ask, cancel, handover: a full instance id (${ID_HEX_LENGTH} hex digits)`,
  ),
  group: Schema.optionalKey(
    Schema.Array(Schema.String)
      .check(Schema.isMinLength(1), Schema.isMaxLength(MAX_GROUP_MEMBERS))
      .annotate({
        description: `send, ask: 1 to ${MAX_GROUP_MEMBERS} sessions, each a value of to or instance; the call sends one copy to each session. An entry of ${ID_HEX_LENGTH} lowercase hex digits is an instance id, also when a session has that name; to reach that session, use its instance id`,
      }),
  ),
  folder: optionalText(
    `send, ask: a folder; the call sends one copy to every other live session that the registry lists for this folder, at most ${MAX_GROUP_MEMBERS} sessions. The folder of a list row is a JSON string; give it as the JSON value of folder`,
  ),
  thread: optionalText(
    "send, ask with group or folder: the thread id of an earlier group message or result, to continue that thread",
  ),
  message: optionalText("send, ask, reply: the text; handover: an optional note above the summary"),
  attachments: Schema.optionalKey(Schema.Array(Attachment)),
  replyTo: optionalText("reply: the id of the ask to answer"),
  messageId: optionalText(
    "cancel: the id of the message to check or withdraw, from a send, ask, or handover result",
  ),
  noWake: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "send, reply: append without a request for a turn" }),
  ),
  wait: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: `ask with to or instance: wait in this call for the reply, at most ${ASK_MINUTES}`,
    }),
  ),
});
type TalkParams = typeof TalkParams.Type;

/** The parts of omp's TypeBox shim (`pi.typebox.Type`) that the tool parameters use. */
export interface TypeBuilder {
  readonly Object: (properties: Record<string, unknown>, options?: object) => unknown;
  readonly String: (options?: object) => unknown;
  readonly Boolean: (options?: object) => unknown;
  readonly Literal: (value: string) => unknown;
  readonly Union: (items: ReadonlyArray<unknown>, options?: object) => unknown;
  readonly Array: (item: unknown, options?: object) => unknown;
  readonly Optional: (item: unknown) => unknown;
}

/** The names of the `TypeBuilder` members, for the capability probe (E11). */
export const TYPE_BUILDER_MEMBERS = [
  "Object",
  "String",
  "Boolean",
  "Literal",
  "Union",
  "Array",
  "Optional",
] as const satisfies ReadonlyArray<keyof TypeBuilder>;

const unshownForm = (node: unknown): Error =>
  new Error(`talk: the tool schema has no form for the JSON Schema ${JSON.stringify(node)}`);

const schemaNode = (value: unknown): JsonSchema.JsonSchema => {
  if (!Predicate.isObject(value) || Array.isArray(value)) throw unshownForm(value);
  return value;
};

const propertiesOf = (node: JsonSchema.JsonSchema): JsonSchema.JsonSchema =>
  schemaNode(node["properties"]);

const requiredOf = (node: JsonSchema.JsonSchema): ReadonlyArray<unknown> =>
  Array.isArray(node["required"]) ? node["required"] : [];

/** One object for a union of objects: it refuses nothing that a member takes, and `TalkParams` checks the members again. */
const mergedObject = (members: ReadonlyArray<JsonSchema.JsonSchema>): JsonSchema.JsonSchema => {
  const keys = [...new Set(members.flatMap((member) => Object.keys(propertiesOf(member))))];
  const fields = keys.map((key) => {
    const schemas = members.flatMap((member) => {
      const field = propertiesOf(member)[key];
      return field === undefined ? [] : [schemaNode(field)];
    });
    const literals = schemas.flatMap((field) =>
      Array.isArray(field["enum"]) && field["enum"].length === 1 ? field["enum"] : [],
    );
    if (literals.length === members.length) return [key, { enum: literals }];
    const [first = {}] = schemas;
    if (schemas.length < members.length) {
      const { type, description } = first;
      return [key, description === undefined ? { type } : { type, description }];
    }
    if (schemas.some((field) => JSON.stringify(field) !== JSON.stringify(first)))
      throw unshownForm(members);
    return [key, first];
  });
  const required = keys.filter((key) =>
    members.every((member) => requiredOf(member).includes(key)),
  );
  return { type: "object", properties: Object.fromEntries(fields), required };
};

const STRUCTURE_KEYWORDS: Readonly<Record<string, true>> = {
  type: true,
  properties: true,
  required: true,
  items: true,
  anyOf: true,
  enum: true,
};

const shownSchema = (Type: TypeBuilder, node: JsonSchema.JsonSchema): unknown => {
  const { type, items, anyOf, enum: literals } = node;
  const shownKeywords = Object.fromEntries(
    Object.entries(node).filter(
      ([key, value]) =>
        !Object.hasOwn(STRUCTURE_KEYWORDS, key) &&
        !(key === "additionalProperties" && value === true),
    ),
  );
  const options = Object.keys(shownKeywords).length === 0 ? undefined : shownKeywords;
  if (Array.isArray(anyOf)) {
    const members = anyOf.map(schemaNode);
    return members.every((member) => member["type"] === "object")
      ? shownSchema(Type, { ...mergedObject(members), ...shownKeywords })
      : Type.Union(
          members.map((member) => shownSchema(Type, member)),
          options,
        );
  }
  if (Array.isArray(literals)) {
    const shown = literals.map((value) => {
      if (!Predicate.isString(value)) throw unshownForm(node);
      return Type.Literal(value);
    });
    return shown.length === 1 && options === undefined ? shown[0] : Type.Union(shown, options);
  }
  switch (type) {
    case "object": {
      const requiredKeys = requiredOf(node);
      const shown = Object.entries(propertiesOf(node)).map(([key, value]) => {
        const field = shownSchema(Type, schemaNode(value));
        return [key, requiredKeys.includes(key) ? field : Type.Optional(field)];
      });
      return Type.Object(Object.fromEntries(shown), options);
    }
    case "array":
      return Type.Array(shownSchema(Type, schemaNode(items)), options);
    case "boolean":
      return Type.Boolean(options);
    case "string":
      return Type.String(options);
  }
  throw unshownForm(node);
};

let talkParamsJsonSchema: JsonSchema.JsonSchema | undefined;

/** The schema that omp shows the model and checks: the JSON Schema of `TalkParams`. */
export const talkParameters = (Type: TypeBuilder): unknown =>
  shownSchema(Type, (talkParamsJsonSchema ??= Schema.toJsonSchemaDocument(TalkParams).schema));

/** A listed registration, without its secret. */
export interface ListedPeer {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly name: string;
  readonly cwd: string;
}

export type ListAnswer =
  | { readonly _tag: "Listed"; readonly peers: ReadonlyArray<ListedPeer> }
  | { readonly _tag: "ListFailed"; readonly reason: string };

export type RequestAnswer =
  | { readonly _tag: "Answered"; readonly body: Schema.Json }
  | { readonly _tag: "Failed"; readonly outcome: RequestOutcome; readonly reason: string };

/**
 * The transport calls of the tool, as plain functions of the process
 * singleton (E12). An expected failure is a value; a rejection is a defect
 * of the transport runtime. A `signal` interrupts the call when it aborts,
 * so a `/talk` flow that ends stops its transport work (#251 G3), and an
 * ask that ends before its body write ends its request.
 */
export interface PeerTransport {
  readonly list: (signal?: AbortSignal) => Promise<ListAnswer>;
  /**
   * Pings each target under the dial limit, in one batch that shares one
   * socket snapshot. The results come in the order of the targets.
   * `hostError` gets the reason of each probe that failed in this process,
   * such as a registry lookup that failed its trust check; its result reads
   * `unreachable` (#260 H4).
   */
  readonly probeAll: (
    targets: ReadonlyArray<Target>,
    signal?: AbortSignal,
    hostError?: (target: Target, reason: string) => void,
  ) => Promise<ReadonlyArray<ProbeResult>>;
  /**
   * `beforeBody` runs right before the body goes out, after the mutual proof;
   * false keeps the body back, and the call rejects as an interrupted call.
   * `trace` gets the body write and the answer as they happen (#260 H5).
   */
  readonly request: (
    target: Target,
    kind: string,
    body: Schema.Json,
    signal?: AbortSignal,
    beforeBody?: () => boolean,
    trace?: RequestTrace,
  ) => Promise<RequestAnswer>;
  /** The pair of an entry that this process kept, by its full instance id. */
  readonly known: (instanceId: string, signal?: AbortSignal) => Promise<Target | undefined>;
}

/** The calling session, as the tool sees it. */
export interface TalkSelf {
  /** The agent of the session; its ids are scoped to the module evaluation (E6). */
  readonly agent: AgentRef;
  readonly sessionId: string;
  readonly cancelKey: (receiver: string, messageId: string) => string;
  readonly name: string;
  readonly cwd: string;
  /** The registration of this binding; undefined in a subagent session or between registrations. */
  readonly registration: Target | undefined;
  readonly staysOpen: boolean;
  readonly pending: PendingAsks;
  readonly queued: ReadonlyArray<QueuedRow>;
  readonly reservationCount: number;
}

export interface ToolContext {
  readonly transport: PeerTransport;
  readonly asks: AskStore;
  readonly self: TalkSelf;
  readonly clock: TalkClock;
  /** The tool `signal`; an abort ends a waiting ask, the checks of a handover, and its flow. */
  readonly signal: AbortSignal | undefined;
  /** Default: the ask timeout of `asks.ts`. */
  readonly askTimeoutMs?: number | undefined;
  /** Gets the rows of each `listSessions` call, such as the `/talk` completion snapshot (#251 G2). */
  readonly snapshot?: ListingSnapshot | undefined;
  /** The flow of the `handover` action; undefined where the session gives none (#260 H2). */
  readonly handover?: HandoverFlow | undefined;
}

/**
 * Starts one listing and returns the function that publishes its rows. A
 * call starts before the registry read, so the owner can drop the rows of a
 * listing that a later one overtook.
 */
export type ListingSnapshot = () => (rows: ReadonlyArray<SessionRow>) => void;

/** What `send`, `ask`, `reply`, `cancel`, and `handover` report besides the text. */
interface TalkToolDetails {
  readonly action: TalkAction | undefined;
  readonly messageId?: string | undefined;
  readonly instanceId?: string | undefined;
  readonly outcome?: string | undefined;
  readonly thread?: string | undefined;
  readonly members?: ReadonlyArray<GroupRowDetails> | undefined;
}

interface GroupRowDetails {
  readonly instanceId: string;
  readonly messageId: string;
  readonly outcome: GroupWord;
}

/** The end of one call: the text for the model, and whether the call failed. */
export interface TalkToolOutcome {
  readonly ok: boolean;
  readonly text: string;
  readonly details: TalkToolDetails;
}

/** A call failed; the message names the reason and what was sent. */
export class TalkToolFailed extends Schema.TaggedError<
  TalkToolFailed,
  { readonly brand: unique symbol }
>()("TalkToolFailed", {
  message: Schema.String,
  messageId: Schema.optionalKey(Schema.String),
  instanceId: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
  /**
   * The raw error of the host when a listing, a lookup, or a probe failed
   * (#260 H4). The message holds it too, unless `cleanMessage` is set;
   * `handover` keeps it out of its result.
   */
  diagnostic: Schema.optionalKey(Schema.String),
  cleanMessage: Schema.optionalKey(Schema.Literal(true)),
  /** `to` matched sessions that a choice of one can resolve: several session ids, or two that answered (#260 H3). */
  ambiguous: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The rows of the sessions of `to` when fewer than two of them answered
   * their probe (#260 H3). The shared text keeps its wording; `handover`
   * tells the user to check those sessions instead.
   */
  unanswered: Schema.optionalKey(Schema.String),
}) {}

/** The ask request reached no answer: the transport failure of the request. */
class TalkAskRequestFailed extends Schema.TaggedError<
  TalkAskRequestFailed,
  { readonly brand: unique symbol }
>()("TalkAskRequestFailed", {
  outcome: RequestOutcome,
  reason: Schema.String,
}) {}

/** The number of instance id characters that `list` shows as display only (E8). */
const INSTANCE_DISPLAY_LENGTH = 4;

interface FailureIds {
  readonly messageId?: string;
  readonly instanceId?: string;
  readonly outcome?: string;
  readonly diagnostic?: string;
  readonly cleanMessage?: true;
  readonly ambiguous?: true;
}

const fail = (message: string, ids: FailureIds = {}): Effect.Effect<never, TalkToolFailed> =>
  Effect.fail(new TalkToolFailed({ message, ...ids }));

/** A transport call; a rejection becomes a failure of the call, with the host error as its diagnostic. */
const transportCall = <A>(what: string, run: () => Promise<A>): Effect.Effect<A, TalkToolFailed> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => {
      const diagnostic = `${what} failed: ${causeText(cause)}`;
      return new TalkToolFailed({ message: `talk: ${diagnostic}`, diagnostic });
    },
  });

const requireMessage = (
  action: TalkAction,
  message: string | undefined,
): Effect.Effect<string, TalkToolFailed> =>
  message === undefined || message.trim() === ""
    ? fail(`talk: the action ${action} needs message.`)
    : Effect.succeed(message);

const isOwn = (self: TalkSelf, peer: Target): boolean =>
  self.registration !== undefined &&
  self.registration.instanceId === peer.instanceId &&
  self.registration.sessionId === peer.sessionId;

/**
 * The registration whose pending asks this session sees (E6): its own, while
 * the session id still equals the registered one. A successor session sees
 * none of them.
 */
const askReceiver = (self: TalkSelf): Target | undefined =>
  self.registration?.sessionId === self.sessionId ? self.registration : undefined;

const listPeers = (
  transport: PeerTransport,
  signal?: AbortSignal,
): Effect.Effect<ReadonlyArray<ListedPeer>, TalkToolFailed> =>
  transportCall("the listing", () => transport.list(signal)).pipe(
    Effect.flatMap((answer) => {
      if (answer._tag === "Listed") return Effect.succeed(answer.peers);
      const diagnostic = `the registry could not be listed: ${answer.reason}`;
      return fail(`talk: ${diagnostic}`, { diagnostic });
    }),
  );

/**
 * Probes each peer in one batch under the dial limit of the transport (E8).
 * The own registration is probed too: a captured registration can have ended
 * since the tool read it. `hostErrors` gets the reason of each probe that
 * failed in this process, not at the peer (#260 H4).
 */
const probeAll = (
  context: ToolContext,
  peers: ReadonlyArray<ListedPeer>,
  signal?: AbortSignal,
  hostErrors?: Array<string>,
): Effect.Effect<ReadonlyArray<Candidate<ListedPeer>>, TalkToolFailed> =>
  transportCall("the probes", () =>
    context.transport.probeAll(
      peers.map(({ instanceId, sessionId }) => ({ instanceId, sessionId })),
      signal,
      (_target, reason) => {
        hostErrors?.push(reason);
      },
    ),
  ).pipe(
    Effect.flatMap((results) =>
      results.length === peers.length
        ? Effect.succeed(
            peers.flatMap((peer, index): ReadonlyArray<Candidate<ListedPeer>> => {
              const probe = results[index];
              return probe === undefined ? [] : [{ peer, probe }];
            }),
          )
        : fail(`talk: the probes gave ${results.length} results for ${peers.length} sessions.`),
    ),
  );

const peerLine = (row: SessionRow): string => {
  const own = row.own ? " (this session)" : "";
  const unresolved = probeState(row.probe) === "unresolved" ? `; unresolved: ${row.probe}` : "";
  return (
    `- ${literal(row.name)} [${row.instanceId.slice(0, INSTANCE_DISPLAY_LENGTH)}]${own}: ` +
    `session ${literal(row.sessionId.slice(0, SHORT_SESSION_ID_LENGTH))}, folder ${folderText(row.cwd)}` +
    `${row.cwd === "" ? ", which a folder call cannot take; use its instance id" : ""}, ` +
    `instance ${row.instanceId}${unresolved}`
  );
};

/**
 * One row of the session listing (E8, #251 G3): a registration that its
 * probe did not prove ended. The `list` action and the `/talk` list view
 * read the same rows.
 */
export interface SessionRow extends ListedPeer {
  /** The registration of the calling binding. */
  readonly own: boolean;
  /** `ok`, or a failure that proves no end (`unresolved`). */
  readonly probe: ProbeResult;
}

/**
 * The listing as rows, not prose: every listed registration that its probe
 * did not prove ended. Only these probed rows reach `context.snapshot`.
 */
export const listSessions = Effect.fnUntraced(function* (
  context: ToolContext,
  signal?: AbortSignal,
): Effect.fn.Return<ReadonlyArray<SessionRow>, TalkToolFailed> {
  const publish = context.snapshot?.();
  const candidates = yield* probeAll(context, yield* listPeers(context.transport, signal), signal);
  const rows = candidates
    .filter((candidate) => probeState(candidate.probe) !== "ended")
    .map(({ peer, probe }) => ({
      instanceId: peer.instanceId,
      sessionId: peer.sessionId,
      name: peer.name,
      cwd: peer.cwd,
      own: isOwn(context.self, peer),
      probe,
    }));
  publish?.(rows);
  return rows;
});

/** The exact registration pair that a selector resolved to, with the metadata that the listing gave. */
export interface ResolvedTarget {
  readonly target: Target;
  readonly name: string | undefined;
  readonly cwd?: string | undefined;
}

const NO_TARGET = "talk: the action needs a target.";

/**
 * The failure of a call that knows one instance id: the exact selector id,
 * or the one session that `to` matched (#260 H4). The text stays as it is.
 */
const knowing =
  (instanceId: string | undefined) =>
  (error: TalkToolFailed): TalkToolFailed =>
    instanceId === undefined || error.instanceId !== undefined
      ? error
      : new TalkToolFailed({
          message: error.message,
          instanceId,
          ...(error.outcome === undefined ? {} : { outcome: error.outcome }),
          ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
        });

const checkInstanceProbe = (
  instanceId: string,
  target: Target,
  listed: ListedPeer | undefined,
  probe: ProbeResult | undefined,
  host: { readonly diagnostic?: string },
): Effect.Effect<ResolvedTarget, TalkToolFailed> => {
  if (probe === "not-live")
    return fail(`talk: the instance ${instanceId} is not live (not-live). Nothing was sent.`, {
      instanceId,
      outcome: "not-live",
      cleanMessage: true,
      ...host,
    });
  if (probe !== "ok")
    return fail(
      `talk: the instance ${instanceId} did not answer a probe (${probe ?? "no result"}). Nothing was sent. Check that session, then run the action list again.`,
      {
        instanceId,
        ...(probe === undefined ? {} : { outcome: probe }),
        cleanMessage: true,
        ...host,
      },
    );
  return Effect.succeed({ target, name: listed?.name, cwd: listed?.cwd });
};

const decideToCandidates = (
  to: string,
  candidates: ReadonlyArray<Candidate<ListedPeer>>,
  sole: string | undefined,
  host: { readonly diagnostic?: string },
): Effect.Effect<ResolvedTarget, TalkToolFailed> => {
  const decision = decideTo(candidates);
  let result: Effect.Effect<ResolvedTarget, TalkToolFailed>;
  switch (decision._tag) {
    case "Target":
      result = Effect.succeed({
        target: { instanceId: decision.peer.instanceId, sessionId: decision.peer.sessionId },
        name: decision.peer.name,
        cwd: decision.peer.cwd,
      });
      break;
    case "NotFound":
      result = fail(`talk: no listed session matches ${literal(to)} (not-found).`, {
        outcome: "not-found",
      });
      break;
    case "NotLive":
      result = fail(
        `talk: ${literal(to)} is not live (not-live). Candidates:\n${describeCandidates(candidates)}`,
        { outcome: "not-live", ...(sole === undefined ? {} : { instanceId: sole }) },
      );
      break;
    case "Ambiguous": {
      const rows = describeCandidates(candidates);
      const answered = candidates.filter(({ probe }) => probeState(probe) === "answered");
      const unended = candidates.filter(({ probe }) => probeState(probe) !== "ended");
      const [only] = unended;
      // #260 H3: fewer than two answers leave no choice that resolves the refusal; one session keeps its ids.
      const classified =
        answered.length >= 2
          ? { ambiguous: true as const }
          : unended.length === 1 && only !== undefined
            ? { unanswered: rows, instanceId: only.peer.instanceId, outcome: only.probe }
            : { unanswered: rows };
      const advice =
        answered.length === 0
          ? "None of them answered a probe: check these sessions, then run the action list again:"
          : "Use instance with one full instance id:";
      result = fail(
        `talk: ${literal(to)} does not name exactly one live session. Nothing was sent. ${advice}\n${rows}`,
        { ...classified, ...host },
      );
      break;
    }
  }
  return result;
};

/**
 * The target resolver of `send`, `ask`, `cancel`, `handover`, and `/talk
 * <target>` (E8, #251 G2). Nothing is sent before it resolves. `signal`
 * reaches the listing, the lookup, and the probes (#260 H5).
 */
export const resolveTarget = Effect.fnUntraced(function* (
  context: ToolContext,
  selector: Selector,
  signal: AbortSignal | undefined = context.signal,
): Effect.fn.Return<ResolvedTarget, TalkToolFailed> {
  let resolved: ResolvedTarget;
  switch (selector._tag) {
    case "None":
    case "Group":
    case "Folder":
      return yield* fail(NO_TARGET);
    case "Instance": {
      const { instanceId } = selector;
      const answer = yield* transportCall("the listing", () => context.transport.list(signal)).pipe(
        Effect.mapError(knowing(instanceId)),
      );
      const listing = answer._tag === "Listed" ? answer.peers : [];
      const kept = yield* transportCall("the instance lookup", () =>
        context.transport.known(instanceId, signal),
      ).pipe(Effect.mapError(knowing(instanceId)));
      const resolution = resolveInstance(instanceId, listing, kept === undefined ? [] : [kept]);
      if (resolution._tag === "NotFound")
        // A listing that failed established no absence.
        return yield* answer._tag === "ListFailed"
          ? fail(
              `talk: the registry could not be listed (${answer.reason}), and this process kept no entry of the instance ${instanceId}. Nothing was sent.`,
              { instanceId, diagnostic: `the registry could not be listed: ${answer.reason}` },
            )
          : fail(
              `talk: this process never saw the instance ${instanceId} (not-found). Run the action list.`,
              { instanceId, outcome: "not-found" },
            );
      const hostErrors: Array<string> = [];
      const [probe] = yield* transportCall("the probe", () =>
        context.transport.probeAll([resolution.target], signal, (_pair, reason) => {
          hostErrors.push(reason);
        }),
      ).pipe(Effect.mapError(knowing(instanceId)));
      const host = hostErrors.length === 0 ? {} : { diagnostic: hostErrors.join("; ") };
      const listed = listing.find((peer) => peer.instanceId === instanceId);
      resolved = yield* checkInstanceProbe(instanceId, resolution.target, listed, probe, host);
      break;
    }
    case "To": {
      const { to } = selector;
      const match = matchTo(yield* listPeers(context.transport, signal), to);
      if (match._tag === "NoMatch")
        return yield* fail(
          `talk: no listed session matches ${literal(to)} (not-found). Run the action list.`,
          { outcome: "not-found" },
        );
      if (match._tag === "AmbiguousPrefix")
        return yield* fail(
          `talk: ${literal(to)} starts more than one session id. Nothing was sent. Candidates:\n${describePeers(match.peers)}`,
          { ambiguous: true },
        );
      const hostErrors: Array<string> = [];
      const sole = match.peers.length === 1 ? match.peers[0]?.instanceId : undefined;
      const candidates = yield* probeAll(context, match.peers, signal, hostErrors).pipe(
        Effect.mapError(knowing(sole)),
      );
      // #260 H4: a probe that failed in this process, not at the peer, keeps its reason for the caller.
      const host = hostErrors.length === 0 ? {} : { diagnostic: hostErrors.join("; ") };
      resolved = yield* decideToCandidates(to, candidates, sole, host);
      break;
    }
  }
  return resolved;
});

const sender = (self: TalkSelf): DeliverBody["from"] => ({
  name: self.name,
  cwd: self.cwd,
  sessionId: self.sessionId,
});

const idLines = (messageId: string, target: ResolvedTarget): string =>
  `Message id: ${messageId}\nInstance: ${target.target.instanceId}` +
  (target.name === undefined ? "" : ` (${literal(target.name)})`);

const cancelStep = (messageId: string, target: ResolvedTarget): string =>
  `Run cancel with messageId ${messageId} and instance ${target.target.instanceId}, and send the message again only after a Cancelled result.`;

const cancelBeforeResend = (messageId: string, target: ResolvedTarget): string =>
  `The session can still hold the message. ${cancelStep(messageId, target)}`;

const NOTHING_SENT = "Nothing was sent.";

const ASK_ABORTED_BEFORE_SEND = `talk: the ask was aborted before it went out. ${NOTHING_SENT}`;

const NOTHING_DELIVERED = "Nothing was delivered.";

type FailedCase = "Not sent" | "Not delivered" | "Not live" | "Unknown";

const failedCase = (trace: RequestTrace, outcome: string | undefined): FailedCase => {
  let failure: FailedCase;
  switch (trace.write) {
    case "none":
      failure = "Not sent";
      break;
    case "failed":
      failure = "Not delivered";
      break;
    case "pending":
    case "done":
      if (outcome === "unknown-kind") return "Not delivered";
      failure = outcome === "not-live" ? "Not live" : "Unknown";
      break;
  }
  return failure;
};

const nextStepAfterFailure = (
  trace: RequestTrace,
  outcome: string | undefined,
  messageId: string,
  target: ResolvedTarget,
): string => {
  let next: string;
  switch (failedCase(trace, outcome)) {
    case "Not sent":
      next = NOTHING_SENT;
      break;
    case "Not delivered":
      next = NOTHING_DELIVERED;
      break;
    case "Not live":
      next = "";
      break;
    case "Unknown":
      next = cancelBeforeResend(messageId, target);
      break;
  }
  return next;
};

/**
 * Once a request started, every failure names the message id and the
 * instance id. The write state of the body decides the next step (E5).
 */
const afterDispatch = <A>(
  effect: Effect.Effect<A, TalkToolFailed | TalkBodyInvalid>,
  messageId: string,
  target: ResolvedTarget,
  trace: RequestTrace,
): Effect.Effect<A, TalkToolFailed> =>
  Effect.mapError(effect, (error) => {
    const outcome = error._tag === "TalkToolFailed" ? error.outcome : undefined;
    const head = error._tag === "TalkToolFailed" ? error.message : `talk: ${error.message}`;
    const next = nextStepAfterFailure(trace, outcome, messageId, target);
    return new TalkToolFailed({
      message: `${head}\n${idLines(messageId, target)}${next === "" ? "" : `\n${next}`}`,
      messageId,
      instanceId: target.target.instanceId,
      ...(outcome === undefined ? {} : { outcome }),
    });
  });

/** The headline of each outcome of a `deliver` or `reply` request (E5). */
export const OUTCOME_TEXT: Record<DeliverResult["outcome"] | "not-found", string> = {
  delivered: "Delivered: the message is in the session.",
  queued:
    "Queued: talk holds the message and sends it when it can. The cause is one of these: the target changes its session; the message has noWake: true and the target is busy; the messages that talk handed to omp for the target and that the session does not show yet leave no room for it, until enough room is free or the target is no longer busy; or an earlier message waits. cancel can withdraw it.",
  submitted:
    "Submitted: talk handed the message to omp, and its append is not confirmed. This confirms the handoff, not the delivery: omp usually gives a message to a session that works at a step boundary of its turn, but it can fold the message into the context or drop it when the session changes. talk can no longer withdraw it.",
  busy: "Busy: the session takes no message now: it runs one task and exits, the queue that talk holds for it is full, or it still holds a message with this id. An ask also reads Busy when the asks that the session can answer reach the count or byte limit that talk keeps for them. Nothing was delivered.",
  "not-live": "Not live: the session ended or moved. Nothing was delivered.",
  "no-reply-route":
    "No reply route: the receiver cannot reach the reply address of this session, so it refused the ask.",
  "not-found": "Not found: no waiting ask matches this reply, so the receiver dropped it.",
};

/**
 * `delivered` of a reply also covers a reply that completed the waiting ask
 * without a transcript append (E6), so it claims no append.
 */
const REPLY_DELIVERED = "Delivered: the reply reached the asker.";

const requestFailure = (
  what: string,
  { outcome, reason }: { readonly outcome: RequestOutcome; readonly reason: string },
): TalkToolFailed =>
  new TalkToolFailed({ message: `talk: ${what} failed: ${outcome} (${reason}).`, outcome });

/** One request; every failure names the ids (E5). */
const dispatched = <R>(
  what: string,
  run: (trace: RequestTrace) => Promise<RequestAnswer>,
  decode: (json: Schema.Json) => Effect.Effect<R, TalkBodyInvalid>,
  messageId: string,
  target: ResolvedTarget,
  trace: RequestTrace = newRequestTrace(),
): Effect.Effect<R, TalkToolFailed> =>
  afterDispatch(
    transportCall(what, () => run(trace)).pipe(
      Effect.flatMap((answer): Effect.Effect<R, TalkToolFailed | TalkBodyInvalid> =>
        answer._tag === "Failed" ? Effect.fail(requestFailure(what, answer)) : decode(answer.body),
      ),
    ),
    messageId,
    target,
    trace,
  );

/** The text and the options of one message, after its target resolved. */
export interface SendInput {
  readonly text: string;
  readonly attachments: NonNullable<TalkParams["attachments"]>;
  readonly noWake: boolean;
  /** `handover` only from the `/talk` handover flow (#251 G6); the tool sends `message`. */
  readonly kind: DeliverKind;
  /** Set: the send fixes its ids there before the request, and the transport records the body write and the answer (#260 H5). */
  readonly record?: DispatchRecord | undefined;
}

/**
 * The send to one resolved pair (E5): the `send` action and the `/talk`
 * views call it, so both give the same results, ids, and errors. A plain
 * message leaves `kind` out, so its body is the body of #250.
 */
const sendTo = Effect.fnUntraced(function* (
  context: ToolContext,
  target: ResolvedTarget,
  input: SendInput,
) {
  const messageId = newId();
  const json = yield* encodeDeliverBody({
    messageId,
    from: sender(context.self),
    text: input.text,
    attachments: input.attachments,
    sentAt: context.clock.now(),
    noWake: input.noWake,
    cancelKey: context.self.cancelKey(target.target.instanceId, messageId),
    ...(input.kind === "message" ? {} : { kind: input.kind }),
  });
  if (input.record !== undefined) input.record.sent = { messageId, target };
  const { outcome } = yield* dispatched(
    "the send",
    (trace) =>
      context.transport.request(target.target, DELIVER_KIND, json, undefined, undefined, trace),
    decodeDeliverResult,
    messageId,
    target,
    input.record?.trace,
  );
  const report = `${OUTCOME_TEXT[outcome]}\n${idLines(messageId, target)}`;
  const ids = { messageId, instanceId: target.target.instanceId, outcome };
  if (!acceptsDelivery(outcome)) return yield* fail(`talk: ${report}`, ids);
  return { ok: true, text: report, details: { action: "send", ...ids } } satisfies TalkToolOutcome;
});

/**
 * #251 G3: a send to one exact registration pair. The pair resolves through
 * the `instance` path of E8, never by name, so a pair that ended reads
 * `not-live` and a session that took over its name receives nothing.
 */
const sendToResolvedPair = Effect.fnUntraced(function* (
  context: ToolContext,
  pair: Target,
  input: SendInput,
) {
  const resolved = yield* resolveTarget(context, {
    _tag: "Instance",
    instanceId: pair.instanceId,
  });
  if (resolved.target.sessionId !== pair.sessionId)
    return yield* fail(
      `talk: the instance ${pair.instanceId} no longer serves the session ${literal(pair.sessionId)} (not-live). Nothing was sent.`,
      { instanceId: pair.instanceId, outcome: "not-live" },
    );
  return yield* sendTo(context, resolved, input);
});

export const sendToPair = (context: ToolContext, pair: Target, input: SendInput) =>
  sendToResolvedPair(context, pair, input).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        const { record } = input;
        if (record === undefined || record.sent !== undefined) return;
        const known = error._tag === "TalkToolFailed" ? error : undefined;
        record.refused = {
          instanceId: pair.instanceId,
          outcome: known?.outcome ?? "failed",
          text:
            known?.diagnostic === undefined || known.cleanMessage === true
              ? error.message
              : undefined,
        };
      }),
    ),
  );

const runSend = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: Selector,
) {
  if (selector._tag === "Group" || selector._tag === "Folder")
    return yield* runGroup(context, params, selector, "send");
  const text = yield* requireMessage("send", params.message);
  const target = yield* resolveTarget(context, selector);
  return yield* sendTo(context, target, {
    text,
    attachments: params.attachments ?? [],
    noWake: params.noWake ?? false,
    kind: "message",
  });
});

const NO_REPLY_ADDRESS =
  "talk: no reply address: neither this session nor a main session that it descends from has a live talk registration. Nothing was sent.";

const sameRoute = (left: typeof AskRoute.Type, right: typeof AskRoute.Type): boolean =>
  left.origin === right.origin &&
  left.replyTo.instanceId === right.replyTo.instanceId &&
  left.replyTo.sessionId === right.replyTo.sessionId;

const decodeDeliverResultNow = Schema.decodeUnknownResult(Schema.toCodecJson(DeliverResult));

/** The ask request as a promise, for the ask store; a transport failure rejects. */
const deliverAsk =
  (
    context: ToolContext,
    target: Target,
    json: Schema.Json,
    route: typeof AskRoute.Type,
    trace: RequestTrace,
  ) =>
  async (
    offered: typeof AskRoute.Type,
    mayWriteBody: () => boolean,
    endsBeforeWrite: AbortSignal,
  ): Promise<DeliverResult> => {
    // The body carries the route that the tool read before it encoded the body.
    if (!sameRoute(offered, route))
      throw new Error("the reply address changed while the ask started; ask again");
    const answer = await context.transport.request(
      target,
      DELIVER_KIND,
      json,
      endsBeforeWrite,
      mayWriteBody,
      trace,
    );
    if (answer._tag === "Failed")
      throw new TalkAskRequestFailed({ outcome: answer.outcome, reason: answer.reason });
    const decoded = decodeDeliverResultNow(answer.body);
    if (Result.isFailure(decoded))
      throw new Error(`not a valid deliver result: ${decoded.failure.message}`);
    return decoded.success;
  };

/** A rejected ask: the failed request keeps its transport outcome. */
const askFailed = (cause: unknown): TalkToolFailed =>
  cause instanceof TalkAskRequestFailed
    ? requestFailure("the ask", cause)
    : new TalkToolFailed({ message: `talk: the ask failed: ${causeText(cause)}` });

const targetEnded = async (context: ToolContext, target: Target): Promise<boolean> => {
  const [probe] = await context.transport.probeAll([target]);
  return probe !== undefined && probeState(probe) === "ended";
};

const ASK_TAKES_NO_NO_WAKE =
  "talk: an ask needs a turn of the target session for its reply, so it takes no noWake: true. Nothing was sent.";

/** The reply as the result of a waiting ask: the lead lines, the text, and the attachments. */
const replyText = (reply: ReplyBody): string =>
  [
    `**Reply from ${literal(reply.from.name)}:**\n${TRUST_LINE}\n${sentLine(reply.sentAt)}\n\n${reply.text}`,
    ...reply.attachments.map((attachment) => formatAttachment(attachment, reply.sentAt)),
  ].join("\n\n");

const askedText = (askId: string): string =>
  `Asked: this call does not wait for the reply. The reply comes later as a talk message with this line: ${replyNote(askId)} ` +
  `Go on with your work, and do not send the ask again. The target can reply for ${ASK_MINUTES}.`;

const abortedSentAsk = (
  result: DeliverResult | undefined,
  askId: string,
  target: ResolvedTarget,
): Effect.Effect<never, TalkToolFailed> => {
  const ids = { messageId: askId, instanceId: target.target.instanceId, outcome: "aborted" };
  const lines = idLines(askId, target);
  if (result === undefined)
    return fail(
      `talk: the wait for the reply was aborted after the body write of the ask started and before the target acknowledged it. The delivery is unknown. The target can have accepted the ask; then its reply can come as a talk message with this line: ${replyNote(askId)}\n${lines}\n` +
        `The cancel step is needed only before a new send of the ask. ${cancelStep(askId, target)}`,
      ids,
    );
  if (!acceptsDelivery(result.outcome))
    return fail(`talk: ${OUTCOME_TEXT[result.outcome]}\n${lines}`, {
      ...ids,
      outcome: result.outcome,
    });
  return fail(
    `talk: the wait for the reply was aborted after the target acknowledged the ask. The ask stays valid: while the target still holds it, a reply comes as a talk message with this line: ${replyNote(askId)}\n${lines}`,
    ids,
  );
};

const askOutcome = (
  outcome: AskOutcome,
  askId: string,
  target: ResolvedTarget,
  laterReply: boolean,
): Effect.Effect<TalkToolOutcome, TalkToolFailed> => {
  const ids = { messageId: askId, instanceId: target.target.instanceId };
  const lines = idLines(askId, target);
  const afterWait = (sent: boolean): string =>
    `${lines}\n${sent ? cancelBeforeResend(askId, target) : NOTHING_SENT}`;
  let result: Effect.Effect<TalkToolOutcome, TalkToolFailed>;
  switch (outcome._tag) {
    case "NoReplyAddress":
      result = fail(NO_REPLY_ADDRESS);
      break;
    case "WaiterBusy":
      result = fail("talk: this session already waits for a reply. Nothing was sent.");
      break;
    case "AbortedBeforeSend":
      result = fail(ASK_ABORTED_BEFORE_SEND, { outcome: "aborted" });
      break;
    case "Refused":
      result = fail(`talk: ${OUTCOME_TEXT[outcome.result.outcome]}\n${lines}`, {
        ...ids,
        outcome: outcome.result.outcome,
      });
      break;
    case "Asked":
      result = Effect.succeed({
        ok: true,
        text: `${askedText(askId)}\n${OUTCOME_TEXT[outcome.result.outcome]}\n${lines}`,
        details: { action: "ask", ...ids, outcome: outcome.result.outcome },
      });
      break;
    case "Replied":
      result = Effect.succeed({
        ok: true,
        text: `${replyText(outcome.reply)}\n\n${lines}`,
        details: { action: "ask", ...ids, outcome: "replied" },
      });
      break;
    case "TimedOut":
      result = fail(`talk: no reply came before the ask timed out.\n${afterWait(outcome.sent)}`, {
        ...ids,
        outcome: "timeout",
      });
      break;
    case "NotLive":
      result = fail(
        `talk: the session ended or moved before it replied (not-live), so no reply can come.\n${lines}`,
        { ...ids, outcome: "not-live" },
      );
      break;
    case "Aborted":
      if (laterReply && outcome.sent) return abortedSentAsk(outcome.result, askId, target);
      result = fail(`talk: the ask was aborted.\n${afterWait(outcome.sent)}`, {
        ...ids,
        outcome: "aborted",
      });
      break;
  }
  return result;
};

type GroupSelector = Extract<Selector, { readonly _tag: "Group" | "Folder" }>;

type GroupMember = ResolvedTarget & { readonly name: string };

type GroupWord =
  | "Delivered"
  | "Queued"
  | "Submitted"
  | "Busy"
  | "Not live"
  | "No reply route"
  | FailedCase;

const ACKNOWLEDGED_WORD: Record<DeliverOutcome, GroupWord> = {
  delivered: "Delivered",
  queued: "Queued",
  submitted: "Submitted",
  busy: "Busy",
  "not-live": "Not live",
  "no-reply-route": "No reply route",
};

const GROUP_WORD_TEXT: Record<GroupWord, string> = {
  Delivered: OUTCOME_TEXT.delivered,
  Queued: OUTCOME_TEXT.queued,
  Submitted: OUTCOME_TEXT.submitted,
  Busy: OUTCOME_TEXT.busy,
  "Not live": OUTCOME_TEXT["not-live"],
  "No reply route": OUTCOME_TEXT["no-reply-route"],
  "Not sent": `Not sent: the request failed before the message went out. ${NOTHING_SENT}`,
  "Not delivered": `Not delivered: the message did not reach the session, or the session has no handler for it. ${NOTHING_DELIVERED}`,
  Unknown:
    "Unknown: the message went out, and no acknowledgement came. The session can still hold the message.",
};

interface GroupRow {
  readonly member: GroupMember;
  readonly messageId: string;
  readonly word: GroupWord;
  readonly accepted: boolean;
}

const NO_GROUP_REGISTRATION =
  "talk: this session has no talk registration, so it cannot send to a group: no member could answer the group. Nothing was sent. Send to each session with its own call, with to or instance.";

const GROUP_ASK_TAKES_NO_WAIT =
  "talk: a group ask does not wait, so it takes no wait: true. Nothing was sent. To wait for one reply, ask one session with to or instance.";

const GROUP_ASK_NEEDS_LATER_REPLY =
  'talk: this session runs one task and exits, so it cannot take the later replies of a group ask. Nothing was sent. Send to the group with the action "send", or ask each session with its own call.';

const isInstanceId = Schema.is(InstanceId);

const entryFailure = (entry: string, error: TalkToolFailed): TalkToolFailed => {
  const reason = error.message.replace(/^talk: /u, "");
  const sent = reason.includes(NOTHING_SENT) ? "" : `${NOTHING_SENT} `;
  return new TalkToolFailed({
    message: `talk: the group entry ${literal(entry)} does not name one live session. ${sent}${reason}`,
    ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
  });
};

type MatchedGroupEntry =
  | {
      readonly kind: "Instance";
      readonly entry: string;
      readonly target: Target;
      readonly listed: ListedPeer | undefined;
    }
  | {
      readonly kind: "To";
      readonly entry: string;
      readonly peers: ReadonlyArray<ListedPeer>;
    }
  | {
      readonly kind: "Failed";
      readonly error: TalkToolFailed;
    };

const pairKey = (target: Target): string => `${target.instanceId}\u0000${target.sessionId}`;

const memberUnanswered = (
  member: { readonly name: string; readonly instanceId: string },
  probe: ProbeResult,
  of: string,
): Effect.Effect<never, TalkToolFailed> =>
  fail(
    `talk: the session ${literal(member.name)} (instance ${member.instanceId}) of ${of} did not answer its probe (${probe}). ${NOTHING_SENT}`,
    { instanceId: member.instanceId, outcome: probe },
  );

const groupMembers = Effect.fnUntraced(function* (
  context: ToolContext,
  selector: GroupSelector,
): Effect.fn.Return<ReadonlyArray<GroupMember>, TalkToolFailed> {
  const distinct = (members: ReadonlyArray<GroupMember>): ReadonlyArray<GroupMember> => {
    const seen = new Set<string>();
    return members.filter(({ target }) => {
      if (isOwn(context.self, target) || seen.has(target.instanceId)) return false;
      seen.add(target.instanceId);
      return true;
    });
  };
  if (selector._tag === "Group") {
    const answer = yield* transportCall("the listing", () =>
      context.transport.list(context.signal),
    );
    const listing = answer._tag === "Listed" ? answer.peers : [];
    const matched: Array<MatchedGroupEntry> = [];
    const probeTargets: Array<Target> = [];
    const seenTargets = new Set<string>();
    const queueTarget = (target: Target): void => {
      const key = pairKey(target);
      if (seenTargets.has(key)) return;
      seenTargets.add(key);
      probeTargets.push(target);
    };
    const recordFailure = (entry: string, error: TalkToolFailed): void => {
      matched.push({ kind: "Failed", error: entryFailure(entry, error) });
    };
    for (const entry of selector.entries) {
      if (isInstanceId(entry)) {
        const knownResult = yield* Effect.result(
          transportCall("the instance lookup", () =>
            context.transport.known(entry, context.signal),
          ),
        );
        if (Result.isFailure(knownResult)) {
          recordFailure(entry, knowing(entry)(knownResult.failure));
          break;
        }
        const kept = knownResult.success;
        const resolution = resolveInstance(entry, listing, kept === undefined ? [] : [kept]);
        if (resolution._tag === "NotFound") {
          recordFailure(
            entry,
            new TalkToolFailed(
              answer._tag === "ListFailed"
                ? {
                    message: `talk: the registry could not be listed (${answer.reason}), and this process kept no entry of the instance ${entry}. Nothing was sent.`,
                    instanceId: entry,
                    diagnostic: `the registry could not be listed: ${answer.reason}`,
                  }
                : {
                    message: `talk: this process never saw the instance ${entry} (not-found). Run the action list.`,
                    instanceId: entry,
                    outcome: "not-found",
                  },
            ),
          );
          break;
        }
        const listed = listing.find((peer) => peer.instanceId === entry);
        matched.push({ kind: "Instance", entry, target: resolution.target, listed });
        queueTarget(resolution.target);
        continue;
      }
      if (answer._tag === "ListFailed") {
        const diagnostic = `the registry could not be listed: ${answer.reason}`;
        recordFailure(entry, new TalkToolFailed({ message: `talk: ${diagnostic}`, diagnostic }));
        break;
      }
      const match = matchTo(listing, entry);
      if (match._tag === "NoMatch") {
        recordFailure(
          entry,
          new TalkToolFailed({
            message: `talk: no listed session matches ${literal(entry)} (not-found). Run the action list.`,
            outcome: "not-found",
          }),
        );
        break;
      }
      if (match._tag === "AmbiguousPrefix") {
        recordFailure(
          entry,
          new TalkToolFailed({
            message: `talk: ${literal(entry)} starts more than one session id. Nothing was sent. Candidates:\n${describePeers(match.peers)}`,
            ambiguous: true,
          }),
        );
        break;
      }
      matched.push({ kind: "To", entry, peers: match.peers });
      for (const peer of match.peers) {
        queueTarget({ instanceId: peer.instanceId, sessionId: peer.sessionId });
      }
    }
    const hostErrorsByKey = new Map<string, Array<string>>();
    const probeByKey = new Map<string, ProbeResult>();
    if (probeTargets.length > 0) {
      const probeResults = yield* transportCall("the probes", () =>
        context.transport.probeAll(probeTargets, context.signal, (pair, reason) => {
          const key = pairKey(pair);
          const list = hostErrorsByKey.get(key);
          if (list === undefined) hostErrorsByKey.set(key, [reason]);
          else list.push(reason);
        }),
      );
      if (probeResults.length !== probeTargets.length) {
        return yield* fail(
          `talk: the probes gave ${probeResults.length} results for ${probeTargets.length} sessions.`,
        );
      }
      for (let index = 0; index < probeTargets.length; index += 1) {
        const target = probeTargets[index];
        const probe = probeResults[index];
        if (target !== undefined && probe !== undefined) probeByKey.set(pairKey(target), probe);
      }
    }
    const resolvedMembers: Array<GroupMember> = [];
    for (const item of matched) {
      if (item.kind === "Failed") return yield* item.error;
      if (item.kind === "Instance") {
        const key = pairKey(item.target);
        const errors = hostErrorsByKey.get(key);
        const host = errors === undefined ? {} : { diagnostic: errors.join("; ") };
        const resolved = yield* checkInstanceProbe(
          item.entry,
          item.target,
          item.listed,
          probeByKey.get(key),
          host,
        ).pipe(Effect.mapError((error) => entryFailure(item.entry, error)));
        resolvedMembers.push({
          ...resolved,
          name: resolved.name ?? sessionName(undefined, resolved.target.sessionId),
        });
      } else {
        const errors: Array<string> = [];
        const candidates: Array<Candidate<ListedPeer>> = [];
        for (const peer of item.peers) {
          const key = pairKey(peer);
          const peerErrors = hostErrorsByKey.get(key);
          if (peerErrors !== undefined) errors.push(...peerErrors);
          const probe = probeByKey.get(key);
          if (probe !== undefined) candidates.push({ peer, probe });
        }
        const sole = item.peers.length === 1 ? item.peers[0]?.instanceId : undefined;
        const host = errors.length === 0 ? {} : { diagnostic: errors.join("; ") };
        const resolved = yield* decideToCandidates(item.entry, candidates, sole, host).pipe(
          Effect.mapError((error) => entryFailure(item.entry, error)),
        );
        resolvedMembers.push({
          ...resolved,
          name: resolved.name ?? sessionName(undefined, resolved.target.sessionId),
        });
      }
    }
    const members = distinct(resolvedMembers);
    if (members.length === 0)
      return yield* fail(
        `talk: the group names no session other than this session. ${NOTHING_SENT}`,
      );
    const candidates = yield* probeAll(
      context,
      members.map(({ target, name, cwd }) => ({ ...target, name, cwd: cwd ?? "" })),
      context.signal,
    );
    const silent = candidates.find(({ probe }) => probeState(probe) !== "answered");
    if (silent !== undefined)
      return yield* memberUnanswered(silent.peer, silent.probe, "the group");
    return members;
  }
  const { folder } = selector;
  const path = folder.length > 1 && folder.endsWith("/") ? folder.slice(0, -1) : folder;
  const shown = `the folder ${folderText(folder)}`;
  const listed = yield* listSessions(context, context.signal);
  const matched = listed.some((row) => row.cwd === folder) ? folder : path;
  const rows = listed.filter((row) => !row.own && row.cwd === matched);
  const silent = rows.find((row) => probeState(row.probe) !== "answered");
  const members = distinct(
    rows
      .filter((row) => probeState(row.probe) === "answered")
      .map(({ instanceId, sessionId, name, cwd }) => ({
        target: { instanceId, sessionId },
        name,
        cwd,
      })),
  );
  if (members.length > MAX_GROUP_MEMBERS)
    return yield* fail(
      `talk: the registry lists ${members.length} other live sessions for ${shown}, and a group call reaches at most ${MAX_GROUP_MEMBERS} sessions. ${NOTHING_SENT} Use group with lists of at most ${MAX_GROUP_MEMBERS} sessions.` +
        (silent === undefined
          ? ""
          : ` The session ${literal(silent.name)} (instance ${silent.instanceId}) of ${shown} also did not answer its probe (${silent.probe}).`),
    );
  if (silent !== undefined) return yield* memberUnanswered(silent, silent.probe, shown);
  if (members.length === 0)
    return yield* fail(
      `talk: the registry lists no other live session for ${shown}. ${NOTHING_SENT}`,
    );
  return members;
});

const acknowledgedRow = (
  member: GroupMember,
  messageId: string,
  outcome: DeliverOutcome,
): GroupRow => ({
  member,
  messageId,
  word: ACKNOWLEDGED_WORD[outcome],
  accepted: acceptsDelivery(outcome),
});

const failedRow = (
  member: GroupMember,
  messageId: string,
  trace: RequestTrace,
  outcome: string | undefined,
): GroupRow => ({ member, messageId, word: failedCase(trace, outcome), accepted: false });

const sendCopy = (
  context: ToolContext,
  member: GroupMember,
  messageId: string,
  json: Schema.Json,
): Effect.Effect<GroupRow> => {
  const trace = newRequestTrace();
  return transportCall("the send", () =>
    context.transport.request(member.target, DELIVER_KIND, json, undefined, undefined, trace),
  ).pipe(
    Effect.flatMap((answer): Effect.Effect<DeliverResult, TalkToolFailed | TalkBodyInvalid> =>
      answer._tag === "Failed"
        ? Effect.fail(requestFailure("the send", answer))
        : decodeDeliverResult(answer.body),
    ),
    Effect.match({
      onFailure: (error) =>
        failedRow(
          member,
          messageId,
          trace,
          error._tag === "TalkToolFailed" ? error.outcome : undefined,
        ),
      onSuccess: ({ outcome }) => acknowledgedRow(member, messageId, outcome),
    }),
  );
};

const askCopy = (
  context: ToolContext,
  member: GroupMember,
  askId: string,
  json: Schema.Json,
  route: typeof AskRoute.Type,
): Effect.Effect<GroupRow> => {
  const trace = newRequestTrace();
  return Effect.tryPromise({
    try: () =>
      context.asks.ask({
        agent: context.self.agent,
        wait: false,
        askId,
        target: member.target,
        timeoutMs: context.askTimeoutMs,
        signal: context.signal,
        deliver: deliverAsk(context, member.target, json, route, trace),
        ended: () => targetEnded(context, member.target),
      }),
    catch: (cause) => (cause instanceof TalkAskRequestFailed ? cause.outcome : undefined),
  }).pipe(
    Effect.match({
      onFailure: (outcome) => failedRow(member, askId, trace, outcome),
      onSuccess: (outcome) =>
        outcome._tag === "Asked" || outcome._tag === "Refused"
          ? acknowledgedRow(member, askId, outcome.result.outcome)
          : failedRow(member, askId, trace, undefined),
    }),
  );
};

const groupReport = (
  kind: "send" | "ask",
  threadId: string,
  rows: ReadonlyArray<GroupRow>,
): Effect.Effect<TalkToolOutcome, TalkToolFailed> => {
  const accepted = rows.filter((row) => row.accepted).length;
  const text = [
    `Group thread ${threadId}: ${accepted} of ${rows.length} sessions acknowledged the ${kind === "ask" ? "ask" : "message"} as accepted.`,
    ...rows.map(
      ({ member, word, messageId }) =>
        `- ${literal(member.name)} (instance ${member.target.instanceId}): ${word}, message id ${messageId}`,
    ),
    ...[...new Set(rows.map((row) => row.word))].map((word) => GROUP_WORD_TEXT[word]),
    ...rows
      .filter((row) => row.word === "Unknown")
      .map((row) => cancelStep(row.messageId, row.member)),
    ...(kind === "ask" && accepted > 0
      ? [
          `This call does not wait for the replies. For each row that reads Delivered, Queued, or Submitted, the reply comes later as a talk message with the line "Reply to ask <message id of its row>.", and only this session gets it. ` +
            `Do not send the ask again to these sessions, and go on with your work. Each of them can reply for ${ASK_MINUTES}.`,
        ]
      : []),
    ...(kind === "ask" && accepted < rows.length
      ? [
          "A session whose row does not read Delivered, Queued, or Submitted did not get the ask, or for an Unknown row talk does not know. You can ask each such session again with its own call; for an Unknown row, follow its cancel step first.",
        ]
      : []),
    `To continue this thread, use thread "${threadId}" with group, the instance ids of the rows.`,
  ].join("\n");
  if (accepted === 0) return fail(`talk: ${text}`);
  return Effect.succeed({
    ok: true,
    text,
    details: {
      action: kind,
      thread: threadId,
      members: rows.map(({ member, messageId, word }) => ({
        instanceId: member.target.instanceId,
        messageId,
        outcome: word,
      })),
    },
  });
};

const runGroup = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: GroupSelector,
  kind: "send" | "ask",
) {
  const text = yield* requireMessage(kind, params.message);
  const { self } = context;
  if (self.registration === undefined) return yield* fail(NO_GROUP_REGISTRATION);
  const route = kind === "ask" ? context.asks.replyAddress(self.agent) : undefined;
  if (kind === "ask") {
    if (params.noWake === true) return yield* fail(ASK_TAKES_NO_NO_WAKE);
    if (params.wait === true) return yield* fail(GROUP_ASK_TAKES_NO_WAIT);
    if (!(self.agent.main && self.staysOpen)) return yield* fail(GROUP_ASK_NEEDS_LATER_REPLY);
    if (route === undefined) return yield* fail(NO_REPLY_ADDRESS);
  }
  const members = yield* groupMembers(context, selector).pipe(
    Effect.mapError((error) =>
      kind === "ask" && context.signal?.aborted === true
        ? new TalkToolFailed({ message: ASK_ABORTED_BEFORE_SEND, outcome: "aborted" })
        : error,
    ),
  );
  const thread = {
    id: selector.thread ?? newId(),
    members: [
      { instanceId: self.registration.instanceId, name: memberName(self.name) },
      ...members.map((member) => ({
        instanceId: member.target.instanceId,
        name: memberName(member.name),
      })),
    ],
  };
  const sentAt = context.clock.now();
  const copies = yield* Effect.forEach(members, (member) => {
    const messageId = newId();
    return encodeDeliverBody({
      messageId,
      from: sender(self),
      text,
      attachments: params.attachments ?? [],
      sentAt,
      noWake: kind === "ask" ? false : (params.noWake ?? false),
      cancelKey: self.cancelKey(member.target.instanceId, messageId),
      ...(route === undefined ? {} : { ask: route }),
      thread,
    }).pipe(Effect.map((json) => ({ member, messageId, json })));
  });
  const rows = yield* Effect.forEach(
    copies,
    ({ member, messageId, json }) =>
      route === undefined
        ? sendCopy(context, member, messageId, json)
        : askCopy(context, member, messageId, json, route),
    { concurrency: "unbounded" },
  );
  return yield* groupReport(kind, thread.id, rows);
});

const runAsk = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: Selector,
) {
  if (selector._tag === "Group" || selector._tag === "Folder")
    return yield* runGroup(context, params, selector, "ask");
  const text = yield* requireMessage("ask", params.message);
  if (params.noWake === true) return yield* fail(ASK_TAKES_NO_NO_WAKE);
  // E6: without a live reply address the ask fails at once, before any discovery, and sends nothing.
  const route = context.asks.replyAddress(context.self.agent);
  if (route === undefined) return yield* fail(NO_REPLY_ADDRESS);
  const target = yield* resolveTarget(context, selector).pipe(
    Effect.mapError((error) =>
      context.signal?.aborted === true
        ? new TalkToolFailed({ message: ASK_ABORTED_BEFORE_SEND, outcome: "aborted" })
        : error,
    ),
  );
  const askId = newId();
  const json = yield* encodeDeliverBody({
    messageId: askId,
    from: sender(context.self),
    text,
    attachments: params.attachments ?? [],
    sentAt: context.clock.now(),
    noWake: false,
    cancelKey: context.self.cancelKey(target.target.instanceId, askId),
    ask: route,
  });
  const trace = newRequestTrace();
  const { agent } = context.self;
  const laterReply = agent.main && context.self.staysOpen;
  // The store reads the reply address again at dispatch, against its binding's current registration.
  const outcome = yield* afterDispatch(
    Effect.tryPromise({
      try: () =>
        context.asks.ask({
          agent,
          wait: params.wait === true || !laterReply,
          askId,
          target: target.target,
          timeoutMs: context.askTimeoutMs,
          signal: context.signal,
          deliver: deliverAsk(context, target.target, json, route, trace),
          ended: () => targetEnded(context, target.target),
        }),
      catch: askFailed,
    }),
    askId,
    target,
    trace,
  );
  return yield* askOutcome(outcome, askId, target, laterReply);
});

const askLine = (ask: PendingAsk): string =>
  `- ${ask.askId} from ${literal(ask.from.name)} (session ${literal(ask.from.sessionId.slice(0, SHORT_SESSION_ID_LENGTH))}), ` +
  `${Math.floor(ask.ageMs / 1_000)} s ago: ${literal(ask.preview)}`;

/** The rows of a nonempty set of asks. Their previews are peer text, so the trust line comes first. */
const askRows = (asks: ReadonlyArray<PendingAsk>): string =>
  `${TRUST_LINE}\n${asks.map(askLine).join("\n")}`;

const ASK_ENDS =
  `An ask ends when it is answered or cancelled, when this session ends its registration, or at the latest ${ASK_MINUTES} after it came. ` +
  "To answer an ask that ended, use the action send when the action list shows its sender.";

const runReply = Effect.fnUntraced(function* (context: ToolContext, params: TalkParams) {
  const text = yield* requireMessage("reply", params.message);
  const replyTo = present(params.replyTo);
  const selection = context.self.pending.select(askReceiver(context.self), replyTo);
  switch (selection._tag) {
    case "NotFound":
      return yield* fail(
        `talk: no pending ask has the id ${literal(replyTo ?? "")}. Run the action pending. ${ASK_ENDS}`,
      );
    case "None":
      return yield* fail(`talk: no ask waits for a reply from this session. ${ASK_ENDS}`);
    case "Ambiguous":
      return yield* fail(
        `talk: more than one ask waits; set replyTo to one ask id:\n${askRows(selection.asks)}`,
      );
    case "Found":
      break;
  }
  const { ask } = selection;
  const messageId = newId();
  const target: ResolvedTarget = { target: ask.route.replyTo, name: ask.from.name };
  const json = yield* encodeReplyBody({
    messageId,
    from: sender(context.self),
    text,
    attachments: params.attachments ?? [],
    sentAt: context.clock.now(),
    noWake: params.noWake ?? false,
    cancelKey: context.self.cancelKey(ask.route.replyTo.instanceId, messageId),
    replier: ask.receivedBy,
    askId: ask.messageId,
    origin: ask.route.origin,
  });
  const { outcome } = yield* dispatched(
    "the reply",
    (trace) =>
      context.transport.request(ask.route.replyTo, REPLY_KIND, json, undefined, undefined, trace),
    decodeReplyResult,
    messageId,
    target,
  );
  const headline = outcome === "delivered" ? REPLY_DELIVERED : OUTCOME_TEXT[outcome];
  const report = `${headline}\nAsk id: ${ask.askId}\n${idLines(messageId, target)}`;
  const ids = { messageId, instanceId: ask.route.replyTo.instanceId, outcome };
  if (!acceptsReply(outcome)) return yield* fail(`talk: ${report}`, ids);
  context.self.pending.remove(ask.askId);
  return { ok: true, text: report, details: { action: "reply", ...ids } } satisfies TalkToolOutcome;
});

const CANCEL_TEXT: Record<CancelOutcome, string> = {
  cancelled: "Cancelled: the message was still queued, and talk removed it.",
  submitted: "Not cancelled: talk handed the message to omp, and its append is not confirmed yet.",
  delivered: "Not cancelled: the message is already in the session.",
  "not-live": "Not cancelled: the registration ended (not-live).",
  unknown: "Not cancelled: the outcome of the message is unknown.",
  "not-found": "Not cancelled: the receiver found no message with this id and this cancel key.",
};

const runCancel = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: Selector,
) {
  const messageId = present(params.messageId) ?? "";
  if (!isMessageId(messageId))
    return yield* fail(
      `talk: messageId takes the id (${ID_HEX_LENGTH} lowercase hex digits) of the message to check or withdraw, from a send, ask, or handover result.`,
    );
  const target = yield* resolveTarget(context, selector);
  const json = yield* encodeCancelBody({
    messageId,
    senderSessionId: context.self.sessionId,
    cancelKey: context.self.cancelKey(target.target.instanceId, messageId),
  });
  const { outcome } = yield* dispatched(
    "the cancel",
    (trace) =>
      context.transport.request(target.target, CANCEL_KIND, json, undefined, undefined, trace),
    decodeCancelResult,
    messageId,
    target,
  );
  return {
    ok: true,
    text: `${CANCEL_TEXT[outcome]}\n${idLines(messageId, target)}`,
    details: { action: "cancel", messageId, instanceId: target.target.instanceId, outcome },
  } satisfies TalkToolOutcome;
});

export const NO_LIVE_SESSIONS = "No live talk sessions.";

const runList = Effect.fnUntraced(function* (context: ToolContext) {
  // E8: `list` omits registrations proven ended and marks unresolved ones.
  const rows = yield* listSessions(context);
  const text =
    rows.length === 0
      ? NO_LIVE_SESSIONS
      : `Talk sessions (${rows.length}); use the full instance id as instance:\n` +
        rows.map(peerLine).join("\n");
  return { ok: true, text, details: { action: "list" } } satisfies TalkToolOutcome;
});

const runPending = (context: ToolContext): TalkToolOutcome => {
  const asks = context.self.pending.list(askReceiver(context.self));
  return {
    ok: true,
    text:
      asks.length === 0
        ? "No ask waits for a reply from this session."
        : `Asks that wait for a reply (${asks.length}):\n${askRows(asks)}`,
    details: { action: "pending" },
  };
};

const runStatus = Effect.fnUntraced(function* (context: ToolContext) {
  const { self } = context;
  const head = `This session: ${oneLine(self.name)} (session ${self.sessionId.slice(0, SHORT_SESSION_ID_LENGTH)}), folder ${folderText(self.cwd)}`;
  const registration =
    self.registration === undefined
      ? self.agent.main
        ? "Registration: none at the moment; talk registers this session again when it can."
        : "Registration: none; a subagent session is no talk target."
      : `Registration: instance ${self.registration.instanceId}`;
  // E8: the live peer count counts the other registrations that answered.
  const peers = yield* listPeers(context.transport).pipe(
    Effect.flatMap((listed) =>
      probeAll(
        context,
        listed.filter((peer) => !isOwn(self, peer)),
      ),
    ),
    Effect.map(
      (candidates) =>
        `Live peers: ${candidates.filter((candidate) => probeState(candidate.probe) === "answered").length}`,
    ),
    Effect.catchTag("TalkToolFailed", (error) =>
      Effect.succeed(`Live peers: unknown (${error.message})`),
    ),
  );
  const asks = self.pending.list(askReceiver(self));
  const pending =
    asks.length === 0 ? "Pending asks: none" : `Pending asks (${asks.length}):\n${askRows(asks)}`;
  const rows = self.queued;
  const queued = [
    `Queued messages: ${rows.length}`,
    ...rows.map(
      (row) =>
        `- from ${literal(row.sender)}, sent ${new Date(row.sentAt).toISOString()}, held for ${formatDuration(row.heldMs)}`,
    ),
    `Handed to omp and not yet seen in the session: ${self.reservationCount}`,
  ];
  return {
    ok: true,
    text: [head, registration, peers, ...queued, pending].join("\n"),
    details: { action: "status" },
  } satisfies TalkToolOutcome;
});

// ── handover (#260 H1 to H5) ──

/**
 * One send of a `/talk` flow, outside the promise of the send (#260 H5).
 * The end of a flow interrupts that promise and its sending view drops the
 * result, so the flow returns this record instead.
 */
export interface DispatchRecord {
  /** The message id and the target, fixed before the request goes out. */
  sent: { readonly messageId: string; readonly target: ResolvedTarget } | undefined;
  /** A failure of the send before `sent` was fixed; no text when it holds a host error (H4). */
  refused:
    | { readonly instanceId: string; readonly outcome: string; readonly text: string | undefined }
    | undefined;
  readonly trace: RequestTrace;
}

export const newDispatchRecord = (): DispatchRecord => ({
  sent: undefined,
  refused: undefined,
  trace: newRequestTrace(),
});

/** How a `/talk` flow ended (#260 H2, H4). */
export type FlowEnd =
  /** Nothing was sent: a view was cancelled, or the flow ended before a send. */
  | { readonly _tag: "Cancelled" }
  /** Nothing was sent: an error ended the flow, and its notice names the error. */
  | { readonly _tag: "Failed" }
  /** Nothing was sent: the side turn gave no draft. */
  | { readonly _tag: "SideTurnFailed" }
  /** A send started; `settled` is true when its result came before the flow ended. */
  | { readonly _tag: "Dispatched"; readonly record: DispatchRecord; readonly settled: boolean }
  /** Nothing was sent: right before the send, the destination was this binding's own registration (#260 H3). */
  | { readonly _tag: "OwnTarget" };

/** What the `handover` action needs from the binding of its session (#260 H2, H3). */
export interface HandoverFlow {
  /** The text of the first refusal of H3 that holds now, else undefined. */
  readonly refusal: () => string | undefined;
  /**
   * Whether `pair` is this binding's registration: at the start of the
   * call, now, or the one that it publishes and has not attached yet (H3).
   * It compares the exact pair, never the session id alone.
   */
  readonly isOwn: (pair: Target) => boolean;
  /**
   * Checks the refusals and the own registration again and, in the same
   * tick, runs the `/talk` handover flow for one exact target, so no flow
   * opens in between. It gives the refusal or the end of the flow, and it
   * never rejects.
   */
  readonly start: (
    target: ResolvedTarget,
    note: string | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<HandoverEnd>;
  /** Shows the raw error of a failed listing, lookup, or probe in a local notice; the result never holds it (H4). */
  readonly hostError: (diagnostic: string) => void;
}

/** How the `handover` action ended: a refusal of H3 when it started its flow, or the end of that flow. */
type HandoverEnd = FlowEnd | { readonly _tag: "Refused"; readonly text: string };

export const HANDOVER_CANCELLED = "talk: the handover was cancelled. Nothing was sent.";
/** The side-turn failure of the tool result: the host error goes only to the notice of the flow (H4). */
export const HANDOVER_SIDE_TURN_FAILED = "talk: the handover side turn failed. Nothing was sent.";
export const HANDOVER_WRITE_FAILED =
  "talk: the handover send failed: the socket did not take the text (failed). Nothing was delivered.";
const HANDOVER_UNKNOWN =
  "talk: the outcome of the handover is unknown: the text may have gone out, and no usable answer settled the outcome (unknown). The session can hold it; cancel with these ids withdraws it while it is queued.";
export const HANDOVER_OWN_TARGET =
  "talk: the target is this session. Nothing was sent. Name another session as to or instance.";
/** The result of a failed listing, lookup, or probe: fixed, without a path or a host error (H4). */
const HANDOVER_REGISTRY_FAILED =
  "talk: the handover did not start: talk could not read the session registry to check the target. Nothing was sent. The talk notice in this session shows the error to the user. Ask the user to check it before a new handover.";
/** H3: what the agent can do when `to` matched more than one session. */
const HANDOVER_CHOOSE_ONE =
  "Name one session with instance, using its full instance id from list, or ask the user which session takes the handover.";
/** H3: what the agent can do when every session that `to` matched ended. */
const HANDOVER_PICK_LIVE = "Run the action list and name a live session.";
const HANDOVER_FAILED =
  "talk: an error ended the handover before the send. Nothing was sent. The talk notice in the session names the error.";
const HANDOVER_NOT_SENT =
  "talk: the handover send failed before the text went out (failed). Nothing was sent. The talk notice in the session names the reason.";
const NO_HANDOVER_FLOW = "talk: this session cannot start a handover. Nothing was sent.";
const HANDOVER_NO_ATTACHMENTS = "talk: the action handover takes no attachments. Nothing was sent.";
const HANDOVER_ALWAYS_WAKES =
  "talk: the action handover always asks the target for a turn, so it takes no noWake: true. Nothing was sent.";
const UNKNOWN_KIND_TEXT =
  "Unknown kind: the session has no handler for this message. Nothing was delivered.";

/** The outcome of the response frame of a handover; undefined for an `ok` body that is no deliver result. */
const answerOutcome = (
  answer: ResponseResult,
): DeliverResult["outcome"] | "unknown-kind" | undefined => {
  if (answer.status !== "ok") return answer.status;
  const decoded = decodeDeliverResultNow(answer.body);
  return Result.isSuccess(decoded) ? decoded.success.outcome : undefined;
};

/**
 * H4: the result follows the dispatch state of the body, not what ended the
 * flow: an answer gives its outcome, a body without one `unknown`, a failed
 * write `failed`. With no write, a send refused before its ids keeps its
 * outcome and instance id, another settled send gives `failed`, else
 * `cancelled`.
 */
const dispatchResult = (
  { sent, refused, trace }: DispatchRecord,
  settled: boolean,
): Effect.Effect<TalkToolOutcome, TalkToolFailed> => {
  const ids =
    sent === undefined
      ? {}
      : { messageId: sent.messageId, instanceId: sent.target.target.instanceId };
  const lines = sent === undefined ? "" : `\n${idLines(sent.messageId, sent.target)}`;
  const answered = trace.answer === undefined ? undefined : answerOutcome(trace.answer);
  if (answered === "unknown-kind")
    return fail(`talk: Handover: ${UNKNOWN_KIND_TEXT}${lines}`, { ...ids, outcome: answered });
  if (answered !== undefined) {
    const report = `Handover: ${OUTCOME_TEXT[answered]}${lines}`;
    return acceptsDelivery(answered)
      ? Effect.succeed({
          ok: true,
          text: report,
          details: { action: "handover", ...ids, outcome: answered },
        })
      : fail(`talk: ${report}`, { ...ids, outcome: answered });
  }
  let result: Effect.Effect<TalkToolOutcome, TalkToolFailed>;
  switch (trace.write) {
    case "pending":
    case "done":
      result = fail(`${HANDOVER_UNKNOWN}${lines}`, { ...ids, outcome: "unknown" });
      break;
    case "failed":
      result = fail(`${HANDOVER_WRITE_FAILED}${lines}`, { ...ids, outcome: "failed" });
      break;
    case "none":
      if (!settled) return fail(HANDOVER_CANCELLED, { outcome: "cancelled" });
      if (refused === undefined) return fail(HANDOVER_NOT_SENT, { outcome: "failed" });
      result = fail(
        refused.text === undefined
          ? HANDOVER_NOT_SENT
          : `talk: Handover: ${refused.text.replace(/^talk: /u, "")}`,
        { instanceId: refused.instanceId, outcome: refused.outcome },
      );
      break;
  }
  return result;
};

/** The result of a flow that the action started; a refusal of `start` never gets here (H4). */
const handoverResult = (end: FlowEnd): Effect.Effect<TalkToolOutcome, TalkToolFailed> => {
  let result: Effect.Effect<TalkToolOutcome, TalkToolFailed>;
  switch (end._tag) {
    case "Cancelled":
      result = fail(HANDOVER_CANCELLED, { outcome: "cancelled" });
      break;
    case "Failed":
      result = fail(HANDOVER_FAILED, { outcome: "failed" });
      break;
    case "SideTurnFailed":
      result = fail(HANDOVER_SIDE_TURN_FAILED, { outcome: "failed" });
      break;
    case "Dispatched":
      result = dispatchResult(end.record, end.settled);
      break;
    case "OwnTarget":
      result = fail(HANDOVER_OWN_TARGET, { outcome: "cancelled" });
      break;
  }
  return result;
};

/** Fails with the refusal of H3 that holds now; a check that throws fails with its error. */
const refuseHandover = (flow: HandoverFlow): Effect.Effect<void, TalkToolFailed> =>
  Effect.try({
    try: flow.refusal,
    catch: (cause) => new TalkToolFailed({ message: `talk: ${causeText(cause)}` }),
  }).pipe(Effect.flatMap((refusal) => (refusal === undefined ? Effect.void : fail(refusal))));

/**
 * H3: the recovery of the `handover` action for a `to` that named no one
 * target. Sessions that did not answer get a request to check them and to
 * list again, with the instance id and the probe result of a single one; a
 * choice between sessions gets the instance advice; ended sessions get a
 * request for a live one. Every other refusal of the resolver, and a
 * failure of this process with its diagnostic, keeps its text. The shared
 * resolver keeps its texts for `send`, `ask`, `cancel`, and `/talk`.
 */
const withRecovery =
  (selector: Selector) =>
  (error: TalkToolFailed): TalkToolFailed => {
    if (error.diagnostic !== undefined) return error;
    const { unanswered, instanceId, outcome } = error;
    if (unanswered !== undefined && selector._tag === "To") {
      const to = literal(selector.to);
      return instanceId === undefined || outcome === undefined
        ? new TalkToolFailed({
            message: `talk: ${to} names sessions that did not answer a probe. Nothing was sent. Check the listed sessions, then run the action list again:\n${unanswered}`,
          })
        : new TalkToolFailed({
            message: `talk: ${to} did not answer a probe (${outcome}). Nothing was sent. Check that session, then run the action list again:\n${unanswered}`,
            instanceId,
            outcome,
          });
    }
    if (error.ambiguous === true)
      return new TalkToolFailed({ message: `${error.message}\n${HANDOVER_CHOOSE_ONE}` });
    if (outcome === "not-live")
      return new TalkToolFailed({
        message: `${error.message}\n${HANDOVER_PICK_LIVE}`,
        outcome: "not-live",
        ...(instanceId === undefined ? {} : { instanceId }),
      });
    return error;
  };

/**
 * A check before the side turn failed (H4, H5): after an abort of the call,
 * the action reports `cancelled`; a failed listing, lookup, or probe shows
 * its host error in a local notice and gives a fixed text with the instance
 * id that the action knows; every other refusal keeps its text.
 */
const preflightFailed = (
  flow: HandoverFlow,
  signal: AbortSignal | undefined,
  error: TalkToolFailed,
): Effect.Effect<never, TalkToolFailed> => {
  if (signal?.aborted === true) return fail(HANDOVER_CANCELLED, { outcome: "cancelled" });
  const { diagnostic, instanceId } = error;
  if (diagnostic === undefined) return Effect.fail(error);
  return Effect.andThen(
    Effect.sync(() => {
      flow.hostError(diagnostic);
    }),
    fail(HANDOVER_REGISTRY_FAILED, {
      ...(instanceId === undefined ? {} : { instanceId }),
      outcome: "failed",
    }),
  );
};

/**
 * The one exact target of a handover, checked before the side turn with the
 * signal of the call: not this binding's registration (at the start of the
 * call, now, or the one that it publishes) (H3).
 */
const handoverTarget = Effect.fnUntraced(function* (
  context: ToolContext,
  flow: HandoverFlow,
  selector: Selector,
  signal: AbortSignal | undefined,
) {
  const target = yield* resolveTarget(context, selector, signal).pipe(
    Effect.mapError(withRecovery(selector)),
  );
  const { instanceId } = target.target;
  if (flow.isOwn(target.target)) return yield* fail(HANDOVER_OWN_TARGET, { instanceId });
  return target;
});

/**
 * H1 to H3: the action refuses before the side turn when the session cannot
 * run the review, then starts the `/talk` handover flow for the one exact
 * target and reports how its send went (H4). The summary never reaches the
 * result.
 */
const runHandover = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: Selector,
) {
  // H1: a handover carries no attachment, so even an empty list is an argument error.
  if (params.attachments !== undefined) return yield* fail(HANDOVER_NO_ATTACHMENTS);
  if (params.noWake === true) return yield* fail(HANDOVER_ALWAYS_WAKES);
  const flow = context.handover;
  if (flow === undefined) return yield* fail(NO_HANDOVER_FLOW);
  // H4: a refusal keeps the instance id that the call knows: the exact `instance` of the call
  // for the session checks, the resolved target for the checks right before the side turn.
  const exact = selector._tag === "Instance" ? selector.instanceId : undefined;
  yield* refuseHandover(flow).pipe(Effect.mapError(knowing(exact)));
  const { signal } = context;
  const target = yield* handoverTarget(context, flow, selector, signal).pipe(
    Effect.catch((error) => preflightFailed(flow, signal, error)),
  );
  if (signal?.aborted === true) return yield* fail(HANDOVER_CANCELLED, { outcome: "cancelled" });
  // `start` checks the refusals again: a `/talk` flow can open while the target resolves, and the action never ends it.
  const end = yield* Effect.tryPromise({
    try: () => flow.start(target, params.message, signal),
    catch: () => new TalkToolFailed({ message: HANDOVER_FAILED, outcome: "failed" }),
  });
  if (end._tag === "Refused")
    return yield* fail(end.text, { instanceId: target.target.instanceId });
  return yield* handoverResult(end);
});

const decodeParams = Schema.decodeUnknownEffect(TalkParams);

const runAction = (
  context: ToolContext,
  params: TalkParams,
): Effect.Effect<TalkToolOutcome, Error> =>
  Effect.fromResult(selectorFor(params.action, params)).pipe(
    Effect.flatMap((selector): Effect.Effect<TalkToolOutcome, Error> => {
      let action: Effect.Effect<TalkToolOutcome, Error>;
      switch (params.action) {
        case "list":
          action = runList(context);
          break;
        case "send":
          action = runSend(context, params, selector);
          break;
        case "ask":
          action = runAsk(context, params, selector);
          break;
        case "reply":
          action = runReply(context, params);
          break;
        case "pending":
          action = Effect.succeed(runPending(context));
          break;
        case "status":
          action = runStatus(context);
          break;
        case "cancel":
          action = runCancel(context, params, selector);
          break;
        case "handover":
          action = runHandover(context, params, selector);
          break;
      }
      return action;
    }),
  );

/**
 * The details of a failed call: only the ids that it knows. A failed
 * `handover` always names an outcome: `failed` when no more specific one
 * holds, such as a refusal before the side turn (#260 H4).
 */
const failedOutcome = (action: TalkAction | undefined, error: Error): TalkToolOutcome => {
  const known = error instanceof TalkToolFailed ? error : undefined;
  const outcome = known?.outcome ?? (action === "handover" ? "failed" : undefined);
  const details: TalkToolDetails = {
    action,
    ...(known?.messageId === undefined ? {} : { messageId: known.messageId }),
    ...(known?.instanceId === undefined ? {} : { instanceId: known.instanceId }),
    ...(outcome === undefined ? {} : { outcome }),
  };
  return { ok: false, text: error.message, details };
};

/**
 * One call of the `talk` tool. Every failure becomes an outcome with
 * `ok: false` and a text that names the reason; nothing is sent after an
 * argument error.
 */
export const runTalkTool = (context: ToolContext, input: unknown): Effect.Effect<TalkToolOutcome> =>
  decodeParams(input).pipe(
    Effect.mapError(
      (error) =>
        new TalkToolFailed({ message: `talk: the arguments are not valid: ${error.message}` }),
    ),
    Effect.flatMap((params) =>
      runAction(context, params).pipe(
        Effect.catch((error) => Effect.succeed(failedOutcome(params.action, error))),
      ),
    ),
    Effect.catch((error) => Effect.succeed(failedOutcome(undefined, error))),
  );
