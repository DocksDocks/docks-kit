import { type JsonSchema, Schema } from "effect";

import { ID_HEX_LENGTH, isRecord } from "../shared";
import { ASK_TIMEOUT_MS } from "./asks";
import { Attachment } from "./attachments";
import { MAX_GROUP_MEMBERS } from "./protocol";
import { MIN_PREFIX_LENGTH, TALK_ACTIONS } from "./targets";

export const TALK_TOOL_NAME = "talk";
export const TALK_TOOL_LABEL = "Talk";

const MS_PER_MINUTE = 60_000;
export const ASK_MINUTES = `${ASK_TIMEOUT_MS / MS_PER_MINUTE} minutes`;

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
export type TalkParams = typeof TalkParams.Type;

export interface TypeBuilder {
  readonly Object: (properties: Record<string, unknown>, options?: object) => unknown;
  readonly String: (options?: object) => unknown;
  readonly Boolean: (options?: object) => unknown;
  readonly Literal: (value: string) => unknown;
  readonly Union: (items: ReadonlyArray<unknown>, options?: object) => unknown;
  readonly Array: (item: unknown, options?: object) => unknown;
  readonly Optional: (item: unknown) => unknown;
}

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
  if (!isRecord(value)) throw unshownForm(value);
  return { ...value };
};

const propertiesOf = (node: JsonSchema.JsonSchema): JsonSchema.JsonSchema =>
  schemaNode(node["properties"]);

const requiredOf = (node: JsonSchema.JsonSchema): ReadonlyArray<unknown> =>
  Array.isArray(node["required"]) ? node["required"] : [];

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
      if (typeof value !== "string") throw unshownForm(node);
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

export const talkParameters = (Type: TypeBuilder): unknown =>
  shownSchema(Type, (talkParamsJsonSchema ??= Schema.toJsonSchemaDocument(TalkParams).schema));
