import { Effect, Schema } from "effect";

import { causeText, sameTarget } from "../shared";
import {
  RequestOutcome,
  type RequestTrace,
  type Target,
  newRequestTrace,
} from "../transport/request";
import type { AgentRef, AskStore, PendingAsk, PendingAsks } from "./asks";
import { literal } from "./attachments";
import type { HandoverFlow, ResolvedTarget } from "./contracts";
import type { QueuedRow } from "./delivery";
import { TRUST_LINE } from "./format";
import type { TalkClock } from "./host";
import { type DeliverBody, DeliverResult, type TalkBodyInvalid } from "./protocol";
import { type ProbeResult, SHORT_SESSION_ID_LENGTH, type TalkAction } from "./targets";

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

export interface PeerTransport {
  readonly list: (signal?: AbortSignal) => Promise<ListAnswer>;
  readonly probeAll: (
    targets: ReadonlyArray<Target>,
    signal?: AbortSignal,
    hostError?: (target: Target, reason: string) => void,
  ) => Promise<ReadonlyArray<ProbeResult>>;
  readonly request: (
    target: Target,
    kind: string,
    body: Schema.Json,
    signal?: AbortSignal,
    beforeBody?: () => boolean,
    trace?: RequestTrace,
  ) => Promise<RequestAnswer>;
  readonly known: (instanceId: string, signal?: AbortSignal) => Promise<Target | undefined>;
}

export interface TalkSelf {
  readonly agent: AgentRef;
  readonly sessionId: string;
  readonly cancelKey: (receiver: string, messageId: string) => string;
  readonly name: string;
  readonly cwd: string;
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
  readonly signal: AbortSignal | undefined;
  readonly askTimeoutMs?: number | undefined;
  readonly snapshot?: ListingSnapshot | undefined;
  readonly handover?: HandoverFlow | undefined;
}

export interface SessionRow extends ListedPeer {
  readonly own: boolean;
  readonly probe: ProbeResult;
}

export type ListingSnapshot = () => (rows: ReadonlyArray<SessionRow>) => void;

type FailedCase = "Not sent" | "Not delivered" | "Not live" | "Unknown";

export type GroupWord =
  | "Delivered"
  | "Queued"
  | "Submitted"
  | "Busy"
  | "Not live"
  | "No reply route"
  | FailedCase;

interface GroupRowDetails {
  readonly instanceId: string;
  readonly messageId: string;
  readonly outcome: GroupWord;
}

export interface TalkToolDetails {
  readonly action: TalkAction | undefined;
  readonly messageId?: string | undefined;
  readonly instanceId?: string | undefined;
  readonly outcome?: string | undefined;
  readonly thread?: string | undefined;
  readonly members?: ReadonlyArray<GroupRowDetails> | undefined;
}

export interface TalkToolOutcome {
  readonly ok: boolean;
  readonly text: string;
  readonly details: TalkToolDetails;
}

export class TalkToolFailed extends Schema.TaggedError<
  TalkToolFailed,
  { readonly brand: unique symbol }
>()("TalkToolFailed", {
  message: Schema.String,
  messageId: Schema.optionalKey(Schema.String),
  instanceId: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
  diagnostic: Schema.optionalKey(Schema.String),
  cleanMessage: Schema.optionalKey(Schema.Literal(true)),
  ambiguous: Schema.optionalKey(Schema.Literal(true)),
  unanswered: Schema.optionalKey(Schema.String),
}) {}

export class TalkAskRequestFailed extends Schema.TaggedError<
  TalkAskRequestFailed,
  { readonly brand: unique symbol }
>()("TalkAskRequestFailed", {
  outcome: RequestOutcome,
  reason: Schema.String,
}) {}

interface FailureIds {
  readonly messageId?: string;
  readonly instanceId?: string;
  readonly outcome?: string;
  readonly diagnostic?: string;
  readonly cleanMessage?: true;
  readonly ambiguous?: true;
  readonly unanswered?: string;
}

export const fail = (message: string, ids: FailureIds = {}): Effect.Effect<never, TalkToolFailed> =>
  Effect.fail(new TalkToolFailed({ message, ...ids }));

export const transportCall = <A>(
  what: string,
  run: () => Promise<A>,
): Effect.Effect<A, TalkToolFailed> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => {
      const diagnostic = `${what} failed: ${causeText(cause)}`;
      return new TalkToolFailed({ message: `talk: ${diagnostic}`, diagnostic });
    },
  });

export const requireMessage = (
  action: TalkAction,
  message: string | undefined,
): Effect.Effect<string, TalkToolFailed> =>
  message === undefined || message.trim() === ""
    ? fail(`talk: the action ${action} needs message.`)
    : Effect.succeed(message);

export const isOwn = (self: TalkSelf, peer: Target): boolean => sameTarget(self.registration, peer);

export const askReceiver = (self: TalkSelf): Target | undefined =>
  self.registration?.sessionId === self.sessionId ? self.registration : undefined;

export const knowing =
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

export const sender = (self: TalkSelf): DeliverBody["from"] => ({
  name: self.name,
  cwd: self.cwd,
  sessionId: self.sessionId,
});

export const idLines = (messageId: string, target: ResolvedTarget): string =>
  `Message id: ${messageId}\nInstance: ${target.target.instanceId}` +
  (target.name === undefined ? "" : ` (${literal(target.name)})`);

export const cancelStep = (messageId: string, target: ResolvedTarget): string =>
  `Run cancel with messageId ${messageId} and instance ${target.target.instanceId}, and send the message again only after a Cancelled result.`;

export const cancelBeforeResend = (messageId: string, target: ResolvedTarget): string =>
  `The session can still hold the message. ${cancelStep(messageId, target)}`;

export const NOTHING_SENT = "Nothing was sent.";

export const ASK_ABORTED_BEFORE_SEND = `talk: the ask was aborted before it went out. ${NOTHING_SENT}`;

export const NOTHING_DELIVERED = "Nothing was delivered.";

export const failedCase = (trace: RequestTrace, outcome: string | undefined): FailedCase => {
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

export const afterDispatch = <A>(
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

export const requestFailure = (
  what: string,
  { outcome, reason }: { readonly outcome: RequestOutcome; readonly reason: string },
): TalkToolFailed =>
  new TalkToolFailed({ message: `talk: ${what} failed: ${outcome} (${reason}).`, outcome });

export const dispatched = <R>(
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

export const decodeDeliverResultNow = Schema.decodeUnknownResult(Schema.toCodecJson(DeliverResult));

const askLine = (ask: PendingAsk): string =>
  `- ${ask.askId} from ${literal(ask.from.name)} (session ${literal(ask.from.sessionId.slice(0, SHORT_SESSION_ID_LENGTH))}), ` +
  `${Math.floor(ask.ageMs / 1_000)} s ago: ${literal(ask.preview)}`;

export const askRows = (asks: ReadonlyArray<PendingAsk>): string =>
  `${TRUST_LINE}\n${asks.map(askLine).join("\n")}`;
