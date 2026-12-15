import { Predicate, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  TALK_TOOL_DESCRIPTION,
  TalkParams,
  type TypeBuilder,
  talkParameters,
} from "../../../talk/tool/tool";

type JsonNode = Readonly<Record<string, unknown>>;

const OPTIONAL = Symbol("optional");

interface OptionalNode {
  readonly [OPTIONAL]: JsonNode;
}

const isOptional = (value: unknown): value is OptionalNode =>
  Predicate.isObject(value) && OPTIONAL in value;

const jsonSchemaType: TypeBuilder = {
  Object: (properties, options) => ({
    type: "object",
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, value]) => [
        key,
        isOptional(value) ? value[OPTIONAL] : value,
      ]),
    ),
    required: Object.entries(properties)
      .filter(([, value]) => !isOptional(value))
      .map(([key]) => key),
    ...options,
  }),
  String: (options) => ({ type: "string", ...options }),
  Boolean: (options) => ({ type: "boolean", ...options }),
  Literal: (value) => ({ const: value }),
  Union: (items, options) => ({ anyOf: items, ...options }),
  Array: (item, options) => ({ type: "array", items: item, ...options }),
  Optional: (item) => ({ [OPTIONAL]: item }),
};

const node = (value: unknown): JsonNode => {
  if (!Predicate.isObject(value)) throw new Error(`not a schema: ${String(value)}`);
  return value;
};

const READ_KEYWORDS: Readonly<Record<string, true>> = {
  anyOf: true,
  const: true,
  type: true,
  properties: true,
  required: true,
  additionalProperties: true,
  items: true,
  minLength: true,
  minItems: true,
  maxItems: true,
  pattern: true,
  description: true,
};

const accepts = (schema: JsonNode, value: unknown): boolean => {
  const unread = Object.keys(schema).filter((keyword) => !Object.hasOwn(READ_KEYWORDS, keyword));
  if (unread.length > 0)
    throw new Error(`the test reads no JSON Schema keyword ${unread.join(", ")}`);
  if (Array.isArray(schema["anyOf"]))
    return schema["anyOf"].some((member) => accepts(node(member), value));
  if ("const" in schema) return value === schema["const"];
  switch (schema["type"]) {
    case "object": {
      if (!Predicate.isObject(value) || Array.isArray(value)) return false;
      const required: ReadonlyArray<unknown> = Array.isArray(schema["required"])
        ? schema["required"]
        : [];
      const properties = node(schema["properties"] ?? {});
      const unknownKeys = schema["additionalProperties"] ?? true;
      return (
        required.every((key) => Predicate.isString(key) && Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, item]) =>
          Object.hasOwn(properties, key)
            ? accepts(node(properties[key]), item)
            : unknownKeys === true || (unknownKeys !== false && accepts(node(unknownKeys), item)),
        )
      );
    }
    case "array": {
      const { minItems, maxItems } = schema;
      return (
        Array.isArray(value) &&
        (typeof minItems !== "number" || value.length >= minItems) &&
        (typeof maxItems !== "number" || value.length <= maxItems) &&
        value.every((item) => accepts(node(schema["items"]), item))
      );
    }
    case "boolean":
      return Predicate.isBoolean(value);
    case "string": {
      const { minLength, pattern } = schema;
      return (
        Predicate.isString(value) &&
        (typeof minLength !== "number" || value.length >= minLength) &&
        (typeof pattern !== "string" || new RegExp(pattern, "u").test(value))
      );
    }
  }
  throw new Error(`the test reads no JSON Schema form ${JSON.stringify(schema)}`);
};

const shown = node(talkParameters(jsonSchemaType));
const decodes = Schema.is(TalkParams);

const file = { type: "file", name: "notes.md", content: "x" };
const snippet = { type: "snippet", name: "a", content: "x", language: "ts" };
const context = { type: "context", name: "plan", content: "x" };

describe("the talk tool schema that omp shows the model and checks", () => {
  it.each([
    ["the list action", { action: "list" }],
    ["each action", { action: "handover", to: "beta", message: "note" }],
    [
      "every text field and noWake",
      {
        action: "send",
        to: "beta",
        instance: "0123456789abcdef",
        message: "hi",
        replyTo: "r",
        messageId: "m",
        noWake: true,
      },
    ],
    [
      "an attachment of each kind",
      { action: "send", to: "b", message: "m", attachments: [file, snippet, context] },
    ],
    [
      "a snippet without a language",
      { action: "send", attachments: [{ type: "snippet", name: "a", content: "x" }] },
    ],
    [
      "a file with a language that a snippet refuses",
      { action: "send", to: "b", message: "m", attachments: [{ ...file, language: "a b" }] },
    ],
    ["no action", { to: "beta" }],
    ["an unknown action", { action: "broadcast" }],
    ["a text field that is no string", { action: "send", to: 5 }],
    ["noWake that is no boolean", { action: "send", noWake: "yes" }],
    [
      "an attachment of an unknown kind",
      { action: "send", attachments: [{ ...file, type: "image" }] },
    ],
    [
      "an attachment without content",
      { action: "send", attachments: [{ type: "file", name: "n" }] },
    ],
    ["an attachment with an empty name", { action: "send", attachments: [{ ...file, name: "" }] }],
    ["attachments that are no list", { action: "send", attachments: file }],
  ])("accepts %s exactly when TalkParams decodes it", (_case, args) => {
    expect(accepts(shown, args)).toBe(decodes(args));
  });

  it.each([
    ["at the top level", { action: "status", extra: 1 }, { action: "status" }],
    [
      "in an attachment",
      { action: "send", attachments: [{ ...file, extra: 1 }] },
      { action: "send", attachments: [file] },
    ],
  ])("takes an unknown key %s, and TalkParams ignores it", (_level, args, decoded) => {
    expect(accepts(shown, args)).toBe(true);
    expect(Schema.decodeUnknownSync(TalkParams)(args)).toEqual(decoded);
  });

  it("names each field of TalkParams once, in its order", () => {
    expect(Object.keys(node(shown["properties"]))).toEqual(Object.keys(TalkParams.fields));
  });

  it("offers wait as an optional boolean of the tool", () => {
    expect(node(shown["properties"])["wait"]).toEqual({
      type: "boolean",
      description: "ask with to or instance: wait in this call for the reply, at most 10 minutes",
    });
    expect(shown["required"]).toEqual(["action"]);
    for (const [args, valid] of [
      [{ action: "ask", to: "beta", message: "q", wait: true }, true],
      [{ action: "ask", to: "beta", message: "q", wait: false }, true],
      [{ action: "ask", to: "beta", message: "q", wait: "yes" }, false],
    ] as const) {
      expect(accepts(shown, args)).toBe(valid);
      expect(decodes(args)).toBe(valid);
    }
  });

  it("offers group, folder, and thread, and tells the model how a group and its thread work", () => {
    const properties = node(shown["properties"]);
    expect(properties["group"]).toMatchObject({
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 16,
    });
    expect(properties["folder"]).toMatchObject({ type: "string" });
    expect(properties["thread"]).toMatchObject({ type: "string" });
    for (const field of ["group", "folder", "thread"])
      expect(node(properties[field])["description"]).toMatch(/^send, ask/u);
    expect(node(properties["folder"])["description"]).toContain(
      "The folder of a list row is a JSON string; give it as the JSON value of folder",
    );
    const sixteen = Array.from({ length: 16 }, (_, index) => `s-${index}`);
    for (const [args, valid] of [
      [{ action: "send", group: ["beta"], message: "m" }, true],
      [{ action: "send", group: sixteen, message: "m" }, true],
      [{ action: "send", group: [...sixteen, "s-16"], message: "m" }, false],
      [{ action: "send", group: [], message: "m" }, false],
      [{ action: "send", group: "beta", message: "m" }, false],
      [{ action: "send", group: [5], message: "m" }, false],
      [{ action: "ask", folder: "/work/project", thread: "0011223344556677", message: "q" }, true],
      [{ action: "ask", folder: 5, message: "q" }, false],
      [{ action: "send", group: ["beta"], thread: 5, message: "m" }, false],
    ] as const) {
      expect(accepts(shown, args)).toBe(valid);
      expect(decodes(args)).toBe(valid);
    }
    for (const rule of [
      "send and ask need exactly one of to, instance, group, and folder",
      "at most 16 sessions",
      "every other live session that the registry lists for that folder",
      "Each copy names the members and the thread id",
      "thread, with group or folder, continues a thread with its id",
      "A group call needs a talk registration of this session",
      "A group ask does not wait",
    ])
      expect(TALK_TOOL_DESCRIPTION).toContain(rule);
  });

  it("tells the model when a send, an ask, and a waiting ask apply, and which sessions always wait", () => {
    for (const rule of [
      "send gives a session a message that needs no reply",
      "In a main session that stays open, an ask with to or instance returns when the target accepted it, and the reply comes later as a talk message",
      "With wait: true, the call waits for the reply, at most 10 minutes",
      "only when this session cannot go on without the reply",
      "In a subagent session and in a session that runs one task and exits, an ask with to or instance always waits",
      "reply answers an ask of another session",
    ])
      expect(TALK_TOOL_DESCRIPTION).toContain(rule);
    expect(TALK_TOOL_DESCRIPTION).not.toContain("exits, an ask always waits");
    expect(TALK_TOOL_DESCRIPTION).not.toContain("waits for the reply;");
    expect(TALK_TOOL_DESCRIPTION).not.toContain("an ask that waits for this session");
  });
});

describe("the JSON Schema check of this test", () => {
  const object = (additionalProperties?: unknown): JsonNode => ({
    type: "object",
    properties: { known: { type: "string" } },
    required: [],
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
  });

  it.each([
    ["an open object", object(), { known: "a", extra: 1 }, true],
    ["a closed object, an unknown key", object(false), { known: "a", extra: 1 }, false],
    ["a closed object, its known keys", object(false), { known: "a" }, true],
    ["an unknown key that fits its schema", object({ type: "boolean" }), { extra: true }, true],
    ["an unknown key that misses its schema", object({ type: "boolean" }), { extra: 1 }, false],
  ])("judges %s by the JSON Schema rules", (_case, schema, value, accepted) => {
    expect(accepts(schema, value)).toBe(accepted);
  });

  it("refuses to judge a keyword that it does not read", () => {
    expect(() => accepts({ type: "string", maxLength: 3 }, "abcd")).toThrow("maxLength");
  });
});
