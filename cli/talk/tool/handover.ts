import { Effect, Result } from "effect";

import { causeText } from "../shared";
import type { ResponseResult } from "../transport/request";
import { literal } from "./attachments";
import {
  OUTCOME_TEXT,
  TalkToolFailed,
  type TalkToolOutcome,
  type ToolContext,
  decodeDeliverResultNow,
  fail,
  idLines,
  knowing,
} from "./context";
import type { DispatchRecord, FlowEnd, HandoverFlow } from "./contracts";
import { type DeliverResult, acceptsDelivery } from "./protocol";
import { resolveTarget } from "./resolve";
import type { TalkParams } from "./schema";
import type { Selector } from "./targets";

export const HANDOVER_CANCELLED = "talk: the handover was cancelled. Nothing was sent.";
export const HANDOVER_SIDE_TURN_FAILED = "talk: the handover side turn failed. Nothing was sent.";
export const HANDOVER_WRITE_FAILED =
  "talk: the handover send failed: the socket did not take the text (failed). Nothing was delivered.";
const HANDOVER_UNKNOWN =
  "talk: the outcome of the handover is unknown: the text may have gone out, and no usable answer settled the outcome (unknown). The session can hold it; cancel with these ids withdraws it while it is queued.";
export const HANDOVER_OWN_TARGET =
  "talk: the target is this session. Nothing was sent. Name another session as to or instance.";
const HANDOVER_REGISTRY_FAILED =
  "talk: the handover did not start: talk could not read the session registry to check the target. Nothing was sent. The talk notice in this session shows the error to the user. Ask the user to check it before a new handover.";
const HANDOVER_CHOOSE_ONE =
  "Name one session with instance, using its full instance id from list, or ask the user which session takes the handover.";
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

const answerOutcome = (
  answer: ResponseResult,
): DeliverResult["outcome"] | "unknown-kind" | undefined => {
  if (answer.status !== "ok") return answer.status;
  const decoded = decodeDeliverResultNow(answer.body);
  return Result.isSuccess(decoded) ? decoded.success.outcome : undefined;
};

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

const refuseHandover = (flow: HandoverFlow): Effect.Effect<void, TalkToolFailed> =>
  Effect.try({
    try: flow.refusal,
    catch: (cause) => new TalkToolFailed({ message: `talk: ${causeText(cause)}` }),
  }).pipe(Effect.flatMap((refusal) => (refusal === undefined ? Effect.void : fail(refusal))));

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

export const runHandover = Effect.fnUntraced(function* (
  context: ToolContext,
  params: TalkParams,
  selector: Selector,
) {
  if (params.attachments !== undefined) return yield* fail(HANDOVER_NO_ATTACHMENTS);
  if (params.noWake === true) return yield* fail(HANDOVER_ALWAYS_WAKES);
  const flow = context.handover;
  if (flow === undefined) return yield* fail(NO_HANDOVER_FLOW);
  const exact = selector._tag === "Instance" ? selector.instanceId : undefined;
  yield* refuseHandover(flow).pipe(Effect.mapError(knowing(exact)));
  const { signal } = context;
  const target = yield* handoverTarget(context, flow, selector, signal).pipe(
    Effect.catch((error) => preflightFailed(flow, signal, error)),
  );
  if (signal?.aborted === true) return yield* fail(HANDOVER_CANCELLED, { outcome: "cancelled" });
  const end = yield* Effect.tryPromise({
    try: () => flow.start(target, params.message, signal),
    catch: () => new TalkToolFailed({ message: HANDOVER_FAILED, outcome: "failed" }),
  });
  if (end._tag === "Refused")
    return yield* fail(end.text, { instanceId: target.target.instanceId });
  return yield* handoverResult(end);
});
