/**
 * The request kinds of the talk tool and their bodies and results (#250 E4
 * to E6), plus the message limit of E9. Each body and result crosses the
 * transport as JSON; every encode and decode checks it with a Schema.
 */
import { createHmac } from "node:crypto";

import { Effect, Schema } from "effect";

import { ID_BYTES, lowercaseHex } from "../shared";
import { MAX_FRAME_BYTES } from "../transport/frame";
import { InstanceId, KEY_BYTES, SessionId } from "../transport/handshake";
import { Attachment } from "./attachments";

/** A message to a session: a send or an ask (E4, E5). */
export const DELIVER_KIND = "deliver";
/** The answer to an ask (E6). */
export const REPLY_KIND = "reply";
/** Withdraws a queued message or reads the outcome of a message (E5). */
export const CANCEL_KIND = "cancel";

/** A whole message as UTF-8 JSON: half the frame cap (E9). */
export const MAX_MESSAGE_BYTES = MAX_FRAME_BYTES / 2;

/** The random id of one message; the id of an ask is also its ask id. */
export const MessageId = lowercaseHex(ID_BYTES);
export const isMessageId = Schema.is(MessageId);

const CancelKey = lowercaseHex(KEY_BYTES);

const CANCEL_KEY_LABEL = "docks-kit-talk/cancel";

export const cancelKeyFor = (
  secret: Uint8Array,
  sessionId: string,
  receiver: string,
  messageId: string,
): string => {
  const mac = createHmac("sha256", secret);
  const length = Buffer.alloc(4);
  for (const field of [
    Buffer.from(CANCEL_KEY_LABEL, "utf8"),
    Buffer.from(sessionId, "utf16le"),
    Buffer.from(receiver, "utf8"),
    Buffer.from(messageId, "utf8"),
  ]) {
    length.writeUInt32BE(field.byteLength);
    mac.update(length);
    mac.update(field);
  }
  return mac.digest("hex");
};

/** Where an ask started: in a main session or in a subagent session (E6). */
const Origin = Schema.Literals(["main", "sub"]);
type Origin = typeof Origin.Type;

/** One registration: an instance id and its session id, never the secret. */
const RegistrationPair = Schema.Struct({ instanceId: InstanceId, sessionId: SessionId });

/** The sending session, for the From line (E9) and for `cancel` (E5). */
export const Sender = Schema.Struct({
  name: Schema.NonEmptyString,
  cwd: Schema.String,
  sessionId: SessionId,
});

/** Epoch milliseconds, inside the range of a JavaScript date. */
export const SentAt = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(8_640_000_000_000_000),
);

/**
 * The kinds of a talk message in a transcript (#251 G5, G6): a send, an ask,
 * a reply that reaches the session as a message, or a handover. A new kind
 * goes here.
 */
const MESSAGE_KINDS = ["message", "ask", "reply", "handover"] as const;
export const MessageKind = Schema.Literals(MESSAGE_KINDS);
export type MessageKind = typeof MessageKind.Type;

/**
 * The `kind` of a deliver body without an ask (#251 G6): a plain message or
 * a handover. The `ask` field, not `kind`, makes a message an ask. A body
 * without `kind`, such as a body of #250, is a plain message.
 */
const DELIVER_KINDS = ["message", "handover"] as const;
export const DeliverKind = Schema.Literals(DELIVER_KINDS);
export type DeliverKind = typeof DeliverKind.Type;

/** The ask part of a deliver body: the origin flag and the reply address (E6). */
export const AskRoute = Schema.Struct({ origin: Origin, replyTo: RegistrationPair });

/** The size of a value as UTF-8 JSON, as the frame sends it. */
export const messageBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

export const MAX_GROUP_MEMBERS = 16;
const MAX_THREAD_BYTES = 8192;

const ThreadMembers = Schema.Array(Schema.Struct({ instanceId: InstanceId, name: Schema.String }));

export const Thread = Schema.Struct({
  id: MessageId,
  members: ThreadMembers.check(Schema.isMinLength(2), Schema.isMaxLength(MAX_GROUP_MEMBERS + 1)),
});
export type Thread = typeof Thread.Type;

const BoundedThread = Thread.check(
  Schema.makeFilter((thread) =>
    messageBytes(thread) > MAX_THREAD_BYTES
      ? `a thread above ${MAX_THREAD_BYTES} bytes of JSON`
      : undefined,
  ),
);

const messageFields = {
  messageId: MessageId,
  from: Sender,
  text: Schema.String,
  attachments: Schema.Array(Attachment),
  sentAt: SentAt,
  noWake: Schema.Boolean,
  cancelKey: Schema.optionalKey(CancelKey),
};

/**
 * The body of a `deliver` request. With `ask`, the message is an ask whose
 * ask id is `messageId`; an ask is never a handover.
 */
export const DeliverBody = Schema.Struct({
  ...messageFields,
  kind: Schema.optionalKey(DeliverKind),
  ask: Schema.optionalKey(AskRoute),
  thread: Schema.optionalKey(BoundedThread),
}).check(
  Schema.makeFilter((body) =>
    body.ask !== undefined && body.kind === "handover" ? "an ask cannot be a handover" : undefined,
  ),
);
export type DeliverBody = typeof DeliverBody.Type;

/**
 * The body of a `reply` request. `replier` is the registration that received
 * the ask, so a waiter can match the expected sender; `origin` repeats the
 * flag of the ask.
 */
export const ReplyBody = Schema.Struct({
  ...messageFields,
  replier: RegistrationPair,
  askId: MessageId,
  origin: Origin,
});
export type ReplyBody = typeof ReplyBody.Type;

/** `senderSessionId` is for a receiver without cancel keys. */
export const CancelBody = Schema.Struct({
  messageId: MessageId,
  senderSessionId: SessionId,
  cancelKey: Schema.optionalKey(CancelKey),
});
export type CancelBody = typeof CancelBody.Type;

/** The outcome of a `deliver` request (E4, E5, E6). `no-reply-route` answers only an ask. */
export const DeliverOutcome = Schema.Literals([
  "delivered",
  "queued",
  "submitted",
  "busy",
  "not-live",
  "no-reply-route",
]);
export type DeliverOutcome = typeof DeliverOutcome.Type;

const ACCEPTED: Record<DeliverOutcome, boolean> = {
  delivered: true,
  queued: true,
  submitted: true,
  busy: false,
  "not-live": false,
  "no-reply-route": false,
};

/**
 * Whether the receiver accepted a message: it is in the session, in the
 * queue of the registration, or handed to omp (E5). `send` and `ask` share
 * this rule.
 */
export const acceptsDelivery = (outcome: DeliverOutcome): boolean => ACCEPTED[outcome];

/**
 * The outcome of a `reply` request (E6): `delivered` also when the reply
 * completed a waiter; `not-found` for a reply with the flag `sub` that
 * matches no waiter.
 */
const ReplyOutcome = Schema.Literals([
  "delivered",
  "queued",
  "submitted",
  "busy",
  "not-live",
  "not-found",
]);
type ReplyOutcome = typeof ReplyOutcome.Type;

const ACCEPTED_REPLY: Record<ReplyOutcome, boolean> = {
  delivered: true,
  queued: true,
  submitted: true,
  busy: false,
  "not-live": false,
  "not-found": false,
};

export const acceptsReply = (outcome: ReplyOutcome): boolean => ACCEPTED_REPLY[outcome];

/** The outcome of a `cancel` request (E5): `cancelled` for a queued message, else its current outcome. */
const CancelOutcome = Schema.Literals([
  "cancelled",
  "submitted",
  "delivered",
  "not-live",
  "unknown",
  "not-found",
]);
export type CancelOutcome = typeof CancelOutcome.Type;

/** Each result names the message and the full instance id of the registration that received the request. */
const resultOf = <O extends Schema.Top>(outcome: O) =>
  Schema.Struct({ outcome, messageId: MessageId, instanceId: InstanceId });

export const DeliverResult = resultOf(DeliverOutcome);
export type DeliverResult = typeof DeliverResult.Type;
export const ReplyResult = resultOf(ReplyOutcome);
export type ReplyResult = typeof ReplyResult.Type;
export const CancelResult = resultOf(CancelOutcome);
export type CancelResult = typeof CancelResult.Type;

/** A body or result does not match its Schema. */
export class TalkBodyInvalid extends Schema.TaggedError<
  TalkBodyInvalid,
  { readonly brand: unique symbol }
>()("TalkBodyInvalid", {
  expected: Schema.String,
  message: Schema.String,
}) {}

/** A message is above `MAX_MESSAGE_BYTES` of UTF-8 JSON (E9). */
export class TalkMessageTooLarge extends Schema.TaggedError<
  TalkMessageTooLarge,
  { readonly brand: unique symbol }
>()("TalkMessageTooLarge", {
  bytes: Schema.Int,
  limit: Schema.Int,
}) {
  override get message(): string {
    return `The message is ${this.bytes} bytes of UTF-8 JSON, above the limit of ${this.limit} bytes.`;
  }
}

const checkSize = (
  json: unknown,
  frameBytes?: number,
): Effect.Effect<void, TalkMessageTooLarge> => {
  if (frameBytes !== undefined && frameBytes <= MAX_MESSAGE_BYTES) return Effect.void;
  const bytes = messageBytes(json);
  return bytes > MAX_MESSAGE_BYTES
    ? Effect.fail(new TalkMessageTooLarge({ bytes, limit: MAX_MESSAGE_BYTES }))
    : Effect.void;
};

/** The JSON form of one body or result, checked by its Schema both ways. */
interface JsonCodec<A, E> {
  readonly encode: (value: A) => Effect.Effect<Schema.Json, E>;
  readonly decode: (json: unknown, frameBytes?: number) => Effect.Effect<A, E>;
}

const codecFor = <S extends Schema.ConstraintCodec<unknown, unknown>>(
  schema: S,
  expected: string,
): JsonCodec<S["Type"], TalkBodyInvalid> => {
  const codec = Schema.toCodecJson(schema);
  const encodeJson = Schema.encodeEffect(codec);
  const decodeJson = Schema.decodeUnknownEffect(codec);
  const toInvalid = (issue: Schema.SchemaError): TalkBodyInvalid =>
    new TalkBodyInvalid({ expected, message: `Not a valid ${expected}: ${issue.message}` });
  return {
    encode: (value) => encodeJson(value).pipe(Effect.mapError(toInvalid)),
    decode: (json) => decodeJson(json).pipe(Effect.mapError(toInvalid)),
  };
};

/** Adds the size check of E9: a message above the limit fails at the sender, and the receiver refuses it too. */
const limited = <A>(
  codec: JsonCodec<A, TalkBodyInvalid>,
): JsonCodec<A, TalkBodyInvalid | TalkMessageTooLarge> => ({
  encode: (value) => codec.encode(value).pipe(Effect.tap((json) => checkSize(json))),
  decode: (json, frameBytes) =>
    checkSize(json, frameBytes).pipe(Effect.andThen(() => codec.decode(json))),
});

const deliverBody = limited(codecFor(DeliverBody, "deliver body"));
const replyBody = limited(codecFor(ReplyBody, "reply body"));
const cancelBody = codecFor(CancelBody, "cancel body");
const deliverResult = codecFor(DeliverResult, "deliver result");
const replyResult = codecFor(ReplyResult, "reply result");
const cancelResult = codecFor(CancelResult, "cancel result");

export const encodeDeliverBody = deliverBody.encode;
export const decodeDeliverBody = deliverBody.decode;
export const encodeReplyBody = replyBody.encode;
export const decodeReplyBody = replyBody.decode;
export const encodeCancelBody = cancelBody.encode;
export const decodeCancelBody = cancelBody.decode;
export const encodeDeliverResult = deliverResult.encode;
export const decodeDeliverResult = deliverResult.decode;
export const encodeReplyResult = replyResult.encode;
export const decodeReplyResult = replyResult.decode;
export const encodeCancelResult = cancelResult.encode;
export const decodeCancelResult = cancelResult.decode;
