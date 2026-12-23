import { Effect, Schema } from "effect";

import {
  TalkToolFailed,
  type TalkToolDetails,
  type TalkToolOutcome,
  type ToolContext,
} from "./context";
import { runGroup } from "./group";
import { runHandover } from "./handover";
import { TalkParams } from "./schema";
import { runAsk, runCancel, runReply, runSend } from "./send";
import { runList, runPending, runStatus } from "./status";
import { type TalkAction, selectorFor } from "./targets";

export {
  type ListAnswer,
  type ListedPeer,
  type ListingSnapshot,
  OUTCOME_TEXT,
  type PeerTransport,
  type RequestAnswer,
  type TalkSelf,
  type TalkToolOutcome,
  type ToolContext,
} from "./context";
export {
  HANDOVER_CANCELLED,
  HANDOVER_OWN_TARGET,
  HANDOVER_SIDE_TURN_FAILED,
  HANDOVER_WRITE_FAILED,
} from "./handover";
export { listSessions, resolveTarget } from "./resolve";
export {
  TALK_TOOL_DESCRIPTION,
  TALK_TOOL_LABEL,
  TALK_TOOL_NAME,
  TYPE_BUILDER_MEMBERS,
  TalkParams,
  type TypeBuilder,
  talkParameters,
} from "./schema";
export { sendToPair } from "./send";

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
          action =
            selector._tag === "Group" || selector._tag === "Folder"
              ? runGroup(context, params, selector, "send")
              : runSend(context, params, selector);
          break;
        case "ask":
          action =
            selector._tag === "Group" || selector._tag === "Folder"
              ? runGroup(context, params, selector, "ask")
              : runAsk(context, params, selector);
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
