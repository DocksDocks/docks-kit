import { Effect, Result, type Schema } from "effect";

import { ID_HEX_LENGTH, causeText, newId, present, sameTarget } from "../shared";
import { type RequestTrace, type Target, newRequestTrace } from "../transport/request";
import type { AskOutcome } from "./asks";
import { formatAttachment, literal } from "./attachments";
import {
  ASK_ABORTED_BEFORE_SEND,
  NOTHING_SENT,
  OUTCOME_TEXT,
  TalkAskRequestFailed,
  TalkToolFailed,
  type TalkToolOutcome,
  type ToolContext,
  afterDispatch,
  askReceiver,
  askRows,
  cancelBeforeResend,
  cancelStep,
  decodeDeliverResultNow,
  dispatched,
  fail,
  idLines,
  requestFailure,
  requireMessage,
  sender,
} from "./context";
import type { DispatchRecord, ResolvedTarget } from "./contracts";
import { TRUST_LINE, replyNote, sentLine } from "./format";
import {
  type AskRoute,
  CANCEL_KIND,
  type CancelOutcome,
  DELIVER_KIND,
  type DeliverKind,
  type DeliverResult,
  REPLY_KIND,
  type ReplyBody,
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
import { resolveTarget } from "./resolve";
import { ASK_MINUTES, type TalkParams } from "./schema";
import { type Selector, probeState } from "./targets";

const REPLY_DELIVERED = "Delivered: the reply reached the asker.";

export interface SendInput {
  readonly text: string;
  readonly attachments: NonNullable<TalkParams["attachments"]>;
  readonly noWake: boolean;
  readonly kind: DeliverKind;
  readonly record?: DispatchRecord | undefined;
}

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

export const runSend = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: Selector,
) {
  const text = yield* requireMessage("send", params.message);
  const target = yield* resolveTarget(context, selector);
  return yield* sendTo(context, target, {
    text,
    attachments: params.attachments ?? [],
    noWake: params.noWake ?? false,
    kind: "message",
  });
});

export const NO_REPLY_ADDRESS =
  "talk: no reply address: neither this session nor a main session that it descends from has a live talk registration. Nothing was sent.";

const sameRoute = (left: typeof AskRoute.Type, right: typeof AskRoute.Type): boolean =>
  left.origin === right.origin && sameTarget(left.replyTo, right.replyTo);

export const deliverAsk =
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

const askFailed = (cause: unknown): TalkToolFailed =>
  cause instanceof TalkAskRequestFailed
    ? requestFailure("the ask", cause)
    : new TalkToolFailed({ message: `talk: the ask failed: ${causeText(cause)}` });

export const targetEnded = async (context: ToolContext, target: Target): Promise<boolean> => {
  const [probe] = await context.transport.probeAll([target]);
  return probe !== undefined && probeState(probe) === "ended";
};

export const ASK_TAKES_NO_NO_WAKE =
  "talk: an ask needs a turn of the target session for its reply, so it takes no noWake: true. Nothing was sent.";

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

export const runAsk = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: Selector,
) {
  const text = yield* requireMessage("ask", params.message);
  if (params.noWake === true) return yield* fail(ASK_TAKES_NO_NO_WAKE);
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

const ASK_ENDS =
  `An ask ends when it is answered or cancelled, when this session ends its registration, or at the latest ${ASK_MINUTES} after it came. ` +
  "To answer an ask that ended, use the action send when the action list shows its sender.";

export const runReply = Effect.fnUntraced(function* (context: ToolContext, params: TalkParams) {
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

export const runCancel = Effect.fnUntraced(function* (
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
